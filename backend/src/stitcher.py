import csv
import json
from pathlib import Path
import cv2
import numpy as np


CAPTURE_LAYOUT_PROFILES = {
    "landscape": {
        "roi_y_range": (0.20, 0.80),
        "roi_x_range": (0.25, 0.75),
        "min_step_width_ratio": 0.090,
    },
    "portrait": {
        "roi_y_range": (0.2, 0.8),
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
    ):
        """
        :param video_path: Path to the input video file.
        :param sample_fps: Rate at which to inspect video frames for motion.
        :param resize_width: Frame width for processing (defaults to min(native_w, 1080)).
        :param min_step_px: Minimum horizontal movement (in px) to trigger a new keyframe.
        :param roi_y_range: Vertical fraction (top, bottom) where the woodpile lies.
        :param roi_x_range: Horizontal fraction (left, right) to ignore extreme lens edges.
        :param lock_scale: If True, enforces a rigid Euclidean transform (scale=1.0).
        :param nfeatures: Max SIFT features inside the cropped woodpile ROI.
        :param orientation_path: Optional JSON file with timestamped camera-to-world quaternions.
        :param calibration_path: Optional OpenCV calibration JSON file.
        :param debug_dir: Optional directory for intermediate debug artifacts.
        :param direction: Motion direction: 'auto', 'left-to-right' (1), or 'right-to-left' (-1).
        """
        self.video_path = video_path
        self.debug_dir = Path(debug_dir) if debug_dir else None
        if self.debug_dir:
            for folder in ("frames", "rois", "overlaps", "seams", "canvas"):
                (self.debug_dir / folder).mkdir(parents=True, exist_ok=True)
        self.sample_fps = sample_fps
        self.lock_scale = lock_scale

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
        layout_profile = CAPTURE_LAYOUT_PROFILES[self.capture_layout]

        self.roi_y_range = layout_profile["roi_y_range"] if roi_y_range is None else roi_y_range
        self.roi_x_range = layout_profile["roi_x_range"] if roi_x_range is None else roi_x_range
        self._validate_roi_range("roi_y_range", self.roi_y_range)
        self._validate_roi_range("roi_x_range", self.roi_x_range)

        self.calibration_path = self._resolve_sidecar_path(calibration_path, ".calibration.json")
        self._native_camera_matrix, self._dist_coeffs = self._load_calibration(self.calibration_path)

        self.orientation_path = self._resolve_sidecar_path(orientation_path, ".orientation.json")
        self._orientation_samples, self._orientation_timestamps = self._load_orientation(
            self.orientation_path
        )
        self._reference_camera_to_world = None

        self.resize_width = resize_width if resize_width is not None else min(native_w, 850)
        resize_scale = self.resize_width / float(native_w)
        self.resize_height = int(round(native_h * resize_scale))

        self._processing_camera_matrix = self._native_camera_matrix.copy()
        self._processing_camera_matrix[0, :] *= resize_scale
        self._processing_camera_matrix[1, :] *= resize_scale

        # Precompute base validity mask once instead of undistorting + resizing every frame
        base_valid = np.full((native_h, native_w), 255, dtype=np.uint8)
        if self._dist_coeffs is not None:
            base_valid = cv2.undistort(
                base_valid,
                self._native_camera_matrix,
                self._dist_coeffs,
                None,
                self._native_camera_matrix,
            )
        self._base_valid_mask = cv2.resize(
            base_valid,
            (self.resize_width, self.resize_height),
            interpolation=cv2.INTER_NEAREST,
        )
        self._base_valid_mask = np.where(self._base_valid_mask > 127, 255, 0).astype(np.uint8)

        self.min_step_px = (
            int(round(layout_profile["min_step_width_ratio"] * self.resize_width))
            if min_step_px is None
            else int(min_step_px)
        )

        self.detector = cv2.SIFT_create(nfeatures=nfeatures, contrastThreshold=0.04)
        self.fallback_detector = cv2.SIFT_create(
            nfeatures=max(1500, nfeatures * 2), contrastThreshold=0.03
        )
        self.matcher = cv2.BFMatcher(cv2.NORM_L2)
        self._track_scale = 0.25

        self.strip_half_width = int(0.16 * self.resize_width)
        self.feather_px = max(3, int(self.resize_width * 0.0075))

        dir_label = "left-to-right" if self.direction > 0 else "right-to-left"
        print(
            f"Video native={native_w}x{native_h}  "
            f"orientation={self.capture_layout}  "
            f"direction={dir_label}  "
            f"resize_width={self.resize_width}"
        )
        print(
            f"profile={self.capture_layout}, min_step_px={self.min_step_px}, "
            f"roi_x={self.roi_x_range}, roi_y={self.roi_y_range}, "
            f"strip_half_width={self.strip_half_width}, feather_px={self.feather_px}"
        )
        if self.calibration_path:
            print(f"Lens calibration enabled: {self.calibration_path}")
        if self.orientation_path:
            print(
                f"Orientation stabilization enabled: {self.orientation_path} "
                f"({len(self._orientation_samples)} samples)"
            )

    def _detect_motion_direction(self, cap=None):
        """
        Determines whether the camera moves left-to-right (+1) or right-to-left (-1)
        by matching feature displacements between frames sampled across the video.
        """
        owns_cap = cap is None
        if owns_cap:
            cap = cv2.VideoCapture(self.video_path)
            if not cap.isOpened():
                return 1

        try:
            total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
            if total_frames <= 1:
                return 1

            orb = cv2.ORB_create(300)
            bf = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=True)
            feature_cache = {}

            def get_features(frac):
                if frac not in feature_cache:
                    idx = int(total_frames * frac)
                    cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
                    ret, frame = cap.read()
                    if not ret or frame is None:
                        feature_cache[frac] = (None, None)
                    else:
                        h, w = frame.shape[:2]
                        small = cv2.resize(frame, (320, int(round(h * (320.0 / w)))))
                        kp, des = orb.detectAndCompute(small, None)
                        feature_cache[frac] = (kp, des)
                return feature_cache[frac]

            pairs = [(0.25, 0.35), (0.40, 0.50), (0.15, 0.25), (0.50, 0.60)]
            for f1_frac, f2_frac in pairs:
                kp1, des1 = get_features(f1_frac)
                kp2, des2 = get_features(f2_frac)
                if des1 is None or des2 is None or len(des1) < 10 or len(des2) < 10:
                    continue

                matches = bf.match(des1, des2)
                if len(matches) < 5:
                    continue

                dxs = [kp1[m.queryIdx].pt[0] - kp2[m.trainIdx].pt[0] for m in matches]
                med_dx = float(np.median(dxs))
                if abs(med_dx) > 0.5:
                    return 1 if med_dx > 0 else -1

            return 1
        finally:
            if owns_cap:
                cap.release()

    def _debug_write(self, folder, name, image):
        if self.debug_dir is not None and image is not None and image.size:
            cv2.imwrite(str(self.debug_dir / folder / name), image)

    def _debug_log(self, name, rows, fieldnames):
        if self.debug_dir is None:
            return
        path = self.debug_dir / name
        with path.open("w", newline="", encoding="utf-8") as file:
            writer = csv.DictWriter(file, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(rows)

    @staticmethod
    def _validate_roi_range(name, value):
        if len(value) != 2 or not (0.0 <= value[0] < value[1] <= 1.0):
            raise ValueError(f"{name} must be two fractions satisfying 0 <= start < end <= 1.")

    def _resolve_sidecar_path(self, supplied_path, suffix):
        if supplied_path is not None:
            path = Path(supplied_path)
            if not path.is_file():
                raise FileNotFoundError(f"Metadata file not found: {path}")
            return path

        candidate = Path(self.video_path).with_suffix(suffix)
        return candidate if candidate.is_file() else None

    @staticmethod
    def _load_json(path, label):
        if path is None:
            return None
        try:
            with path.open("r", encoding="utf-8") as file:
                return json.load(file)
        except (OSError, json.JSONDecodeError) as exc:
            raise ValueError(f"Could not read {label} JSON '{path}': {exc}") from exc

    def _load_calibration(self, path):
        if path is None:
            native_w, native_h = self.native_size
            focal = float(max(native_w, native_h))
            return np.array(
                [
                    [focal, 0.0, native_w / 2.0],
                    [0.0, focal, native_h / 2.0],
                    [0.0, 0.0, 1.0],
                ],
                dtype=np.float64,
            ), None

        data = self._load_json(path, "calibration")
        matrix = data.get("camera_matrix", data.get("K"))
        distortion = data.get(
            "distortion_coefficients", data.get("dist_coeffs", data.get("D"))
        )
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
            raise ValueError(
                "Calibration JSON needs 'image_size': [width, height] so its "
                "intrinsics can be scaled safely to the video."
            )
        cal_w, cal_h = map(float, calibrated_size)
        native_w, native_h = self.native_size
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
        return K, D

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
                quaternion = sample.get(
                    "camera_to_world_quaternion", sample.get("quaternion")
                )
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
        return parsed, timestamps

    def _camera_to_world_at(self, timestamp_ms):
        samples = self._orientation_samples
        timestamps = self._orientation_timestamps
        if timestamp_ms <= timestamps[0]:
            return samples[0][1]
        if timestamp_ms >= timestamps[-1]:
            return samples[-1][1]

        right = int(np.searchsorted(timestamps, timestamp_ms, side="right"))
        t0, r0 = samples[right - 1]
        t1, r1 = samples[right]
        alpha = (timestamp_ms - t0) / (t1 - t0) if t1 > t0 else 0.0
        blended = (1.0 - alpha) * r0 + alpha * r1
        u, _, vt = np.linalg.svd(blended)
        rotation = u @ vt
        if np.linalg.det(rotation) < 0:
            u[:, -1] *= -1
            rotation = u @ vt
        return rotation

    def _prepare_frame(self, frame, timestamp_ms):
        if self._dist_coeffs is not None:
            frame = cv2.undistort(
                frame,
                self._native_camera_matrix,
                self._dist_coeffs,
                None,
                self._native_camera_matrix,
            )

        frame = self._resize_frame(frame)
        valid = self._base_valid_mask.copy()

        if self._orientation_samples:
            current_camera_to_world = self._camera_to_world_at(timestamp_ms)
            if self._reference_camera_to_world is None:
                self._reference_camera_to_world = current_camera_to_world
            current_to_reference = (
                self._reference_camera_to_world.T @ current_camera_to_world
            )
            K = self._processing_camera_matrix
            rotation_h = K @ current_to_reference @ np.linalg.inv(K)
            dsize = (frame.shape[1], frame.shape[0])
            frame = cv2.warpPerspective(
                frame,
                rotation_h,
                dsize,
                flags=cv2.INTER_LINEAR,
                borderMode=cv2.BORDER_CONSTANT,
            )
            valid = cv2.warpPerspective(
                valid,
                rotation_h,
                dsize,
                flags=cv2.INTER_NEAREST,
                borderMode=cv2.BORDER_CONSTANT,
            )

        return frame, valid

    def _resize_frame(self, frame):
        h, w = frame.shape[:2]
        new_h = int(round(h * (self.resize_width / float(w))))
        return cv2.resize(frame, (self.resize_width, new_h), interpolation=cv2.INTER_AREA)

    def _get_roi_bounds(self, shape):
        h, w = shape[:2]
        y1 = int(h * self.roi_y_range[0])
        y2 = int(h * self.roi_y_range[1])
        x1 = int(w * self.roi_x_range[0])
        x2 = int(w * self.roi_x_range[1])
        return x1, y1, x2, y2

    def _get_roi_gray(self, img):
        x1, y1, x2, y2 = self._get_roi_bounds(img.shape)
        roi_gray = cv2.cvtColor(img[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY)
        return roi_gray, x1, y1

    def _detect_in_roi(self, roi_gray, x1, y1, detector=None):
        active_detector = self.detector if detector is None else detector
        kp, des = active_detector.detectAndCompute(roi_gray, None)
        if not kp or des is None:
            return np.empty((0, 2), dtype=np.float32), None

        pts = cv2.KeyPoint_convert(kp)
        pts[:, 0] += x1
        pts[:, 1] += y1
        return pts, des

    def _downscale_roi(self, roi_gray):
        sw = max(48, int(round(roi_gray.shape[1] * self._track_scale)))
        sh = max(32, int(round(roi_gray.shape[0] * self._track_scale)))
        return cv2.resize(roi_gray, (sw, sh), interpolation=cv2.INTER_AREA)

    def _estimate_template_dx(self, prev_small, curr_small):
        sh, sw = prev_small.shape
        tw = max(16, sw // 4)
        th = max(16, int(sh * 0.75))
        tx1 = (sw - tw) // 2
        ty1 = (sh - th) // 2
        tpl = prev_small[ty1 : ty1 + th, tx1 : tx1 + tw]

        res = cv2.matchTemplate(curr_small, tpl, cv2.TM_CCOEFF_NORMED)
        _, max_val, _, max_loc = cv2.minMaxLoc(res)
        if max_val < 0.45:
            return self.direction * self.min_step_px

        return (tx1 - max_loc[0]) / self._track_scale

    def _check_overlap_correlation(self, img1, img2, M_step, roi_gray1=None):
        h, w = img1.shape[:2]
        warped2 = cv2.warpAffine(img2, M_step[:2], (w, h), flags=cv2.INTER_LINEAR)
        x1, y1, x2, y2 = self._get_roi_bounds(img1.shape)

        g1 = (
            roi_gray1
            if roi_gray1 is not None
            else cv2.cvtColor(img1[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY)
        )
        g2 = cv2.cvtColor(warped2[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY)

        res = cv2.matchTemplate(g1, g2, cv2.TM_CCOEFF_NORMED)
        return float(res[0, 0])

    def _estimate_step_transform(self, pts1, des1, pts2, des2, img_height, ratio=0.75):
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

        M = None
        inliers = None
        used_fg_only = False
        if np.sum(fg_mask) >= 10:
            M_fg, inliers_fg = cv2.estimateAffinePartial2D(
                matched_pts2[fg_mask],
                matched_pts1[fg_mask],
                method=cv2.RANSAC,
                ransacReprojThreshold=2.5,
            )
            if M_fg is not None and np.sum(inliers_fg) >= 6:
                M, inliers = M_fg, inliers_fg
                matched_pts2 = matched_pts2[fg_mask]
                matched_pts1 = matched_pts1[fg_mask]
                used_fg_only = True

        if M is None:
            M, inliers = cv2.estimateAffinePartial2D(
                matched_pts2,
                matched_pts1,
                method=cv2.RANSAC,
                ransacReprojThreshold=2.5,
            )
            if M is None:
                return None, 0.0

        inlier_mask = inliers.ravel() == 1
        if np.sum(inlier_mask) < 6:
            return None, 0.0

        if self.is_portrait and not used_fg_only:
            inlier_pts1 = matched_pts1[inlier_mask]
            if np.mean(inlier_pts1[:, 1] < fg_y_thresh) > 0.85:
                return None, 0.0

        a, b = M[0, 0], M[1, 0]
        theta = np.arctan2(b, a)
        if abs(theta) > np.deg2rad(15.0):
            return None, 0.0

        scale = 1.0 if self.lock_scale else (1.0 + 0.15 * (np.hypot(a, b) - 1.0))
        cos_t = scale * np.cos(theta)
        sin_t = scale * np.sin(theta)

        M_reg = np.eye(3, dtype=np.float64)
        M_reg[:2, :2] = [[cos_t, -sin_t], [sin_t, cos_t]]

        c2 = np.mean(matched_pts2[inlier_mask], axis=0)
        c1 = np.mean(matched_pts1[inlier_mask], axis=0)
        M_reg[:2, 2] = c1 - (M_reg[:2, :2] @ c2)

        return M_reg, M_reg[0, 2]

    def _fallback_step_transform(
        self, roi_gray1, x1_1, y1_1, roi_gray2, x1_2, y1_2, img_height
    ):
        p1, des1 = self._detect_in_roi(roi_gray1, x1_1, y1_1, self.fallback_detector)
        p2, des2 = self._detect_in_roi(roi_gray2, x1_2, y1_2, self.fallback_detector)
        M_step, exact_dx = self._estimate_step_transform(
            p1, des1, p2, des2, img_height, ratio=0.80
        )
        return M_step, exact_dx, p2, des2

    def extract_and_align_keyframes(self):
        cap = cv2.VideoCapture(self.video_path)
        if not cap.isOpened():
            raise IOError(f"Could not open video: {self.video_path}")

        video_fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        check_interval = max(1, int(round(video_fps / self.sample_fps)))

        keyframes = []
        keyframe_valid_masks = []
        transforms = [np.eye(3, dtype=np.float64)]
        self._reference_camera_to_world = None

        last_pts, last_des = None, None
        last_roi_gray = None
        prev_small = None
        accum_dx = 0.0
        next_sift_trigger = self.min_step_px * 0.95
        frame_idx = 0
        debug_rows = []

        while True:
            if not cap.grab():
                break

            if frame_idx % check_interval == 0:
                ret, frame = cap.retrieve()
                if not ret:
                    break

                timestamp_ms = cap.get(cv2.CAP_PROP_POS_MSEC)
                if not np.isfinite(timestamp_ms) or (timestamp_ms == 0.0 and frame_idx > 0):
                    timestamp_ms = 1000.0 * frame_idx / video_fps

                img, valid_mask = self._prepare_frame(frame, timestamp_ms)
                roi_gray, x1, y1 = self._get_roi_gray(img)
                curr_small = self._downscale_roi(roi_gray)
                decision = "tracking"
                step_dx = accum_dx
                exact_dx = None

                if not keyframes:
                    pts, des = self._detect_in_roi(roi_gray, x1, y1)
                    keyframes.append(img)
                    keyframe_valid_masks.append(valid_mask)
                    last_pts, last_des = pts, des
                    last_roi_gray = roi_gray
                    prev_small = curr_small
                    decision = "first_keyframe"
                else:
                    step_dx = self._estimate_template_dx(prev_small, curr_small)
                    accum_dx += step_dx
                    prev_small = curr_small

                    if (accum_dx * self.direction) < -self.min_step_px * 0.3:
                        accum_dx = 0.0
                        decision = "backward_reset"
                    elif (accum_dx * self.direction) >= next_sift_trigger:
                        pts, des = self._detect_in_roi(roi_gray, x1, y1)
                        M_step, exact_dx = self._estimate_step_transform(
                            last_pts, last_des, pts, des, img.shape[0]
                        )

                        # Layer 1: Fallback SIFT with higher density & relaxed Lowe ratio
                        if (M_step is None or (exact_dx * self.direction) <= 0) and last_roi_gray is not None:
                            M_fb, dx_fb, pts_fb, des_fb = self._fallback_step_transform(
                                last_roi_gray, x1, y1, roi_gray, x1, y1, img.shape[0]
                            )
                            if M_fb is not None and (dx_fb * self.direction) > 0:
                                M_step, exact_dx = M_fb, dx_fb
                                pts, des = pts_fb, des_fb

                        candidate_M = None
                        candidate_label = "keyframe_selected"

                        if M_step is not None:
                            is_forward = (exact_dx * self.direction) > 0
                            if is_forward and abs(exact_dx) >= self.min_step_px:
                                candidate_M = M_step
                            elif is_forward:
                                accum_dx = exact_dx
                                next_sift_trigger = self.min_step_px
                                decision = "sift_below_min_step"
                            else:
                                decision = "sift_transform_rejected"
                        elif (accum_dx * self.direction) >= self.min_step_px * 1.8:
                            # Layer 2: Template motion fallback ceiling
                            candidate_M = np.array(
                                [[1.0, 0.0, accum_dx], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
                                dtype=np.float64,
                            )
                            exact_dx = accum_dx
                            candidate_label = "keyframe_selected_template_fallback"
                        else:
                            decision = "sift_transform_rejected"

                        if candidate_M is not None:
                            corr = self._check_overlap_correlation(
                                keyframes[-1], img, candidate_M, roi_gray1=last_roi_gray
                            )
                            if corr >= 0.40:
                                keyframes.append(img)
                                keyframe_valid_masks.append(valid_mask)
                                transforms.append(transforms[-1] @ candidate_M)
                                if des is None or len(des) < 10:
                                    pts_fb, des_fb = self._detect_in_roi(
                                        roi_gray, x1, y1, self.fallback_detector
                                    )
                                    if des_fb is not None:
                                        pts, des = pts_fb, des_fb
                                last_pts, last_des = pts, des
                                last_roi_gray = roi_gray
                                accum_dx = 0.0
                                next_sift_trigger = self.min_step_px * 0.95
                                decision = candidate_label
                            else:
                                decision = "overlap_correlation_rejected"

                if self.debug_dir:
                    roi_view = img.copy()
                    rx1, ry1, rx2, ry2 = self._get_roi_bounds(img.shape)
                    cv2.rectangle(roi_view, (rx1, ry1), (rx2, ry2), (0, 255, 0), 2)
                    self._debug_write("frames", f"frame_{frame_idx:06d}.jpg", img)
                    self._debug_write("rois", f"roi_{frame_idx:06d}.jpg", roi_view)
                    debug_rows.append(
                        {
                            "frame_index": frame_idx,
                            "timestamp_ms": round(timestamp_ms, 3),
                            "step_dx": round(float(step_dx), 3),
                            "accumulated_dx": round(float(accum_dx), 3),
                            "exact_dx": "" if exact_dx is None else round(float(exact_dx), 3),
                            "decision": decision,
                        }
                    )

            frame_idx += 1

        cap.release()
        self._debug_log(
            "frame_decisions.csv",
            debug_rows,
            ["frame_index", "timestamp_ms", "step_dx", "accumulated_dx", "exact_dx", "decision"],
        )
        print(f"Selected {len(keyframes)} motion-spaced keyframes.")
        return keyframes, transforms, keyframe_valid_masks

    def _refine_overlap_alignment(self, canvas_ov, strip_ov, valid_ov, max_shift=4):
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
        grad_c = np.abs(cv2.Sobel(gray_c, cv2.CV_32F, 1, 0)) + np.abs(
            cv2.Sobel(gray_c, cv2.CV_32F, 0, 1)
        )
        grad_s = np.abs(cv2.Sobel(gray_s, cv2.CV_32F, 1, 0)) + np.abs(
            cv2.Sobel(gray_s, cv2.CV_32F, 0, 1)
        )
        diff_grad = np.abs(grad_c - grad_s)

        edge_strength = (grad_c + grad_s) * 0.5
        cost = (diff_color + 0.20 * diff_grad) / (1.0 + edge_strength / 40.0)

        x_norm = np.linspace(-1.0, 1.0, w, dtype=np.float32)
        cost += ((x_norm ** 4) * 18.0)[None, :]
        cost[~valid_overlap] = 1e6

        dp = cost.copy()
        backtrack = np.zeros((h, w), dtype=np.int32)

        row_pad = np.full(w + 2, np.inf, dtype=np.float32)
        l_view = row_pad[:-2]
        c_view = row_pad[1:-1]
        r_view = row_pad[2:]
        x_idx = np.arange(w, dtype=np.int32)
        step_cost = 1.0

        for y in range(1, h):
            c_view[:] = dp[y - 1]

            left_cand = l_view + step_cost
            left_better = left_cand < c_view
            best_val = np.where(left_better, left_cand, c_view)
            best_dir = np.where(left_better, -1, 0)

            right_cand = r_view + step_cost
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

    def stitch_strips(self, keyframes, transforms, keyframe_valid_masks=None):
        if len(keyframes) < 2:
            raise ValueError("Need at least 2 keyframes to stitch.")
        if keyframe_valid_masks is not None and len(keyframe_valid_masks) != len(keyframes):
            raise ValueError("Each keyframe must have exactly one validity mask.")

        for idx, frame in enumerate(keyframes):
            self._debug_write("frames", f"keyframe_{idx:04d}.jpg", frame)

        h, w = keyframes[0].shape[:2]
        cx = w // 2
        n_frames = len(transforms)

        centers = np.array([T @ np.array([cx, h / 2.0, 1.0]) for T in transforms])
        slope_angle = np.arctan2(
            centers[-1, 1] - centers[0, 1], centers[-1, 0] - centers[0, 0]
        )
        if abs(slope_angle) > np.pi / 2:
            slope_angle -= np.sign(slope_angle) * np.pi
        cos_a, sin_a = np.cos(-slope_angle), np.sin(-slope_angle)
        R_level = np.array(
            [[cos_a, -sin_a, 0.0], [sin_a, cos_a, 0.0], [0.0, 0.0, 1.0]],
            dtype=np.float64,
        )
        transforms = [R_level @ T for T in transforms]
        leveled_cx = [float((T @ np.array([cx, h / 2.0, 1.0]))[0]) for T in transforms]

        mid_x_min = max(0, cx - self.strip_half_width)
        mid_x_max = min(w, cx + self.strip_half_width)
        is_ltr = leveled_cx[-1] >= leveled_cx[0]

        def get_strip_x_bounds(idx):
            if idx == 0:
                return (0, mid_x_max) if is_ltr else (mid_x_min, w)
            if idx == n_frames - 1:
                return (mid_x_min, w) if is_ltr else (0, mid_x_max)
            return mid_x_min, mid_x_max

        all_corners = []
        for idx, T in enumerate(transforms):
            x_min, x_max = get_strip_x_bounds(idx)
            corners = np.array(
                [[x_min, 0, 1], [x_max, 0, 1], [x_max, h, 1], [x_min, h, 1]],
                dtype=np.float64,
            ).T
            all_corners.append((T @ corners)[:2].T)

        all_corners = np.vstack(all_corners)
        min_x, min_y = np.floor(all_corners.min(axis=0)).astype(int) - 16
        max_x, max_y = np.ceil(all_corners.max(axis=0)).astype(int) + 16

        offset_M = np.array(
            [[1.0, 0.0, -min_x], [0.0, 1.0, -min_y], [0.0, 0.0, 1.0]],
            dtype=np.float64,
        )

        canvas_w, canvas_h = max_x - min_x, max_y - min_y
        canvas = np.zeros((canvas_h, canvas_w, 3), dtype=np.uint8)
        canvas_mask = np.zeros((canvas_h, canvas_w), dtype=np.uint8)
        erode_kernel = np.ones((3, 3), np.uint8)

        sigma = max(8.0, float(self.feather_px) * 2.5)
        ksize = int(sigma * 3.0) | 1
        trans_w = max(16.0, sigma * 2.0)
        high_w = max(1.0, float(self.feather_px) * 0.4)

        cum_dx_corr, cum_dy_corr = 0.0, 0.0
        self._debug_write("canvas", "canvas_0000_initial.png", canvas)

        for idx, (frame, T) in enumerate(zip(keyframes, transforms)):
            T_final = (offset_M @ T)[:2].copy()
            T_final[0, 2] += cum_dx_corr
            T_final[1, 2] += cum_dy_corr

            x_min, x_max = get_strip_x_bounds(idx)
            src_mask = np.zeros((h, w), dtype=np.uint8)
            src_mask[:, x_min:x_max] = 255
            if keyframe_valid_masks is not None:
                cv2.bitwise_and(src_mask, keyframe_valid_masks[idx], dst=src_mask)

            corners = np.array(
                [[x_min, 0, 1], [x_max, 0, 1], [x_max, h, 1], [x_min, h, 1]],
                dtype=np.float64,
            )
            wc = (T_final @ corners.T).T
            bx1 = max(0, int(np.floor(wc[:, 0].min())) - 6)
            by1 = max(0, int(np.floor(wc[:, 1].min())) - 6)
            bx2 = min(canvas_w, int(np.ceil(wc[:, 0].max())) + 6)
            by2 = min(canvas_h, int(np.ceil(wc[:, 1].max())) + 6)

            bw, bh = bx2 - bx1, by2 - by1
            if bw <= 0 or bh <= 0:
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
                overlay[w_valid] = cv2.addWeighted(
                    c_roi[w_valid], 0.5, warped_strip[w_valid], 0.5, 0
                )
                self._debug_write(
                    "overlaps", f"overlap_{idx:04d}.jpg", np.hstack((c_roi, warped_strip, overlay))
                )

            if not np.any(overlap):
                write_mask = warped_mask > 0
                c_roi[write_mask] = warped_strip[write_mask]
                cm_roi[write_mask] = 255
                self._debug_write("canvas", f"canvas_{idx + 1:04d}.png", canvas)
                continue

            ov_cols = np.where(np.any(overlap, axis=0))[0]
            ox1, ox2 = int(ov_cols[0]), int(ov_cols[-1] + 1)

            dx_r, dy_r = self._refine_overlap_alignment(
                c_roi[:, ox1:ox2], warped_strip[:, ox1:ox2], overlap[:, ox1:ox2]
            )
            if dx_r != 0 or dy_r != 0:
                new_dx = float(np.clip(cum_dx_corr + dx_r, -12.0, 12.0))
                new_dy = float(np.clip(cum_dy_corr + dy_r, -12.0, 12.0))
                T_local[0, 2] += new_dx - cum_dx_corr
                T_local[1, 2] += new_dy - cum_dy_corr
                cum_dx_corr, cum_dy_corr = new_dx, new_dy

                warped_strip = cv2.warpAffine(frame, T_local, (bw, bh), flags=cv2.INTER_LINEAR)
                warped_mask = cv2.warpAffine(src_mask, T_local, (bw, bh), flags=cv2.INTER_NEAREST)
                warped_mask = cv2.erode(warped_mask, erode_kernel, iterations=1)
                overlap = (cm_roi > 0) & (warped_mask > 0)
                if not np.any(overlap):
                    continue
                ov_cols = np.where(np.any(overlap, axis=0))[0]
                ox1, ox2 = int(ov_cols[0]), int(ov_cols[-1] + 1)

            c_slice = c_roi[:, ox1:ox2]
            s_slice = warped_strip[:, ox1:ox2]
            both_valid = overlap[:, ox1:ox2]

            if np.any(both_valid):
                mean_c = np.mean(c_slice[both_valid])
                mean_s = np.mean(s_slice[both_valid])
                if mean_s > 10.0:
                    gain = np.clip(mean_c / mean_s, 0.90, 1.10)
                    if abs(gain - 1.0) > 0.01:
                        warped_strip = cv2.convertScaleAbs(
                            warped_strip, alpha=float(gain), beta=0
                        )
                        s_slice = warped_strip[:, ox1:ox2]

            seam_x = self._find_optimal_vertical_seam(c_slice, s_slice, both_valid)
            seam_x_full = seam_x + ox1

            if self.debug_dir:
                seam_view = np.hstack(
                    (c_slice, s_slice, cv2.addWeighted(c_slice, 0.5, s_slice, 0.5, 0))
                )
                offset_x = 2 * (ox2 - ox1)
                for y, x in enumerate(seam_x):
                    px = int(x + offset_x)
                    cv2.line(seam_view, (px, y), (px, y), (0, 0, 255), 1)
                self._debug_write("seams", f"seam_{idx:04d}.jpg", seam_view)

            only_new = (cm_roi == 0) & (warped_mask > 0)
            c_roi[only_new] = warped_strip[only_new]

            new_is_right = (leveled_cx[idx] >= leveled_cx[idx - 1]) if idx > 0 else True
            x_grid = np.arange(ox1, ox2, dtype=np.int32)[None, :]
            dist_from_seam = x_grid - seam_x_full[:, None]
            if not new_is_right:
                dist_from_seam = -dist_from_seam

            mask_f = both_valid.astype(np.float32)
            mask_blur = np.maximum(
                cv2.GaussianBlur(mask_f, (ksize, ksize), sigma)[:, :, None], 1e-4
            )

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
                (1.0 - alpha_low) * low_c
                + alpha_low * low_s
                + (1.0 - alpha_high) * high_c
                + alpha_high * high_s,
                0,
                255,
            ).astype(np.uint8)

            c_slice[both_valid] = blended[both_valid]
            cm_roi[warped_mask > 0] = 255
            self._debug_write("canvas", f"canvas_{idx + 1:04d}.png", canvas)

        return canvas, canvas_mask

    @staticmethod
    def crop_valid_interior(image, mask, trim_ratio=0.92):
        valid_cols = np.where(np.mean(mask > 0, axis=0) > 0.5)[0]
        if len(valid_cols) == 0:
            return image
        x1, x2 = valid_cols[0], valid_cols[-1]

        sub_mask = mask[:, x1:x2] > 0
        valid_rows = np.where(np.mean(sub_mask, axis=1) >= trim_ratio)[0]
        if len(valid_rows) == 0:
            return image[:, x1:x2]

        y1, y2 = valid_rows[0], valid_rows[-1]
        return image[y1:y2, x1:x2]

    def run(self, apply_crop=False, output_path=None):
        keyframes, transforms, valid_masks = self.extract_and_align_keyframes()
        stitched, mask = self.stitch_strips(keyframes, transforms, valid_masks)

        if apply_crop:
            stitched = self.crop_valid_interior(stitched, mask)

        if output_path:
            cv2.imwrite(output_path, stitched)
            print(f"Saved stitched image to {output_path}")

        self._debug_write("canvas", "final.png", stitched)
        return stitched