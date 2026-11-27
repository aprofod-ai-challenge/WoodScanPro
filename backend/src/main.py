import base64
import shutil
import tempfile
from pathlib import Path
from typing import Annotated

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import RedirectResponse, Response
from numpy.typing import NDArray

import cataste
import services
from db import init_db
from schemas import (
    EstimateRequest,
    FitCirclesRequest,
    FitCirclesResponse,
    FitContourRequest,
    FitContourResponse,
    PredictResponse,
)
from stitcher import Stitcher
from volume_estimator import VolumeEstimate, VolumeEstimator

app = FastAPI()

# CORS — il browser deve poter chiamare questi endpoint dalla webapp
# anche quando viene aperta da file:// o da un localhost diverso.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# Setup DB + cartelle data/ alla partenza.
init_db()

# Router per la gestione cataste (CRUD + orchestrator + SSE).
app.include_router(cataste.router)

# Il modello YOLO vive nel service layer: istanza unica, lazy e con lock
# condiviso con l'orchestrator (cataste.py). Qui /predict ci passa.


@app.get("/", include_in_schema=False)
def api_home():
    """La radice dell'API porta alla documentazione interattiva."""
    return RedirectResponse(url="/docs")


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
def predict(file: Annotated[UploadFile, File()]) -> PredictResponse:
    image = cv2.imdecode(
        np.frombuffer(file.file.read(), np.uint8),
        cv2.IMREAD_COLOR,
    )

    if image is None:
        raise HTTPException(400, "Invalid image")

    masks = services.predict_masks(image)

    encoded_masks = []
    for mask in masks:
        mask_uint8 = mask.astype(np.uint8) * 255
        success, png_buffer = cv2.imencode(".png", mask_uint8)
        if not success:
            raise HTTPException(500, "Could not encode prediction mask")
        encoded_masks.append(base64.b64encode(png_buffer).decode("utf-8"))

    return PredictResponse(masks=encoded_masks)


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


@app.post("/fit-contour")
def fit_contour(request: FitContourRequest) -> FitContourResponse:
    estimator = VolumeEstimator()
    try:
        contour = estimator.fit_contour(request.circles, request.image_shape)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))
    return FitContourResponse(contour=contour)


@app.post("/estimate")
def estimate(body: EstimateRequest) -> VolumeEstimate:
    estimator = VolumeEstimator()

    try:
        result = estimator.estimate(
            circles=body.circles,
            contour=body.contour,
            measurement=body.measurement,
            length=body.length,
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail=str(exc),
        ) from exc

    return result
