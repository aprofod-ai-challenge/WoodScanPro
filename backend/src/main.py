import base64
import threading
from typing import Annotated

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import Response
from numpy.typing import NDArray

from cloudflare_client import CloudflareClient
from schemas import (
    EstimateRequest,
    FitCirclesRequest,
    FitCirclesResponse,
    FitContourRequest,
    FitContourResponse,
    ListaCatasteResponse,
    PredictResponse,
    StichRequest,
)
from stitcher import Stitcher
from tiled_inference import TiledInference
from volume_estimator import VolumeEstimate, VolumeEstimator

app = FastAPI()
model = TiledInference()
predict_lock = threading.Lock()
cloudflare = CloudflareClient("config.yaml")


@app.post(path="/stitch_catasta")
def stitch_catasta(body: StichRequest):
    try:
        video, calibrazione, orientation = cloudflare.scarica_catasta(body.id_catasta)
    except Exception as exc:
        print(exc)
        raise HTTPException(
            status_code=500,
            detail="Failed to download catasta.",
        ) from exc

    try:
        stitcher = Stitcher(
            video_path=video,
            calibration_path=calibrazione,
            orientation_path=orientation,
        )
        image = stitcher.run()
    except Exception as exc:
        print(exc)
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


@app.post("/predict")
def predict(file: Annotated[UploadFile, File()]) -> PredictResponse:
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


@app.get("/cataste")
def lista_cataste() -> ListaCatasteResponse:
    return ListaCatasteResponse(cataste=cloudflare.lista_cataste())


@app.delete("/cataste/{catasta_id}", status_code=204)
def rimuovi_catasta(catasta_id: str) -> None:
    cloudflare.rimuovi_catasta(catasta_id)
