from pathlib import Path

from pydantic import BaseModel

from cloudflare_client import CatastaD1
from volume_estimator import CircleBase, DistanceMeasurement, Point


class StichRequest(BaseModel):
    id_catasta: str


class PredictResponse(BaseModel):
    masks: list[str]


class FitCirclesRequest(BaseModel):
    masks: list[str]


class FitCirclesResponse(BaseModel):
    circles: list[CircleBase]


class FitContourRequest(BaseModel):
    circles: list[CircleBase]
    image_shape: tuple[int, int]


class FitContourResponse(BaseModel):
    contour: list[Point]


class EstimateRequest(BaseModel):
    circles: list[CircleBase]
    contour: list[Point]
    measurement: DistanceMeasurement
    length: float


class ListaCatasteResponse(BaseModel):
    cataste: list[CatastaD1]


class ScaricaCatastaResponse(BaseModel):
    video: Path | None
    calibrazione: Path | None
    orientation: Path | None
