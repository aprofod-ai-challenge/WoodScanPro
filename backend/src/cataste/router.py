from __future__ import annotations

import asyncio
import json
import logging
import math
import shutil
import tarfile
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

import cv2
import numpy as np
from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    UploadFile,
)
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel
from sqlmodel import Session, select

import cloudflare
from db import (
    Catasta,
    Categoria,
    ProgressPhase,
    StatoCatasta,
    engine,
    get_session,
)
from services import (
    circles_from_json,
    compute_full_contour,
    estimate_volume,
    extract_first_frame,
    fit_circles,
    infer_image,
    predict_masks_with_confidence,
    simplify_contour_with_indices,
)
from volume_estimator import DistanceMeasurement

from .pipeline import run_pipeline
from .schemas import CatastaEditorRead, CatastaPatch, CatastaRead, ConfirmRequest

log = logging.getLogger(__name__)
router = APIRouter(prefix="/cataste", tags=["cataste"])

DATA_DIR = Path("data")


def _parse_cloudflare_date(raw: str) -> datetime:
    # Il worker SQL ritorna "yyyy-MM-dd HH:mm:ss" senza timezone.
    try:
        return datetime.strptime(raw, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
    except Exception:
        return datetime.now(timezone.utc)


def _cloudflare_virtual(scan: dict) -> CatastaRead:
    code = scan["id"]
    return CatastaRead(
        id=f"cf:{code}",
        stato=StatoCatasta.uploaded,
        source="cloudflare",
        codice=code,
        zona=None,
        codice_cloudflare=code,
        specie=None,
        categoria=None,
        assortimento=None,
        categoria_scheda=None,
        note=None,
        lunghezza_tronchi=4.0,
        n_carri=0,
        scheda_dati=None,
        created_at=_parse_cloudflare_date(scan.get("data", "")),
        processed_at=None,
        confirmed_at=None,
        has_video=False,
        has_thumbnail=False,
        has_stitched=False,
        circles=[],
        stitched_width=None,
        stitched_height=None,
        reference_measurement=None,
        contour=[],
        contour_manual=False,
        tronchi_count=None,
        volume_m3_con_carri=None,
        volume_m3_senza_carri=None,
        volume_steri_con_carri=None,
        volume_steri_senza_carri=None,
        diametro_medio_cm=None,
        pieni_vuoti_ratio=None,
        progress_phase=ProgressPhase.idle,
        progress_percent=0,
        progress_message=None,
        error_message=None,
    )


@router.get("", response_model=list[CatastaRead])
def list_cataste(
    stato: Optional[list[StatoCatasta]] = Query(None),
    zona: Optional[str] = None,
    categoria: Optional[Categoria] = None,
    specie: Optional[str] = None,
    session: Session = Depends(get_session),
):
    q = select(Catasta)
    if stato:
        q = q.where(Catasta.stato.in_(stato))
    if zona:
        q = q.where(Catasta.zona == zona)
    if categoria:
        q = q.where(Catasta.categoria == categoria)
    if specie:
        q = q.where(Catasta.specie == specie)
    q = q.order_by(Catasta.created_at.desc())
    rows = session.exec(q).all()
    local = [CatastaRead.from_orm_row(c) for c in rows]

    # Aggiunge le scansioni su Cloudflare non ancora importate, come record
    # virtuali con source="cloudflare". Se Cloudflare e' irraggiungibile la
    # home mostra comunque le cataste locali.
    if stato is None or StatoCatasta.uploaded in stato:
        try:
            imported = {c.codice_cloudflare for c in rows if c.codice_cloudflare}
            virtuali = [
                _cloudflare_virtual(s)
                for s in cloudflare.list_scansioni()
                if s.get("id") and s["id"] not in imported
            ]
        except cloudflare.CloudflareError as exc:
            log.warning("list_scansioni Cloudflare fallita: %s", exc)
            virtuali = []
        return sorted(local + virtuali, key=lambda c: c.created_at, reverse=True)

    return local


@router.get("/{catasta_id}", response_model=CatastaEditorRead)
def get_catasta(catasta_id: str, session: Session = Depends(get_session)):
    c = session.get(Catasta, catasta_id)
    if not c:
        raise HTTPException(404, "Catasta not found")
    return CatastaEditorRead.from_orm_row(c)


@router.delete("/{catasta_id}", status_code=204)
def delete_catasta(catasta_id: str, session: Session = Depends(get_session)):
    c = session.get(Catasta, catasta_id)
    if not c:
        raise HTTPException(404, "Catasta not found")
    if c.stato == StatoCatasta.processing:
        raise HTTPException(409, "Impossibile eliminare una catasta mentre è in elaborazione")
    file_paths = [
        DATA_DIR / "videos" / f"{catasta_id}.mp4",
        DATA_DIR / "videos" / f"{catasta_id}.calibration.json",
        DATA_DIR / "videos" / f"{catasta_id}.orientation.json",
        DATA_DIR / "thumbnails" / f"{catasta_id}.jpg",
        DATA_DIR / "stitched" / f"{catasta_id}.png",
        DATA_DIR / "debug_images" / f"{catasta_id}.png",
    ]
    session.delete(c)
    session.commit()

    for path in file_paths:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            log.exception("Impossibile eliminare il file della catasta %s: %s", catasta_id, path)
    return Response(status_code=204)


class ImportFromCloudflareRequest(BaseModel):
    codice: str


@router.post("/import-from-cloudflare", response_model=CatastaRead, status_code=201)
def import_from_cloudflare(
    body: ImportFromCloudflareRequest,
    session: Session = Depends(get_session),
):
    """Scarica il tar di una scansione da R2 e crea la Catasta locale.

    Non lancia la pipeline: il frontend chiama /process subito dopo, come
    per un upload normale.
    """
    code = body.codice
    existing = session.exec(
        select(Catasta).where(Catasta.codice_cloudflare == code)
    ).first()
    if existing:
        return CatastaRead.from_orm_row(existing)

    scans = {s["id"]: s for s in cloudflare.list_scansioni()}
    if code not in scans:
        raise HTTPException(404, f"Scansione {code} non trovata su Cloudflare")
    archivio = scans[code].get("archivio") or f"{code}.tar"

    catasta = Catasta(codice=code, codice_cloudflare=code)
    video_path = DATA_DIR / "videos" / f"{catasta.id}.mp4"
    thumb_path = DATA_DIR / "thumbnails" / f"{catasta.id}.jpg"
    calibration_path = DATA_DIR / "videos" / f"{catasta.id}.calibration.json"
    orientation_path = DATA_DIR / "videos" / f"{catasta.id}.orientation.json"

    with tempfile.NamedTemporaryFile(suffix=".tar", delete=False) as tmp:
        tar_path = Path(tmp.name)
    try:
        cloudflare.download_archivio(archivio, tar_path)
        with tarfile.open(tar_path, "r") as tar:
            for member in tar.getmembers():
                name = Path(member.name).name
                if name.endswith(".mp4"):
                    dest = video_path
                elif name.endswith(".orientation.json"):
                    dest = orientation_path
                elif name.endswith("-calibration.json") or name.endswith(".calibration.json"):
                    dest = calibration_path
                else:
                    continue
                src = tar.extractfile(member)
                if src is None:
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                with dest.open("wb") as f:
                    shutil.copyfileobj(src, f)
    except cloudflare.CloudflareError as exc:
        raise HTTPException(502, f"Download da Cloudflare fallito: {exc}") from exc
    except tarfile.TarError as exc:
        raise HTTPException(502, f"Archivio non leggibile: {exc}") from exc
    finally:
        tar_path.unlink(missing_ok=True)

    if not video_path.exists():
        raise HTTPException(502, "Nel tar non c'e' un video")
    catasta.video_filename = video_path.name

    try:
        frame = extract_first_frame(video_path)
        if frame is not None:
            cv2.imwrite(str(thumb_path), frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
            catasta.thumbnail_filename = thumb_path.name
    except Exception as exc:  # noqa: BLE001
        log.warning("Thumbnail extraction failed for %s: %s", catasta.id, exc)

    session.add(catasta)
    session.commit()
    session.refresh(catasta)
    return CatastaRead.from_orm_row(catasta)


@router.post("", response_model=CatastaRead, status_code=201)
async def upload_video(
    video: UploadFile = File(...),
    codice: str = Form(...),
    zona: Optional[str] = Form(None),
    calibration: Optional[UploadFile] = File(None),
    orientation: Optional[UploadFile] = File(None),
    session: Session = Depends(get_session),
):
    """Upload video dal mobile. Salva il file, estrae la thumbnail, crea il record uploaded.

    `calibration` e `orientation` sono sidecar opzionali che lo Stitcher
    trova in automatico via naming `{id}.calibration.json` / `.orientation.json`.
    Se arrivano ma falliscono la validazione, il video appena scritto viene
    rimosso e l'endpoint torna 400.
    """
    # Il content-type arriva vuoto da certi client (curl), fallback sull'estensione.
    is_video_mime = (
        video.content_type and video.content_type.startswith("video/")
    )
    is_video_ext = (video.filename or "").lower().endswith(
        (".mp4", ".mov", ".avi", ".mkv", ".m4v", ".webm")
    )
    if not (is_video_mime or is_video_ext):
        raise HTTPException(400, "File must be a video")

    catasta = Catasta(codice=codice, zona=zona)
    video_path = DATA_DIR / "videos" / f"{catasta.id}.mp4"
    thumb_path = DATA_DIR / "thumbnails" / f"{catasta.id}.jpg"

    # 1. Scrivi il video sul disco
    with video_path.open("wb") as buf:
        shutil.copyfileobj(video.file, buf)

    catasta.video_filename = video_path.name

    # La thumbnail e' nice-to-have: se fallisce l'upload va avanti comunque.
    try:
        frame = extract_first_frame(video_path)
        if frame is not None:
            cv2.imwrite(str(thumb_path), frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
            catasta.thumbnail_filename = thumb_path.name
    except Exception as exc:  # noqa: BLE001
        log.warning("Thumbnail extraction failed for %s: %s", catasta.id, exc)

    def _cleanup():
        for p in (video_path, thumb_path):
            try:
                if p.exists(): p.unlink()
            except OSError: pass

    if calibration is not None:
        try:
            raw = (await calibration.read()).decode("utf-8")
            data = json.loads(raw)
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            _cleanup()
            raise HTTPException(400, f"calibration.json malformato: {exc}") from exc
        if data.get("schema") != "opencv-camera-calibration-v1":
            _cleanup()
            raise HTTPException(400, "calibration: schema atteso 'opencv-camera-calibration-v1'")
        # Verifica risoluzione calibration vs video
        try:
            cal_w, cal_h = (int(v) for v in data["image_size"])
        except (KeyError, TypeError, ValueError):
            _cleanup()
            raise HTTPException(400, "calibration: campo 'image_size' mancante o invalido")
        cap = cv2.VideoCapture(str(video_path))
        try:
            vw = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
            vh = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        finally:
            cap.release()
        # L'aspect ratio basta: alcune calibrazioni sono fatte a risoluzione piena.
        same_res = (cal_w, cal_h) == (vw, vh)
        same_ar = vw > 0 and cal_w > 0 and abs((vw / vh) - (cal_w / cal_h)) < 0.01
        if not (same_res or same_ar):
            _cleanup()
            raise HTTPException(
                400,
                f"calibration: risoluzione {cal_w}x{cal_h} incompatibile "
                f"con video {vw}x{vh}",
            )
        (DATA_DIR / "videos" / f"{catasta.id}.calibration.json").write_text(
            raw, encoding="utf-8"
        )

    if orientation is not None:
        try:
            raw = (await orientation.read()).decode("utf-8")
            data = json.loads(raw)
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            _cleanup()
            raise HTTPException(400, f"orientation.json malformato: {exc}") from exc
        if data.get("schema") != "woodpile-orientation-v1":
            _cleanup()
            raise HTTPException(400, "orientation: schema atteso 'woodpile-orientation-v1'")
        if not isinstance(data.get("samples"), list) or not data["samples"]:
            _cleanup()
            raise HTTPException(400, "orientation: 'samples' mancante o vuoto")
        (DATA_DIR / "videos" / f"{catasta.id}.orientation.json").write_text(
            raw, encoding="utf-8"
        )

    session.add(catasta)
    session.commit()
    session.refresh(catasta)
    return CatastaRead.from_orm_row(catasta)


@router.post("/upload-tar", response_model=CatastaRead, status_code=201)
async def upload_tar(
    tar: UploadFile = File(...),
    codice: str = Form(...),
    zona: Optional[str] = Form(None),
    session: Session = Depends(get_session),
):
    """Upload di un archivio .tar che contiene video + sidecar.

    Stesso formato dei tar prodotti da WoodScanPro / importati da Cloudflare:
    cerca dentro un `.mp4` (obbligatorio), un `*.calibration.json` e un
    `*.orientation.json` (entrambi opzionali). Non valida gli schemi: ci
    si fida del tar, eventuali errori emergono a valle nello stitching.
    """
    if not (tar.filename or "").lower().endswith(".tar"):
        raise HTTPException(400, "File must be a .tar archive")

    catasta = Catasta(codice=codice, zona=zona)
    video_path = DATA_DIR / "videos" / f"{catasta.id}.mp4"
    thumb_path = DATA_DIR / "thumbnails" / f"{catasta.id}.jpg"
    calibration_path = DATA_DIR / "videos" / f"{catasta.id}.calibration.json"
    orientation_path = DATA_DIR / "videos" / f"{catasta.id}.orientation.json"

    with tempfile.NamedTemporaryFile(suffix=".tar", delete=False) as tmp:
        tar_path = Path(tmp.name)
        shutil.copyfileobj(tar.file, tmp)

    try:
        with tarfile.open(tar_path, "r") as archive:
            for member in archive.getmembers():
                name = Path(member.name).name
                if name.endswith(".mp4"):
                    dest = video_path
                elif name.endswith(".orientation.json"):
                    dest = orientation_path
                elif name.endswith("-calibration.json") or name.endswith(".calibration.json"):
                    dest = calibration_path
                else:
                    continue
                src = archive.extractfile(member)
                if src is None:
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                with dest.open("wb") as f:
                    shutil.copyfileobj(src, f)
    except tarfile.TarError as exc:
        raise HTTPException(400, f"Archivio non leggibile: {exc}") from exc
    finally:
        tar_path.unlink(missing_ok=True)

    if not video_path.exists():
        raise HTTPException(400, "Nel tar manca il file .mp4")
    catasta.video_filename = video_path.name

    try:
        frame = extract_first_frame(video_path)
        if frame is not None:
            cv2.imwrite(str(thumb_path), frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
            catasta.thumbnail_filename = thumb_path.name
    except Exception as exc:  # noqa: BLE001
        log.warning("Thumbnail extraction failed for %s: %s", catasta.id, exc)

    session.add(catasta)
    session.commit()
    session.refresh(catasta)
    return CatastaRead.from_orm_row(catasta)


@router.patch("/{catasta_id}", response_model=CatastaEditorRead)
def patch_catasta(
    catasta_id: str,
    payload: CatastaPatch,
    session: Session = Depends(get_session),
):
    c = session.get(Catasta, catasta_id)
    if not c:
        raise HTTPException(404, "Catasta not found")

    data = payload.model_dump(exclude_unset=True)

    # exclude_unset=True distingue "campo assente" da "campo=null": il null
    # qui significa reset del valore JSON serializzato, non "ignora".
    circles_changed = "circles" in data
    if "scheda_dati" in data:
        sheet_data = data.pop("scheda_dati")
        c.scheda_dati_json = json.dumps(sheet_data, ensure_ascii=False) if sheet_data is not None else None
    if circles_changed:
        v = data.pop("circles")
        c.circles_json = json.dumps(v) if v else None
        c.tronchi_count = len(v) if v else 0
    if "reference_measurement" in data:
        v = data.pop("reference_measurement")
        c.reference_measurement_json = json.dumps(v) if v else None
    contour_in_payload = "contour" in data
    extra_full = data.pop("contour_full", None)
    extra_indices = data.pop("contour_indices", None)
    if contour_in_payload:
        v = data.pop("contour")
        c.contour_json = json.dumps(v) if v else None
        c.contour_manual = True
        if extra_full is not None:
            c.contour_full_json = json.dumps(extra_full) if extra_full else None
        if extra_indices is not None:
            c.contour_handle_indices_json = (
                json.dumps(extra_indices) if extra_indices else None
            )

    # Tutto il resto (volumi, stato, progress, timestamp) lo settano solo
    # /confirm o il background task: non e' patchabile dall'esterno.
    PATCHABLE_FIELDS = {
        "codice", "zona", "specie", "categoria", "assortimento",
        "categoria_scheda", "note", "lunghezza_tronchi", "n_carri",
    }
    for k, v in data.items():
        if k in PATCHABLE_FIELDS:
            setattr(c, k, v)

    # Se cambia solo il numero carri (editing dall'archivio senza rilanciare
    # /confirm) rifacciamo in-place le metriche dipendenti.
    if "n_carri" in payload.model_fields_set and c.volume_m3_senza_carri is not None:
        visible_count = len(json.loads(c.circles_json or "[]"))
        n_carri = int(c.n_carri or 0)
        mean_volume = c.volume_m3_senza_carri / visible_count if visible_count else 0.0
        c.tronchi_count = visible_count + n_carri
        c.volume_m3_con_carri = c.volume_m3_senza_carri + n_carri * mean_volume
        if c.volume_steri_senza_carri is not None:
            c.volume_steri_con_carri = (
                c.volume_steri_senza_carri * c.volume_m3_con_carri / c.volume_m3_senza_carri
                if c.volume_m3_senza_carri > 0 else c.volume_steri_senza_carri
            )

    # Cerchi modificati senza bordo esplicito nel payload: il bordo
    # autorigenerato segue i cerchi, torna non manuale.
    if circles_changed and not contour_in_payload:
        if c.circles_json and c.stitched_width and c.stitched_height:
            try:
                circles_list = circles_from_json(json.loads(c.circles_json))
                full_pts = compute_full_contour(
                    circles_list, image_shape=(c.stitched_height, c.stitched_width)
                )
                pts, indices = simplify_contour_with_indices(full_pts)
                c.contour_full_json = json.dumps(full_pts) if full_pts else None
                c.contour_json = json.dumps(pts) if pts else None
                c.contour_handle_indices_json = json.dumps(indices) if indices else None
                c.contour_manual = False
            except Exception as exc:  # noqa: BLE001
                log.warning("auto contour recompute failed: %s", exc)

    session.add(c)
    session.commit()
    session.refresh(c)
    return CatastaEditorRead.from_orm_row(c)


@router.post("/debug-image", response_model=CatastaRead, status_code=201)
async def upload_debug_image(
    image: UploadFile = File(...),
    codice: str = Form(...),
    zona: Optional[str] = Form(None),
    session: Session = Depends(get_session),
):
    """Crea una catasta da una foto gia' pronta, bypassando lo stitching.

    Usato per confronti rapidi con Timbeter o per test senza girare un video.
    Gira l'inferenza sincrona (5-30s), al ritorno la catasta e' ready_to_review.
    """
    is_image_mime = (image.content_type or "").startswith("image/")
    is_image_ext = (image.filename or "").lower().endswith(
        (".png", ".jpg", ".jpeg", ".bmp", ".tif", ".tiff", ".webp")
    )
    if not (is_image_mime or is_image_ext):
        raise HTTPException(400, "File must be an image")

    catasta = Catasta(codice=codice, zona=zona, is_debug=True)
    image_path = DATA_DIR / "debug_images" / f"{catasta.id}.png"
    thumb_path = DATA_DIR / "thumbnails" / f"{catasta.id}.jpg"

    # Ri-codifica in PNG anche se arriva jpg, cosi' il formato e' lo stesso
    # delle stitched normali.
    tmp_bytes = await image.read()
    buf = np.frombuffer(tmp_bytes, dtype=np.uint8)
    img = cv2.imdecode(buf, cv2.IMREAD_COLOR)
    if img is None:
        raise HTTPException(400, "Immagine non decodificabile")
    h, w = img.shape[:2]
    cv2.imwrite(str(image_path), img)
    catasta.stitched_filename = image_path.name
    catasta.stitched_width = w
    catasta.stitched_height = h

    try:
        thumb = cv2.resize(img, (0, 0), fx=min(1.0, 320 / max(w, 1)), fy=min(1.0, 320 / max(h, 1)))
        cv2.imwrite(str(thumb_path), thumb, [cv2.IMWRITE_JPEG_QUALITY, 80])
        catasta.thumbnail_filename = thumb_path.name
    except Exception as exc:  # noqa: BLE001
        log.warning("Thumbnail (debug) failed for %s: %s", catasta.id, exc)

    try:
        result = infer_image(img)
        catasta.circles_json = json.dumps(result["circles_data"])
        catasta.tronchi_count = len(result["circles_data"])
        catasta.contour_json = json.dumps(result["contour_pts"]) if result["contour_pts"] else None
        catasta.contour_full_json = json.dumps(result["contour_full"]) if result["contour_full"] else None
        catasta.contour_handle_indices_json = (
            json.dumps(result["contour_indices"]) if result["contour_indices"] else None
        )
        catasta.contour_manual = False
        catasta.stato = StatoCatasta.ready_to_review
        catasta.progress_phase = ProgressPhase.done
        catasta.progress_percent = 100
        catasta.progress_message = "Pronta da controllare"
        catasta.processed_at = datetime.now(timezone.utc)
    except Exception as exc:
        log.exception("debug-image inference failed for %s", catasta.id)
        catasta.stato = StatoCatasta.failed
        catasta.error_message = f"{type(exc).__name__}: {exc}"

    session.add(catasta)
    session.commit()
    session.refresh(catasta)
    return CatastaRead.from_orm_row(catasta)


@router.get("/{catasta_id}/thumbnail")
def get_thumbnail(catasta_id: str, session: Session = Depends(get_session)):
    c = session.get(Catasta, catasta_id)
    if not c or not c.thumbnail_filename:
        raise HTTPException(404)
    return FileResponse(DATA_DIR / "thumbnails" / c.thumbnail_filename)


@router.get("/{catasta_id}/stitched")
def get_stitched(catasta_id: str, session: Session = Depends(get_session)):
    c = session.get(Catasta, catasta_id)
    if not c or not c.stitched_filename:
        raise HTTPException(404)
    folder = "debug_images" if c.is_debug else "stitched"
    return FileResponse(DATA_DIR / folder / c.stitched_filename)


@router.post("/{catasta_id}/refresh-confidence", response_model=CatastaRead)
def refresh_confidence(catasta_id: str, session: Session = Depends(get_session)):
    """Rilancia l'inferenza per riempire le confidenze mancanti, senza toccare i cerchi gia' editati."""
    c = session.get(Catasta, catasta_id)
    if not c:
        raise HTTPException(404, "Catasta not found")
    circles_data = json.loads(c.circles_json) if c.circles_json else []
    if not circles_data or all(item.get("confidence") is not None for item in circles_data):
        return CatastaRead.from_orm_row(c)
    if not c.stitched_filename:
        raise HTTPException(409, "Immagine elaborata non disponibile per il ricalcolo")

    image = cv2.imread(str(DATA_DIR / "stitched" / c.stitched_filename))
    if image is None:
        raise HTTPException(404, "Immagine elaborata non trovata")

    predictions = predict_masks_with_confidence(image)
    predicted_circles = fit_circles(
        [mask for mask, _ in predictions],
        [score for _, score in predictions],
    )

    # Reload in caso l'operatore abbia editato i cerchi mentre giravamo.
    session.refresh(c)
    circles_data = json.loads(c.circles_json) if c.circles_json else []
    if not circles_data or all(item.get("confidence") is not None for item in circles_data):
        return CatastaRead.from_orm_row(c)

    # Associazione per prossimita' del centro: scriviamo solo la confidenza.
    pairs = []
    for old_index, old in enumerate(circles_data):
        for pred_index, pred in enumerate(predicted_circles):
            if pred.confidence is None:
                continue
            distance = ((old["x"] - pred.cx) ** 2 + (old["y"] - pred.cy) ** 2) ** 0.5
            max_distance = max(12.0, min(old["r"], pred.radius) * 0.75)
            if distance <= max_distance:
                pairs.append((distance, old_index, pred_index))

    used_old, used_pred = set(), set()
    for _, old_index, pred_index in sorted(pairs):
        if old_index in used_old or pred_index in used_pred:
            continue
        circles_data[old_index]["confidence"] = predicted_circles[pred_index].confidence
        used_old.add(old_index)
        used_pred.add(pred_index)

    c.circles_json = json.dumps(circles_data)
    session.add(c)
    session.commit()
    session.refresh(c)
    return CatastaRead.from_orm_row(c)


@router.post("/{catasta_id}/process", status_code=202)
def start_processing(
    catasta_id: str,
    background: BackgroundTasks,
    session: Session = Depends(get_session),
):
    c = session.get(Catasta, catasta_id)
    if not c:
        raise HTTPException(404, "Catasta not found")
    if c.stato == StatoCatasta.processing:
        raise HTTPException(409, "Already processing")
    if not c.video_filename:
        raise HTTPException(400, "No video to process")

    # Reset progress se stiamo ri-processando dopo un fail
    c.progress_phase = ProgressPhase.stitching
    c.progress_percent = 0
    c.progress_message = "Avvio..."
    c.stitched_filename = None
    c.stitched_width = None
    c.stitched_height = None
    c.circles_json = None
    c.tronchi_count = None
    c.error_message = None
    c.stato = StatoCatasta.processing
    session.add(c)
    session.commit()

    background.add_task(run_pipeline, catasta_id)
    return {"status": "accepted", "id": catasta_id}


@router.get("/{catasta_id}/events")
async def events_stream(catasta_id: str):
    """SSE: emette un evento solo quando cambia qualcosa, poi chiude agli stati finali."""
    async def event_generator():
        last_snapshot = None
        with Session(engine()) as session:
            while True:
                c = session.get(Catasta, catasta_id)
                if not c:
                    yield "event: error\ndata: not_found\n\n"
                    return
                session.refresh(c)
                snapshot = (
                    c.stato,
                    c.progress_phase,
                    c.progress_percent,
                    c.progress_message,
                    c.error_message,
                    c.stitched_filename,
                    c.stitched_width,
                    c.stitched_height,
                )
                if snapshot != last_snapshot:
                    payload = {
                        "stato": c.stato,
                        "phase": c.progress_phase,
                        "percent": c.progress_percent,
                        "message": c.progress_message,
                        "error": c.error_message,
                        "has_stitched": bool(c.stitched_filename),
                        "stitched_width": c.stitched_width,
                        "stitched_height": c.stitched_height,
                    }
                    yield f"data: {json.dumps(payload)}\n\n"
                    last_snapshot = snapshot
                if c.stato in (
                    StatoCatasta.ready_to_review,
                    StatoCatasta.confirmed,
                    StatoCatasta.failed,
                ):
                    return
                await asyncio.sleep(0.5)

    return StreamingResponse(event_generator(), media_type="text/event-stream")


@router.post("/{catasta_id}/confirm", response_model=CatastaRead)
def confirm(
    catasta_id: str,
    body: ConfirmRequest,
    session: Session = Depends(get_session),
):
    c = session.get(Catasta, catasta_id)
    if not c:
        raise HTTPException(404, "Catasta not found")
    if c.stato not in (StatoCatasta.ready_to_review, StatoCatasta.confirmed):
        raise HTTPException(409, f"Cannot confirm from stato={c.stato}")
    if not c.circles_json:
        raise HTTPException(400, "No circles to estimate volume from")
    if c.stitched_width is None or c.stitched_height is None:
        raise HTTPException(400, "Missing stitched image shape")

    if body.lunghezza_tronchi is not None:
        c.lunghezza_tronchi = body.lunghezza_tronchi

    # Riferimento: preferisci quello nel body (override), poi quello salvato.
    measurement = body.measurement
    if measurement is None and c.reference_measurement_json:
        data = json.loads(c.reference_measurement_json)
        measurement = DistanceMeasurement(**data)
    if measurement is None:
        raise HTTPException(400, "Missing reference measurement")

    circles = circles_from_json(json.loads(c.circles_json))
    # Usiamo sempre il contorno ad alta risoluzione: l'editor lo ribadisce
    # ad ogni spostamento di handle.
    if c.contour_full_json:
        contour_data = json.loads(c.contour_full_json)
    else:
        contour_data = compute_full_contour(
            circles, image_shape=(c.stitched_height, c.stitched_width)
        ) or None
        if contour_data:
            c.contour_full_json = json.dumps(contour_data)
    try:
        result = estimate_volume(
            circles=circles,
            image_shape=(c.stitched_height, c.stitched_width),
            measurement=measurement,
            length=c.lunghezza_tronchi,
            contour=contour_data,
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc

    # diametro [cm] = 2 * sqrt(area/pi) * 100.
    diameters_cm = [
        2 * math.sqrt(circle.real_area / math.pi) * 100
        for circle in result.circles
        if circle.real_area > 0
    ]

    # Carri (sostegni non visibili): +N tronchi al conteggio, +N * volume_medio al volume.
    n_visibili = len(result.circles)
    n_carri = int(c.n_carri or 0)
    vol_medio = (result.wood_volume / n_visibili) if n_visibili > 0 else 0.0
    c.tronchi_count = n_visibili + n_carri
    c.volume_m3_senza_carri = result.wood_volume
    c.volume_m3_con_carri = result.wood_volume + n_carri * vol_medio
    # Steri con carri: scaliamo quelli senza carri col rapporto pieni/vuoti
    # misurato sui tronchi visibili.
    c.volume_steri_senza_carri = result.volume_steri
    c.volume_steri_con_carri = (
        result.volume_steri * c.volume_m3_con_carri / result.wood_volume
        if result.wood_volume > 0 else result.volume_steri
    )
    c.pieni_vuoti_ratio = result.wood_volume_ratio
    c.diametro_medio_cm = (
        sum(diameters_cm) / len(diameters_cm) if diameters_cm else None
    )
    c.stato = StatoCatasta.confirmed
    c.confirmed_at = datetime.now(timezone.utc)

    session.add(c)
    session.commit()
    session.refresh(c)
    return CatastaRead.from_orm_row(c)
