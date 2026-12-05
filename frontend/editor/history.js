// Stack undo/redo per i cerchi dell'editor.
import { editor } from '../state.js?v=a5dd6aa967c0';
import { renderCircles, updateMetricsFromCircles } from './render.js?v=a5dd6aa967c0';
import { schedulePatch } from './patch.js?v=a5dd6aa967c0';

export function pushHistory(root = document) {
    editor.history = editor.history.slice(0, editor.historyIdx + 1);
    editor.history.push(editor.circles.map(c => ({ ...c, selected: false })));
    editor.historyIdx++;
    if (editor.history.length > 100) {
        editor.history.shift();
        editor.historyIdx--;
    }
    updateHistoryButtons(root);
}

export function updateHistoryButtons(root = document) {
    const undoBtn = root.querySelector('[data-action="undo"]');
    const redoBtn = root.querySelector('[data-action="redo"]');
    if (undoBtn) undoBtn.disabled = editor.historyIdx <= 0;
    if (redoBtn) redoBtn.disabled = editor.historyIdx >= editor.history.length - 1;
}

export function undo(root = document) {
    if (editor.historyIdx <= 0) return;
    editor.historyIdx--;
    editor.circles = editor.history[editor.historyIdx].map(c => ({ ...c }));
    renderCircles(root);
    updateMetricsFromCircles(root);
    updateHistoryButtons(root);
    schedulePatch({ root });
}

export function redo(root = document) {
    if (editor.historyIdx >= editor.history.length - 1) return;
    editor.historyIdx++;
    editor.circles = editor.history[editor.historyIdx].map(c => ({ ...c }));
    renderCircles(root);
    updateMetricsFromCircles(root);
    updateHistoryButtons(root);
    schedulePatch({ root });
}
