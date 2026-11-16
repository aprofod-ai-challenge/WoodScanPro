from pydantic import BaseModel

from volume_estimator import Circle, CircleBase, DistanceMeasurement, Point


class PredictResponse(BaseModel):
    masks: list[str]


class FitCirclesRequest(BaseModel):
    masks: list[str]


class FitCirclesResponse(BaseModel):
    circles: list[CircleBase]


class EstimateRequest(BaseModel):
    circles: list[CircleBase]
    image_shape: tuple[int, int]
    measurement: DistanceMeasurement
    length: float


class EstimateResponse(BaseModel):
    circles: list[Circle]
    contour: list[Point]
    wood_volume: float
    wood_volume_ratio: float
