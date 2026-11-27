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

def stitch_video(video_path: Path, progress_callback=None) -> NDArray[np.uint8]:
    """Prende il percorso del video, restituisce l'immagine stitched (BGR)."""
    stitcher = Stitcher(video_path)
    return stitcher.run(progress_callback=progress_callback)


def predict_masks(image: NDArray[np.uint8]) -> list[NDArray[np.uint8]]:
    """Immagine stitched BGR -> lista di maschere binarie (uint8 0/1)."""
    with _predict_lock:
        return get_model().predict(image)


def predict_masks_with_confidence(image: NDArray[np.uint8], progress_callback=None):
    """Immagine stitched -> maschere e score SAHI associati."""
    with _predict_lock:
        return get_model().predict_with_confidence(image, progress_callback=progress_callback)


def fit_circles(masks: list[NDArray[np.uint8]], confidences=None, progress_callback=None) -> list[CircleBase]:
    """Maschere binarie -> lista di cerchi (CircleBase: center + radius)."""
    estimator = VolumeEstimator()
    return estimator.fit_circles(masks, confidences, progress_callback=progress_callback)


def compute_contour(
    circles: list[CircleBase], image_shape: tuple[int, int]
) -> list[tuple[int, int]]:
    """
    Calcola il contorno completo dai cerchi e ne restituisce la versione
    ridotta per l'editor (circa 150 punti).
    """
    return simplify_contour(compute_full_contour(circles, image_shape))


def compute_full_contour(
    circles: list[CircleBase], image_shape: tuple[int, int]
) -> list[tuple[int, int]]:
    """Contorno completo generato dai cerchi, senza semplificazione."""
    if not circles:
        return []

    estimator = VolumeEstimator()
    try:
        points = estimator.fit_contour(circles, image_shape)
    except ValueError:
        return []
    return [(int(point.x), int(point.y)) for point in points]


def simplify_contour(
    points: list[tuple[int, int]], target_points: int = 150
) -> list[tuple[int, int]]:
    return simplify_contour_with_indices(points, target_points)[0]


def simplify_contour_with_indices(
    points: list[tuple[int, int]], target_points: int = 150
) -> tuple[list[tuple[int, int]], list[int]]:
    """Semplifica il contorno solo per rendere gestibile l'editing frontend."""
    if len(points) <= target_points:
        return points, list(range(len(points)))

    raw = np.array(points, dtype=np.int32).reshape(-1, 1, 2)
    low, high = 0.0, 2.0
    candidate = cv2.approxPolyDP(raw, epsilon=high, closed=True)
    while len(candidate) > target_points:
        low = high
        high *= 2
        candidate = cv2.approxPolyDP(raw, epsilon=high, closed=True)

    best = candidate
    for _ in range(16):
        epsilon = (low + high) / 2
        current = cv2.approxPolyDP(raw, epsilon=epsilon, closed=True)
        if abs(len(current) - target_points) < abs(len(best) - target_points):
            best = current
        if len(current) > target_points:
            low = epsilon
        else:
            high = epsilon

    simplified = [(int(x), int(y)) for x, y in best.reshape(-1, 2)]
    indices = []
    cursor = 0
    for point in simplified:
        found = next(
            (i for i in range(cursor, len(points)) if points[i] == point),
            None,
        )
        if found is None:
            found = next(i for i, raw_point in enumerate(points) if raw_point == point)
        indices.append(found)
        cursor = found + 1
    return simplified, indices


def map_contour_handles_to_indices(
    full: list[tuple[int, int]], handles: list[tuple[int, int]]
) -> list[int]:
    """Mappa handle preesistenti sul vertice più vicino del contorno completo."""
    if not full or not handles:
        return []
    full_array = np.asarray(full, dtype=np.int32)
    indices = []
    used = set()
    for x, y in handles:
        distances = np.sum((full_array - np.array([x, y], dtype=np.int32)) ** 2, axis=1)
        if used:
            distances[list(used)] = np.iinfo(np.int64).max
        idx = int(np.argmin(distances))
        indices.append(idx)
        used.add(idx)
    return indices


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
    return [{"x": c.cx, "y": c.cy, "r": c.radius, "confidence": c.confidence} for c in circles]


def circles_from_json(data: list[dict]) -> list[CircleBase]:
    """Inverso: dict -> CircleBase (usato al confirm per /estimate)."""
    return [CircleBase(cx=d["x"], cy=d["y"], radius=d["r"], confidence=d.get("confidence")) for d in data]


# ------------------------------------------------------------------
# Inferenza completa su una singola immagine
# ------------------------------------------------------------------

class InferenceResult(dict):
    """Chiavi: circles_data, contour_full, contour_pts, contour_indices."""


def infer_image(
    image: NDArray[np.uint8],
    *,
    predict_progress=None,
    circle_progress=None,
) -> InferenceResult:
    """
    Pipeline completa di inferenza su una singola immagine gia' pronta
    (stitched da video oppure foto diretta):
      predict SAHI -> fit_circles -> compute_full_contour -> simplify.

    Ritorna dict con:
      - circles_data: list[dict] serializzabile in circles_json
      - contour_full: list[(x, y)] vertici completi del bordo (puo' essere vuoto)
      - contour_pts: list[(x, y)] ~150 maniglie per l'editor
      - contour_indices: list[int] indici delle maniglie nel contour_full

    I callback di progresso sono opzionali:
      - predict_progress(current, total) durante le tile SAHI
      - circle_progress(current, total) durante il fit dei cerchi

    Se il calcolo del contorno fallisce (succede raramente con pochi
    cerchi degenere), ritorniamo i cerchi comunque e tre liste vuote
    per il bordo: lo stato della catasta resta utilizzabile dall'editor.
    """
    h, w = image.shape[:2]
    predictions = predict_masks_with_confidence(image, progress_callback=predict_progress)
    masks = [mask for mask, _ in predictions]
    confidences = [score for _, score in predictions]
    circles = fit_circles(masks, confidences, progress_callback=circle_progress)
    circles_data = circles_to_json(circles)

    try:
        contour_full = compute_full_contour(circles, image_shape=(h, w))
        contour_pts, contour_indices = simplify_contour_with_indices(contour_full)
    except Exception:
        contour_full = []
        contour_pts = []
        contour_indices = []

    return InferenceResult(
        circles_data=circles_data,
        contour_full=contour_full,
        contour_pts=contour_pts,
        contour_indices=contour_indices,
    )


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
