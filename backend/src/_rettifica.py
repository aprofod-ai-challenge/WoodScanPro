import json
from dataclasses import dataclass, field

import cv2
import numpy as np


@dataclass
class StripGeometry:
    keyframe_idx: int
    centroid: np.ndarray  # (2,) centroide della maschera nell'immagine finale
    down: np.ndarray  # (2,) versore dell'asse y del keyframe nell'immagine finale
    angle_deg: float  # rotazione della strip
    scale: float
    polygons: list = field(default_factory=list)  # lista di array (N, 2)


def load_strip_geometry(source) -> list[StripGeometry]:
    """Estrae centroide, asse verticale e rotazione di ogni strip.

    :param source: percorso del JSON delle maschere oppure il dizionario stesso
        (come restituito da Stitcher.strip_geometry).
    """
    if isinstance(source, dict):
        data = source
    else:
        with open(source) as f:
            data = json.load(f)
    strips = []
    for s in data["strips"]:
        A = np.asarray(s["affine"], dtype=np.float64)
        polys = [np.asarray(p, dtype=np.float64) for p in s["polygons"] if len(p) >= 3]
        if not polys:
            continue
        main = max(polys, key=lambda p: abs(cv2.contourArea(p.astype(np.float32))))
        m = cv2.moments(main.astype(np.float32))
        if abs(m["m00"]) < 1e-9:
            continue
        centroid = np.array([m["m10"] / m["m00"], m["m01"] / m["m00"]])
        down = A[:, 1] / np.linalg.norm(A[:, 1])
        strips.append(
            StripGeometry(
                keyframe_idx=s["keyframe_idx"],
                centroid=centroid,
                down=down,
                angle_deg=float(np.degrees(np.arctan2(A[1, 0], A[0, 0]))),
                scale=float(np.hypot(A[0, 0], A[1, 0])),
                polygons=polys,
            )
        )
    return strips


def densify(poly: np.ndarray, step: float = 5.0) -> np.ndarray:
    """Aggiunge vertici lungo i lati: i segmenti diventano archi dopo la mappa polare."""
    out = []
    closed = np.vstack([poly, poly[:1]])
    for a, b in zip(closed[:-1], closed[1:]):
        n = max(1, int(np.ceil(np.linalg.norm(b - a) / step)))
        t = np.linspace(0.0, 1.0, n, endpoint=False)[:, None]
        out.append(a + t * (b - a))
    return np.vstack(out)


@dataclass
class LocalFanModel:
    s_grid: np.ndarray  # (K,) ascissa curvilinea campionata a passo 1 px
    theta: np.ndarray  # (K,) angolo dell'asse verticale [rad], lisciato
    dtheta: np.ndarray  # (K,) dtheta/ds [rad/px] = curvatura locale della linea guida
    P: np.ndarray  # (K, 2) linea guida nell'immagine stitchata
    h: np.ndarray  # (K,) offset della riga centrale rispetto alla guida
    s_strips: np.ndarray  # ascissa curvilinea dei centroidi delle strip
    theta_strips: np.ndarray  # angolo grezzo delle strip [rad]
    bandwidth: float

    def frame(self, s):
        """Punto della guida, tangente, normale e curvatura in s (interpolati)."""
        th = np.interp(s, self.s_grid, self.theta)
        P = np.stack(
            [np.interp(s, self.s_grid, self.P[:, k]) for k in range(2)], axis=-1
        )
        t = np.stack([np.cos(th), np.sin(th)], axis=-1)
        d = np.stack([-np.sin(th), np.cos(th)], axis=-1)
        return P, t, d, np.interp(s, self.s_grid, self.dtheta)

    def max_safe_distance(self) -> float:
        """Distanza dalla guida oltre cui gli assi si incrociano (la mappa si ripiega)."""
        k = np.max(np.abs(self.dtheta))
        return np.inf if k < 1e-12 else 1.0 / k


