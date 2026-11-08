from math import hypot, pi, sqrt

import cv2
import numpy as np
from numpy.typing import NDArray
from pydantic import BaseModel


class Point(BaseModel):
    x: int
    y: int


class Circle(BaseModel):
    cx: float
    cy: float
    radius: float
    area: float = 0.0


class DistanceMeasurement(BaseModel):
    start_x: float
    start_y: float
    end_x: float
    end_y: float
    actual_length: float


class VolumeEstimate(BaseModel):
    circles: list[Circle]
    contour: list[Point]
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

            circles.append(Circle(cx=cx, cy=cy, radius=radius))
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

    def __calculate_contour(self, circles, image_shape):
        mask = np.zeros(image_shape, dtype=np.uint8)
        for c in circles:
            cv2.circle(mask, (round(c.cx), round(c.cy)), round(c.radius), 1, -1)

        median_diameter_px = float(np.median([2.0 * c.radius for c in circles]))
        kernel_px = max(3, round(median_diameter_px * 0.5))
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
        contour_area = cv2.contourArea(contour)

        pts = contour.reshape(-1, 2)
        contour_points = [Point(x=int(x), y=int(y)) for x, y in pts]
        return contour_points, contour_area

    def __calculate_wood_volume_ratio(
        self, contour_area, meters_per_pixel, length, wood_volume
    ):
        contour_volume = contour_area * meters_per_pixel**2 * length
        wood_volume_ratio = wood_volume / contour_volume
        return wood_volume_ratio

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

        contour, contour_area = self.__calculate_contour(circles, masks[0].shape)

        wood_volume_ratio = self.__calculate_wood_volume_ratio(
            contour_area, meters_per_pixel, length, wood_volume
        )

        return VolumeEstimate(
            circles=circles,
            contour=contour,
            wood_volume=wood_volume,
            wood_volume_ratio=wood_volume_ratio,
        )
