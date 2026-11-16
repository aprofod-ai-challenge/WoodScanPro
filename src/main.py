import base64
import shutil
import tempfile
import threading
from pathlib import Path
from typing import Annotated

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import Response
from numpy.typing import NDArray
from pydantic import BaseModel

from stitcher import Stitcher
from tiled_inference import TiledInference
from volume_estimator import (
    Circle,
    CircleBase,
    DistanceMeasurement,
    Point,
    VolumeEstimator,
)

app = FastAPI()
model = TiledInference()
predict_lock = threading.Lock()


@app.post(path="/stitch")
def upload_video(file: Annotated[UploadFile, File()]):
    if not file.content_type or not file.content_type.startswith("video/"):
        raise HTTPException(status_code=400, detail="File must be a video.")

    if not file.filename:
        raise HTTPException(
            status_code=400,
            detail="Uploaded file must have a filename.",
        )

    file_path = None

    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            suffix=Path(file.filename).suffix,
            delete=False,
        ) as buffer:
            file_path = Path(buffer.name)
            shutil.copyfileobj(file.file, buffer)

        try:
            stitcher = Stitcher(file_path)
            image = stitcher.run()
        except Exception as exc:
            raise HTTPException(
                status_code=500,
                detail="Image stitching failed.",
            ) from exc

        success, encoded = cv2.imencode(".png", image)

        if not success:
            raise HTTPException(
                status_code=500,
                detail="Image encoding failed.",
            )

        return Response(
            content=encoded.tobytes(),
            media_type="image/png",
        )

    finally:
        file.file.close()

        if file_path is not None:
            file_path.unlink(missing_ok=True)


@app.post("/predict")
def predict(file: Annotated[UploadFile, File()]):
    image = cv2.imdecode(
        np.frombuffer(file.file.read(), np.uint8),
        cv2.IMREAD_COLOR,
    )

    if image is None:
        raise HTTPException(400, "Invalid image")

    with predict_lock:
        masks = model.predict(image)

    encoded_masks = []
    for mask in masks:
        mask_uint8 = mask.astype(np.uint8) * 255
        success, png_buffer = cv2.imencode(".png", mask_uint8)
        if not success:
            raise HTTPException(500, "Could not encode prediction mask")
        encoded_masks.append(base64.b64encode(png_buffer).decode("utf-8"))

    return {"masks": encoded_masks}


class FitCirclesRequest(BaseModel):
    masks: list[str]


class FitCirclesResponse(BaseModel):
    circles: list[CircleBase]


@app.post("/fit-circles")
def fit_circles(body: FitCirclesRequest) -> FitCirclesResponse:
    estimator = VolumeEstimator()
    masks: list[NDArray[np.uint8]] = []

    for encoded_mask in body.masks:
        try:
            png_buffer = base64.b64decode(encoded_mask, validate=True)
        except ValueError:
            raise HTTPException(
                status_code=422,
                detail="Invalid base64-encoded mask",
            )

        if not png_buffer:
            raise HTTPException(
                status_code=422,
                detail="Empty mask",
            )

        mask = cv2.imdecode(
            np.frombuffer(png_buffer, dtype=np.uint8),
            cv2.IMREAD_GRAYSCALE,
        )

        if mask is None:
            raise HTTPException(
                status_code=422,
                detail="Invalid PNG mask",
            )

        masks.append(np.asarray(mask, dtype=np.uint8))

    result = estimator.fit_circles(masks)
    return FitCirclesResponse(circles=result)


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


@app.post("/estimate")
def estimate(body: EstimateRequest) -> EstimateResponse:
    estimator = VolumeEstimator()

    height, width = body.image_shape
    if height <= 0 or width <= 0:
        raise HTTPException(
            status_code=422,
            detail="Image shape dimensions must be positive",
        )

    try:
        result = estimator.estimate(
            circles=body.circles,
            image_shape=body.image_shape,
            measurement=body.measurement,
            length=body.length,
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail=str(exc),
        ) from exc

    return EstimateResponse(
        circles=result.circles,
        contour=result.contour,
        wood_volume=result.wood_volume,
        wood_volume_ratio=result.wood_volume_ratio,
    )
