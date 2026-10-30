from dataclasses import dataclass
from math import hypot, pi, sqrt

import cv2
import numpy as np
from numpy.typing import NDArray


@dataclass
class Circle:
    cx: float
    cy: float
    radius: float
    area: float


@dataclass
class DistanceMeasurement:
    start_x: float
    start_y: float
    end_x: float
    end_y: float
    actual_length: float


@dataclass
class BoundingBox:
    left: float
    top: float
    right: float
    bottom: float


@dataclass
class VolumeEstimate:
    circles: list[Circle]
    stack_bounding_box: BoundingBox
    wood_volume: float
    wood_volume_ratio: float


class VolumeEstimator:
    def __fit_circles(self, masks):
        circles = []
        for mask in masks:
            mask = (mask > 0).astype(np.uint8)
            area = np.sum(mask)

            radius = sqrt(area / pi)
            kernel_radius = int(radius)

            y, x = np.ogrid[
                -kernel_radius : kernel_radius + 1,
                -kernel_radius : kernel_radius + 1,
            ]
            circle = ((x * x + y * y) <= radius * radius).astype(np.float32)

            bx, by, bw, bh = cv2.boundingRect(mask)
            height, width = mask.shape

            x0 = max(0, int(bx - radius))
            y0 = max(0, int(by - radius))
            x1 = min(width, int(bx + bw + radius))
            y1 = min(height, int(by + bh + radius))

            roi = mask[y0:y1, x0:x1]

            score = cv2.filter2D(
                roi, cv2.CV_32F, circle, borderType=cv2.BORDER_CONSTANT
            )

            cx, cy = cv2.minMaxLoc(score)[3]
            cx += x0
            cy += y0

            circles.append(Circle(cx, cy, radius, 0.0))
        return circles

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
        total_area = 0.0
        for circle in circles:
            pixel_area = pi * circle.radius**2
            circle.area = pixel_area * (meters_per_pixel**2)
            total_area += circle.area
        wood_volume = total_area * length
        return wood_volume

    def __calculate_wood_volume_ratio(
        self, masks, meters_per_pixel, length, wood_volume
    ):
        total_mask = np.logical_or.reduce(masks).astype(np.uint8)
        if not np.any(total_mask):
            raise ValueError("Masks contains no foreground pixels")
        x, y, w, h = cv2.boundingRect(total_mask)
        bounding_box_volume = (w * meters_per_pixel) * (h * meters_per_pixel) * length
        wood_volume_ratio = wood_volume / bounding_box_volume
        stack_bounding_box = BoundingBox(x, y, x + w, y + h)
        return wood_volume_ratio, stack_bounding_box

    def estimate(
        self,
        masks: list[NDArray[np.uint8]],
        measurement: DistanceMeasurement,
        length: float,
        circles: list[Circle] | None = None,
    ) -> VolumeEstimate:
        if length <= 0:
            raise ValueError("Log length must be positive")

        if circles is None:
            circles = self.__fit_circles(masks)

        meters_per_pixel = self.__calculate_meters_per_pixel(measurement)

        wood_volume = self.__calculate_wood_volume(circles, meters_per_pixel, length)

        wood_volume_ratio, stack_bounding_box = self.__calculate_wood_volume_ratio(
            masks, meters_per_pixel, length, wood_volume
        )

        return VolumeEstimate(
            circles=circles,
            stack_bounding_box=stack_bounding_box,
            wood_volume=wood_volume,
            wood_volume_ratio=wood_volume_ratio,
        )
