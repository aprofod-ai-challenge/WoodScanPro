// Gestisce zoom e spostamento dell’immagine nell’editor
import { editor } from '../state.js?v=a5dd6aa967c0';
import { applyTransform } from './render.js?v=a5dd6aa967c0';

// Applica lo zoom mantenendo fermo il punto indicato sullo schermo
export function zoomAt(clientX, clientY, factor, root = document) {
    const inner = root.querySelector('[data-el="editor-canvas-inner"]');
    if (!inner) return;
    const innerRect = inner.getBoundingClientRect();
    const dx = clientX - innerRect.left;
    const dy = clientY - innerRect.top;
    const minZoom = editor.fitZoom > 0 ? editor.fitZoom : 0.1;
    const newZoom = Math.min(10, Math.max(minZoom, editor.zoom * factor));
    const ratio = newZoom / editor.zoom;
    editor.pan.x += dx - dx * ratio;
    editor.pan.y += dy - dy * ratio;
    editor.zoom = newZoom;
    applyTransform(root);
}

export function onWheel(e, root = document) {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    zoomAt(e.clientX, e.clientY, factor, root);
}

export function zoomBy(factor, root = document) {
    const canvas = root.querySelector('[data-el="editor-canvas"]');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor, root);
}

export function zoomFit(root = document) {
    const canvas = root.querySelector('[data-el="editor-canvas"]');
    if (!canvas || !editor.W || !editor.H) return;
    const rect = canvas.getBoundingClientRect();
    const fitZ = Math.min(rect.width / editor.W, rect.height / editor.H);
    editor.fitZoom = fitZ;  // memorizzato per decidere se mostrare i volumi
    editor.zoom = fitZ;
    editor.pan.x = (rect.width - editor.W * fitZ) / 2;
    editor.pan.y = (rect.height - editor.H * fitZ) / 2;
    applyTransform(root);
}
