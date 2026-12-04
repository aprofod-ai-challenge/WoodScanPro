// Geometria dell’editor. Il diametro è l’unico calcolo locale; volumi e aree arrivano da /estimate
import { editor } from '../state.js?v=a5dd6aa967c0';

export function toMeters(value, unit) {
    return unit === 'cm' ? value / 100 : value;
}

// Usa la scala provvisoria durante la modifica del riferimento, altrimenti quella confermata
export function metersPerPixel(root = document) {
    const draft = editor.refDraft;
    if (editor.refMode && draft?.editing && draft.start && draft.end && editor.reference) {
        const input = root.querySelector('[data-el="ref-length-input"]');
        const unit = root.querySelector('[data-el="ref-length-unit"]')?.value || 'm';
        const rawLength = Number.parseFloat(input?.value);
        const actualLength = Number.isFinite(rawLength) && rawLength > 0
            ? toMeters(rawLength, unit)
            : editor.reference.actual_length;
        return computeMpp({
            start_x: draft.start.x,
            start_y: draft.start.y,
            end_x: draft.end.x,
            end_y: draft.end.y,
            actual_length: actualLength,
        });
    }
    return editor.mpp || null;
}

export function computeMpp(ref) {
    if (!ref) return null;
    const dx = ref.end_x - ref.start_x;
    const dy = ref.end_y - ref.start_y;
    const distPx = Math.hypot(dx, dy);
    if (!distPx) return null;
    return ref.actual_length / distPx;
}

// Calcola il diametro in cm dal raggio; restituisce null se manca una scala valida
export function diameterCmFor(circle, root = document, mppOverride = null) {
    const mpp = mppOverride ?? metersPerPixel(root);
    if (!mpp) return null;
    return circle.r * 2 * mpp * 100;
}

export function screenToImage(clientX, clientY, root = document) {
    const inner = root.querySelector('[data-el="editor-canvas-inner"]');
    if (!inner) return { x: 0, y: 0 };
    const rect = inner.getBoundingClientRect();
    const relX = (clientX - rect.left) / rect.width;
    const relY = (clientY - rect.top) / rect.height;
    return { x: relX * editor.W, y: relY * editor.H };
}
