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
    Calcola il bordo esterno della catasta dai cerchi (morph close + findContours)
    e ne restituisce una versione semplificata (Douglas-Peucker, epsilon
    proporzionale al diametro mediano).

    Ritorna [(x, y), ...].
    """
    if not circles:
        return []

    mask = np.zeros(image_shape, dtype=np.uint8)
    for c in circles:
        cv2.circle(mask, (round(c.cx), round(c.cy)), round(c.radius), 1, -1)

    median_diameter_px = float(np.median([2.0 * c.radius for c in circles]))
    kernel_px = max(3, round(median_diameter_px * 1.4))
    if kernel_px % 2 == 0:
        kernel_px += 1

    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (kernel_px, kernel_px))
    closed = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel, iterations=1)

    contours = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)[0]
    if not contours:
        return []

    contour = max(contours, key=cv2.contourArea)

    # Semplifica con Douglas-Peucker: ~25-40 vertici su catasta tipica,
    # facili da editare a mano.
    epsilon = median_diameter_px * 0.25
    simplified = cv2.approxPolyDP(contour, epsilon, closed=True)
    pts = simplified.reshape(-1, 2)
    return [(int(x), int(y)) for x, y in pts]


def estimate_volume(
    circles: list[CircleBase],
    image_shape: tuple[int, int],
    measurement: DistanceMeasurement,
    length: float,
) -> VolumeEstimate:
    """
    Dati i cerchi finali (confermati dall'operatore) + un riferimento
    metrico + la lunghezza media dei tronchi, calcola il volume.
    """
    estimator = VolumeEstimator()
    return estimator.estimate(
        circles=circles,
        image_shape=image_shape,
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
