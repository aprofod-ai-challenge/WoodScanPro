"""Wrappers condivisi tra gli endpoint primitivi del collega e la pipeline cataste.

La pipeline chiama queste funzioni direttamente anziche' passare dagli
endpoint HTTP, cosi' evitiamo round-trip e codifica base64 delle maschere.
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


# Singoletto condiviso con /predict: TiledInference non e' thread-safe.
_model: TiledInference | None = None
_predict_lock = threading.Lock()


def get_model() -> TiledInference:
    global _model
    if _model is None:
        _model = TiledInference()
    return _model


def stitch_video(video_path: Path, progress_callback=None) -> NDArray[np.uint8]:
    stitcher = Stitcher(video_path)
    return stitcher.run(progress_callback=progress_callback)


def predict_masks(image: NDArray[np.uint8]) -> list[NDArray[np.uint8]]:
    with _predict_lock:
        return get_model().predict(image)


def predict_masks_with_confidence(image: NDArray[np.uint8], progress_callback=None):
    with _predict_lock:
        return get_model().predict_with_confidence(image, progress_callback=progress_callback)


def fit_circles(masks: list[NDArray[np.uint8]], confidences=None, progress_callback=None) -> list[CircleBase]:
    estimator = VolumeEstimator()
    return estimator.fit_circles(masks, confidences, progress_callback=progress_callback)


def compute_full_contour(
    circles: list[CircleBase], image_shape: tuple[int, int]
) -> list[tuple[int, int]]:
    if not circles:
        return []
    estimator = VolumeEstimator()
    try:
        points = estimator.fit_contour(circles, image_shape)
    except ValueError:
        return []
    return [(int(point.x), int(point.y)) for point in points]


def simplify_contour_with_indices(
    points: list[tuple[int, int]], target_points: int = 150
) -> tuple[list[tuple[int, int]], list[int]]:
    """Douglas-Peucker con bisection sull'epsilon per avvicinarsi a target_points."""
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
    """Per ogni handle, l'indice del vertice piu' vicino nel contorno completo."""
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
    """Calcolo volume finale. Se contour e' None lo deriva dai cerchi."""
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


def circles_to_json(circles: list[CircleBase]) -> list[dict]:
    return [{"x": c.cx, "y": c.cy, "r": c.radius, "confidence": c.confidence} for c in circles]


def circles_from_json(data: list[dict]) -> list[CircleBase]:
    return [CircleBase(cx=d["x"], cy=d["y"], radius=d["r"], confidence=d.get("confidence")) for d in data]


class InferenceResult(dict):
    """Chiavi: circles_data, contour_full, contour_pts, contour_indices."""


def infer_image(
    image: NDArray[np.uint8],
    *,
    predict_progress=None,
    circle_progress=None,
) -> InferenceResult:
    """predict SAHI + fit_circles + contorno (completo e handles) in un colpo solo.

    Se il contorno fallisce ritorna cerchi + liste bordo vuote: la catasta
    resta usabile dall'editor, l'operatore puo' disegnare il bordo a mano.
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


def extract_first_frame(video_path: Path) -> NDArray[np.uint8] | None:
    cap = cv2.VideoCapture(str(video_path))
    try:
        ok, frame = cap.read()
        return frame if ok else None
    finally:
        cap.release()