def local_linear_smooth(x, y, x_eval, bandwidth):
    """Regressione lineare locale con kernel gaussiano: (valore, derivata) in x_eval."""
    dx = np.asarray(x_eval, float)[:, None] - np.asarray(x, float)[None, :]
    w = np.exp(-0.5 * (dx / bandwidth) ** 2)
    S0, S1, S2 = w.sum(1), (w * -dx).sum(1), (w * dx**2).sum(1)
    T0, T1 = (w * y).sum(1), (w * -dx * y).sum(1)
    det = np.maximum(S0 * S2 - S1**2, 1e-12)
    slope = (S0 * T1 - S1 * T0) / det
    value = (T0 - slope * S1) / S0
    return value, slope


def _hold_ends(arr, s_grid, s_min, s_max, fill=None):
    """Fuori dal range delle strip: valore costante (niente estrapolazione)."""
    lo, hi = np.searchsorted(s_grid, [s_min, s_max])
    arr[:lo] = arr[lo] if fill is None else fill
    arr[hi:] = arr[hi - 1] if fill is None else fill
    return arr


def _build_guide(s_strips, theta_strips, centroids, bandwidth, margin):
    s_grid = np.arange(s_strips.min() - margin, s_strips.max() + margin + 1.0)
    theta, dtheta = local_linear_smooth(s_strips, theta_strips, s_grid, bandwidth)
    theta = _hold_ends(theta, s_grid, s_strips.min(), s_strips.max())
    dtheta = _hold_ends(dtheta, s_grid, s_strips.min(), s_strips.max(), fill=0.0)
    # linea guida = integrale (trapezi) della tangente, ancorata alla strip mediana
    t = np.stack([np.cos(theta), np.sin(theta)], axis=1)
    P = np.vstack([[0.0, 0.0], np.cumsum(0.5 * (t[1:] + t[:-1]), axis=0)])
    i0 = len(s_strips) // 2
    P += centroids[i0] - np.array(
        [np.interp(s_strips[i0], s_grid, P[:, k]) for k in range(2)]
    )
    return s_grid, theta, dtheta, P


def _project(points, model: LocalFanModel, s0=None, n_newton: int = 20):
    """Punto dell'immagine stitchata -> (s, distanza lungo d(s) dalla guida).

    Newton su f(s) = cross(d(s), q - P(s)) = 0, con f'(s) = 1 - theta'(s) * y.
    """
    q = np.asarray(points, float)
    if s0 is None:  # init: proiezione sulla tangente del campione di guida più vicino
        stride = 8
        Pg, sg, thg = model.P[::stride], model.s_grid[::stride], model.theta[::stride]
        flat = q.reshape(-1, 2)
        s0 = np.empty(len(flat))
        for a in range(0, len(flat), 20000):
            blk = flat[a : a + 20000]
            j = np.argmin(((blk[:, None, :] - Pg[None]) ** 2).sum(-1), axis=1)
            v = blk - Pg[j]
            s0[a : a + 20000] = (
                sg[j] + v[:, 0] * np.cos(thg[j]) + v[:, 1] * np.sin(thg[j])
            )
        s0 = s0.reshape(q.shape[:-1])
    s = np.array(s0, float)
    for _ in range(n_newton):
        Ps, _, d, k = model.frame(s)
        v = q - Ps
        f = d[..., 0] * v[..., 1] - d[..., 1] * v[..., 0]
        y = (v * d).sum(-1)
        step = f / np.maximum(1.0 - k * y, 0.2)  # f' > 0 nella zona senza pieghe
        s = np.clip(s - step, model.s_grid[0], model.s_grid[-1])
        if np.max(np.abs(step)) < 1e-3:
            break
    Ps, _, d, _ = model.frame(s)
    return s, ((q - Ps) * d).sum(-1)


