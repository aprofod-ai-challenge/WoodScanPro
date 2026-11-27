"""
Pipeline di processing in background per una catasta.

Chiamata da `start_processing` (router.py) via `BackgroundTasks.add_task`:
gira su un thread dedicato, apre una sessione DB propria e aggiorna il
record a ogni fase. Lo stream SSE `/events` legge quelle righe e le
inoltra al browser.

Esposta come `run_pipeline(catasta_id)` — nome pubblico, senza
l'underscore, per evitare l'ambiguita' "private-but-imported".
"""
from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from pathlib import Path

import cv2
from sqlmodel import Session

from db import Catasta, ProgressPhase, StatoCatasta, engine
from services import infer_image, stitch_video

log = logging.getLogger(__name__)

DATA_DIR = Path("data")


def run_pipeline(catasta_id: str) -> None:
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

            # --- Inferenza (predict + fit-circles + contour) ---
            def _prediction_progress(current: int, total: int) -> None:
                fraction = current / max(1, total)
                _set_progress(25 + 50 * fraction, ProgressPhase.predicting, "Riconoscimento dei tronchi")

            def _circle_progress(current: int, total: int) -> None:
                fraction = current / max(1, total)
                _set_progress(75 + 15 * fraction, ProgressPhase.predicting, "Riconoscimento dei tronchi")

            result = infer_image(
                stitched,
                predict_progress=_prediction_progress,
                circle_progress=_circle_progress,
            )

            _set_progress(90, ProgressPhase.fitting_circles, "Preparazione dell’immagine")
            _set_progress(95, ProgressPhase.fitting_circles, "Preparazione del risultato")

            _save(
                session, c,
                circles_json=json.dumps(result["circles_data"]),
                tronchi_count=len(result["circles_data"]),
                contour_json=json.dumps(result["contour_pts"]) if result["contour_pts"] else None,
                contour_full_json=json.dumps(result["contour_full"]) if result["contour_full"] else None,
                contour_handle_indices_json=(
                    json.dumps(result["contour_indices"]) if result["contour_indices"] else None
                ),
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
