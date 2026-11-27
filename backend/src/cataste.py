"""
Router REST per la gestione delle cataste.

Flusso tipico:

    1. Il mobile (WoodScanPro) fa:
          POST /cataste  (multipart: video + codice + zona?)
       → la catasta appare con stato `uploaded`, thumbnail = 1° frame.

    2. L'operatore apre la webapp → home mostra cataste da elaborare.
       Clicca "Elabora" → la webapp fa:
          POST /cataste/{id}/process
       → ritorna subito 202. In background gira stitch → predict →
         fit-circles. Lo stato passa a `processing` → `ready_to_review`.
       La webapp apre contemporaneamente:
          GET /cataste/{id}/events   (SSE stream)
       per ricevere i progressi in tempo reale.

    3. In editor l'operatore modifica cerchi + metadati:
          PATCH /cataste/{id}

    4. Conferma:
          POST /cataste/{id}/confirm   (con `measurement` + `length`)
       → calcola volume finale, stato `confirmed`.
"""
from __future__ import annotations

import asyncio
import json
import logging
import shutil
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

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
from pydantic import BaseModel, Field
from sqlmodel import Session, select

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
    circles_to_json,
    compute_full_contour,
    estimate_volume,
    extract_first_frame,
    fit_circles,
    map_contour_handles_to_indices,
    predict_masks,
    predict_masks_with_confidence,
    simplify_contour_with_indices,
    stitch_video,
)
from volume_estimator import DistanceMeasurement

log = logging.getLogger(__name__)
router = APIRouter(prefix="/cataste", tags=["cataste"])

DATA_DIR = Path("data")


# ==================================================================
# Schemi I/O
# ==================================================================

class CatastaRead(BaseModel):
    """Vista di una catasta per il frontend."""
    id: str
    stato: StatoCatasta
    codice: str
    zona: Optional[str]
    specie: Optional[str]
    categoria: Optional[Categoria]
    assortimento: Optional[str]
    categoria_scheda: Optional[str]
    note: Optional[str]
    lunghezza_tronchi: float
    n_carri: int
    scheda_dati: Optional[dict[str, Any]]

    created_at: datetime
    processed_at: Optional[datetime]
    confirmed_at: Optional[datetime]

    has_video: bool
    has_thumbnail: bool
    has_stitched: bool

    circles: list[dict]
    stitched_width: Optional[int]
    stitched_height: Optional[int]
    reference_measurement: Optional[dict]
    contour: list[list[int]]
    contour_manual: bool

    tronchi_count: Optional[int]
    volume_m3: Optional[float]
    volume_m3_senza_carri: Optional[float]
    volume_steri: Optional[float]
    volume_steri_con_carri: Optional[float]
    diametro_medio_cm: Optional[float]
    pieni_vuoti_ratio: Optional[float]

    progress_phase: ProgressPhase
    progress_percent: int
    progress_message: Optional[str]
    error_message: Optional[str]

    @classmethod
    def from_orm_row(cls, c: Catasta) -> "CatastaRead":
        return cls(
            id=c.id,
            stato=c.stato,
            codice=c.codice,
            zona=c.zona,
            specie=c.specie,
            categoria=c.categoria,
            assortimento=c.assortimento,
            categoria_scheda=c.categoria_scheda,
            note=c.note,
            lunghezza_tronchi=c.lunghezza_tronchi,
            n_carri=c.n_carri or 0,
            scheda_dati=json.loads(c.scheda_dati_json) if c.scheda_dati_json else None,
            created_at=c.created_at,
            processed_at=c.processed_at,
            confirmed_at=c.confirmed_at,
            has_video=bool(c.video_filename),
            has_thumbnail=bool(c.thumbnail_filename),
            has_stitched=bool(c.stitched_filename),
            circles=json.loads(c.circles_json) if c.circles_json else [],
            stitched_width=c.stitched_width,
            stitched_height=c.stitched_height,
            reference_measurement=(
                json.loads(c.reference_measurement_json)
                if c.reference_measurement_json else None
            ),
            contour=json.loads(c.contour_json) if c.contour_json else [],
            contour_manual=bool(c.contour_manual),
            tronchi_count=c.tronchi_count,
            volume_m3=c.volume_m3,
            volume_m3_senza_carri=c.volume_m3_senza_carri,
            volume_steri=c.volume_steri,
            volume_steri_con_carri=c.volume_steri_con_carri,
            diametro_medio_cm=c.diametro_medio_cm,
            pieni_vuoti_ratio=c.pieni_vuoti_ratio,
            progress_phase=c.progress_phase,
            progress_percent=c.progress_percent,
            progress_message=c.progress_message,
            error_message=c.error_message,
        )


