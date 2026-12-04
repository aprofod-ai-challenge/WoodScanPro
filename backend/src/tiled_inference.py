import os

os.environ["YOLO_AUTOINSTALL"] = "False"
from sahi import AutoDetectionModel
from sahi.predict import get_sliced_prediction


class TiledInference:
    def __init__(self, res=640):
        self.res = res
        self.detection_model = AutoDetectionModel.from_pretrained(
            model_type="ultralytics",
            model_path="model.onnx",
            confidence_threshold=0.55,
        )
        self.detection_model.model.overrides["iou"] = 0.15

    def predict(self, image):
        result_sliced = get_sliced_prediction(
            image,
            self.detection_model,
            slice_height=self.res,
            slice_width=self.res,
            overlap_height_ratio=0.30,
            overlap_width_ratio=0.30,
            batch_size=4,
            perform_standard_pred=False,
        )

        # Mask + score YOLO della stessa prediction: due liste parallele.
        masks, scores = [], []
        for pred in result_sliced.object_prediction_list:
            if pred.mask is None:
                continue
            masks.append(pred.mask.bool_mask)
            scores.append(float(pred.score.value))

        return masks, scores
