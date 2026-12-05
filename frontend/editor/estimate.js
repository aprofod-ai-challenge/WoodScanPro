// Richiede la stima all’API e aggiorna le metriche dell’editor
import { editor } from '../state.js?v=a5dd6aa967c0';
import { estimate } from '../api.js?v=a5dd6aa967c0';
import { updateMetricsFromCircles } from './render.js?v=a5dd6aa967c0';

let _estimateSeq = 0;
let _estimateTimer = null;
export function requestEstimate({ immediate = false, root = document } = {}) {
    clearTimeout(_estimateTimer);
    const run = async () => {
        if (!editor.reference || editor.circles.length === 0) {
            editor.estimate = null;
            updateMetricsFromCircles(root);
            return;
        }
        const seq = ++_estimateSeq;
        const circles = editor.circles.map(c => ({ cx: c.x, cy: c.y, radius: c.r }));
        const contourPts = editor.contourFull.length >= 3 ? editor.contourFull : editor.contour;
        const contour = contourPts.map(p => ({ x: p[0], y: p[1] }));
        const measurement = {
            start_x: editor.reference.start_x, start_y: editor.reference.start_y,
            end_x: editor.reference.end_x, end_y: editor.reference.end_y,
            actual_length: editor.reference.actual_length,
        };
        try {
            const res = await estimate(circles, contour, measurement, editor.lengthM || 4);
            if (seq !== _estimateSeq) return;
            editor.estimate = res;
            updateMetricsFromCircles(root);
        } catch (e) {
            console.warn('/estimate fallita:', e);
        }
    };
    if (immediate) run();
    else _estimateTimer = setTimeout(run, 250);
}
