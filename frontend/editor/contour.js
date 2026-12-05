// Contorno catasta 
import { editor } from '../state.js?v=a5dd6aa967c0';
import { savePatch } from './patch.js?v=a5dd6aa967c0';
export { pointsToLinearPath } from '../utils/svg-path.js?v=a5dd6aa967c0';

export function captureArcSnapshot(index) {
    const full = editor.contourFull;
    const indices = editor.contourIndices;
    if (!full.length || indices.length !== editor.contour.length) return null;
    const count = full.length;
    const at = indices[index];
    const before = indices[(index - 1 + indices.length) % indices.length];
    const after = indices[(index + 1) % indices.length];
    const snap = new Map();
    const take = (start, end, includeEnd) => {
        const distance = (end - start + count) % count;
        if (!distance) return;
        const lastStep = includeEnd ? distance : distance - 1;
        for (let step = 1; step <= lastStep; step++) {
            const pos = (start + step) % count;
            if (!snap.has(pos)) {
                snap.set(pos, [full[pos][0], full[pos][1]]);
            }
        }
    };
    take(before, at, true);
    take(at, after, false);
    return { before, at, after, count, snap };
}

// Sposta l'handle `index` alla posizione `nextPoint` deformando SOLO l'arco tra l'handle precedente e quello successivo.
export function moveContourHandle(index, nextPoint, origHandle, origArc) {
    const handle = editor.contour[index];
    const full = editor.contourFull;
    const indices = editor.contourIndices;
    if (!handle) return;

    // Fallback: niente full-contour → semplice edit del punto.
    if (!full.length || indices.length !== editor.contour.length || !origArc || !origHandle) {
        editor.contour[index] = nextPoint;
        if (full.length && indices.length === editor.contour.length) {
            full[indices[index]] = [nextPoint[0], nextPoint[1]];
        } else {
            editor.contourFull = editor.contour.map(p => [...p]);
            editor.contourIndices = editor.contour.map((_, i) => i);
        }
        return;
    }

    const dx = nextPoint[0] - origHandle[0];
    const dy = nextPoint[1] - origHandle[1];
    const { before, at, after, count, snap } = origArc;

    // Peso smooth (cosine): campana morbida invece di rampa triangolare.
    const smoothStep = (t) => 0.5 - 0.5 * Math.cos(Math.PI * t);

    const applyArc = (start, end, fromWeight, toWeight, includeEnd) => {
        const distance = (end - start + count) % count;
        if (!distance) return;
        const lastStep = includeEnd ? distance : distance - 1;
        for (let step = 1; step <= lastStep; step++) {
            const t = step / distance;
            const weight = fromWeight + (toWeight - fromWeight) * smoothStep(t);
            const pos = (start + step) % count;
            const base = snap.get(pos);
            if (!base) continue;
            // Float durante il drag, arrotondamento solo in scheduleContourPatch.
            full[pos] = [base[0] + dx * weight, base[1] + dy * weight];
        }
    };
    applyArc(before, at, 0, 1, true);
    applyArc(at, after, 1, 0, false);
    editor.contour[index] = nextPoint;
}

export function markContourManual() {
    editor.contourManual = true;
}

export function scheduleContourPatch() {
    clearTimeout(editor.contourPatchTimer);
    editor.contourPatchTimer = setTimeout(() => {
        // Il backend attende list[list[int]]: arrotondiamo QUI, non durante
        // l'edit, così a schermo il bordo scorre liscio in float e solo al
        // salvataggio torna a coordinate pixel coerenti col backend.
        const roundPts = pts => pts.map(([x, y]) => [Math.round(x), Math.round(y)]);
        savePatch(editor.id, {
            contour: roundPts(editor.contour),
            contour_full: roundPts(editor.contourFull),
            contour_indices: editor.contourIndices,
        }).catch(err => console.error('PATCH contour failed', err));
    }, 500);
}
