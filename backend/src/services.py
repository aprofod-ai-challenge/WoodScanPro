"""
Service layer condiviso tra gli endpoint primitivi (/stitch, /predict,
/fit-circles, /estimate) e l'orchestrator delle cataste.

L'orchestrator chiama QUESTE funzioni direttamente — senza passare
dal round-trip HTTP + base64 — così lo pipeline è veloce e gli
endpoint esistenti restano intatti.
"""
from __future__ import annotations

import threading
from pathlib import Path

import cv2
import numpy as np
from numpy.typing import NDArray

from stitcher import Stitcher
from tiled_inference import TiledInference
from volume_estimator import (
    CircleBase,
    DistanceMeasurement,
    VolumeEstimate,
    VolumeEstimator,
)


# Singleton del modello — caricato lazy al primo uso per non rallentare
# l'avvio del server. Il lock serializza le predict concorrenti (il
# modello non è thread-safe).
_model: TiledInference | None = None
_predict_lock = threading.Lock()


def get_model() -> TiledInference:
    global _model
    if _model is None:
        _model = TiledInference()
    return _model


# ------------------------------------------------------------------
# Operazioni primitive
# ------------------------------------------------------------------

def stitch_video(video_path: Path) -> NDArray[np.uint8]:
    """Prende il percorso del video, restituisce l'immagine stitched (BGR)."""
    stitcher = Stitcher(video_path)
    return stitcher.run()


def predict_masks(image: NDArray[np.uint8]) -> list[NDArray[np.uint8]]:
    """Immagine stitched BGR -> lista di maschere binarie (uint8 0/1)."""
    with _predict_lock:
        return get_model().predict(image)


def fit_circles(masks: list[NDArray[np.uint8]]) -> list[CircleBase]:
    """Maschere binarie -> lista di cerchi (CircleBase: center + radius)."""
    estimator = VolumeEstimator()
    return estimator.fit_circles(masks)


def compute_contour(
    circles: list[CircleBase], image_shape: tuple[int, int]
) -> list[tuple[int, int]]:
    """
    Calcola il bordo esterno della catasta dai cerchi usando il metodo
    pubblico `VolumeEstimator.fit_contour` e applica una semplificazione
    molto leggera (Douglas-Peucker, epsilon piccolo) per avere ~300 punti
    ben distribuiti — bordo visivamente identico, editabile con un handle
    per punto nel frontend.

    Ritorna [(x, y), ...].
    """
    if not circles:
        return []

    estimator = VolumeEstimator()
    try:
        points = estimator.fit_contour(circles, image_shape)
    except ValueError:
        return []
    if not points:
        return []

    raw = np.array([[p.x, p.y] for p in points], dtype=np.int32).reshape(-1, 1, 2)
    # Semplificazione fissa a 2px: il bordo risulta visivamente identico
    # ma passa da ~10k a qualche centinaio di punti (facile da editare).
    simplified = cv2.approxPolyDP(raw, epsilon=2.0, closed=True).reshape(-1, 2)
    return [(int(x), int(y)) for x, y in simplified]


def estimate_volume(
    circles: list[CircleBase],
    image_shape: tuple[int, int],
    measurement: DistanceMeasurement,
    length: float,
    contour: "list | None" = None,
) -> VolumeEstimate:
    """
    Dati i cerchi finali (confermati dall'operatore) + un riferimento
    metrico + la lunghezza media dei tronchi + il bordo esterno, calcola
    il volume. Se `contour` non viene passato, lo calcoliamo dai cerchi.

    `contour` è una lista di `Point` oppure di tuple `(x, y)`.
    """
    from volume_estimator import Point
    estimator = VolumeEstimator()

    if contour is None:
        contour_pts = estimator.fit_contour(circles, image_shape)
    else:
        contour_pts = [
            p if isinstance(p, Point) else Point(x=int(p[0]), y=int(p[1]))
            for p in contour
        ]

    return estimator.estimate(
        circles=circles,
        contour=contour_pts,
        measurement=measurement,
        length=length,
    )


# ------------------------------------------------------------------
# Helper per l'orchestrator (serializza cerchi come dict JSON-safe)
# ------------------------------------------------------------------

def circles_to_json(circles: list[CircleBase]) -> list[dict]:
    """
    Converte CircleBase in dict compatti pronti per circles_json.
    Nomi corti (x/y/r) per leggerezza di payload — tanto il frontend
    non legge direttamente questo JSON ma lo riceve pre-formattato.
    """
    return [{"x": c.cx, "y": c.cy, "r": c.radius} for c in circles]


def circles_from_json(data: list[dict]) -> list[CircleBase]:
    """Inverso: dict -> CircleBase (usato al confirm per /estimate)."""
    return [CircleBase(cx=d["x"], cy=d["y"], radius=d["r"]) for d in data]


# ------------------------------------------------------------------
# Thumbnail (primo frame del video)
# ------------------------------------------------------------------

def extract_first_frame(video_path: Path) -> NDArray[np.uint8] | None:
    """
    Estrae il primo frame del video come JPEG preview per la home.
    Ritorna None se il video non si apre.
    """
    cap = cv2.VideoCapture(str(video_path))
    try:
        ok, frame = cap.read()
        return frame if ok else None
    finally:
        cap.release()