class CatastaEditorRead(CatastaRead):
    """Dettaglio editor con bordo backend completo e mapping delle maniglie."""
    contour_full: list[list[int]] = Field(default_factory=list)
    contour_indices: list[int] = Field(default_factory=list)

    @classmethod
    def from_orm_row(cls, c: Catasta) -> "CatastaEditorRead":
        data = CatastaRead.from_orm_row(c).model_dump()
        data["contour_full"] = json.loads(c.contour_full_json) if c.contour_full_json else []
        data["contour_indices"] = (
            json.loads(c.contour_handle_indices_json)
            if c.contour_handle_indices_json else []
        )
        return cls(**data)


class CatastaPatch(BaseModel):
    """Campi aggiornabili dall'editor web."""
    codice: Optional[str] = None
    zona: Optional[str] = None
    specie: Optional[str] = None
    categoria: Optional[Categoria] = None
    assortimento: Optional[str] = None
    categoria_scheda: Optional[str] = None
    note: Optional[str] = None
    lunghezza_tronchi: Optional[float] = Field(default=None, gt=0)
    # Numero carri (sostegni non visibili). Correzione volume + conteggio.
    n_carri: Optional[int] = Field(default=None, ge=0)
    scheda_dati: Optional[dict[str, Any]] = None
    # circles: [{"x": .., "y": .., "r": ..}]
    circles: Optional[list[dict]] = None
    # reference: {"start_x", "start_y", "end_x", "end_y", "actual_length"}
    reference_measurement: Optional[dict] = None
    # contour: [[x, y], ...] in pixel immagine stitched. Se passato da
    # qui (anche come []) viene marcato come manuale e non ricalcolato.
    contour: Optional[list[list[int]]] = None
    contour_full: Optional[list[list[int]]] = None
    contour_indices: Optional[list[int]] = None


class ConfirmRequest(BaseModel):
    # Se non passato, usa reference_measurement salvato nel DB.
    measurement: Optional[DistanceMeasurement] = None
    lunghezza_tronchi: Optional[float] = Field(default=None, gt=0)


# ==================================================================
# Endpoint — list / detail / upload / patch / file access
# ==================================================================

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
    return [CatastaRead.from_orm_row(c) for c in rows]


@router.get("/{catasta_id}", response_model=CatastaEditorRead)
def get_catasta(catasta_id: str, session: Session = Depends(get_session)):
    c = session.get(Catasta, catasta_id)
    if not c:
        raise HTTPException(404, "Catasta not found")
    # Backfill per cataste elaborate prima di separare il contorno completo
    # dalle maniglie editabili.
    if (not c.contour_full_json or not c.contour_handle_indices_json) and c.circles_json and c.stitched_width and c.stitched_height:
        try:
            circles = circles_from_json(json.loads(c.circles_json))
            full = json.loads(c.contour_full_json) if c.contour_full_json else compute_full_contour(
                circles, image_shape=(c.stitched_height, c.stitched_width)
            )
            handles = json.loads(c.contour_json) if c.contour_json else []
            if not handles and full:
                handles, indices = simplify_contour_with_indices(full)
                c.contour_json = json.dumps(handles)
            else:
                _, indices = simplify_contour_with_indices(full)
                if handles:
                    # Keep the existing editable points and map them to the
                    # closest full-contour vertices in their cyclic order.
                    indices = map_contour_handles_to_indices(full, handles)
            c.contour_full_json = json.dumps(full) if full else None
            c.contour_handle_indices_json = json.dumps(indices) if indices else None
            session.add(c)
            session.commit()
            session.refresh(c)
        except Exception as exc:  # noqa: BLE001
            log.warning("contour backfill failed for %s: %s", catasta_id, exc)
    return CatastaEditorRead.from_orm_row(c)


