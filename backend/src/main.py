import base64
import threading
from typing import Annotated

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from numpy.typing import NDArray

import cloudflare
from cataste_api import router as cataste_router
from schemas import (
    EstimateRequest,
    FitCirclesRequest,
    FitCirclesResponse,
    FitContourRequest,
    FitContourResponse,
    ListaScansioniResponse,
    PredictResponse,
    StichRequest,
)
from stitcher import Stitcher
from tiled_inference import TiledInference
from volume_estimator import VolumeEstimate, VolumeEstimator

app = FastAPI()

# CORS: permette al frontend (8080) di chiamare il backend (8000)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# Importa tutti gli endpoint /cataste/ definiti in cataste_api.py
app.include_router(cataste_router)

model = TiledInference()
predict_lock = threading.Lock()


@app.post(path="/stitch_catasta")
def stitch_catasta(body: StichRequest):
    try:
        video, calibrazione, orientation = cloudflare.scarica_scansione(body.id_catasta)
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
        masks, scores = model.predict(image)

    encoded_masks = []
    for mask in masks:
        mask_uint8 = mask.astype(np.uint8) * 255
        success, png_buffer = cv2.imencode(".png", mask_uint8)
        if not success:
            raise HTTPException(500, "Could not encode prediction mask")
        encoded_masks.append(base64.b64encode(png_buffer).decode("utf-8"))

    return PredictResponse(masks=encoded_masks, scores=scores)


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

    result = estimator.fit_circles(masks, body.scores)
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


# Scansioni grezze: tar caricati dall'app mobile (video + sidecar) in attesa
# di essere elaborati. Diverse dalle `cataste` (già elaborate, su D1 con cerchi).
@app.get("/scansioni")
def lista_scansioni() -> ListaScansioniResponse:
    return ListaScansioniResponse(scansioni=cloudflare.lista_scansioni())


@app.get("/scansioni/{scansione_id}/preview")
def anteprima_scansione(scansione_id: str):
    try:
        preview_path = cloudflare.percorso_anteprima_scansione(scansione_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    try:
        if not preview_path.is_file():
            video, _, _ = cloudflare.scarica_scansione(scansione_id)
            if video is None or not video.is_file():
                raise HTTPException(404, "Video della scansione non trovato")

            capture = cv2.VideoCapture(str(video))
            if not capture.isOpened():
                capture.release()
                raise HTTPException(422, "Impossibile leggere il video della scansione")
            try:
                frame_count = int(capture.get(cv2.CAP_PROP_FRAME_COUNT))
                if frame_count > 1:
                    capture.set(cv2.CAP_PROP_POS_FRAMES, frame_count // 2)
                success, frame = capture.read()
                if not success and frame_count > 1:
                    capture.set(cv2.CAP_PROP_POS_FRAMES, 0)
                    success, frame = capture.read()
            finally:
                capture.release()

            if not success or frame is None:
                raise HTTPException(422, "Nessun frame leggibile nel video")

            height, width = frame.shape[:2]
            scale = min(640 / max(height, width), 1)
            if scale < 1:
                frame = cv2.resize(
                    frame,
                    (max(1, round(width * scale)), max(1, round(height * scale))),
                    interpolation=cv2.INTER_AREA,
                )
            encoded_ok, encoded = cv2.imencode(
                ".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 82]
            )
            if not encoded_ok:
                raise HTTPException(500, "Impossibile creare l’anteprima")

            preview_path.parent.mkdir(parents=True, exist_ok=True)
            temp_path = preview_path.with_name(
                f".{preview_path.name}.{threading.get_ident()}.tmp"
            )
            temp_path.write_bytes(encoded.tobytes())
            temp_path.replace(preview_path)

        return FileResponse(preview_path, media_type="image/jpeg")
    except HTTPException:
        raise
    except Exception as exc:
        print(f"Anteprima scansione {scansione_id} fallita: {exc}")
        raise HTTPException(500, "Impossibile creare l’anteprima della scansione") from exc


@app.delete("/scansioni/{scansione_id}", status_code=204)
def rimuovi_scansione(scansione_id: str) -> Response:
    cloudflare.rimuovi_scansione(scansione_id)
    return Response(status_code=204)
