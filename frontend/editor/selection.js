// Gestisce la selezione e l’eliminazione dei cerchi
import { editor } from '../state.js?v=a5dd6aa967c0';
import { renderCircles, updateMetricsFromCircles } from './render.js?v=a5dd6aa967c0';
import { pushHistory } from './history.js?v=a5dd6aa967c0';
import { schedulePatch } from './patch.js?v=a5dd6aa967c0';
import { requestEstimate } from './estimate.js?v=a5dd6aa967c0';

export function selectOnly(cid) {
    for (const c of editor.circles) c.selected = (c.cid === cid);
}

export function clearSelection() {
    for (const c of editor.circles) c.selected = false;
}

export function toggleSelect(cid) {
    const c = editor.circles.find(c => c.cid === cid);
    if (c) c.selected = !c.selected;
}

export function deleteSelected(root = document) {
    const before = editor.circles.length;
    editor.circles = editor.circles.filter(c => !c.selected);
    if (editor.circles.length !== before) {
        renderCircles(root);
        updateMetricsFromCircles(root);
        pushHistory(root);
        schedulePatch({ root });
        requestEstimate({ root });
    }
}