@router.delete("/{catasta_id}", status_code=204)
def delete_catasta(catasta_id: str, session: Session = Depends(get_session)):
    """Elimina una catasta non in elaborazione e i file locali associati."""
    c = session.get(Catasta, catasta_id)
    if not c:
        raise HTTPException(404, "Catasta not found")
    if c.stato == StatoCatasta.processing:
        raise HTTPException(409, "Impossibile eliminare una catasta mentre è in elaborazione")
    # I nomi generati dal backend sono basati sull'ID; si includono anche i
    # sidecar opzionali e il percorso debug, se la catasta proviene da una foto.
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


@router.post("", response_model=CatastaRead, status_code=201)
async def upload_video(
    video: UploadFile = File(...),
    codice: str = Form(...),
    zona: Optional[str] = Form(None),
    calibration: Optional[UploadFile] = File(None),
    orientation: Optional[UploadFile] = File(None),
    session: Session = Depends(get_session),
):
    """
    Upload del video dal mobile. Salva il file, estrae il primo frame
    come thumbnail, crea il record con stato `uploaded`.

    Opzionali:
      * `calibration`: JSON con intrinseci e distorsione OpenCV
        (schema `opencv-camera-calibration-v1`). Se la risoluzione
        dichiarata nel JSON non combacia con il video viene **rifiutato**
        con 400 (lo Stitcher comunque lo scarterebbe silenziosamente).
      * `orientation`: JSON con samples (quaternion camera→world)
        (schema `woodpile-orientation-v1`).

    I due file vengono salvati accanto al video come
    `{catasta.id}.calibration.json` e `{catasta.id}.orientation.json`
    così lo Stitcher li trova automaticamente via naming lookup
    al momento del processing.
    """
    # Accetta se il content-type è video/* OPPURE se l'estensione
    # è una delle comuni (curl in certi casi non manda content-type).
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

    # 2. Primo frame come thumbnail (opzionale: non blocca l'upload)
    try:
        frame = extract_first_frame(video_path)
        if frame is not None:
            cv2.imwrite(str(thumb_path), frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
            catasta.thumbnail_filename = thumb_path.name
    except Exception as exc:  # noqa: BLE001
        log.warning("Thumbnail extraction failed for %s: %s", catasta.id, exc)

    # 3. Sidecar opzionali per lo Stitcher: calibration + orientation.
    #    Li salviamo con naming `{id}.calibration.json` / `.orientation.json`
    #    così `_find_calibration` e `_find_orientation` li trovano in automatico.
    #    Se arriva un JSON ma risulta invalido, puliamo il video appena scritto
    #    e rispondiamo 400 — meglio fallire subito che elaborare con dati sbagliati.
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
        # Accetta se risoluzione coincide OPPURE aspect ratio uguale (±1%)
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

    # I campi JSON serializzati vanno gestiti a parte: distinguiamo "non
    # presente nel payload" da "presente come null" (quest'ultimo resetta).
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
    # contour_full e contour_indices non sono campi di Catasta, quindi vanno
    # rimossi dal payload a prescindere (li applichiamo solo se c'e' contour).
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

    # Whitelist dei campi scalari aggiornabili dall'editor. Metriche finali
    # (volume_m3, volume_steri*, tronchi_count, diametro_medio_cm,
    # pieni_vuoti_ratio), stato e progress NON sono patchabili dall'esterno:
    # li setta solo /confirm o il background task.
    PATCHABLE_FIELDS = {
        "codice", "zona", "specie", "categoria", "assortimento",
        "categoria_scheda", "note", "lunghezza_tronchi", "n_carri",
    }
    for k, v in data.items():
        if k in PATCHABLE_FIELDS:
            setattr(c, k, v)

    # Mantieni coerenti i valori dipendenti dai carri anche quando la scheda
    # viene aggiornata dall'archivio senza ricalcolare l'intera stima.
    if "n_carri" in payload.model_fields_set and c.volume_m3_senza_carri is not None:
        visible_count = len(json.loads(c.circles_json or "[]"))
        n_carri = int(c.n_carri or 0)
        mean_volume = c.volume_m3_senza_carri / visible_count if visible_count else 0.0
        c.tronchi_count = visible_count + n_carri
        c.volume_m3 = c.volume_m3_senza_carri + n_carri * mean_volume
        if c.volume_steri is not None:
            c.volume_steri_con_carri = (
                c.volume_steri * c.volume_m3 / c.volume_m3_senza_carri
                if c.volume_m3_senza_carri > 0 else c.volume_steri
            )

    # Se cambiano i cerchi senza inviare il bordo, rigeneriamo sia il
    # contorno completo backend sia i suoi punti editabili (~150) e togliamo
    # lo stato manuale: il bordo deve seguire i cerchi aggiornati.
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
    """
    **Debug only**: crea una catasta direttamente da un'immagine già pronta
    (una foto Timbeter o una stitched di prova), saltando lo stitching.
    Esegue predict + fit-circles + contour **sincroni**: ritorna quando la
    catasta è `ready_to_review` e pronta per l'editor.

    File salvato in `data/debug_images/{id}.png` (cartella separata per
    pulizia successiva). `is_debug=True` nel DB → il GET /stitched sa
    dove cercarlo.

    Tempo tipico: 5-30s per immagine (dipende dalla dimensione — predict
    SAHI è dominante).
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

    # 1. Scrivi l'immagine su disco come PNG (ri-codifica in caso di jpg,
    #    così è coerente con il flusso stitched standard).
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

    # 2. Thumbnail = la stessa immagine ridotta (non abbiamo "primo frame" qui).
    try:
        thumb = cv2.resize(img, (0, 0), fx=min(1.0, 320 / max(w, 1)), fy=min(1.0, 320 / max(h, 1)))
        cv2.imwrite(str(thumb_path), thumb, [cv2.IMWRITE_JPEG_QUALITY, 80])
        catasta.thumbnail_filename = thumb_path.name
    except Exception as exc:  # noqa: BLE001
        log.warning("Thumbnail (debug) failed for %s: %s", catasta.id, exc)

    # 3. Predict + fit-circles. Il thread lock dentro predict_masks_with_confidence
    #    serializza chiamate concorrenti: il modello non è thread-safe.
    try:
        predictions = predict_masks_with_confidence(img)
        masks = [m for m, _ in predictions]
        confidences = [c for _, c in predictions]
        circles = fit_circles(masks, confidences)
        circles_data = circles_to_json(circles)

        # 4. Contorno da cerchi (per editor): completo + handles.
        try:
            contour_full_pts = compute_full_contour(circles, image_shape=(h, w))
            contour_pts, contour_indices = simplify_contour_with_indices(contour_full_pts)
        except Exception as exc:  # noqa: BLE001
            log.warning("contour (debug) failed for %s: %s", catasta.id, exc)
            contour_full_pts = []
            contour_pts = []
            contour_indices = []

        catasta.circles_json = json.dumps(circles_data)
        catasta.tronchi_count = len(circles_data)
        catasta.contour_json = json.dumps(contour_pts) if contour_pts else None
        catasta.contour_full_json = json.dumps(contour_full_pts) if contour_full_pts else None
        catasta.contour_handle_indices_json = (
            json.dumps(contour_indices) if contour_indices else None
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
    # Le cataste "debug" (upload foto diretto) salvano in una cartella
    # separata per facilitarne la pulizia.
    folder = "debug_images" if c.is_debug else "stitched"
    return FileResponse(DATA_DIR / folder / c.stitched_filename)


@router.post("/{catasta_id}/refresh-confidence", response_model=CatastaRead)
def refresh_confidence(catasta_id: str, session: Session = Depends(get_session)):
    """Completa i punteggi mancanti sui cerchi salvati senza modificarne la geometria."""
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

    # L'inferenza può durare: riprende i cerchi più recenti per non sovrascrivere
    # eventuali modifiche fatte dall'operatore mentre il ricalcolo era in corso.
    session.refresh(c)
    circles_data = json.loads(c.circles_json) if c.circles_json else []
    if not circles_data or all(item.get("confidence") is not None for item in circles_data):
        return CatastaRead.from_orm_row(c)

    # Associa per centro, uno a uno; scrive solo i punteggi e mantiene x/y/r originali.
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


# ==================================================================
# Orchestrator: /process (background) + /events (SSE)
# ==================================================================

def _run_pipeline(catasta_id: str) -> None:
    """
    Pipeline eseguita in un thread separato. Apre una sessione DB
    dedicata e aggiorna il record a ogni fase.
    """
    def _save(session: Session, c: Catasta, **changes) -> None:
        for k, v in changes.items():
            setattr(c, k, v)
        session.add(c)
        session.commit()

    last_percent = 0
    last_phase = None

    def _set_progress(percent: float, phase: ProgressPhase, message: str) -> None:
        nonlocal last_percent, last_phase
        bounded = max(last_percent, min(100, int(percent // 5) * 5))
        if bounded == last_percent and phase == last_phase:
            return
        last_percent = bounded
        last_phase = phase
        _save(
            session,
            c,
            progress_phase=phase,
            progress_percent=bounded,
            progress_message=message,
        )

    with Session(engine()) as session:
        c = session.get(Catasta, catasta_id)
        if not c:
            log.error("Pipeline: catasta %s not found", catasta_id)
            return

        try:
            _save(
                session, c,
                stato=StatoCatasta.processing,
                progress_phase=ProgressPhase.stitching,
                progress_percent=0,
                progress_message="In attesa di avvio",
                circles_json=None,
                tronchi_count=None,
                error_message=None,
            )
            last_percent = 0
            last_phase = ProgressPhase.stitching

            # --- Stitching ---
            # Il check sull'endpoint /process impedisce di arrivare qui senza
            # un video, ma il background task gira in un thread separato: ci
            # proteggiamo da un record modificato tra il dispatch e l'esecuzione.
            if not c.video_filename:
                raise RuntimeError("Video file mancante per questa catasta")
            video_path = DATA_DIR / "videos" / c.video_filename
            _set_progress(5, ProgressPhase.stitching, "Unione dei fotogrammi")

            def _stitch_progress(fraction: float, *_frame_info) -> None:
                _set_progress(5 + 20 * fraction, ProgressPhase.stitching, "Unione dei fotogrammi")

            stitched = stitch_video(video_path, progress_callback=_stitch_progress)
            h, w = stitched.shape[:2]
            stitched_path = DATA_DIR / "stitched" / f"{c.id}.png"
            cv2.imwrite(str(stitched_path), stitched)

            _save(session, c,
                stitched_filename=stitched_path.name,
                stitched_width=w,
                stitched_height=h,
            )
            _set_progress(25, ProgressPhase.predicting, "Riconoscimento dei tronchi")

            # --- Predict ---
            def _prediction_progress(current: int, total: int) -> None:
                fraction = current / max(1, total)
                _set_progress(25 + 50 * fraction, ProgressPhase.predicting, "Riconoscimento dei tronchi")

            predictions = predict_masks_with_confidence(stitched, progress_callback=_prediction_progress)
            masks = [mask for mask, _ in predictions]
            confidences = [confidence for _, confidence in predictions]

            _set_progress(75, ProgressPhase.predicting, "Riconoscimento dei tronchi")

            # --- Fit circles ---
            def _circle_progress(current: int, total: int) -> None:
                fraction = current / max(1, total)
                _set_progress(75 + 15 * fraction, ProgressPhase.predicting, "Riconoscimento dei tronchi")

            circles = fit_circles(masks, confidences, progress_callback=_circle_progress)
            circles_data = circles_to_json(circles)

            _set_progress(90, ProgressPhase.fitting_circles, "Preparazione dell’immagine")

            # Manteniamo il contorno completo per le metriche backend e una
            # copia semplificata (~150 punti) per l'editor.
            try:
                contour_full_pts = compute_full_contour(circles, image_shape=(h, w))
                contour_pts, contour_indices = simplify_contour_with_indices(contour_full_pts)
            except Exception as exc:  # noqa: BLE001
                log.warning("contour auto failed for %s: %s", catasta_id, exc)
                contour_full_pts = []
                contour_pts = []
                contour_indices = []

            _set_progress(95, ProgressPhase.fitting_circles, "Preparazione del risultato")

            _save(
                session, c,
                circles_json=json.dumps(circles_data),
                tronchi_count=len(circles_data),
                contour_json=json.dumps(contour_pts) if contour_pts else None,
                contour_full_json=json.dumps(contour_full_pts) if contour_full_pts else None,
                contour_handle_indices_json=json.dumps(contour_indices) if contour_indices else None,
                contour_manual=False,
                stato=StatoCatasta.ready_to_review,
                progress_phase=ProgressPhase.done,
                progress_percent=100,
                progress_message="Pronta da controllare",
                processed_at=datetime.now(timezone.utc),
            )

        except Exception as exc:  # noqa: BLE001
            log.exception("Pipeline failed for %s", catasta_id)
            c2 = session.get(Catasta, catasta_id)
            if c2:
                _save(
                    session, c2,
                    stato=StatoCatasta.failed,
                    progress_phase=ProgressPhase.idle,
                    error_message=f"{type(exc).__name__}: {exc}",
                )


@router.post("/{catasta_id}/process", status_code=202)
def start_processing(
    catasta_id: str,
    background: BackgroundTasks,
    session: Session = Depends(get_session),
):
    """Lancia la pipeline in background. Ritorna subito 202."""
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

    background.add_task(_run_pipeline, catasta_id)
    return {"status": "accepted", "id": catasta_id}


@router.get("/{catasta_id}/events")
async def events_stream(catasta_id: str):
    """
    SSE stream dello stato di elaborazione. Il client riceve un
    evento ogni ~500ms finché la catasta è in `processing`. Poi
    emette un evento finale e chiude.
    """
    async def event_generator():
        last_snapshot = None
        # Session aperta una volta sola; expire_on_commit=False non serve qui
        # perche' facciamo session.refresh() esplicito ad ogni giro per leggere
        # lo stato aggiornato dal background task.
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
                # Condizioni di uscita
                if c.stato in (
                    StatoCatasta.ready_to_review,
                    StatoCatasta.confirmed,
                    StatoCatasta.failed,
                ):
                    return
                await asyncio.sleep(0.5)

    return StreamingResponse(event_generator(), media_type="text/event-stream")


# ==================================================================
# Confirm (stato finale + calcolo volume)
# ==================================================================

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
    # Per i calcoli usa sempre il contorno completo: l'editor invia anche
    # la versione ad alta risoluzione aggiornata dalle sue maniglie.
    if c.contour_full_json:
        contour_data = json.loads(c.contour_full_json)
    else:
        # Compatibilità con record creati prima della separazione dei contorni.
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

    # Diametro medio (cm) dai cerchi arricchiti: Circle.real_area è in m².
    # area = π·r²  ⇒  r [m] = √(area/π)  ⇒  diametro [cm] = r·200.
    import math
    diameters_cm = [
        2 * math.sqrt(circle.real_area / math.pi) * 100
        for circle in result.circles
        if circle.real_area > 0
    ]

    # Correzione "carri" (sostegni non visibili): aggiunge nCarri tronchi
    # al conteggio totale e nCarri · volume_unitario_medio al volume totale.
    # Senza carri la correzione vale 0 (nessun impatto sui vecchi record).
    n_visibili = len(result.circles)
    n_carri = int(c.n_carri or 0)
    vol_medio = (result.wood_volume / n_visibili) if n_visibili > 0 else 0.0
    c.tronchi_count = n_visibili + n_carri
    c.volume_m3_senza_carri = result.wood_volume
    c.volume_m3 = result.wood_volume + n_carri * vol_medio
    # Il contorno dà l'ingombro senza carri. Per stimare i metri steri
    # aggiunti dai carri usiamo lo stesso rapporto pieni/vuoti dei tronchi.
    c.volume_steri = result.volume_steri
    c.volume_steri_con_carri = (
        result.volume_steri * c.volume_m3 / result.wood_volume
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