def estimate_local_fan(
    strips: list[StripGeometry],
    bandwidth: float = 80.0,
    follow_centroids: bool = False,
    h_bandwidth: float = 300.0,
    margin: float = 200.0,
    n_iter: int = 3,
) -> LocalFanModel:
    """Stima theta(s) dalle strip vicine (le strip devono essere in ordine di percorso).

    `bandwidth` grande -> theta(s) lineare -> correzione polare globale.
    `bandwidth` piccolo -> segue le variazioni di inclinazione strip per strip
    (troppo piccolo -> insegue il rumore della stima di rotazione dello stitcher).
    `follow_centroids` = True: la riga dei centroidi diventa orizzontale
    (equivalente di path_degree > 0 della versione globale).
    """
    C = np.array([g.centroid for g in strips])
    th = np.unwrap(np.radians([g.angle_deg for g in strips]))

    # ascissa iniziale: passi tra centroidi proiettati sulla tangente media
    tm = 0.5 * (th[1:] + th[:-1])
    steps = np.einsum(
        "ni,ni->n", np.diff(C, axis=0), np.stack([np.cos(tm), np.sin(tm)], 1)
    )
    s = np.concatenate([[0.0], np.cumsum(steps)])
    if np.any(np.diff(s) <= 0):
        print("Attenzione: strip non monotone lungo il percorso")

    for _ in range(n_iter):  # raffina s proiettando i centroidi sulla guida corrente
        s_grid, theta, dtheta, P = _build_guide(s, th, C, bandwidth, margin)
        model = LocalFanModel(
            s_grid, theta, dtheta, P, np.zeros_like(s_grid), s, th, bandwidth
        )
        s, y_c = _project(C, model, s0=s)

    if follow_centroids:
        h, _ = local_linear_smooth(s, y_c, s_grid, h_bandwidth)
        h = _hold_ends(h, s_grid, s.min(), s.max())
    else:
        h = np.full_like(s_grid, np.median(y_c))
    return LocalFanModel(s_grid, theta, dtheta, P, h, s, th, bandwidth)


def local_forward(points, model: LocalFanModel) -> np.ndarray:
    """Immagine stitchata -> immagine rettificata (coordinate non traslate)."""
    s, y = _project(points, model)
    return np.stack([s, y - np.interp(s, model.s_grid, model.h)], axis=-1)


def local_inverse(xy, model: LocalFanModel) -> np.ndarray:
    """Immagine rettificata (coordinate non traslate) -> immagine stitchata."""
    s, y = xy[..., 0], xy[..., 1]
    Ps, _, d, _ = model.frame(s)
    return Ps + (y + np.interp(s, model.s_grid, model.h))[..., None] * d


def local_rectify(
    image, strips: list[StripGeometry], model: LocalFanModel, margin: int = 4
):
    """Come polar_rectify, con il modello locale.

    :return: (immagine rettificata, poligoni rettificati per strip, offset (x0, y0))
    """
    dense = [[densify(p) for p in g.polygons] for g in strips]
    fwd = local_forward(np.vstack([p for polys in dense for p in polys]), model)
    x0, y0 = fwd.min(axis=0) - margin
    x1, y1 = fwd.max(axis=0) + margin
    out_w, out_h = int(np.ceil(x1 - x0)), int(np.ceil(y1 - y0))

    xs, ys = np.meshgrid(
        np.arange(out_w, dtype=np.float64) + x0, np.arange(out_h, dtype=np.float64) + y0
    )
    src = local_inverse(np.stack([xs, ys], axis=-1), model).astype(np.float32)
    rectified = cv2.remap(
        image,
        src[..., 0],
        src[..., 1],
        interpolation=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=0,
    )
    offset = np.array([x0, y0])
    rect_polys = [[local_forward(p, model) - offset for p in polys] for polys in dense]
    return rectified, rect_polys, (float(x0), float(y0))


def rectify_image(image, strips, bandwidth: float = 80.0):
    """Rettifica in una sola chiamata.

    :param image: immagine stitchata.
    :param strips: geometria delle strip (dizionario di Stitcher.strip_geometry,
        percorso del JSON, oppure lista di StripGeometry).
    :param bandwidth: larghezza (px) del modello locale (vedi estimate_local_fan).
    :return: immagine rettificata.
    """
    geom = strips if isinstance(strips, list) else load_strip_geometry(strips)
    if len(geom) < 2:
        raise ValueError("servono almeno 2 strip per la rettifica")
    # The guide must extend past the first/last centroid at least as far as those strips
    # reach (the end strips cover the whole frame side), or their outer part is cut.
    reach = max(
        np.max(np.linalg.norm(np.vstack(g.polygons) - g.centroid, axis=1))
        for g in (geom[0], geom[-1])
    )
    model = estimate_local_fan(geom, bandwidth=bandwidth, margin=max(200.0, reach + 50.0))
    rectified, _, _ = local_rectify(image, geom, model)
    return rectified
