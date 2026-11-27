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
        return [mask for mask, _ in self.predict_with_confidence(image)]

    def predict_with_confidence(self, image, progress_callback=None):
        result_sliced = get_sliced_prediction(
            image,
            self.detection_model,
            slice_height=self.res,
            slice_width=self.res,
            overlap_height_ratio=0.30,
            overlap_width_ratio=0.30,
            batch_size=4,
            perform_standard_pred=False,
            progress_callback=progress_callback,
        )

        predictions = [
            (pred.mask.bool_mask, float(pred.score.value))
            for pred in result_sliced.object_prediction_list
            if pred.mask is not None
        ]

        return predictions
