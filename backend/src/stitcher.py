"""
Woodpile video stitcher.

Simplest use (everything is decided automatically):

    from stitcher import Stitcher
    image = Stitcher("Scansioni_13-11/Scansione_02/woodpile_scan.mp4").run()

Sidecar files are looked up next to the video:
  * orientation: "<video>.orientation.json" or "orientation.json" in the video folder;
  * lens calibration: "<video>.calibration.json", "calibration.json" or
    "calibration.json" in the video folder (used if its aspect ratio matches) or in up
    to 3 parent folders (used only if calibrated at exactly the video resolution).

What is found decides the processing:
  * nothing                  -> original algorithm (template tracking + rigid SIFT)
  * calibration only         -> original algorithm on undistorted frames
  * orientation (+/- calib.) -> rotation-compensated frames, translation-only model
"""
import contextlib
import csv
import io
import json
from pathlib import Path

import cv2
import numpy as np

# ---- Resolution settings (frame WIDTH in px; for vertical videos the width is the short side)
# Motion estimation (keyframe selection, registration) runs at this width, capped at the
# video's native width. Lower widths proved more robust.
PROCESSING_WIDTH = {
    "portrait": 600,    # vertical videos
    "landscape": 600,   # horizontal videos
}
# The keyframes are then re-read and stitched at this width.
# None = native video width (full resolution); 0 = same as the processing width.
RENDER_WIDTH = {
    "portrait": 850,    # vertical videos
    "landscape": 1260,   # horizontal videos
}

REFERENCE_WIDTH = 720.0
# Original pipeline, lead-in: at the start of a segment, while every step so far has a
# measured scale that differs from 1 by more than this, the camera is still approaching the
# pile. Those steps keep their scale (similarity transform), the first keyframe is resized
# to the scale of the latest lead-in keyframe (intermediate ones are dropped) and only fills
# what lies beyond that keyframe's frame edge (see stitch_strips).
# Only in the first LEAD_IN_MAX_FRACTION of the video.
LEAD_IN_MAX_SCALE_CHANGE = 0.03
LEAD_IN_MAX_FRACTION = 0.3

# Scale correction (Stitcher.apply_scale_correction): every strip is resized to the same px/cm
# using the scale measured at each keyframe step, which the motion model keeps locked.
SCALE_STEP_WINDOW = 3          # neighbouring steps (each side) for the outlier median
SCALE_STEP_MIN_SIGMA = 0.003   # floor of the robust spread of log step scales
SCALE_SMOOTH_KEYFRAMES = 1.5   # Gaussian sigma (keyframes) on the log magnification
SCALE_MAX_CORRECTION = 1.5     # larger max/min magnification -> measurement distrusted
# Estimators of the magnification along the walk (Stitcher(scale_method=...)).
# Default multi_trend; multi is the alternative (main.py --scale-method multi). The others
# are kept for comparisons (scale_experiments.py): they did worse on the paneveggio scans.
#   multi_trend  multi, then only the slow trend is kept (local linear fit over
#                SCALE_TREND_KEYFRAMES): the walking distance changes smoothly
#   multi        every keyframe pair up to SCALE_PAIR_MAX_GAP apart, robust least squares
#   chain        adjacent keyframe steps only (cleaned + smoothed cumulative product):
#                step errors accumulate along the walk
#   anchor       each keyframe against the oldest keyframe it still overlaps (the scale
#                of an earlier "reference" frame is held as long as possible): noisy
#   multi_iso    multi with the isotropic similarity scale  } biased when the camera is
#   multi_vert   multi with the vertical scale a_y only     } yawed: tests only
SCALE_METHODS = ("none", "chain", "multi", "anchor", "multi_trend", "multi_iso", "multi_vert")
SCALE_PAIR_MAX_GAP = 5
SCALE_PAIR_MIN_INLIERS = 30
SCALE_PAIR_FEATURES = 4000
SCALE_TREND_KEYFRAMES = 6.0

# Settings used with orientation data (rotation-compensated, levelled frames).
SENSOR_LAYOUT_PROFILES = {
    "landscape": {
        "roi_y_range": (0.20, 0.80),
        "roi_x_range": (0.25, 0.75),
        "min_step_width_ratio": 0.090,
    },
    "portrait": {
        # 15 % trimmed at the top and bottom (sky / near ground), 10 % at the sides.
        "roi_y_range": (0.20, 0.80),
        "roi_x_range": (0.15, 0.85),
        "min_step_width_ratio": 0.085,
    },
}


# Original settings: used, unchanged, when no orientation data is available.
# They proved more accurate and much faster on generic videos.
ORIGINAL_LAYOUT_PROFILES = {
    "landscape": {
        "roi_y_range": (0.20, 0.80),
        "roi_x_range": (0.25, 0.75),
        "min_step_width_ratio": 0.090,
    },
    "portrait": {
        "roi_y_range": (0.20, 0.80),
        "roi_x_range": (0.15, 0.85),
        "min_step_width_ratio": 0.085,
    },
}


