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
from typing import Optional

import cv2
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
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel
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
    compute_contour,
    estimate_volume,
    extract_first_frame,
    fit_circles,
    predict_masks,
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
    note: Optional[str]
    lunghezza_tronchi: float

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
            note=c.note,
            lunghezza_tronchi=c.lunghezza_tronchi,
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
            diametro_medio_cm=c.diametro_medio_cm,
            pieni_vuoti_ratio=c.pieni_vuoti_ratio,
            progress_phase=c.progress_phase,
            progress_percent=c.progress_percent,
            progress_message=c.progress_message,
            error_message=c.error_message,
        )


class CatastaPatch(BaseModel):
    """Campi aggiornabili dall'editor web."""
    codice: Optional[str] = None
    zona: Optional[str] = None
    specie: Optional[str] = None
    categoria: Optional[Categoria] = None
    note: Optional[str] = None
    lunghezza_tronchi: Optional[float] = None
    # circles: [{"x": .., "y": .., "r": ..}]
    circles: Optional[list[dict]] = None
    # reference: {"start_x", "start_y", "end_x", "end_y", "actual_length"}
    reference_measurement: Optional[dict] = None
    # contour: [[x, y], ...] in pixel immagine stitched. Se passato da
    # qui (anche come []) viene marcato come manuale e non ricalcolato.
    contour: Optional[list[list[int]]] = None


class ConfirmRequest(BaseModel):
    # Se non passato, usa reference_measurement salvato nel DB.
    measurement: Optional[DistanceMeasurement] = None
    lunghezza_tronchi: Optional[float] = None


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


@router.get("/{catasta_id}", response_model=CatastaRead)
def get_catasta(catasta_id: str, session: Session = Depends(get_session)):
    c = session.get(Catasta, catasta_id)
    if not c:
        raise HTTPException(404, "Catasta not found")
    return CatastaRead.from_orm_row(c)


@router.post("", response_model=CatastaRead, status_code=201)
async def upload_video(
    video: UploadFile = File(...),
    codice: str = Form(...),
    zona: Optional[str] = Form(None),
    session: Session = Depends(get_session),
):
    """
    Upload del video dal mobile. Salva il file, estrae il primo frame
    come thumbnail, crea il record con stato `uploaded`.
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

    session.add(catasta)
    session.commit()
    session.refresh(catasta)
    return CatastaRead.from_orm_row(catasta)


@router.patch("/{catasta_id}", response_model=CatastaRead)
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
    if circles_changed:
        v = data.pop("circles")
        c.circles_json = json.dumps(v) if v else None
        c.tronchi_count = len(v) if v else 0
    if "reference_measurement" in data:
        v = data.pop("reference_measurement")
        c.reference_measurement_json = json.dumps(v) if v else None
    contour_in_payload = "contour" in data
    if contour_in_payload:
        v = data.pop("contour")
        c.contour_json = json.dumps(v) if v else None
        c.contour_manual = True

    for k, v in data.items():
        setattr(c, k, v)

    # Contour auto-recompute: ogni volta che i cerchi cambiano (e non è
    # stato fornito un contour manuale nel payload), lo ricalcoliamo dai
    # nuovi cerchi. Eventuali modifiche manuali al bordo vengono perse.
    if circles_changed and not contour_in_payload:
        if c.circles_json and c.stitched_width and c.stitched_height:
            try:
                circles_list = circles_from_json(json.loads(c.circles_json))
                pts = compute_contour(
                    circles_list, image_shape=(c.stitched_height, c.stitched_width)
                )
                c.contour_json = json.dumps(pts) if pts else None
            except Exception as exc:  # noqa: BLE001
                log.warning("auto contour recompute failed: %s", exc)

    session.add(c)
    session.commit()
    session.refresh(c)
    return CatastaRead.from_orm_row(c)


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
    return FileResponse(DATA_DIR / "stitched" / c.stitched_filename)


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
                progress_percent=5,
                progress_message="Stitching dei fotogrammi in corso",
                error_message=None,
            )

            # --- Stitching ---
            video_path = DATA_DIR / "videos" / c.video_filename
            stitched = stitch_video(video_path)
            h, w = stitched.shape[:2]
            stitched_path = DATA_DIR / "stitched" / f"{c.id}.png"
            cv2.imwrite(str(stitched_path), stitched)

            _save(
                session, c,
                stitched_filename=stitched_path.name,
                stitched_width=w,
                stitched_height=h,
                progress_phase=ProgressPhase.predicting,
                progress_percent=55,
                progress_message="Riconoscimento dei tronchi",
            )

            # --- Predict ---
            masks = predict_masks(stitched)

            _save(
                session, c,
                progress_phase=ProgressPhase.fitting_circles,
                progress_percent=85,
                progress_message="Calcolo cerchi sui tronchi",
            )

            # --- Fit circles ---
            circles = fit_circles(masks)
            circles_data = circles_to_json(circles)

            # Contour automatico: lo semplifichiamo per dare all'operatore
            # un bordo editabile con ~25-40 vertici.
            try:
                contour_pts = compute_contour(circles, image_shape=(h, w))
            except Exception as exc:  # noqa: BLE001
                log.warning("contour auto failed for %s: %s", catasta_id, exc)
                contour_pts = []

            _save(
                session, c,
                circles_json=json.dumps(circles_data),
                tronchi_count=len(circles_data),
                contour_json=json.dumps(contour_pts) if contour_pts else None,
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
        while True:
            with Session(engine()) as session:
                c = session.get(Catasta, catasta_id)
                if not c:
                    yield f"event: error\ndata: not_found\n\n"
                    return
                snapshot = (
                    c.stato,
                    c.progress_phase,
                    c.progress_percent,
                    c.progress_message,
                    c.error_message,
                )
                if snapshot != last_snapshot:
                    payload = {
                        "stato": c.stato,
                        "phase": c.progress_phase,
                        "percent": c.progress_percent,
                        "message": c.progress_message,
                        "error": c.error_message,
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
    # Usa il contour salvato (eventualmente modificato dall'operatore),
    # fallback: lascia che estimate_volume lo ricalcoli dai cerchi.
    contour_data = json.loads(c.contour_json) if c.contour_json else None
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

    c.tronchi_count = len(result.circles)
    c.volume_m3 = result.wood_volume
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
