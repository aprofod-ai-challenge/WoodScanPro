from math import hypot, pi

import cv2
import numpy as np
from numpy.typing import NDArray
from pydantic import BaseModel


class Point(BaseModel):
    x: int
    y: int


class CircleBase(BaseModel):
    cx: float
    cy: float
    radius: float
    confidence: float | None = None


class Circle(CircleBase):
    real_area: float


class DistanceMeasurement(BaseModel):
    start_x: float
    start_y: float
    end_x: float
    end_y: float
    actual_length: float


class VolumeEstimate(BaseModel):
    circles: list[Circle]
    wood_volume: float
    volume_steri: float
    wood_volume_ratio: float
    mean_log_volume: float


class VolumeEstimator:
    def __calculate_meters_per_pixel(self, measurement):
        distancex = abs(measurement.start_x - measurement.end_x)
        distancey = abs(measurement.start_y - measurement.end_y)
        distance_px = hypot(distancey, distancex)

        if distance_px == 0:
            raise ValueError("Measurement points must be different")

        if measurement.actual_length <= 0:
            raise ValueError("Actual measurement length must be positive")

        meters_per_pixel = measurement.actual_length / distance_px
        return meters_per_pixel

    def __calculate_wood_volume(self, circles, meters_per_pixel, length):
        circles_with_area: list[Circle] = []
        total_area = 0.0
        for circle in circles:
            pixel_area = pi * circle.radius**2
            real_area = pixel_area * (meters_per_pixel**2)
            total_area += real_area
            circles_with_area.append(
                Circle(
                    cx=circle.cx,
                    cy=circle.cy,
                    radius=circle.radius,
                    real_area=real_area,
                )
            )
        wood_volume = total_area * length

        return circles_with_area, wood_volume

    def __calculate_wood_volume_ratio(
        self, contour_area, meters_per_pixel, length, wood_volume
    ):
        contour_volume = contour_area * meters_per_pixel**2 * length
        wood_volume_ratio = wood_volume / contour_volume
        return wood_volume_ratio

    def fit_circles(
        self, masks: list[NDArray[np.uint8]], confidences: list[float] | None = None,
        progress_callback=None,
    ) -> list[CircleBase]:
        circles = []
        for index, mask in enumerate(masks):
            binary_mask = (mask > 0).astype(np.uint8)
            if not np.any(binary_mask):
                if progress_callback:
                    progress_callback(index + 1, len(masks))
                continue

            padded = np.pad(binary_mask, pad_width=1)
            dist_map = cv2.distanceTransform(padded, cv2.DIST_L2, cv2.DIST_MASK_PRECISE)

            _, radius, _, (cx, cy) = cv2.minMaxLoc(dist_map)
            if radius <= 0.0:
                if progress_callback:
                    progress_callback(index + 1, len(masks))
                continue

            circles.append(
                CircleBase(
                    cx=float(cx - 1), cy=float(cy - 1), radius=float(radius),
                    confidence=confidences[index] if confidences and index < len(confidences) else None,
                )
            )
            if progress_callback:
                progress_callback(index + 1, len(masks))
        return circles

    def fit_contour(
        self, circles: list[CircleBase], image_shape: tuple[int, int]
    ) -> list[Point]:
        if not circles:
            raise ValueError("Circles list cannot be empty")

        height, width = image_shape
        if height <= 0 or width <= 0:
            raise ValueError("Image shape dimensions must be positive")

        mask = np.zeros(image_shape, dtype=np.uint8)
        for c in circles:
            cv2.circle(mask, (round(c.cx), round(c.cy)), round(c.radius), 1, -1)

        median_diameter_px = float(np.median([2.0 * c.radius for c in circles]))
        kernel_px = max(3, round(median_diameter_px * 1.4))
        if kernel_px % 2 == 0:
            kernel_px += 1

        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (kernel_px, kernel_px))
        closed_mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel, iterations=1)

        contours = cv2.findContours(
            closed_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE
        )[0]

        if not contours:
            raise ValueError("No contours found in the combined mask")

        contour = max(contours, key=cv2.contourArea)
        pts = contour.reshape(-1, 2)
        return [Point(x=int(x), y=int(y)) for x, y in pts]

    def estimate(
        self,
        circles: list[CircleBase],
        contour: list[Point],
        measurement: DistanceMeasurement,
        length: float,
    ) -> VolumeEstimate:
        if length <= 0:
            raise ValueError("Log length must be positive")

        if not contour or len(contour) < 3:
            raise ValueError("Contour must contain at least 3 points")

        if not circles:
            raise ValueError("Circles list cannot be empty")

        meters_per_pixel = self.__calculate_meters_per_pixel(measurement)

        estimated_circles, wood_volume = self.__calculate_wood_volume(
            circles, meters_per_pixel, length
        )

        contour_area = cv2.contourArea(
            np.array([[p.x, p.y] for p in contour], dtype=np.int32)
        )
        # Volume apparente della catasta: involucro del contorno per la
        # lunghezza dei tronchi. Numericamente equivale ai metri steri
        # accatastati (include i vuoti tra i tronchi).
        volume_steri = contour_area * meters_per_pixel**2 * length

        wood_volume_ratio = self.__calculate_wood_volume_ratio(
            contour_area, meters_per_pixel, length, wood_volume
        )

        mean_log_volume = wood_volume / len(estimated_circles)

        return VolumeEstimate(
            circles=estimated_circles,
            wood_volume=wood_volume,
            volume_steri=volume_steri,
            wood_volume_ratio=wood_volume_ratio,
            mean_log_volume=mean_log_volume,
        )