class Stitcher:
    def __init__(
        self,
        video_path,
        sample_fps=6.0,
        resize_width=None,
        min_step_px=None,
        roi_y_range=None,
        roi_x_range=None,
        lock_scale=True,
        nfeatures=1000,
        orientation_path=None,
        calibration_path=None,
        debug_dir=None,
        direction="auto",
        imu_offset_ms="auto",
        reference_orientation="level",
        render_width=None,
        correct_scale=True,
        scale_method="multi",
    ):
        """
        :param video_path: Path to the input video file.
        :param sample_fps: Rate at which video frames are inspected.
        :param resize_width: Processing width for motion estimation
            (default: min(native_w, PROCESSING_WIDTH[portrait/landscape])).
        :param min_step_px: Minimum forward motion (px) between keyframes.
        :param roi_y_range: Vertical fraction (top, bottom) used for motion estimation.
        :param roi_x_range: Horizontal fraction (left, right) used for motion estimation.
        :param lock_scale: Keep scale = 1 between keyframes (always on for now).
        :param nfeatures: SIFT features at 720 px width (scaled with the image area).
        :param orientation_path: JSON with timestamped camera-to-world quaternions.
            None = look for it next to the video, False = do not use orientation.
        :param calibration_path: OpenCV calibration JSON.
            None = look for it next to the video, False = do not use calibration.
        :param debug_dir: Optional directory for intermediate debug artifacts.
        :param direction: 'auto', 'left-to-right' or 'right-to-left'.
        :param imu_offset_ms: Added to the video timestamp before looking up the orientation.
            "auto" (or None) = estimated from the video by matching image rotation to the
            quaternions (falls back to 0 if unreliable); a number = use it as is.
        :param reference_orientation: 'level' (gravity-levelled virtual camera facing the
            median heading) or 'first' (orientation of the first frame).
        :param render_width: Width at which the keyframes are re-read and stitched once
            the motion is known. Default: RENDER_WIDTH[portrait/landscape], where None =
            native video width; 0 = stitch at the processing width (no re-read).
        :param correct_scale: Resize every strip to the same px/cm using the scale
            measured between keyframes (the distance to the pile changes while walking).
        :param scale_method: how that scale is estimated, one of SCALE_METHODS:
            'multi_trend' (default, smooth trend of the multi-pair estimate) or 'multi'
            (multi-pair estimate per keyframe); see the comment above SCALE_METHODS.
        """
        self.video_path = video_path
        self.debug_dir = Path(debug_dir) if debug_dir else None
        if self.debug_dir:
            for folder in ("frames", "rois", "overlaps", "seams", "canvas"):
                (self.debug_dir / folder).mkdir(parents=True, exist_ok=True)
        self.sample_fps = sample_fps
        self.lock_scale = lock_scale
        if scale_method not in SCALE_METHODS:
            raise ValueError(f"scale_method must be one of {SCALE_METHODS}")
        self.correct_scale = correct_scale and scale_method != "none"
        self.scale_method = scale_method
        self._imu_offset_auto = imu_offset_ms is None or imu_offset_ms == "auto"
        self.imu_offset_ms = 0.0 if self._imu_offset_auto else float(imu_offset_ms)
        self._imu_offset_diag = None
        if reference_orientation not in ("level", "first"):
            raise ValueError("reference_orientation must be 'level' or 'first'.")
        self.reference_orientation = reference_orientation
        self.warnings = []

        cap = cv2.VideoCapture(video_path)
        if not cap.isOpened():
            raise IOError(f"Could not open video: {video_path}")
        try:
            native_w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
            native_h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
            if native_w <= 0 or native_h <= 0:
                raise ValueError(
                    f"Could not read valid dimensions from video (got {native_w}x{native_h})"
                )
            self.video_fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
            frame_count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
            self.video_duration_ms = 1000.0 * frame_count / self.video_fps

            if direction in (1, "1", "ltr", "left-to-right", "right"):
                self.direction = 1
            elif direction in (-1, "-1", "rtl", "right-to-left", "left"):
                self.direction = -1
            elif direction is None or direction == "auto":
                self.direction = self._detect_motion_direction(cap)
            else:
                raise ValueError(
                    f"Unknown direction '{direction}'. Expected 'auto', 'left-to-right', or 'right-to-left'."
                )
        finally:
            cap.release()

        self.is_portrait = native_h > native_w
        self.native_size = (native_w, native_h)
        self.capture_layout = "portrait" if self.is_portrait else "landscape"
        layout_profile = SENSOR_LAYOUT_PROFILES[self.capture_layout]

        self.roi_y_range = layout_profile["roi_y_range"] if roi_y_range is None else roi_y_range
        self.roi_x_range = layout_profile["roi_x_range"] if roi_x_range is None else roi_x_range
        self._validate_roi_range("roi_y_range", self.roi_y_range)
        self._validate_roi_range("roi_x_range", self.roi_x_range)

        # ---- processing resolution -------------------------------------------------
        self.resize_width = (
            int(resize_width) if resize_width is not None
            else min(native_w, PROCESSING_WIDTH[self.capture_layout])
        )
        self.render_width = (
            RENDER_WIDTH[self.capture_layout] if render_width is None else render_width
        )
        resize_scale = self.resize_width / float(native_w)
        self.resize_height = int(round(native_h * resize_scale))
        self.px = self.resize_width / REFERENCE_WIDTH

        # ---- orientation data decides the motion model ------------------------------
        self.orientation_path = self._find_orientation(orientation_path)
        self._orientation_samples, self._orientation_timestamps = self._load_orientation(
            self.orientation_path
        )
        self.use_orientation = bool(self._orientation_samples)
        # No orientation data -> original algorithm (with or without calibration).
        self.use_legacy = not self.use_orientation
        if self.use_legacy:
            # Sensor-less videos: original ROI / step settings (legacy motion estimation).
            layout_profile = ORIGINAL_LAYOUT_PROFILES[self.capture_layout]
            self.roi_y_range = layout_profile["roi_y_range"] if roi_y_range is None else roi_y_range
            self.roi_x_range = layout_profile["roi_x_range"] if roi_x_range is None else roi_x_range

        # ---- intrinsics / distortion ----------------------------------------------
        self.calibration_path = self._find_calibration(calibration_path)
        self._native_camera_matrix, self._dist_coeffs, k_source = self._load_calibration(
            self.calibration_path
        )
        self._processing_camera_matrix = self._native_camera_matrix.copy()
        self._processing_camera_matrix[0, :] *= resize_scale
        self._processing_camera_matrix[1, :] *= resize_scale
        self._processing_camera_matrix[2, :] = (0.0, 0.0, 1.0)
        proc_size = (self.resize_width, self.resize_height)

        # Undistortion maps are built once, in processing resolution (distortion
        # coefficients are resolution independent).
        self._undistort_maps = None
        base_valid = np.full((self.resize_height, self.resize_width), 255, dtype=np.uint8)
        if self._dist_coeffs is not None:
            K = self._processing_camera_matrix
            self._undistort_maps = cv2.initUndistortRectifyMap(
                K, self._dist_coeffs, None, K, proc_size, cv2.CV_32FC1
            )
            base_valid = cv2.remap(
                base_valid, *self._undistort_maps, interpolation=cv2.INTER_NEAREST,
                borderMode=cv2.BORDER_CONSTANT, borderValue=0,
            )
        self._base_valid_mask = np.where(base_valid > 127, 255, 0).astype(np.uint8)

        # ---- orientation / virtual camera -------------------------------------------
        self._reference_camera_to_world = None
        self._virtual_camera_matrix = self._processing_camera_matrix.copy()
        self.virtual_size = proc_size
        footprint = (0.0, 0.0, float(self.resize_width), float(self.resize_height))
        if self.use_orientation:
            if self._imu_offset_auto:
                estimate = self._estimate_imu_offset()
                if estimate is not None:
                    self.imu_offset_ms = estimate
            if self.reference_orientation == "level":
                self._reference_camera_to_world = self._level_reference_rotation()
            footprint = self._setup_virtual_camera()

        # ROI is defined relative to where a typical frame lands in the virtual image.
        fx0, fy0, fx1, fy1 = footprint
        fw, fh = fx1 - fx0, fy1 - fy0
        self._roi_rect = (
            int(round(fx0 + self.roi_x_range[0] * fw)),
            int(round(fy0 + self.roi_y_range[0] * fh)),
            int(round(fx0 + self.roi_x_range[1] * fw)),
            int(round(fy0 + self.roi_y_range[1] * fh)),
        )
        # Column of the virtual camera looking perpendicular to the woodpile
        # (frame centre without orientation data, as in the original code).
        self.strip_center_x = (
            float(self.resize_width // 2) if self.use_legacy
            else float(self._virtual_camera_matrix[0, 2])
        )

        # ---- motion / stitching parameters (all scaled with self.px) ----------------
        self.min_step_px = (
            int(round(layout_profile["min_step_width_ratio"] * self.resize_width))
            if min_step_px is None
            else int(min_step_px)
        )
        self.strip_half_width = int(0.16 * self.resize_width)
        if not self.use_legacy:
            self.feather_px = max(3, int(round(self.resize_width * 0.0075)))
            self.stitch_px = self.px
        else:
            # original values (tuned for processing widths up to 850 px); scaled only
            # above that, e.g. for 1080 px videos now processed at full width
            self.feather_px = max(3, int(self.resize_width * 0.0075))
            self.stitch_px = max(1.0, self.resize_width / 850.0)
        self.ransac_thr = 2.5 * self.px
        self.residual_rotation = False  # tested on 01/05/07: a residual rotation increases seam error
        self.cluster_bw = 3.0 * self.px
        self.max_dy = 0.10 * self.resize_width
        self.mask_erode_px = max(3, int(round(6 * self.px)))
        roi_w = self._roi_rect[2] - self._roi_rect[0]
        self.segment_break_px = 0.55 * roi_w
        self.max_failed_samples = int(round(2.0 * sample_fps))

        # Features are spread over a grid of the ROI (quota per cell): with a global cap
        # the strongest corners all fall on grass/gravel/trees and the smoother log
        # faces get almost no matches. `nfeatures` is the per-frame budget at 720 px,
        # doubled here because the grid keeps fewer per textured cell.
        self.nfeatures = int(round(2 * nfeatures * self.px ** 2))
        self.grid_cols, self.grid_rows = 4, 8
        self.detector = cv2.SIFT_create(nfeatures=0, contrastThreshold=0.03)
        self.matcher = cv2.BFMatcher(cv2.NORM_L2)
        if self.use_legacy:
            self.nfeatures = nfeatures
            self.legacy_detector = cv2.SIFT_create(nfeatures=nfeatures, contrastThreshold=0.04)
            self.legacy_fallback_detector = cv2.SIFT_create(
                nfeatures=max(1500, nfeatures * 2), contrastThreshold=0.03
            )
            self._track_scale = 0.25

        dir_label = "left-to-right" if self.direction > 0 else "right-to-left"
        print(
            f"Video native={native_w}x{native_h}  orientation={self.capture_layout}  "
            f"direction={dir_label}  processing={self.resize_width}x{self.resize_height}  "
            f"virtual={self.virtual_size[0]}x{self.virtual_size[1]}"
        )
        print(
            f"min_step_px={self.min_step_px}, roi={self._roi_rect}, "
            f"strip_half_width={self.strip_half_width}, feather_px={self.feather_px}, "
            f"nfeatures={self.nfeatures}, K from {k_source}"
        )
        mode = (
            "calibration + orientation" if self.calibration_path and self.use_orientation
            else "orientation only" if self.use_orientation
            else "calibration only" if self.calibration_path
            else "video only"
        )
        model = "sensor (translation)" if self.use_orientation else "original (template + rigid SIFT)"
        print(f"Mode: {mode} -> motion model: {model}")
        if self.calibration_path:
            print(f"Lens calibration enabled: {self.calibration_path}")
        if self.use_orientation:
            print(
                f"Orientation stabilization enabled: {self.orientation_path} "
                f"({len(self._orientation_samples)} samples, reference={self.reference_orientation}, "
                f"offset={self.imu_offset_ms:+.0f} ms{', auto' if self._imu_offset_auto else ''})"
            )

    # ------------------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------------------
    def _warn(self, message):
        self.warnings.append(message)
        print(f"WARNING: {message}")

    def _detect_motion_direction(self, cap):
        """
        Sequentially accumulates the global horizontal shift over the first seconds of
        video (no seeking: seeking is backend-dependent and was the cause of wrong
        directions). Content moving left means the camera moves right (+1).
        """
        step = max(1, int(round(self.video_fps / 6.0)))
        max_frame = int(min(12.0 * self.video_fps, 0.5 * cap.get(cv2.CAP_PROP_FRAME_COUNT)))
        cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
        prev, total, idx = None, 0.0, 0
        votes = []
        while idx <= max_frame:
            if not cap.grab():
                break
            if idx % step == 0:
                ok, frame = cap.retrieve()
                if not ok:
                    break
                h, w = frame.shape[:2]
                small = cv2.resize(frame, (180, int(round(h * 180.0 / w))), interpolation=cv2.INTER_AREA)
                sh = small.shape[0]
                gray = cv2.cvtColor(small[int(0.25 * sh): int(0.75 * sh)], cv2.COLOR_BGR2GRAY)
                gray = gray.astype(np.float32)
                if prev is not None:
                    (sx, _), response = cv2.phaseCorrelate(prev, gray)
                    if response > 0.05 and abs(sx) < 60:
                        total += sx
                        votes.append(np.sign(sx))
                prev = gray
                if abs(total) > 90:  # half a frame width of consistent motion
                    break
            idx += 1
        cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
        if abs(total) < 5:
            print("WARNING: walking direction is ambiguous, assuming left-to-right. Use --direction.")
            return 1
        print(f"Direction detection: accumulated shift {total:+.1f}px over {len(votes)} samples")
        return 1 if total < 0 else -1

    def _debug_write(self, folder, name, image):
        if self.debug_dir is not None and image is not None and image.size:
            cv2.imwrite(str(self.debug_dir / folder / name), image)

    def _debug_log(self, name, rows, fieldnames):
        if self.debug_dir is None:
            return
        with (self.debug_dir / name).open("w", newline="", encoding="utf-8") as file:
            writer = csv.DictWriter(file, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(rows)

    @staticmethod
    def _validate_roi_range(name, value):
        if len(value) != 2 or not (0.0 <= value[0] < value[1] <= 1.0):
            raise ValueError(f"{name} must be two fractions satisfying 0 <= start < end <= 1.")

    @staticmethod
    def _explicit_path(supplied_path):
        path = Path(supplied_path)
        if not path.is_file():
            raise FileNotFoundError(f"Metadata file not found: {path}")
        return path

    def _sidecar(self, kind):
        """'<video stem>-<kind>.json', '<video stem>.<kind>.json' or
        '<video file name>.<kind>.json' next to the video."""
        video = Path(self.video_path)
        for name in (f"{video.stem}-{kind}.json", f"{video.stem}.{kind}.json",
                     f"{video.name}.{kind}.json"):
            candidate = video.parent / name
            if candidate.is_file():
                return candidate
        return None

    def _find_orientation(self, supplied_path):
        """Explicit path, or '<video>.orientation.json' next to the video."""
        if supplied_path is False:
            return None
        if supplied_path is not None:
            return self._explicit_path(supplied_path)
        candidate = self._sidecar("orientation")
        if candidate is not None:
            print(f"Found orientation file: {candidate}")
        return candidate

    def _calibration_size(self, path):
        try:
            data = self._load_json(path, "calibration")
            w, h = map(float, data.get("image_size", data.get("resolution")))
            return w, h
        except (ValueError, TypeError, AttributeError):
            return None

    def _find_calibration(self, supplied_path):
        """Explicit path, or '<video>.calibration.json' next to the video (ignored, with a
        message, if its aspect ratio does not match the video)."""
        if supplied_path is False:
            return None
        if supplied_path is not None:
            return self._explicit_path(supplied_path)
        candidate = self._sidecar("calibration")
        if candidate is None:
            return None
        native_w, native_h = self.native_size
        size = self._calibration_size(candidate)
        if size is None:
            print(f"Ignoring calibration file {candidate}: no image_size")
            return None
        cw, ch = size
        if abs(native_w / cw - native_h / ch) > 0.01 * native_w / cw:
            print(
                f"Ignoring calibration file {candidate}: calibrated at "
                f"{int(cw)}x{int(ch)}, video is {native_w}x{native_h}"
            )
            return None
        print(f"Found calibration file: {candidate}")
        return candidate

    @staticmethod
    def _load_json(path, label):
        if path is None:
            return None
        try:
            with Path(path).open("r", encoding="utf-8") as file:
                return json.load(file)
        except (OSError, json.JSONDecodeError) as exc:
            raise ValueError(f"Could not read {label} JSON '{path}': {exc}") from exc

    def _focal_from_capture_meta(self):
        """Focal length in native pixels from the capture app's *_meta.json, if present."""
        native_w, native_h = self.native_size
        for meta_path in sorted(Path(self.video_path).parent.glob("*_meta.json")):
            try:
                meta = self._load_json(meta_path, "capture meta")
                cam = meta["camera"]
                f_mm = float(cam["focal_lengths_mm"][0])
                sensor_long_mm = float(max(cam["sensor_physical_size_mm"]))
                if f_mm > 0 and sensor_long_mm > 0:
                    return f_mm / sensor_long_mm * max(native_w, native_h), meta_path.name
            except (KeyError, TypeError, ValueError, IndexError):
                continue
        return None, None

    def _load_calibration(self, path):
        native_w, native_h = self.native_size
        if path is None and not self._orientation_samples:
            # No lens data and no rotation to compensate: intrinsics are never used.
            K = np.array(
                [[1.0, 0.0, native_w / 2.0], [0.0, 1.0, native_h / 2.0], [0.0, 0.0, 1.0]],
                dtype=np.float64,
            )
            return K, None, "not needed (no calibration, no orientation)"
        if path is None:
            focal, source = self._focal_from_capture_meta()
            if focal is None:
                focal, source = float(max(native_w, native_h)), "fallback max(w,h)"
                self._warn(
                    "no calibration and no capture *_meta.json: focal length guessed as "
                    f"{focal:.0f}px, rotation compensation may be inaccurate"
                )
            K = np.array(
                [[focal, 0.0, native_w / 2.0], [0.0, focal, native_h / 2.0], [0.0, 0.0, 1.0]],
                dtype=np.float64,
            )
            return K, None, source

        data = self._load_json(path, "calibration")
        matrix = data.get("camera_matrix", data.get("K"))
        distortion = data.get("distortion_coefficients", data.get("dist_coeffs", data.get("D")))
        if matrix is None or distortion is None:
            raise ValueError(
                "Calibration JSON needs 'camera_matrix' (or 'K') and "
                "'distortion_coefficients' (or 'dist_coeffs')."
            )
        K = np.asarray(matrix, dtype=np.float64)
        D = np.asarray(distortion, dtype=np.float64).reshape(-1, 1)
        if (
            K.shape != (3, 3)
            or D.size not in {4, 5, 8, 12, 14}
            or not np.all(np.isfinite(K))
            or not np.all(np.isfinite(D))
        ):
            raise ValueError("Invalid camera calibration matrix or distortion coefficients.")

        calibrated_size = data.get("image_size", data.get("resolution"))
        if calibrated_size is None or len(calibrated_size) != 2:
            raise ValueError("Calibration JSON needs 'image_size': [width, height].")
        cal_w, cal_h = map(float, calibrated_size)
        if cal_w <= 0 or cal_h <= 0:
            raise ValueError("Calibration image_size must contain positive dimensions.")
        sx, sy = native_w / cal_w, native_h / cal_h
        if abs(sx - sy) > 0.01:
            raise ValueError(
                "Calibration and video have different aspect ratios. Calibrate in "
                "the same camera mode and orientation used for capture."
            )
        K = K.copy()
        K[0, :] *= sx
        K[1, :] *= sy
        K[2, :] = (0.0, 0.0, 1.0)
        return K, D, "calibration"

    @staticmethod
    def _quaternion_to_rotation(quaternion):
        x, y, z, w = np.asarray(quaternion, dtype=np.float64).reshape(4)
        norm = np.linalg.norm([x, y, z, w])
        if not np.isfinite(norm) or norm < 1e-8:
            raise ValueError("Orientation quaternion must have a non-zero finite norm.")
        x, y, z, w = np.array([x, y, z, w]) / norm
        return np.array(
            [
                [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
            ],
            dtype=np.float64,
        )

    def _load_orientation(self, path):
        if path is None:
            return [], np.empty(0, dtype=np.float64)
        data = self._load_json(path, "orientation")
        samples = data.get("samples") if isinstance(data, dict) else data
        if not isinstance(samples, list) or not samples:
            raise ValueError("Orientation JSON needs a non-empty 'samples' list.")
        parsed = []
        for index, sample in enumerate(samples):
            try:
                timestamp_ms = float(sample["timestamp_ms"])
                quaternion = sample.get("camera_to_world_quaternion", sample.get("quaternion"))
                if quaternion is None:
                    raise KeyError("quaternion")
                parsed.append((timestamp_ms, self._quaternion_to_rotation(quaternion)))
            except (KeyError, TypeError, ValueError) as exc:
                raise ValueError(
                    f"Invalid orientation sample at index {index}; expected "
                    "timestamp_ms and an XYZW camera-to-world quaternion."
                ) from exc
        parsed.sort(key=lambda item: item[0])
        timestamps = np.array([sample[0] for sample in parsed], dtype=np.float64)
        if not np.all(np.isfinite(timestamps)):
            raise ValueError("Orientation timestamps must be finite numbers.")
        span_ms = timestamps[-1] - timestamps[0]
        if abs(span_ms - self.video_duration_ms) > 1000.0:
            self._warn(
                f"orientation covers {span_ms / 1000:.1f}s but the video lasts "
                f"{self.video_duration_ms / 1000:.1f}s: was the video trimmed? "
                "Orientation may be out of sync (see --imu-offset-ms)."
            )
        return parsed, timestamps

    def _camera_to_world_at(self, timestamp_ms):
        samples = self._orientation_samples
        timestamps = self._orientation_timestamps
        timestamp_ms = timestamp_ms + self.imu_offset_ms
        if timestamp_ms <= timestamps[0]:
            return samples[0][1]
        if timestamp_ms >= timestamps[-1]:
            return samples[-1][1]
        right = int(np.searchsorted(timestamps, timestamp_ms, side="right"))
        t0, r0 = samples[right - 1]
        t1, r1 = samples[right]
        alpha = (timestamp_ms - t0) / (t1 - t0) if t1 > t0 else 0.0
        u, _, vt = np.linalg.svd((1.0 - alpha) * r0 + alpha * r1)
        rotation = u @ vt
        if np.linalg.det(rotation) < 0:
            u[:, -1] *= -1
            rotation = u @ vt
        return rotation

    def _visual_rotation_steps(self, width=360, max_pairs=1500):
        """
        Camera rotation between consecutive video frames, measured from the images:
        corners tracked with LK, undistorted, homography fitted in normalized
        coordinates and projected to the nearest rotation (walking translation is a
        small disturbance at woodpile distance). Returns (t_mid_ms, dt_ms, rotvec[N,3])
        in camera axes, for at most `max_pairs` pairs spread over the video.
        """
        native_w, native_h = self.native_size
        scale = min(1.0, width / float(native_w))
        size = (int(round(native_w * scale)), int(round(native_h * scale)))
        K = self._native_camera_matrix.copy()
        K[:2] *= scale
        D = self._dist_coeffs
        cap = cv2.VideoCapture(self.video_path)
        n_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 1
        stride = max(1, int(np.ceil((n_frames - 1) / float(max_pairs))))
        min_pts = 30
        t_mid, dts, rvecs = [], [], []
        prev, prev_t, idx = None, None, 0
        try:
            while True:
                # pair (i, i+1) is measured for i % stride == 0; other frames are skipped
                need = (idx % stride == 0) or (idx % stride == 1) or stride == 1
                ok = cap.grab()
                if not ok:
                    break
                t = cap.get(cv2.CAP_PROP_POS_MSEC)
                if not np.isfinite(t) or (t == 0.0 and idx > 0):
                    t = 1000.0 * idx / self.video_fps
                if not need:
                    prev = None
                    idx += 1
                    continue
                ok, frame = cap.retrieve()
                if not ok:
                    break
                gray = cv2.cvtColor(cv2.resize(frame, size, interpolation=cv2.INTER_AREA),
                                    cv2.COLOR_BGR2GRAY)
                if prev is not None:
                    p0 = cv2.goodFeaturesToTrack(prev, 400, 0.01, 8)
                    if p0 is not None and len(p0) >= min_pts:
                        p1, st, _ = cv2.calcOpticalFlowPyrLK(prev, gray, p0, None,
                                                             winSize=(21, 21), maxLevel=3)
                        good = st.ravel() == 1
                        if good.sum() >= min_pts:
                            u0 = cv2.undistortPoints(p0[good], K, D).reshape(-1, 2)
                            u1 = cv2.undistortPoints(p1[good], K, D).reshape(-1, 2)
                            H, inl = cv2.findHomography(u0, u1, cv2.RANSAC, 2.0 / K[0, 0])
                            if H is not None and inl is not None and inl.sum() >= min_pts:
                                det = np.linalg.det(H)
                                if det > 0:
                                    u, _, vt = np.linalg.svd(H / np.cbrt(det))
                                    R = u @ vt
                                    if np.linalg.det(R) > 0:
                                        # x1 = R21 x0, camera rotation (cam0 -> cam1) = R21^T
                                        rvecs.append(cv2.Rodrigues(R.T)[0].ravel())
                                        t_mid.append(0.5 * (prev_t + t))
                                        dts.append(t - prev_t)
                prev, prev_t = gray, t
                if stride > 1 and idx % stride == 1:
                    prev = None
                idx += 1
        finally:
            cap.release()
        return np.array(t_mid), np.array(dts), np.array(rvecs).reshape(-1, 3)

    def _imu_angular_velocity(self):
        """Camera-axes angular velocity (rad/ms) between orientation samples, at the
        sample midpoints."""
        ts = self._orientation_timestamps
        Rs = [r for _, r in self._orientation_samples]
        mids, w = [], []
        for k in range(len(Rs) - 1):
            dt = ts[k + 1] - ts[k]
            if dt <= 0:
                continue
            mids.append(0.5 * (ts[k] + ts[k + 1]))
            w.append(cv2.Rodrigues(Rs[k].T @ Rs[k + 1])[0].ravel() / dt)
        return np.array(mids), np.array(w).reshape(-1, 3)

    @staticmethod
    def _offset_cost(t_mid, dts, vis, imu_t, imu_w, offsets):
        """Mean residual between visual and IMU rotation steps for each offset (a
        global gain is fitted, so a wrong focal length does not bias the result)."""
        costs = np.full(len(offsets), np.inf)
        for j, off in enumerate(offsets):
            tq = t_mid + off
            inside = (tq >= imu_t[0]) & (tq <= imu_t[-1])
            if inside.sum() < 0.6 * len(t_mid):
                continue
            imu = np.column_stack([np.interp(tq[inside], imu_t, imu_w[:, k]) for k in range(3)])
            imu *= dts[inside, None]
            v = vis[inside]
            gain = float(np.clip(np.sum(v * imu) / max(np.sum(imu * imu), 1e-12), 0.5, 2.0))
            res = np.linalg.norm(v - gain * imu, axis=1)
            res = np.sort(res)[: max(1, int(0.9 * len(res)))]  # trim outliers
            costs[j] = res.mean()
        return costs

    def _estimate_imu_offset(self, search_ms=300.0):
        """
        Estimates the delay between video and orientation timestamps by matching the
        rotation measured from the images to the one from the quaternions. Returns the
        offset in ms (to add to the video time), or None if the estimate is unreliable.
        """
        t_mid, dts, vis = self._visual_rotation_steps()
        imu_t, imu_w = self._imu_angular_velocity()
        if len(vis) < 40 or len(imu_t) < 10:
            self._warn("IMU offset: too few usable frames, keeping 0 ms.")
            return None
        coarse = np.arange(-search_ms, search_ms + 0.1, 5.0)
        costs = self._offset_cost(t_mid, dts, vis, imu_t, imu_w, coarse)
        j = int(np.argmin(costs))
        if not np.isfinite(costs[j]):
            self._warn("IMU offset: orientation and video do not overlap, keeping 0 ms.")
            return None
        fine = np.arange(coarse[j] - 5.0, coarse[j] + 5.01, 1.0)
        fcost = self._offset_cost(t_mid, dts, vis, imu_t, imu_w, fine)
        best = float(fine[int(np.argmin(fcost))])
        best_cost = float(fcost.min())
        zero_cost = float(self._offset_cost(t_mid, dts, vis, imu_t, imu_w, [0.0])[0])
        # Contrast: the minimum must stand out against far-away offsets.
        far = costs[np.abs(coarse - best) > 150.0]
        far = far[np.isfinite(far)]
        contrast = (np.median(far) / best_cost) if far.size and best_cost > 0 else 0.0
        # Drift check: estimate on each half of the video.
        halves = []
        cut = np.median(t_mid)
        for sel in (t_mid <= cut, t_mid > cut):
            if sel.sum() >= 40:
                hc = self._offset_cost(t_mid[sel], dts[sel], vis[sel], imu_t, imu_w, coarse)
                halves.append(float(coarse[int(np.argmin(hc))]))
        self._imu_offset_diag = {
            "offset_ms": best, "cost_deg": np.degrees(best_cost),
            "cost_at_zero_deg": np.degrees(zero_cost), "contrast": contrast,
            "pairs": int(len(vis)), "halves_ms": halves,
            "curve": list(zip(coarse.tolist(), np.degrees(costs).tolist())),
        }
        if self.debug_dir:
            self._debug_log(
                "imu_offset_curve.csv",
                [{"offset_ms": o, "cost_deg": c} for o, c in self._imu_offset_diag["curve"]],
                ["offset_ms", "cost_deg"],
            )
        if abs(best) >= search_ms - 5.0 or contrast < 1.3:
            self._warn(
                f"IMU offset: no clear minimum (best {best:+.0f} ms, contrast {contrast:.2f}), "
                "keeping 0 ms. Pass --imu-offset-ms to set it by hand."
            )
            return None
        if len(halves) == 2 and abs(halves[0] - halves[1]) > 40.0:
            self._warn(
                f"IMU offset drifts during the video (first half {halves[0]:+.0f} ms, "
                f"second half {halves[1]:+.0f} ms); using {best:+.0f} ms."
            )
        print(
            f"IMU offset estimated: {best:+.0f} ms (rotation residual "
            f"{np.degrees(best_cost):.3f} deg/frame vs {np.degrees(zero_cost):.3f} at 0 ms, "
            f"{len(vis)} frame pairs, halves {', '.join(f'{h:+.0f}' for h in halves)} ms)"
        )
        return best

    def _scan_rotations(self, step_ms=200.0):
        t_end = min(self.video_duration_ms, self._orientation_timestamps[-1] - self.imu_offset_ms)
        times = np.arange(0.0, max(t_end, 1.0), step_ms)
        return [self._camera_to_world_at(t) for t in times]

    def _level_reference_rotation(self):
        """
        Virtual camera: optical axis horizontal (world z is up for Android rotation
        vectors), image y pointing down along gravity, heading = circular mean of the
        camera heading over the scan. Its image plane is parallel to a vertical
        woodpile face walked along at constant heading.
        """
        headings = []
        for R in self._scan_rotations():
            z = R[:, 2]
            if np.hypot(z[0], z[1]) > 0.3:
                headings.append(np.arctan2(z[1], z[0]))
        if not headings:
            self._warn("camera is not facing horizontally; using first-frame orientation.")
            return None
        mean = np.arctan2(np.mean(np.sin(headings)), np.mean(np.cos(headings)))
        z_c = np.array([np.cos(mean), np.sin(mean), 0.0])
        y_c = np.array([0.0, 0.0, -1.0])
        x_c = np.cross(y_c, z_c)
        return np.column_stack([x_c, y_c, z_c])

    def _setup_virtual_camera(self):
        """
        Chooses the virtual image size and principal point so that a typical frame,
        once rotated to the reference orientation, is not clipped. Returns the median
        frame footprint (x0, y0, x1, y1) in virtual coordinates.
        """
        W, H = self.resize_width, self.resize_height
        Kp = self._processing_camera_matrix
        R_ref = self._reference_camera_to_world
        if R_ref is None:
            R_ref = self._camera_to_world_at(0.0)
        corners = np.array([[0, 0, 1], [W, 0, 1], [W, H, 1], [0, H, 1]], dtype=np.float64).T
        boxes = []
        Kp_inv = np.linalg.inv(Kp)
        for R in self._scan_rotations():
            Hm = Kp @ (R_ref.T @ R) @ Kp_inv
            p = Hm @ corners
            if np.any(p[2] <= 0):
                continue
            p = p[:2] / p[2]
            boxes.append([p[0].min(), p[1].min(), p[0].max(), p[1].max()])
        if not boxes:
            return (0.0, 0.0, float(W), float(H))
        x0, y0, x1, y1 = np.median(np.array(boxes), axis=0)
        margin = 0.04 * W
        vx0, vy0, vx1, vy1 = x0 - margin, y0 - margin, x1 + margin, y1 + margin
        # Never let the virtual image grow beyond 1.6x the processing frame.
        max_w, max_h = 1.6 * W, 1.6 * H
        if vx1 - vx0 > max_w:
            c = 0.5 * (vx0 + vx1)
            vx0, vx1 = c - max_w / 2, c + max_w / 2
        if vy1 - vy0 > max_h:
            c = 0.5 * (vy0 + vy1)
            vy0, vy1 = c - max_h / 2, c + max_h / 2
        Kv = Kp.copy()
        Kv[0, 2] -= vx0
        Kv[1, 2] -= vy0
        self._virtual_camera_matrix = Kv
        self.virtual_size = (int(np.ceil(vx1 - vx0)), int(np.ceil(vy1 - vy0)))
        return (x0 - vx0, y0 - vy0, x1 - vx0, y1 - vy0)

    def _prepare_frame(self, frame, timestamp_ms):
        if frame.shape[1] != self.resize_width:
            frame = cv2.resize(
                frame, (self.resize_width, self.resize_height), interpolation=cv2.INTER_AREA
            )
        if self._undistort_maps is not None:
            frame = cv2.remap(
                frame, *self._undistort_maps, interpolation=cv2.INTER_LINEAR,
                borderMode=cv2.BORDER_CONSTANT,
            )
        valid = self._base_valid_mask
        if not self.use_orientation:
            return frame, valid.copy()

        current = self._camera_to_world_at(timestamp_ms)
        if self._reference_camera_to_world is None:
            self._reference_camera_to_world = current
        H = (
            self._virtual_camera_matrix
            @ (self._reference_camera_to_world.T @ current)
            @ np.linalg.inv(self._processing_camera_matrix)
        )
        frame = cv2.warpPerspective(
            frame, H, self.virtual_size, flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT
        )
        valid = cv2.warpPerspective(
            valid, H, self.virtual_size, flags=cv2.INTER_NEAREST, borderMode=cv2.BORDER_CONSTANT
        )
        return frame, valid

    def _get_roi_bounds(self, shape):
        """Fractional band used by the overlap refinement on canvas slices."""
        h, w = shape[:2]
        return (
            int(w * self.roi_x_range[0]),
            int(h * self.roi_y_range[0]),
            int(w * self.roi_x_range[1]),
            int(h * self.roi_y_range[1]),
        )

    # ------------------------------------------------------------------------------
    # Motion estimation
    # ------------------------------------------------------------------------------
    def _detect(self, img, valid):
        x1, y1, x2, y2 = self._roi_rect
        mask = np.zeros(img.shape[:2], dtype=np.uint8)
        mask[max(0, y1):y2, max(0, x1):x2] = 255
        k = np.ones((2 * self.mask_erode_px + 1, 2 * self.mask_erode_px + 1), np.uint8)
        mask = cv2.bitwise_and(mask, cv2.erode(valid, k))
        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        kp = self.detector.detect(gray, mask)
        if not kp:
            return np.empty((0, 2), dtype=np.float32), None
        # Keep the strongest keypoints of every grid cell.
        pts = cv2.KeyPoint_convert(kp)
        resp = np.array([k.response for k in kp])
        gx = np.clip(((pts[:, 0] - x1) / max(1, x2 - x1) * self.grid_cols).astype(int), 0, self.grid_cols - 1)
        gy = np.clip(((pts[:, 1] - y1) / max(1, y2 - y1) * self.grid_rows).astype(int), 0, self.grid_rows - 1)
        cell = gy * self.grid_cols + gx
        quota = int(np.ceil(self.nfeatures / float(self.grid_cols * self.grid_rows)))
        order = np.lexsort((-resp, cell))
        keep, last, count = [], -1, 0
        for i in order:
            if cell[i] != last:
                last, count = cell[i], 0
            if count < quota:
                keep.append(i)
                count += 1
        kp = [kp[i] for i in keep]
        kp, des = self.detector.compute(gray, kp)
        if not kp or des is None:
            return np.empty((0, 2), dtype=np.float32), None
        return cv2.KeyPoint_convert(kp), des

    def _select_depth_cluster(self, dx, ys, prior=None, ref_speed=None):
        """
        Picks the horizontal displacement of the woodpile face among the matches.

        With the gravity-levelled virtual camera a vertical surface at constant depth
        (the pile face, the tree line) moves by the same amount in every row it covers,
        while the ground's displacement grows row by row, so each displacement value
        of the ground only covers a thin horizontal band. Hence:
          1. candidate groups = displacement peaks whose matches span a tall vertical
             extent ("vertical planes"); the ground is rejected even when it has
             the most matches;
          2. the background is the plane much slower than the expected motion
             (prior from chained frame-to-frame steps, or recent walking speed);
          3. among the remaining well-supported planes the nearest (fastest) one wins:
             the pile is the nearest vertical surface.
        """
        bw = self.cluster_bw
        lo, hi = float(dx.min()) - 2 * bw, float(dx.max()) + 2 * bw
        nbins = max(3, int(np.ceil((hi - lo) / (bw / 2.0))))
        hist, edges = np.histogram(dx, bins=nbins, range=(lo, hi))
        smooth = np.convolve(hist.astype(np.float64), np.ones(5), mode="same")
        centers = 0.5 * (edges[:-1] + edges[1:])
        peaks = [
            i for i in range(len(smooth))
            if smooth[i] > 0
            and smooth[i] >= smooth[max(0, i - 1)]
            and smooth[i] >= smooth[min(len(smooth) - 1, i + 1)]
        ]
        min_support = max(6, int(0.04 * len(dx)))
        min_extent = 0.06 * (self._roi_rect[3] - self._roi_rect[1])
        cands = []
        for i in peaks:
            c = centers[i]
            member = np.abs(dx - c) <= bw
            support = int(np.sum(member))
            if support < min_support:
                continue
            extent = float(np.percentile(ys[member], 85) - np.percentile(ys[member], 15))
            cands.append((support, c, extent))
        if not cands:
            return None
        cands.sort(reverse=True)
        merged = []
        for sup, c, ext in cands:
            if all(abs(c - m[1]) > 2 * bw for m in merged):
                merged.append((sup, c, ext))
        planes = [m for m in merged if m[2] >= min_extent]
        if not planes:
            return None
        if prior is not None:
            tol = max(0.35 * abs(prior), 10.0 * self.px)
            planes = [m for m in planes if abs(m[1] - prior) <= tol]
            if not planes:
                return None
        ref = prior if prior is not None else ref_speed
        if ref is None or abs(ref) <= 4.0 * self.px:
            if prior is None:
                return max(planes, key=lambda m: m[1] * self.direction)[1]
            return max(planes)[1]
        moving = [m for m in planes if m[1] * self.direction >= 0.35 * abs(ref)]
        if not moving:
            return None
        # The woodpile is the nearest vertical surface: among the well-supported
        # planes take the fastest (a field or hedge behind a low pile is slower).
        best = max(m[0] for m in moving)
        strong = [m for m in moving if m[0] >= 0.3 * best]
        return max(strong, key=lambda m: m[1] * self.direction)[1]

    @staticmethod
    def _distance_scale(cur_pts, ref_pts, thr):
        """
        Change of the camera-to-pile distance between two frames, from matched points
        cur -> ref, as the equivalent scale s (objects in `cur` look 1/s times as big as
        in `ref`; s < 1 when `cur` is closer). None if the fit is weak.

        For a camera translating past a vertical plane, the homography normalised so
        that its middle row is (0, 1, 0) has determinant d_ref / d_cur, and at any
        point det = a_x / a_y**2 (a_x, a_y: horizontal and vertical local scales). Unlike
        an isotropic similarity scale, this is not biased when the camera is not square
        to the pile (the parallax gradient then squeezes the image horizontally only).
        """
        if len(cur_pts) < 12:
            return None
        A, inl = cv2.estimateAffine2D(
            np.asarray(cur_pts, np.float32), np.asarray(ref_pts, np.float32),
            method=cv2.RANSAC, ransacReprojThreshold=thr,
        )
        if A is None or inl is None or np.sum(inl) < 12:
            return None
        a_x = float(np.hypot(A[0, 0], A[1, 0]))
        a_y = float(np.hypot(A[0, 1], A[1, 1]))
        if a_x <= 0 or a_y <= 0:
            return None
        return a_y * a_y / a_x

    def _register(self, ref, cur, prior=None, ratio=0.8, ref_speed=None):
        """
        Transform mapping `cur` image coordinates to `ref` image coordinates.
        With orientation compensation the motion is a pure translation; otherwise a
        rigid transform (scale locked). Returns None when the evidence is weak.
        """
        pts_r, des_r = ref
        pts_c, des_c = cur
        if des_r is None or des_c is None or len(des_r) < 10 or len(des_c) < 10:
            return None
        pairs = self.matcher.knnMatch(des_c, des_r, k=2)
        q, t = [], []
        for pair in pairs:
            if len(pair) == 2 and pair[0].distance < ratio * pair[1].distance:
                q.append(pair[0].queryIdx)
                t.append(pair[0].trainIdx)
        if len(q) < 12:
            return None
        pc = pts_c[q].astype(np.float64)
        pr = pts_r[t].astype(np.float64)
        d = pr - pc
        keep = np.abs(d[:, 1]) < self.max_dy
        if np.sum(keep) < 12:
            return None
        pc, pr, d = pc[keep], pr[keep], d[keep]

        roi = self._roi_rect
        cx, cy = 0.5 * (roi[0] + roi[2]), 0.5 * (roi[1] + roi[3])
        M = np.eye(3, dtype=np.float64)

        center = self._select_depth_cluster(d[:, 0], pr[:, 1], prior, ref_speed)
        if center is None:
            return None
        sel = np.abs(d[:, 0] - center) <= 2 * self.cluster_bw
        if np.sum(sel) < 10:
            return None
        dy_med = np.median(d[sel, 1])
        sel &= np.abs(d[:, 1] - dy_med) <= 4 * self.cluster_bw
        if np.sum(sel) < 10:
            return None

        tvec = np.median(d[sel], axis=0)
        inl = sel & (np.linalg.norm(d - tvec, axis=1) <= 2 * self.ransac_thr)
        if np.sum(inl) < 10:
            return None
        M[:2, 2] = d[inl].mean(axis=0)
        scale = None
        if np.sum(inl) >= 15:
            # Woodpile matches only (the translation-only model ignores the scale).
            wide = np.abs(d[:, 0] - center) <= max(0.25 * abs(center), 4 * self.cluster_bw)
            wide &= np.abs(d[:, 1] - dy_med) <= 4 * self.cluster_bw
            scale = self._distance_scale(pc[wide], pr[wide], self.ransac_thr)
            if self.residual_rotation:
                # Small residual rotation left by the IMU (noise, latency).
                Ma, inl_a = cv2.estimateAffinePartial2D(
                    pc[wide], pr[wide], method=cv2.RANSAC, ransacReprojThreshold=self.ransac_thr
                )
                if Ma is not None and inl_a is not None and np.sum(inl_a) >= 12:
                    theta = np.arctan2(Ma[1, 0], Ma[0, 0])
                    if abs(theta) <= np.deg2rad(3.0):
                        idx = np.where(wide)[0][inl_a.ravel() == 1]
                        c_, s_ = np.cos(theta), np.sin(theta)
                        M[:2, :2] = [[c_, -s_], [s_, c_]]
                        M[:2, 2] = pr[idx].mean(axis=0) - M[:2, :2] @ pc[idx].mean(axis=0)
        self._pile_rows = (
            float(np.percentile(pr[inl, 1], 10)), float(np.percentile(pr[inl, 1], 90))
        )

        moved = M @ np.array([cx, cy, 1.0])
        return {
            "M": M,
            "dx": float(moved[0] - cx),  # displacement of the ROI centre (no lever arm)
            "dy": float(moved[1] - cy),
            "inliers": int(np.sum(inl)),
            "matches": int(len(d)),
            "scale": scale,  # distance change, see _distance_scale (or None)
            "pivot": pc[inl].mean(axis=0),  # centre of the matches (cur coordinates)
        }

    def _dense_refine(self, ref, cur, M, search_ratio=0.15):
        """
        Refines the translation cur -> ref by normalised cross-correlation of the strip
        that will be pasted (strip columns, woodpile rows found by feature matching),
        with sub-pixel peak interpolation. Only used with orientation compensation
        (pure translation). Returns M unchanged when the evidence is weak.
        """
        rows = getattr(self, "_pile_rows", None)
        if rows is None:
            return M
        img_r, val_r = ref
        img_c, val_c = cur
        h, w = img_c.shape[:2]
        tx, ty = float(M[0, 2]), float(M[1, 2])
        # rows are in ref coordinates: convert to cur coordinates
        y1 = int(max(self._roi_rect[1], rows[0] - ty))
        y2 = int(min(self._roi_rect[3], rows[1] - ty))
        if y2 - y1 < 0.08 * h:
            return M
        hw = self.strip_half_width
        xc = int(round(self.strip_center_x))
        x1, x2 = max(0, xc - hw), min(w, xc + hw)
        S = int(round(max(10.0 * self.px, search_ratio * abs(tx))))
        # predicted position in ref of the template's top-left corner
        px0, py0 = (M @ np.array([x1, y1, 1.0]))[:2]
        rx1, ry1 = int(round(px0)) - S, int(round(py0)) - S
        rx2, ry2 = rx1 + (x2 - x1) + 2 * S, ry1 + (y2 - y1) + 2 * S
        if rx1 < 0 or ry1 < 0 or rx2 > img_r.shape[1] or ry2 > img_r.shape[0]:
            return M
        if np.mean(val_c[y1:y2, x1:x2] > 0) < 0.97 or np.mean(val_r[ry1:ry2, rx1:rx2] > 0) < 0.97:
            return M
        tpl = cv2.cvtColor(img_c[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY)
        srch = cv2.cvtColor(img_r[ry1:ry2, rx1:rx2], cv2.COLOR_BGR2GRAY)
        res = cv2.matchTemplate(srch, tpl, cv2.TM_CCOEFF_NORMED)
        _, max_val, _, (mx, my) = cv2.minMaxLoc(res)
        if max_val < 0.6 or mx in (0, res.shape[1] - 1) or my in (0, res.shape[0] - 1):
            return M

        def sub(a, b, c):
            den = a - 2 * b + c
            return 0.0 if abs(den) < 1e-9 else 0.5 * (a - c) / den

        fx = mx + sub(res[my, mx - 1], res[my, mx], res[my, mx + 1])
        fy = my + sub(res[my - 1, mx], res[my, mx], res[my + 1, mx])
        M = M.copy()
        M[0, 2] += (rx1 + fx) - px0
        M[1, 2] += (ry1 + fy) - py0
        return M

    # ------------------------------------------------------------------------------
    # Legacy motion estimation (no orientation data)
    # ------------------------------------------------------------------------------
    # This is the original algorithm (template tracking + periodic SIFT with a rigid,
    # scale-locked fit and an overlap-correlation check), kept unchanged because it is
    # the most accurate and the cheapest option for generic videos without sensors.
    # Only two things differ: the walking direction comes from the sequential detector,
    # and when tracking is lost for good a new segment is started (with a warning)
    # instead of silently dropping the rest of the video.

    def _legacy_roi_gray(self, img):
        x1, y1, x2, y2 = self._get_roi_bounds(img.shape)
        return cv2.cvtColor(img[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY), x1, y1

    @staticmethod
    def _legacy_detect(roi_gray, x1, y1, detector):
        kp, des = detector.detectAndCompute(roi_gray, None)
        if not kp or des is None:
            return np.empty((0, 2), dtype=np.float32), None
        pts = cv2.KeyPoint_convert(kp)
        pts[:, 0] += x1
        pts[:, 1] += y1
        return pts, des

    def _legacy_downscale(self, roi_gray):
        sw = max(48, int(round(roi_gray.shape[1] * self._track_scale)))
        sh = max(32, int(round(roi_gray.shape[0] * self._track_scale)))
        return cv2.resize(roi_gray, (sw, sh), interpolation=cv2.INTER_AREA)

    def _legacy_template_dx(self, prev_small, curr_small):
        sh, sw = prev_small.shape
        tw = max(16, sw // 4)
        th = max(16, int(sh * 0.75))
        tx1 = (sw - tw) // 2
        ty1 = (sh - th) // 2
        tpl = prev_small[ty1: ty1 + th, tx1: tx1 + tw]
        res = cv2.matchTemplate(curr_small, tpl, cv2.TM_CCOEFF_NORMED)
        _, max_val, _, max_loc = cv2.minMaxLoc(res)
        if max_val < 0.45:
            return self.direction * self.min_step_px
        return (tx1 - max_loc[0]) / self._track_scale

    def _legacy_overlap_correlation(self, img1, img2, M_step, roi_gray1=None):
        h, w = img1.shape[:2]
        warped2 = cv2.warpAffine(img2, M_step[:2], (w, h), flags=cv2.INTER_LINEAR)
        x1, y1, x2, y2 = self._get_roi_bounds(img1.shape)
        g1 = roi_gray1 if roi_gray1 is not None else cv2.cvtColor(
            img1[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY
        )
        g2 = cv2.cvtColor(warped2[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY)
        res = cv2.matchTemplate(g1, g2, cv2.TM_CCOEFF_NORMED)
        return float(res[0, 0])

    def _legacy_step_transform(self, pts1, des1, pts2, des2, img_height, ratio=0.75):
        """Rigid (scale-locked) step transform. The full similarity measured by the fit,
        before the scale is locked, is kept in self.last_step_similarity (3x3) and its
        scale in self.last_step_scale (both None when no transform is found); the
        distance change used by the scale correction in self.last_step_distance_scale."""
        self.last_step_scale = self.last_step_similarity = self.last_step_pivot = None
        self.last_step_distance_scale = None
        if des1 is None or des2 is None or len(des1) < 10 or len(des2) < 10:
            return None, 0.0
        matches = self.matcher.knnMatch(des2, des1, k=2)
        good_q, good_t = [], []
        for pair in matches:
            if len(pair) == 2 and pair[0].distance < ratio * pair[1].distance:
                good_q.append(pair[0].queryIdx)
                good_t.append(pair[0].trainIdx)
        if len(good_q) < 10:
            return None, 0.0
        matched_pts2 = pts2[good_q]
        matched_pts1 = pts1[good_t]

        max_dy = img_height * 0.12
        valid_y = np.abs(matched_pts2[:, 1] - matched_pts1[:, 1]) < max_dy
        if np.sum(valid_y) >= 10:
            matched_pts2 = matched_pts2[valid_y]
            matched_pts1 = matched_pts1[valid_y]

        fg_y_thresh = 0.38 * img_height if self.is_portrait else 0.25 * img_height
        fg_mask = (matched_pts1[:, 1] >= fg_y_thresh) & (matched_pts2[:, 1] >= fg_y_thresh)
        M, inliers, used_fg_only = None, None, False
        if np.sum(fg_mask) >= 10:
            M_fg, inliers_fg = cv2.estimateAffinePartial2D(
                matched_pts2[fg_mask], matched_pts1[fg_mask],
                method=cv2.RANSAC, ransacReprojThreshold=2.5,
            )
            if M_fg is not None and np.sum(inliers_fg) >= 6:
                M, inliers = M_fg, inliers_fg
                matched_pts2 = matched_pts2[fg_mask]
                matched_pts1 = matched_pts1[fg_mask]
                used_fg_only = True
        if M is None:
            M, inliers = cv2.estimateAffinePartial2D(
                matched_pts2, matched_pts1, method=cv2.RANSAC, ransacReprojThreshold=2.5
            )
            if M is None:
                return None, 0.0
        inlier_mask = inliers.ravel() == 1
        if np.sum(inlier_mask) < 6:
            return None, 0.0
        if self.is_portrait and not used_fg_only:
            if np.mean(matched_pts1[inlier_mask][:, 1] < fg_y_thresh) > 0.85:
                return None, 0.0
        a, b = M[0, 0], M[1, 0]
        theta = np.arctan2(b, a)
        if abs(theta) > np.deg2rad(15.0):
            return None, 0.0
        self.last_step_scale = float(np.hypot(a, b))
        self.last_step_similarity = np.vstack([M, [0.0, 0.0, 1.0]])
        cos_t, sin_t = np.cos(theta), np.sin(theta)   # scale locked to 1
        M_reg = np.eye(3, dtype=np.float64)
        M_reg[:2, :2] = [[cos_t, -sin_t], [sin_t, cos_t]]
        c2 = np.mean(matched_pts2[inlier_mask], axis=0)
        c1 = np.mean(matched_pts1[inlier_mask], axis=0)
        M_reg[:2, 2] = c1 - (M_reg[:2, :2] @ c2)
        self.last_step_pivot = c2  # point (current frame) that the rigid fit maps exactly
        self.last_step_distance_scale = self._distance_scale(matched_pts2, matched_pts1, 2.5)
        return M_reg, M_reg[0, 2]

    def _legacy_fallback_step(self, roi_gray1, roi_gray2, x1, y1, img_height):
        p1, des1 = self._legacy_detect(roi_gray1, x1, y1, self.legacy_fallback_detector)
        p2, des2 = self._legacy_detect(roi_gray2, x1, y1, self.legacy_fallback_detector)
        M_step, exact_dx = self._legacy_step_transform(p1, des1, p2, des2, img_height, ratio=0.80)
        return M_step, exact_dx, p2, des2

    def _extract_legacy(self):
        cap = cv2.VideoCapture(self.video_path)
        if not cap.isOpened():
            raise IOError(f"Could not open video: {self.video_path}")
        check_interval = max(1, int(round(self.video_fps / self.sample_fps)))
        direction, min_step = self.direction, self.min_step_px
        roi_w = int(self.resize_width * (self.roi_x_range[1] - self.roi_x_range[0]))
        # beyond this accumulated motion nothing overlaps the last keyframe any more
        break_px = 0.6 * roi_w

        segments, seg = [], None
        last_pts = last_des = last_roi_gray = prev_small = None
        accum_dx = 0.0
        next_sift_trigger = min_step * 0.95
        frame_idx = 0
        debug_rows = []

        def new_segment(img, valid, pts, des, roi_gray, small):
            nonlocal seg, last_pts, last_des, last_roi_gray, prev_small, accum_dx, next_sift_trigger
            seg = {"keyframes": [img], "masks": [valid], "transforms": [np.eye(3)],
                   "frames": [frame_idx], "step_scales": [None], "magnification": [1.0],
                   "pivots": [None], "scale_locked": [False],
                   "lead_in": True, "first_is_lead_in": False}
            segments.append(seg)
            last_pts, last_des, last_roi_gray, prev_small = pts, des, roi_gray, small
            accum_dx, next_sift_trigger = 0.0, min_step * 0.95

        while True:
            if not cap.grab():
                break
            if frame_idx % check_interval == 0:
                ret, frame = cap.retrieve()
                if not ret:
                    break
                timestamp_ms = cap.get(cv2.CAP_PROP_POS_MSEC)
                img, valid_mask = self._prepare_frame(frame, timestamp_ms)
                roi_gray, x1, y1 = self._legacy_roi_gray(img)
                curr_small = self._legacy_downscale(roi_gray)
                decision, step_dx, exact_dx = "tracking", accum_dx, None
                step_distance_scale = magnification = None

                if seg is None:
                    pts, des = self._legacy_detect(roi_gray, x1, y1, self.legacy_detector)
                    new_segment(img, valid_mask, pts, des, roi_gray, curr_small)
                    decision = "first_keyframe"
                else:
                    step_dx = self._legacy_template_dx(prev_small, curr_small)
                    accum_dx += step_dx
                    prev_small = curr_small

                    if (accum_dx * direction) < -min_step * 0.3:
                        accum_dx = 0.0
                        decision = "backward_reset"
                    elif (accum_dx * direction) >= next_sift_trigger:
                        pts, des = self._legacy_detect(roi_gray, x1, y1, self.legacy_detector)
                        M_step, exact_dx = self._legacy_step_transform(
                            last_pts, last_des, pts, des, img.shape[0]
                        )
                        if (M_step is None or exact_dx * direction <= 0) and last_roi_gray is not None:
                            M_fb, dx_fb, pts_fb, des_fb = self._legacy_fallback_step(
                                last_roi_gray, roi_gray, x1, y1, img.shape[0]
                            )
                            if M_fb is not None and dx_fb * direction > 0:
                                M_step, exact_dx, pts, des = M_fb, dx_fb, pts_fb, des_fb
                        if M_step is not None:
                            step_distance_scale = self.last_step_distance_scale

                        candidate_M, candidate_label = None, "keyframe_selected"
                        candidate_scale = candidate_pivot = None  # measured scale of the step
                        lead_in_step = False
                        template_dx = accum_dx
                        if M_step is not None:
                            is_forward = exact_dx * direction > 0
                            if is_forward and abs(exact_dx) >= min_step:
                                candidate_M = M_step
                                step_scale = self.last_step_scale
                                candidate_scale = self.last_step_distance_scale
                                candidate_pivot = self.last_step_pivot
                                if (
                                    seg["lead_in"]
                                    and step_scale is not None
                                    and abs(step_scale - 1.0) > LEAD_IN_MAX_SCALE_CHANGE
                                    and timestamp_ms < LEAD_IN_MAX_FRACTION * self.video_duration_ms
                                ):
                                    # Camera still approaching the pile: keep the scale.
                                    candidate_M = self.last_step_similarity
                                    lead_in_step = True
                            elif is_forward:
                                accum_dx = exact_dx
                                next_sift_trigger = min_step
                                decision = "sift_below_min_step"
                            else:
                                decision = "sift_transform_rejected"
                        elif accum_dx * direction >= min_step * 1.8:
                            candidate_M = np.array(
                                [[1.0, 0.0, accum_dx], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
                            )
                            exact_dx = accum_dx
                            candidate_label = "keyframe_selected_template_fallback"
                        else:
                            decision = "sift_transform_rejected"

                        if candidate_M is not None:
                            corr = self._legacy_overlap_correlation(
                                seg["keyframes"][-1], img, candidate_M, roi_gray1=last_roi_gray
                            )
                            # Two independent motion estimates (SIFT rigid fit and template
                            # tracking) that agree are accepted with a lower correlation:
                            # the absolute 0.40 gate also rejects correct alignments.
                            agree = (
                                candidate_label == "keyframe_selected"
                                and abs(exact_dx - template_dx)
                                <= max(0.15 * abs(template_dx), 8.0 * self.stitch_px)
                            )
                            if corr < 0.40 and agree and corr >= 0.20:
                                candidate_label = "keyframe_selected_estimates_agree"
                            if corr >= 0.40 or candidate_label == "keyframe_selected_estimates_agree":
                                seg["keyframes"].append(img)
                                seg["masks"].append(valid_mask)
                                seg["transforms"].append(seg["transforms"][-1] @ candidate_M)
                                seg["frames"].append(frame_idx)
                                # Scale is locked between keyframes, so each strip keeps
                                # the size it was filmed at: magnification = object size
                                # in this keyframe / in the reference one (diagnostic only).
                                seg["step_scales"].append(candidate_scale)
                                seg["pivots"].append(candidate_pivot)
                                seg["scale_locked"].append(not lead_in_step)
                                seg["magnification"].append(
                                    seg["magnification"][-1] / candidate_scale
                                    if candidate_scale else seg["magnification"][-1]
                                )
                                if lead_in_step:
                                    if seg["first_is_lead_in"]:
                                        # keep only the first keyframe and the newest one
                                        for key in ("keyframes", "masks", "transforms", "frames",
                                                    "step_scales", "magnification", "pivots",
                                                    "scale_locked"):
                                            del seg[key][-2]
                                    seg["first_is_lead_in"] = True
                                    # Re-express the segment in the newest keyframe's frame:
                                    # the first (farther) keyframe gets resized to its scale.
                                    to_new = np.linalg.inv(seg["transforms"][-1])
                                    seg["transforms"] = [to_new @ T for T in seg["transforms"]]
                                    seg["magnification"] = [1.0] * len(seg["frames"])
                                    candidate_label += f"_lead_in(scale={self.last_step_scale:.3f})"
                                else:
                                    seg["lead_in"] = False
                                magnification = seg["magnification"][-1]
                                if des is None or len(des) < 10:
                                    pts_fb, des_fb = self._legacy_detect(
                                        roi_gray, x1, y1, self.legacy_fallback_detector
                                    )
                                    if des_fb is not None:
                                        pts, des = pts_fb, des_fb
                                last_pts, last_des, last_roi_gray = pts, des, roi_gray
                                accum_dx = 0.0
                                next_sift_trigger = min_step * 0.95
                                decision = candidate_label
                            else:
                                decision = "overlap_correlation_rejected"

                        if decision in ("overlap_correlation_rejected", "sift_transform_rejected") \
                                and accum_dx * direction > break_px:
                            self._warn(
                                f"tracking lost at frame {frame_idx} "
                                f"(t={timestamp_ms / 1000:.1f}s): starting segment {len(segments) + 1}"
                            )
                            pts, des = self._legacy_detect(roi_gray, x1, y1, self.legacy_detector)
                            new_segment(img, valid_mask, pts, des, roi_gray, curr_small)
                            decision = "segment_break"

                if self.debug_dir:
                    roi_view = img.copy()
                    rx1, ry1, rx2, ry2 = self._get_roi_bounds(img.shape)
                    cv2.rectangle(roi_view, (rx1, ry1), (rx2, ry2), (0, 255, 0), 2)
                    self._debug_write("frames", f"frame_{frame_idx:06d}.jpg", img)
                    self._debug_write("rois", f"roi_{frame_idx:06d}.jpg", roi_view)
                debug_rows.append({
                    "frame_index": frame_idx,
                    "timestamp_ms": round(timestamp_ms, 3),
                    "step_dx": round(float(step_dx), 3),
                    "accumulated_dx": round(float(accum_dx), 3),
                    "exact_dx": "" if exact_dx is None else round(float(exact_dx), 3),
                    "distance_scale": "" if step_distance_scale is None else round(step_distance_scale, 5),
                    "magnification": "" if magnification is None else round(magnification, 5),
                    "decision": decision,
                    "segment": len(segments),
                })
            frame_idx += 1

        cap.release()
        self._debug_log(
            "frame_decisions.csv", debug_rows,
            ["frame_index", "timestamp_ms", "step_dx", "accumulated_dx", "exact_dx",
             "distance_scale", "magnification", "decision", "segment"],
        )
        return segments

    def _extract_sensor(self):
        """Motion estimation for orientation-compensated (levelled) frames."""
        cap = cv2.VideoCapture(self.video_path)
        if not cap.isOpened():
            raise IOError(f"Could not open video: {self.video_path}")
        check_interval = max(1, int(round(self.video_fps / self.sample_fps)))
        self._reference_camera_to_world = (
            self._reference_camera_to_world if self.reference_orientation == "level" else None
        )
        direction = self.direction
        min_step = self.min_step_px

        segments = []
        seg = None
        kf = None          # current reference keyframe (features + image)
        candidate = None   # latest frame registered to kf, not yet committed
        prev_feat = None
        velocity = None    # forward motion per sample, px
        pred_off = 0.0     # predicted displacement of the current frame w.r.t. kf
        M_chain = np.eye(3)  # current frame -> kf, chained from frame-to-frame motion
        chain_ok = True      # every frame-to-frame step since kf was measured
        scale_chain = 1.0    # scale of M_chain as measured by the similarity fits (diagnostic)
        ff_failures = 0      # consecutive frame-to-frame failures
        kf_failures = 0
        recent_steps = []    # accepted frame-to-frame steps (walking speed reference)
        roi = self._roi_rect
        roi_c = np.array([0.5 * (roi[0] + roi[2]), 0.5 * (roi[1] + roi[3]), 1.0])

        def offset_of(M):
            return float((M @ roi_c)[0] - roi_c[0])
        debug_rows = []
        frame_idx = 0

        def new_segment(item):
            nonlocal seg, kf, candidate, pred_off, kf_failures, M_chain, chain_ok, scale_chain
            seg = {"keyframes": [item["img"]], "masks": [item["valid"]],
                   "transforms": [np.eye(3)], "frames": [item["frame_idx"]],
                   "step_scales": [None], "magnification": [1.0],
                   "pivots": [None], "scale_locked": [False]}
            segments.append(seg)
            kf, candidate, pred_off, kf_failures = item, None, 0.0, 0
            M_chain, chain_ok, scale_chain = np.eye(3), True, 1.0

        def commit(item, uncertain=False):
            """Makes `item` the new keyframe; re-expresses the running chain w.r.t. it."""
            nonlocal kf, candidate, kf_failures, M_chain, pred_off, scale_chain
            if self.use_orientation:
                item["M"] = self._dense_refine(
                    (kf["img"], kf["valid"]), (item["img"], item["valid"]), item["M"],
                    search_ratio=0.35 if uncertain else 0.15,
                )
            seg["keyframes"].append(item["img"])
            seg["masks"].append(item["valid"])
            seg["transforms"].append(seg["transforms"][-1] @ item["M"])
            seg["frames"].append(item["frame_idx"])
            # The model is translation-only, so each strip keeps the size it was filmed
            # at: magnification = object size in this keyframe / in keyframe 0.
            s = item.get("scale")
            seg["step_scales"].append(s)
            seg["pivots"].append(item.get("pivot"))
            seg["scale_locked"].append(True)
            seg["magnification"].append(seg["magnification"][-1] / s if s else seg["magnification"][-1])
            if s:
                scale_chain /= s
            M_chain = np.linalg.inv(item["M"]) @ M_chain
            pred_off = offset_of(M_chain)
            kf, candidate, kf_failures = item, None, 0

        while True:
            if not cap.grab():
                break
            if frame_idx % check_interval != 0:
                frame_idx += 1
                continue
            ret, frame = cap.retrieve()
            if not ret:
                break
            timestamp_ms = cap.get(cv2.CAP_PROP_POS_MSEC)
            if not np.isfinite(timestamp_ms) or (timestamp_ms == 0.0 and frame_idx > 0):
                timestamp_ms = 1000.0 * frame_idx / self.video_fps

            img, valid = self._prepare_frame(frame, timestamp_ms)
            pts, des = self._detect(img, valid)
            item = {"img": img, "valid": valid, "feat": (pts, des), "frame_idx": frame_idx}
            row = {"frame_index": frame_idx, "timestamp_ms": round(timestamp_ms, 1),
                   "ff_dx": "", "pred_offset": "", "kf_dx": "", "kf_inliers": "",
                   "kf_scale": "", "magnification": "", "decision": "",
                   "segment": len(segments)}

            if seg is None:
                new_segment(item)
                prev_feat = item["feat"]
                row["decision"] = "first_keyframe"
            else:
                # 1) frame-to-frame motion (prediction)
                ref_speed = float(np.median(recent_steps[-15:])) if len(recent_steps) >= 5 else None
                ff = self._register(prev_feat, item["feat"], ref_speed=ref_speed)
                if ff is not None and ff["dx"] * direction > -0.5 * min_step:
                    M_ff = ff["M"]
                    if ff["scale"]:
                        scale_chain *= ff["scale"]
                    recent_steps.append(ff["dx"])
                    velocity = ff["dx"] if velocity is None else 0.5 * velocity + 0.5 * ff["dx"]
                    row["ff_dx"] = round(ff["dx"], 1)
                    ff_failures = 0
                else:
                    M_ff = np.eye(3)
                    M_ff[0, 2] = velocity if velocity is not None else 0.0
                    row["ff_dx"] = "fail"
                    ff_failures += 1
                    chain_ok = False
                M_chain = M_chain @ M_ff
                pred_off = offset_of(M_chain)
                prev_feat = item["feat"]
                row["pred_offset"] = round(pred_off, 1)

                if pred_off * direction < 0.3 * min_step and chain_ok:
                    row["decision"] = "tracking"
                else:
                    # 2) direct registration to the last keyframe
                    reg = self._register(kf["feat"], item["feat"], prior=pred_off)
                    if reg is None and not chain_ok:
                        # The prediction includes guessed (velocity) steps and may have
                        # drifted: gating the planes on it would reject the true match
                        # for good. Retry choosing the plane by walking speed instead.
                        reg = self._register(kf["feat"], item["feat"], ref_speed=ref_speed)
                    ok = trusted = False
                    if reg is not None:
                        row["kf_dx"] = round(reg["dx"], 1)
                        row["kf_inliers"] = reg["inliers"]
                        if reg["scale"]:
                            row["kf_scale"] = round(reg["scale"], 5)
                        tol = max(0.35 * abs(pred_off), 10.0 * self.px)
                        consistent = abs(reg["dx"] - pred_off) <= tol
                        # After a frame-to-frame failure the prediction is a guess: a
                        # well-supported direct match wins (also when walking backwards).
                        trusted = consistent or (not chain_ok and reg["inliers"] >= 20)
                        ok = trusted and reg["dx"] * direction > 0
                    if trusted and reg["scale"]:
                        scale_chain = reg["scale"]
                    if trusted and not ok:
                        M_chain, chain_ok = reg["M"].copy(), True
                        pred_off = reg["dx"]
                        row["decision"] = "behind_keyframe"
                    elif ok:
                        M_chain, chain_ok = reg["M"].copy(), True
                        pred_off = reg["dx"]
                        item["M"], item["dx"], item["scale"] = reg["M"], reg["dx"], reg["scale"]
                        item["pivot"] = reg["pivot"]
                        if reg["dx"] * direction >= min_step:
                            commit(item)
                            row["decision"] = "keyframe_selected"
                        else:
                            candidate = item
                            kf_failures = 0
                            row["decision"] = "candidate"
                    else:
                        kf_failures += 1
                        if chain_ok and pred_off * direction >= min_step:
                            # Direct match failed (e.g. low pile, mostly background) but every
                            # frame-to-frame step was measured: place the keyframe by chaining.
                            item["M"], item["dx"], item["scale"] = M_chain.copy(), pred_off, scale_chain
                            commit(item, uncertain=True)
                            row["decision"] = "keyframe_chained"
                        elif candidate is not None and candidate["dx"] * direction >= 0.25 * min_step:
                            commit(candidate)
                            row["decision"] = "keyframe_from_candidate"
                        elif ff_failures > self.max_failed_samples or (
                            not chain_ok and pred_off * direction > self.segment_break_px
                        ):
                            self._warn(
                                f"tracking lost at frame {frame_idx} "
                                f"(t={timestamp_ms / 1000:.1f}s, predicted offset {pred_off:.0f}px): "
                                f"starting segment {len(segments) + 1}"
                            )
                            new_segment(item)
                            row["decision"] = "segment_break"
                            row["segment"] = len(segments)
                        else:
                            row["decision"] = "kf_registration_failed"

            if self.debug_dir:
                roi_view = img.copy()
                rx1, ry1, rx2, ry2 = self._roi_rect
                cv2.rectangle(roi_view, (rx1, ry1), (rx2, ry2), (0, 255, 0), 2)
                self._debug_write("frames", f"frame_{frame_idx:06d}.jpg", img)
                self._debug_write("rois", f"roi_{frame_idx:06d}.jpg", roi_view)
            if row["decision"].startswith("keyframe"):
                row["magnification"] = round(seg["magnification"][-1], 5)
            debug_rows.append(row)
            frame_idx += 1

        cap.release()
        # Commit a trailing candidate so the end of the pile is not lost.
        if candidate is not None and candidate["dx"] * direction >= 0.25 * min_step:
            commit(candidate)

        self._debug_log(
            "frame_decisions.csv", debug_rows,
            ["frame_index", "timestamp_ms", "ff_dx", "pred_offset", "kf_dx", "kf_inliers",
             "kf_scale", "magnification", "decision", "segment"],
        )
        return segments

    def _correct_scale(self, seg):
        """
        Puts every strip at the same px/cm. Motion is estimated with the scale locked
        between keyframes (robust), so a strip filmed closer to the pile is larger than
        one filmed farther away. Here the scale measured at each locked step is
        cleaned (outliers and missing values -> local median), its cumulative log is
        smoothed over a few keyframes, and each step transform M_k (keyframe k ->
        keyframe k-1, rigid, exact at the pivot) becomes the similarity M_k @ S(pivot, s_k).
        The panorama is then expressed at the median magnification, so its size stays
        close to the uncorrected one. Adds 'magnification_smoothed' and 'applied_scale'.
        """
        n = len(seg["transforms"])
        locked = np.array(seg.get("scale_locked", [False] * n), bool)
        if n < 3 or not locked.any():
            return
        log_s = np.array([np.log(s) if s else np.nan for s in seg["step_scales"]], float)
        log_s[~locked] = np.nan
        # Outliers / missing steps -> median of the neighbouring locked steps.
        clean = np.zeros(n)
        for k in np.where(locked)[0]:
            lo, hi = max(1, k - SCALE_STEP_WINDOW), min(n, k + SCALE_STEP_WINDOW + 1)
            near = log_s[lo:hi][np.isfinite(log_s[lo:hi])]
            if near.size == 0:
                continue
            med = float(np.median(near))
            mad = max(1.4826 * float(np.median(np.abs(near - med))), SCALE_STEP_MIN_SIGMA)
            v = log_s[k]
            clean[k] = v if np.isfinite(v) and abs(v - med) <= 3.0 * mad else med
        log_m = -np.cumsum(clean)  # log magnification (unlocked steps contribute 0)
        # Gaussian smoothing over keyframes; lead-in keyframes (before the first locked
        # step) keep their value, the lead-in already used its measured scale.
        first = int(np.argmax(locked)) - 1
        idx = np.arange(first, n)
        w = np.exp(-0.5 * ((idx[:, None] - idx[None, :]) / SCALE_SMOOTH_KEYFRAMES) ** 2)
        smooth = log_m.copy()
        smooth[first:] = (w @ log_m[first:]) / w.sum(axis=1)
        mag = np.exp(smooth)
        if mag.max() / mag.min() > SCALE_MAX_CORRECTION:
            self._warn(
                f"measured scale change {mag.max() / mag.min():.2f}x is implausible: "
                f"scale not corrected"
            )
            return
        self._apply_magnification(seg, mag, first)

    def _apply_magnification(self, seg, mag, first):
        """Rescales keyframe k by median(mag) / mag[k]: each scale-locked step M_k
        (keyframe k -> k-1, exact at its pivot) becomes M_k @ S(pivot, mag[k-1]/mag[k]).
        Keyframes before `first` (legacy lead-in) keep their transforms."""
        n = len(seg["transforms"])
        locked = np.array(seg.get("scale_locked", [False] * n), bool)
        mag = np.asarray(mag, float)
        ref = float(np.median(mag[first:]))
        T_new = [seg["transforms"][0].copy()]
        for k in range(1, n):
            M = np.linalg.inv(seg["transforms"][k - 1]) @ seg["transforms"][k]
            if locked[k]:
                s_k = mag[k - 1] / mag[k]
                p = seg["pivots"][k]
                px, py = (p if p is not None else self._scale_pivot_fallback())
                S = np.array([[s_k, 0.0, (1 - s_k) * px], [0.0, s_k, (1 - s_k) * py],
                              [0.0, 0.0, 1.0]])
                M = M @ S
            T_new.append(T_new[-1] @ M)
        # T_k now scales keyframe k by mag[first] / mag[k]: bring it to ref / mag[k].
        g = ref / mag[first]
        G = np.diag([g, g, 1.0])
        seg["transforms"] = [G @ T for T in T_new]
        seg["magnification_smoothed"] = mag.tolist()
        seg["applied_scale"] = (ref / mag).tolist()

    def apply_scale_correction(self, seg, method=None):
        """Applies the scale correction `method` (default self.scale_method) to `seg`."""
        method = method or self.scale_method
        if method == "none":
            return
        if method == "chain":
            self._correct_scale(seg)
            return
        n = len(seg["transforms"])
        locked = np.array(seg.get("scale_locked", [False] * n), bool)
        if n < 3 or not locked.any():
            return
        first = int(np.argmax(locked)) - 1
        if "pair_scales" not in seg:
            seg["pair_scales"] = self._measure_pair_scales(seg, first)
        mag, unc = self._solve_magnification(n, first, seg["pair_scales"], method)
        if mag.max() / mag.min() > SCALE_MAX_CORRECTION:
            self._warn(
                f"measured scale change {mag.max() / mag.min():.2f}x is implausible: "
                f"scale not corrected"
            )
            return
        self._apply_magnification(seg, mag, first)
        seg["magnification_smoothed"] = mag.tolist()
        seg["scale_uncertainty"] = unc

    def _scale_features(self, img, valid):
        """SIFT features inside the motion ROI, for the pairwise scale measurements."""
        if not hasattr(self, "_scale_sift"):
            self._scale_sift = cv2.SIFT_create(nfeatures=SCALE_PAIR_FEATURES)
        x1, y1, x2, y2 = self._roi_rect
        mask = np.zeros(img.shape[:2], np.uint8)
        mask[max(0, y1):y2, max(0, x1):x2] = 255
        k = np.ones((2 * self.mask_erode_px + 1, 2 * self.mask_erode_px + 1), np.uint8)
        mask = cv2.bitwise_and(mask, cv2.erode(valid, k))
        kp, des = self._scale_sift.detectAndCompute(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY), mask)
        if not kp or des is None:
            return np.empty((0, 2), np.float32), None
        return cv2.KeyPoint_convert(kp), des

    def _measure_pair_scales(self, seg, first):
        """
        Magnification ratio between every pair of keyframes (j, k), j < k <= j +
        SCALE_PAIR_MAX_GAP, that still overlap. Matches are gated by the position the
        current (scale-locked) transforms predict, which keeps the woodpile layer, then
        an affine fit gives a_x, a_y and a similarity fit on its inliers the isotropic
        scale. Each pair: log(mag_k / mag_j) for the three estimators + inlier count.
        """
        kfs, masks, T = seg["keyframes"], seg["masks"], seg["transforms"]
        n = len(kfs)
        feats = [self._scale_features(kfs[k], masks[k]) if k >= first else None for k in range(n)]
        matcher = cv2.BFMatcher(cv2.NORM_L2)
        tol = 0.04 * kfs[0].shape[1]
        pairs = []
        for k in range(first + 1, n):
            pk, dk = feats[k]
            if dk is None or len(dk) < SCALE_PAIR_MIN_INLIERS:
                continue
            for j in range(max(first, k - SCALE_PAIR_MAX_GAP), k):
                pj, dj = feats[j]
                if dj is None or len(dj) < SCALE_PAIR_MIN_INLIERS:
                    continue
                P = np.linalg.inv(T[j]) @ T[k]  # keyframe k -> keyframe j
                q, t = [], []
                for pair in matcher.knnMatch(dk, dj, k=2):
                    if len(pair) == 2 and pair[0].distance < 0.8 * pair[1].distance:
                        q.append(pair[0].queryIdx)
                        t.append(pair[0].trainIdx)
                if len(q) < SCALE_PAIR_MIN_INLIERS:
                    continue
                src, dst = pk[q].astype(np.float64), pj[t].astype(np.float64)
                pred = src @ P[:2, :2].T + P[:2, 2]
                keep = np.linalg.norm(dst - pred, axis=1) < tol
                if keep.sum() < SCALE_PAIR_MIN_INLIERS:
                    continue
                src, dst = src[keep], dst[keep]
                A, inl = cv2.estimateAffine2D(
                    src, dst, method=cv2.RANSAC, ransacReprojThreshold=self.ransac_thr,
                    maxIters=4000, confidence=0.999,
                )
                if A is None or inl is None or inl.sum() < SCALE_PAIR_MIN_INLIERS:
                    continue
                inl = inl.ravel() == 1
                Ms, _ = cv2.estimateAffinePartial2D(src[inl], dst[inl], method=cv2.LMEDS)
                a_x = float(np.hypot(A[0, 0], A[1, 0]))
                a_y = float(np.hypot(A[0, 1], A[1, 1]))
                if Ms is None or a_x <= 0 or a_y <= 0:
                    continue
                s_iso = float(np.hypot(Ms[0, 0], Ms[1, 0]))
                pairs.append({
                    "j": j, "k": k, "n": int(inl.sum()),
                    "dist": float(np.log(a_x) - 2.0 * np.log(a_y)),  # see _distance_scale
                    "iso": float(-np.log(s_iso)),
                    "vert": float(-np.log(a_y)),
                })
        return pairs

    def _solve_magnification(self, n, first, pairs, method):
        """
        Log magnification L_k of every keyframe from the pairwise ratios
        L_k - L_j = r_jk: weighted (sqrt inliers) least squares with Huber IRLS, a weak
        prior L_k = L_k-1 so keyframes without measurements follow their neighbours, and
        L_first = 0. Returns (mag, 1-sigma uncertainty of L_k - L_median per keyframe,
        or None when the system has no redundancy).
        """
        key = {"multi": "dist", "anchor": "dist", "multi_trend": "dist",
               "multi_iso": "iso", "multi_vert": "vert"}[method]
        if method == "anchor":
            by = {(p["j"], p["k"]): p for p in pairs}
            chosen, r = [], first
            for k in range(first + 1, n):
                if (r, k) not in by:
                    r = k - 1  # the reference no longer overlaps: the newest keyframe takes over
                if (r, k) in by:
                    chosen.append(by[(r, k)])
            pairs = chosen
        m = n - first
        rows, rhs, w = [], [], []
        for p in pairs:
            a = np.zeros(m)
            a[p["k"] - first], a[p["j"] - first] = 1.0, -1.0
            rows.append(a)
            rhs.append(p[key])
            w.append(np.sqrt(p["n"]))
        n_meas = len(rows)
        w_prior = 1e-3 * (np.median(w) if w else 1.0)
        for k in range(1, m):
            a = np.zeros(m)
            a[k], a[k - 1] = 1.0, -1.0
            rows.append(a)
            rhs.append(0.0)
            w.append(w_prior)
        a = np.zeros(m)
        a[0] = 1.0
        rows.append(a)
        rhs.append(0.0)
        w.append(1e3 * (np.median(w[:n_meas]) if n_meas else 1.0))
        A, b, w0 = np.array(rows), np.array(rhs), np.array(w)
        wr = w0.copy()
        for _ in range(8):
            L = np.linalg.lstsq(A * wr[:, None], b * wr, rcond=None)[0]
            e = (A @ L - b) * w0
            if n_meas <= m - 1:
                break
            sc = 1.4826 * np.median(np.abs(e[:n_meas])) + 1e-9
            hub = np.minimum(1.0, 1.5 * sc / np.maximum(np.abs(e[:n_meas]), 1e-12))
            wr = w0.copy()
            wr[:n_meas] *= np.sqrt(hub)
        unc = None
        dof = n_meas - (m - 1)
        if dof > 0:
            e = (A @ L - b) * wr
            sigma2 = float(np.sum(e[:n_meas] ** 2) / dof)
            cov = sigma2 * np.linalg.pinv((A * wr[:, None]).T @ (A * wr[:, None]))
            ref = int(np.argsort(L)[len(L) // 2])
            var = np.diag(cov) + cov[ref, ref] - 2 * cov[:, ref]
            unc = np.concatenate([np.full(first, np.nan), np.sqrt(np.maximum(var, 0))]).tolist()
        if method == "multi_trend":
            # Local linear (not Gaussian mean) smoothing: unbiased at the ends of the walk.
            idx = np.arange(m, dtype=float)
            g = np.exp(-0.5 * ((idx[:, None] - idx[None, :]) / SCALE_TREND_KEYFRAMES) ** 2)
            Ls = np.empty(m)
            for i in range(m):
                X = np.stack([np.ones(m), idx - i], 1) * np.sqrt(g[i])[:, None]
                Ls[i] = np.linalg.lstsq(X, L * np.sqrt(g[i]), rcond=None)[0][0]
            L = Ls
        full = np.concatenate([np.full(first, L[0]), L])
        return np.exp(full), unc

    def _scale_pivot_fallback(self):
        """ROI centre (processing image), for steps without a measured pivot."""
        if self.use_legacy:
            x1, y1, x2, y2 = self._get_roi_bounds((self.resize_height, self.resize_width))
        else:
            x1, y1, x2, y2 = self._roi_rect
        return 0.5 * (x1 + x2), 0.5 * (y1 + y2)

    def extract_and_align_keyframes(self):
        """
        Returns a list of segments; each segment is a dict with keyframes, transforms
        (keyframe -> segment canvas) and validity masks. A new segment is started, with
        a warning, only when registration to the last keyframe is lost for good.
        Without orientation data the original (legacy) motion estimation is used.
        """
        segments = self._extract_legacy() if self.use_legacy else self._extract_sensor()
        kept = []
        for i, s in enumerate(segments):
            if len(s["keyframes"]) < 2:
                if len(segments) > 1:
                    self._warn(f"segment {i + 1} has a single keyframe and was dropped")
                continue
            kept.append(s)
        if self.correct_scale:
            for s in kept:
                self.apply_scale_correction(s)
        counts = ", ".join(str(len(s["keyframes"])) for s in kept) or "0"
        print(f"Selected keyframes per segment: {counts}")
        if not kept:
            raise ValueError(
                "Need at least 2 keyframes to stitch: check --direction and the debug CSV."
            )
        if len(kept) > 1:
            self._warn(f"output split into {len(kept)} segments")
        return kept

    # ------------------------------------------------------------------------------
    # Stitching
    # ------------------------------------------------------------------------------
    def _refine_overlap_alignment(self, canvas_ov, strip_ov, valid_ov):
        max_shift = max(2, int(round(4 * self.stitch_px)))
        _, y1, _, y2 = self._get_roi_bounds(valid_ov.shape)
        w = valid_ov.shape[1]
        if (y2 - y1) < 32 or w < (2 * max_shift + 12):
            return 0, 0
        if np.mean(valid_ov[y1:y2]) < 0.5:
            return 0, 0
        gray_c = cv2.cvtColor(canvas_ov[y1:y2], cv2.COLOR_BGR2GRAY)
        gray_s = cv2.cvtColor(strip_ov[y1:y2], cv2.COLOR_BGR2GRAY)
        tpl = gray_s[max_shift:-max_shift, max_shift:-max_shift]
        res = cv2.matchTemplate(gray_c, tpl, cv2.TM_CCOEFF_NORMED)
        _, max_val, _, max_loc = cv2.minMaxLoc(res)
        if max_val < 0.65:
            return 0, 0
        return int(max_loc[0] - max_shift), int(max_loc[1] - max_shift)

    @staticmethod
    def _find_optimal_vertical_seam(canvas_roi, strip_roi, valid_overlap):
        h, w = valid_overlap.shape
        if w <= 2:
            return np.zeros(h, dtype=np.int32)
        diff = cv2.absdiff(canvas_roi, strip_roi)
        diff_color = (
            (diff[:, :, 0].astype(np.int32) + diff[:, :, 1] + diff[:, :, 2]).astype(np.float32)
            * (1.0 / 3.0)
        )
        gray_c = cv2.cvtColor(canvas_roi, cv2.COLOR_BGR2GRAY)
        gray_s = cv2.cvtColor(strip_roi, cv2.COLOR_BGR2GRAY)
        grad_c = np.abs(cv2.Sobel(gray_c, cv2.CV_32F, 1, 0)) + np.abs(cv2.Sobel(gray_c, cv2.CV_32F, 0, 1))
        grad_s = np.abs(cv2.Sobel(gray_s, cv2.CV_32F, 1, 0)) + np.abs(cv2.Sobel(gray_s, cv2.CV_32F, 0, 1))
        diff_grad = np.abs(grad_c - grad_s)
        edge_strength = (grad_c + grad_s) * 0.5
        cost = (diff_color + 0.20 * diff_grad) / (1.0 + edge_strength / 40.0)
        x_norm = np.linspace(-1.0, 1.0, w, dtype=np.float32)
        cost += ((x_norm ** 4) * 18.0)[None, :]
        cost[~valid_overlap] = 1e6

        dp = cost.copy()
        backtrack = np.zeros((h, w), dtype=np.int32)
        row_pad = np.full(w + 2, np.inf, dtype=np.float32)
        l_view, c_view, r_view = row_pad[:-2], row_pad[1:-1], row_pad[2:]
        x_idx = np.arange(w, dtype=np.int32)
        for y in range(1, h):
            c_view[:] = dp[y - 1]
            left_cand = l_view + 1.0
            left_better = left_cand < c_view
            best_val = np.where(left_better, left_cand, c_view)
            best_dir = np.where(left_better, -1, 0)
            right_cand = r_view + 1.0
            right_better = right_cand < best_val
            best_val = np.where(right_better, right_cand, best_val)
            best_dir = np.where(right_better, 1, best_dir)
            dp[y] += best_val
            backtrack[y] = x_idx + best_dir
        seam_x = np.zeros(h, dtype=np.int32)
        seam_x[-1] = int(np.argmin(dp[-1]))
        for y in range(h - 1, 0, -1):
            seam_x[y - 1] = backtrack[y, seam_x[y]]
        return seam_x

    def _record_strip_polygon(self, idx, warped_mask, bx1, by1, T_local):
        contours, _ = cv2.findContours(
            warped_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE, offset=(bx1, by1)
        )
        T_canvas = T_local.copy()
        T_canvas[0, 2] += bx1
        T_canvas[1, 2] += by1
        self.strip_polygons.append(
            {
                "keyframe_idx": idx,
                "polygons": [c.reshape(-1, 2).tolist() for c in contours],
                "affine_to_canvas": T_canvas.tolist(),  # keyframe -> canvas (2x3)
            }
        )

    def _strip_center_for(self, valid_mask, half_width):
        """Perpendicular-view column, moved inside the valid area if needed."""
        h, w = valid_mask.shape
        _, y1, _, y2 = self._roi_rect
        cols = np.mean(valid_mask[max(0, y1):y2] > 0, axis=0) > 0.9
        c = self.strip_center_x
        idx = np.where(cols)[0]
        if len(idx) == 0:
            return int(round(c))
        lo, hi = idx[0] + half_width, idx[-1] - half_width
        if lo > hi:
            return int(round(0.5 * (idx[0] + idx[-1])))
        return int(round(np.clip(c, lo, hi)))

    def stitch_strips(self, keyframes, transforms, keyframe_valid_masks=None,
                      first_is_lead_in=False):
        """first_is_lead_in: keyframe 0 was taken while approaching the pile (lead-in). The
        second keyframe then extends to its own frame edge and keyframe 0 only fills what
        lies beyond it, so the parallax between the two never falls on the logs."""
        if len(keyframes) < 2:
            raise ValueError("Need at least 2 keyframes to stitch.")
        if keyframe_valid_masks is not None and len(keyframe_valid_masks) != len(keyframes):
            raise ValueError("Each keyframe must have exactly one validity mask.")
        for idx, frame in enumerate(keyframes):
            self._debug_write("frames", f"keyframe_{idx:04d}.jpg", frame)

        self.strip_polygons = []
        h, w = keyframes[0].shape[:2]
        n_frames = len(transforms)
        cx0 = self.strip_center_x

        if self.use_orientation:
            # The IMU already removed rotation: levelling the chain would rotate the logs.
            R_level = np.eye(3)
        else:
            centers = np.array([T @ np.array([cx0, h / 2.0, 1.0]) for T in transforms])
            slope = np.arctan2(centers[-1, 1] - centers[0, 1], centers[-1, 0] - centers[0, 0])
            if abs(slope) > np.pi / 2:
                slope -= np.sign(slope) * np.pi
            ca, sa = np.cos(-slope), np.sin(-slope)
            R_level = np.array([[ca, -sa, 0.0], [sa, ca, 0.0], [0.0, 0.0, 1.0]])
        transforms = [R_level @ T for T in transforms]
        leveled_cx = [float((T @ np.array([cx0, h / 2.0, 1.0]))[0]) for T in transforms]
        is_ltr = leveled_cx[-1] >= leveled_cx[0]

        # Strip half-width grows when two keyframes are far apart, so strips always overlap.
        overlap_margin = 2 * self.feather_px + 8 * self.stitch_px
        gaps = np.abs(np.diff(leveled_cx))
        bounds = []
        for idx in range(n_frames):
            g = max(gaps[idx - 1] if idx > 0 else 0.0, gaps[idx] if idx < n_frames - 1 else 0.0)
            hw = int(round(max(self.strip_half_width, 0.5 * g + overlap_margin)))
            mask = keyframe_valid_masks[idx] if keyframe_valid_masks is not None else np.full((h, w), 255, np.uint8)
            c = self._strip_center_for(mask, hw)
            x_min, x_max = max(0, c - hw), min(w, c + hw)
            if idx == 0:
                x_min, x_max = (0, x_max) if is_ltr else (x_min, w)
            elif idx == n_frames - 1:
                x_min, x_max = (x_min, w) if is_ltr else (0, x_max)
            bounds.append((x_min, x_max))

        if first_is_lead_in and n_frames >= 2:
            # Edge of keyframe 1's frame (on the side of keyframe 0) in keyframe 0 coordinates.
            edge = 0.0 if is_ltr else float(w)
            to_kf0 = np.linalg.inv(transforms[0]) @ transforms[1]
            xs = (to_kf0 @ np.array([[edge, edge], [0.0, float(h)], [1.0, 1.0]]))[0]
            seam_room = 3 * overlap_margin
            if is_ltr:
                x_max0 = int(np.clip(np.ceil(xs.max()) + seam_room, 1, w))
                bounds[0] = (0, x_max0)
                bounds[1] = (0, bounds[1][1])
            else:
                x_min0 = int(np.clip(np.floor(xs.min()) - seam_room, 0, w - 1))
                bounds[0] = (x_min0, w)
                bounds[1] = (bounds[1][0], w)

        all_corners = []
        for (x_min, x_max), T in zip(bounds, transforms):
            corners = np.array(
                [[x_min, 0, 1], [x_max, 0, 1], [x_max, h, 1], [x_min, h, 1]], dtype=np.float64
            ).T
            all_corners.append((T @ corners)[:2].T)
        all_corners = np.vstack(all_corners)
        min_x, min_y = np.floor(all_corners.min(axis=0)).astype(int) - 16
        max_x, max_y = np.ceil(all_corners.max(axis=0)).astype(int) + 16
        offset_M = np.array([[1.0, 0.0, -min_x], [0.0, 1.0, -min_y], [0.0, 0.0, 1.0]])

        canvas_w, canvas_h = max_x - min_x, max_y - min_y
        canvas = np.zeros((canvas_h, canvas_w, 3), dtype=np.uint8)
        canvas_mask = np.zeros((canvas_h, canvas_w), dtype=np.uint8)
        erode_kernel = np.ones((3, 3), np.uint8)

        sigma = max(8.0 * self.stitch_px, float(self.feather_px) * 2.5)
        ksize = int(sigma * 3.0) | 1
        trans_w = max(16.0 * self.stitch_px, sigma * 2.0)
        high_w = max(1.0, float(self.feather_px) * 0.4)
        max_corr = 12.0 * self.stitch_px

        cum_dx_corr, cum_dy_corr = 0.0, 0.0
        self._debug_write("canvas", "canvas_0000_initial.png", canvas)

        for idx, (frame, T) in enumerate(zip(keyframes, transforms)):
            T_final = (offset_M @ T)[:2].copy()
            T_final[0, 2] += cum_dx_corr
            T_final[1, 2] += cum_dy_corr

            x_min, x_max = bounds[idx]
            src_mask = np.zeros((h, w), dtype=np.uint8)
            src_mask[:, x_min:x_max] = 255
            if keyframe_valid_masks is not None:
                cv2.bitwise_and(src_mask, keyframe_valid_masks[idx], dst=src_mask)

            corners = np.array(
                [[x_min, 0, 1], [x_max, 0, 1], [x_max, h, 1], [x_min, h, 1]], dtype=np.float64
            )
            wc = (T_final @ corners.T).T
            bx1 = max(0, int(np.floor(wc[:, 0].min())) - 6)
            by1 = max(0, int(np.floor(wc[:, 1].min())) - 6)
            bx2 = min(canvas_w, int(np.ceil(wc[:, 0].max())) + 6)
            by2 = min(canvas_h, int(np.ceil(wc[:, 1].max())) + 6)
            bw, bh = bx2 - bx1, by2 - by1
            if bw <= 0 or bh <= 0:
                self._warn(f"keyframe {idx} falls outside the canvas and was skipped")
                continue

            T_local = T_final.copy()
            T_local[0, 2] -= bx1
            T_local[1, 2] -= by1
            warped_strip = cv2.warpAffine(frame, T_local, (bw, bh), flags=cv2.INTER_LINEAR)
            warped_mask = cv2.warpAffine(src_mask, T_local, (bw, bh), flags=cv2.INTER_NEAREST)
            warped_mask = cv2.erode(warped_mask, erode_kernel, iterations=1)

            c_roi = canvas[by1:by2, bx1:bx2]
            cm_roi = canvas_mask[by1:by2, bx1:bx2]
            overlap = (cm_roi > 0) & (warped_mask > 0)
            if self.debug_dir:
                overlay = c_roi.copy()
                w_valid = warped_mask > 0
                overlay[w_valid] = cv2.addWeighted(c_roi[w_valid], 0.5, warped_strip[w_valid], 0.5, 0)
                self._debug_write(
                    "overlaps", f"overlap_{idx:04d}.jpg", np.hstack((c_roi, warped_strip, overlay))
                )

            if not np.any(overlap):
                if idx > 0:
                    self._warn(f"keyframe {idx} does not overlap the canvas (gap in the output)")
                write_mask = warped_mask > 0
                c_roi[write_mask] = warped_strip[write_mask]
                cm_roi[write_mask] = 255
                self._debug_write("canvas", f"canvas_{idx + 1:04d}.png", canvas)
                self._record_strip_polygon(idx, warped_mask, bx1, by1, T_local)
                continue

            ov_cols = np.where(np.any(overlap, axis=0))[0]
            ox1, ox2 = int(ov_cols[0]), int(ov_cols[-1] + 1)
            dx_r, dy_r = self._refine_overlap_alignment(
                c_roi[:, ox1:ox2], warped_strip[:, ox1:ox2], overlap[:, ox1:ox2]
            )
            if dx_r != 0 or dy_r != 0:
                new_dx = float(np.clip(cum_dx_corr + dx_r, -max_corr, max_corr))
                new_dy = float(np.clip(cum_dy_corr + dy_r, -max_corr, max_corr))
                T_local[0, 2] += new_dx - cum_dx_corr
                T_local[1, 2] += new_dy - cum_dy_corr
                cum_dx_corr, cum_dy_corr = new_dx, new_dy
                warped_strip = cv2.warpAffine(frame, T_local, (bw, bh), flags=cv2.INTER_LINEAR)
                warped_mask = cv2.warpAffine(src_mask, T_local, (bw, bh), flags=cv2.INTER_NEAREST)
                warped_mask = cv2.erode(warped_mask, erode_kernel, iterations=1)
                overlap = (cm_roi > 0) & (warped_mask > 0)
                if not np.any(overlap):
                    write_mask = warped_mask > 0
                    c_roi[write_mask] = warped_strip[write_mask]
                    cm_roi[write_mask] = 255
                    self._record_strip_polygon(idx, warped_mask, bx1, by1, T_local)
                    continue
                ov_cols = np.where(np.any(overlap, axis=0))[0]
                ox1, ox2 = int(ov_cols[0]), int(ov_cols[-1] + 1)

            self._record_strip_polygon(idx, warped_mask, bx1, by1, T_local)

            c_slice = c_roi[:, ox1:ox2]
            s_slice = warped_strip[:, ox1:ox2]
            both_valid = overlap[:, ox1:ox2]
            if np.any(both_valid):
                mean_c = np.mean(c_slice[both_valid])
                mean_s = np.mean(s_slice[both_valid])
                if mean_s > 10.0:
                    gain = np.clip(mean_c / mean_s, 0.90, 1.10)
                    if abs(gain - 1.0) > 0.01:
                        warped_strip = cv2.convertScaleAbs(warped_strip, alpha=float(gain), beta=0)
                        s_slice = warped_strip[:, ox1:ox2]

            seam_x = self._find_optimal_vertical_seam(c_slice, s_slice, both_valid)
            seam_x_full = seam_x + ox1
            if self.debug_dir:
                seam_view = np.hstack((c_slice, s_slice, cv2.addWeighted(c_slice, 0.5, s_slice, 0.5, 0)))
                offset_x = 2 * (ox2 - ox1)
                for y, x in enumerate(seam_x):
                    cv2.line(seam_view, (int(x + offset_x), y), (int(x + offset_x), y), (0, 0, 255), 1)
                self._debug_write("seams", f"seam_{idx:04d}.jpg", seam_view)

            only_new = (cm_roi == 0) & (warped_mask > 0)
            c_roi[only_new] = warped_strip[only_new]

            new_is_right = (leveled_cx[idx] >= leveled_cx[idx - 1]) if idx > 0 else True
            x_grid = np.arange(ox1, ox2, dtype=np.int32)[None, :]
            dist_from_seam = x_grid - seam_x_full[:, None]
            if not new_is_right:
                dist_from_seam = -dist_from_seam

            mask_f = both_valid.astype(np.float32)
            mask_blur = np.maximum(cv2.GaussianBlur(mask_f, (ksize, ksize), sigma)[:, :, None], 1e-4)
            c_f = c_slice.astype(np.float32)
            s_f = s_slice.astype(np.float32)
            low_c = cv2.GaussianBlur(c_f * mask_f[:, :, None], (ksize, ksize), sigma) / mask_blur
            low_s = cv2.GaussianBlur(s_f * mask_f[:, :, None], (ksize, ksize), sigma) / mask_blur
            high_c = c_f - low_c
            high_s = s_f - low_s
            dist_f = dist_from_seam.astype(np.float32)
            alpha_low = np.clip(0.5 + dist_f / (2.0 * trans_w), 0.0, 1.0)[:, :, None]
            alpha_high = np.clip(0.5 + dist_f / (2.0 * high_w), 0.0, 1.0)[:, :, None]
            blended = np.clip(
                (1.0 - alpha_low) * low_c + alpha_low * low_s
                + (1.0 - alpha_high) * high_c + alpha_high * high_s,
                0, 255,
            ).astype(np.uint8)
            c_slice[both_valid] = blended[both_valid]
            cm_roi[warped_mask > 0] = 255
            self._debug_write("canvas", f"canvas_{idx + 1:04d}.png", canvas)

        return canvas, canvas_mask

    @staticmethod
    def crop_valid_interior(image, mask, trim_ratio=0.92):
        valid_cols = np.where(np.mean(mask > 0, axis=0) > 0.5)[0]
        if len(valid_cols) == 0:
            return image, (0, 0)
        x1, x2 = valid_cols[0], valid_cols[-1]
        sub_mask = mask[:, x1:x2] > 0
        valid_rows = np.where(np.mean(sub_mask, axis=1) >= trim_ratio)[0]
        if len(valid_rows) == 0:
            return image[:, x1:x2], (int(x1), 0)
        y1, y2 = valid_rows[0], valid_rows[-1]
        return image[y1:y2, x1:x2], (int(x1), int(y1))

    def strip_geometry(self, image_shape, crop_offset=(0, 0)):
        """Strip polygons and keyframe->image affines of the last stitched segment."""
        ox, oy = crop_offset
        strips = []
        for s in self.strip_polygons:
            T = np.array(s["affine_to_canvas"])
            T[0, 2] -= ox
            T[1, 2] -= oy
            strips.append(
                {
                    "keyframe_idx": s["keyframe_idx"],
                    "polygons": [[[x - ox, y - oy] for x, y in poly] for poly in s["polygons"]],
                    "affine": T.tolist(),
                }
            )
        return {
            "image_size": {"width": int(image_shape[1]), "height": int(image_shape[0])},
            "crop_offset": [ox, oy],
            "strips": strips,
        }

    @staticmethod
    def segment_path(path, index, n_segments, suffix=""):
        """
        'out.png' -> 'out.png' (one segment) or 'out_seg2.png' (several), with an
        optional suffix before the extension ('out_rect.png', 'out_seg2_rect.png').
        """
        if path is None:
            return None
        p = Path(path)
        seg = f"_seg{index + 1}" if n_segments > 1 else ""
        return str(p.with_name(f"{p.stem}{seg}{suffix}{p.suffix}"))

    # ------------------------------------------------------------------------------
    # Full-resolution rendering
    # ------------------------------------------------------------------------------
    def _make_renderer(self):
        """A Stitcher configured at the render width (same video, calibration and
        orientation), used only to prepare the keyframes and stitch them. Returns self
        when rendering at the processing width."""
        native_w = self.native_size[0]
        width = native_w if self.render_width is None else min(native_w, int(self.render_width))
        if width <= 0:
            return self
        if width == self.resize_width:
            return self
        with contextlib.redirect_stdout(io.StringIO()):
            renderer = Stitcher(
                self.video_path,
                sample_fps=self.sample_fps,
                resize_width=width,
                roi_y_range=self.roi_y_range,
                roi_x_range=self.roi_x_range,
                lock_scale=self.lock_scale,
                orientation_path=self.orientation_path or False,
                calibration_path=self.calibration_path or False,
                direction=self.direction,
                imu_offset_ms=self.imu_offset_ms,
                reference_orientation=self.reference_orientation,
                render_width=0,
            )
        renderer.warnings = []  # already reported by this instance
        print(
            f"Rendering at {renderer.virtual_size[0]}x{renderer.virtual_size[1]} "
            f"(motion estimated at {self.virtual_size[0]}x{self.virtual_size[1]})"
        )
        return renderer

    def _segments_for_renderer(self, segments, renderer):
        """Re-reads the keyframes through the renderer and maps the transforms from the
        processing image to the render image: T_render = S T S^-1, with S = K_r K_p^-1
        (both virtual cameras share the same rotation)."""
        S = renderer._virtual_camera_matrix @ np.linalg.inv(self._virtual_camera_matrix)
        S_inv = np.linalg.inv(S)
        # Keyframes already read for a previous render (scale experiments) are reused.
        frames = self.__dict__.setdefault("_render_frame_cache", {})
        wanted = {f for seg in segments for f in seg["frames"]} - frames.keys()
        if wanted:
            cap = cv2.VideoCapture(self.video_path)
            if not cap.isOpened():
                raise IOError(f"Could not open video: {self.video_path}")
            frame_idx, last = 0, max(wanted)
            try:
                while frame_idx <= last and cap.grab():
                    if frame_idx in wanted:
                        ok, frame = cap.retrieve()
                        if not ok:
                            break
                        timestamp_ms = cap.get(cv2.CAP_PROP_POS_MSEC)
                        if not np.isfinite(timestamp_ms) or (timestamp_ms == 0.0 and frame_idx > 0):
                            timestamp_ms = 1000.0 * frame_idx / self.video_fps
                        frames[frame_idx] = renderer._prepare_frame(frame, timestamp_ms)
                    frame_idx += 1
            finally:
                cap.release()
        missing = wanted - frames.keys()
        if missing:
            raise IOError(f"Could not re-read keyframes {sorted(missing)[:5]} at render size")
        out = []
        for seg in segments:
            seg = dict(seg)
            seg["keyframes"] = [frames[f][0] for f in seg["frames"]]
            seg["masks"] = [frames[f][1] for f in seg["frames"]]
            seg["transforms"] = [S @ T @ S_inv for T in seg["transforms"]]
            out.append(seg)
        return out

    # Spread of the keyframe magnification above which a warning is printed.
    SCALE_DRIFT_WARNING = 0.05

    def _report_scale(self, seg, strips, label, index):
        """Reports how much the object size (px per cm) changed along the walk.

        `magnification` = object size in a keyframe relative to the reference one, the
        chained product of the measured step scales. With correct_scale the strips were
        resized by `applied_scale` (see apply_scale_correction); otherwise each strip keeps the
        size it was filmed at and a single px/cm is not valid everywhere. With
        --debug-dir, writes keyframe_scale_segN.csv with the strip centre (x, y) in the
        stitched image.
        """
        mags = seg.get("magnification")
        if not mags or len(mags) < 2:
            return
        steps = seg["step_scales"]
        smooth = seg.get("magnification_smoothed")
        applied = seg.get("applied_scale")
        lo, hi = min(mags), max(mags)
        n_unmeasured = sum(
            s is None for s, lk in zip(steps[1:], seg.get("scale_locked", [True] * len(steps))[1:])
            if lk
        )
        extra = f", {n_unmeasured} step(s) without a scale measurement" if n_unmeasured else ""
        if applied is not None:
            unc = seg.get("scale_uncertainty")
            unc_txt = (f", 1-sigma uncertainty up to {100 * np.nanmax(unc):.1f}%"
                       if unc is not None else "")
            print(
                f"{label}scale corrected ({self.scale_method}): strips resized by "
                f"{min(applied):.3f}-{max(applied):.3f} (chained step magnification "
                f"{lo:.3f}-{hi:.3f}{extra}{unc_txt})"
            )
        else:
            print(f"{label}scale along the panorama: keyframe magnification {lo:.3f}-{hi:.3f}{extra}")
            if hi / lo - 1.0 > self.SCALE_DRIFT_WARNING:
                self._warn(
                    f"{label}object size varies by {100 * (hi / lo - 1):.0f}% along the panorama "
                    f"(scale correction off): a single px/cm is not valid everywhere"
                )
        if self.debug_dir is None:
            return
        centres = {}
        for s in strips["strips"]:
            polys = [np.asarray(p, np.float32) for p in s["polygons"] if len(p) >= 3]
            if not polys:
                continue
            m = cv2.moments(max(polys, key=lambda p: abs(cv2.contourArea(p))))
            if abs(m["m00"]) > 1e-9:
                centres[s["keyframe_idx"]] = (m["m10"] / m["m00"], m["m01"] / m["m00"])
        rows = []
        for k, (frame, step, mag) in enumerate(zip(seg["frames"], steps, mags)):
            cx, cy = centres.get(k, ("", ""))
            rows.append({
                "keyframe_idx": k,
                "frame_index": frame,
                "step_scale": "" if step is None else round(step, 5),
                "magnification": round(mag, 5),
                "magnification_smoothed": "" if smooth is None else round(smooth[k], 5),
                "applied_scale": "" if applied is None else round(applied[k], 5),
                "strip_center_x": cx if cx == "" else round(cx, 1),
                "strip_center_y": cy if cy == "" else round(cy, 1),
            })
        self._debug_log(
            f"keyframe_scale_seg{index + 1}.csv", rows,
            ["keyframe_idx", "frame_index", "step_scale", "magnification",
             "magnification_smoothed", "applied_scale", "strip_center_x", "strip_center_y"],
        )

    def run(self, output_path=None, rectify=False, apply_crop=False, strips_path=None):
        """
        Stitches the video and returns a single image: the rectified one if `rectify`
        is True (falling back to the plain stitch if rectification fails), otherwise
        the plain stitch. If the video had to be split into segments, the segment with
        the most keyframes is returned.
        Files written when output_path is given: <out>.png and <out>_rect.png
        ('_segN' is added when the video had to be split). strips_path optionally
        saves the strip geometry JSON.
        """
        segments = self.extract_and_align_keyframes()
        return self.render(segments, output_path, rectify, apply_crop, strips_path)

    def render(self, segments, output_path=None, rectify=False, apply_crop=False,
               strips_path=None):
        """Stitches already extracted (and scale-corrected) segments; see run()."""
        if getattr(self, "_renderer", None) is None:
            self._renderer = self._make_renderer()
        renderer = self._renderer
        if renderer is not self:
            segments = self._segments_for_renderer(segments, renderer)
        results = []
        n = len(segments)
        for i, seg in enumerate(segments):
            stitched, mask = renderer.stitch_strips(
                seg["keyframes"], seg["transforms"], seg["masks"],
                first_is_lead_in=seg.get("first_is_lead_in", False),
            )
            if renderer is not self:
                self.warnings.extend(renderer.warnings)
                renderer.warnings = []
            crop_offset = (0, 0)
            if apply_crop:
                stitched, crop_offset = self.crop_valid_interior(stitched, mask)
            strips = renderer.strip_geometry(stitched.shape, crop_offset)
            label = f"segment {i + 1}/{n}: " if n > 1 else ""
            self._report_scale(seg, strips, label, i)

            rectified = None
            if rectify:
                try:
                    from _rettifica import rectify_image
                    rectified = rectify_image(stitched, strips)
                except Exception as exc:  # rectification is optional: keep the stitch
                    self._warn(f"{label}rectification failed ({exc}); only the stitched image is saved")

            out_i = self.segment_path(output_path, i, n)
            # rect_i = self.segment_path(output_path, i, n, "_rect") if rectified is not None else None
            if out_i:
                Path(out_i).parent.mkdir(parents=True, exist_ok=True)
                cv2.imwrite(out_i, stitched)
                print(
                    f"Saved {out_i} ({label}frames {seg['frames'][0]}-{seg['frames'][-1]}, "
                    f"{len(seg['keyframes'])} keyframes)"
                )
            # if rect_i:
            #     cv2.imwrite(rect_i, rectified)
            #     print(f"Saved {rect_i}")
            strips_i = self.segment_path(strips_path, i, n)
            if strips_i:
                Path(strips_i).write_text(json.dumps(strips, indent=2))
                print(f"Saved strip geometry to {strips_i}")
            self._debug_write("canvas", f"final_seg{i + 1}.png", stitched)
            results.append((len(seg["keyframes"]), rectified if rectified is not None else stitched))
        best = max(range(n), key=lambda i: results[i][0])
        if n > 1:
            self._warn(f"returning segment {best + 1}/{n} (most keyframes)")
        if self.warnings:
            print(f"{len(self.warnings)} warning(s):")
            for message in self.warnings:
                print(f"  - {message}")
        return results[best][1]
