// Toolbar e controlli form dell'editor
import { editor } from '../state.js?v=a5dd6aa967c0';
import { savePatch } from './patch.js?v=a5dd6aa967c0';
import { deleteSelected } from './selection.js?v=a5dd6aa967c0';
import { zoomBy, zoomFit } from './zoom.js?v=a5dd6aa967c0';
import { renderCircleDiameters, updateMetricsFromCircles } from './render.js?v=a5dd6aa967c0';
import { requestEstimate } from './estimate.js?v=a5dd6aa967c0';
import {
    toggleAddMode,
    toggleTrunksEditMode,
    toggleRefMode,
    toggleContourMode,
    confirmReference,
    cancelReference,
} from './modes.js?v=a5dd6aa967c0';
import {
    advanceConfidenceReview,
    toggleFullscreen,
} from './events.js?v=a5dd6aa967c0';
import { undo, redo } from './history.js?v=a5dd6aa967c0';

export function wireEditorToolbar(root = document) {
    root.addEventListener('click', e => {
        const target = e.target.closest('[data-action]');
        if (!target || !root.contains(target)) return;
        switch (target.dataset.action) {
            case 'toggle-add-mode': toggleAddMode(root); break;
            case 'toggle-trunks-edit-mode': toggleTrunksEditMode(root); break;
            case 'toggle-ref-mode': toggleRefMode(root); break;
            case 'toggle-contour-mode': toggleContourMode(root); break;
            case 'toggle-fullscreen': toggleFullscreen(root); break;
            case 'undo': undo(root); break;
            case 'redo': redo(root); break;
            case 'delete-selected': deleteSelected(root); break;
            case 'zoom-in': zoomBy(1.2, root); break;
            case 'zoom-out': zoomBy(1 / 1.2, root); break;
            case 'zoom-fit': zoomFit(root); break;
            case 'confidence-review': advanceConfidenceReview(root); break;
            case 'ref-confirm': confirmReference(root); break;
            case 'ref-cancel': cancelReference(root); break;
        }
    });
    root.querySelector('[data-action="toggle-ref-visibility"]')?.addEventListener('change', e => {
        const canvas = root.querySelector('[data-el="editor-canvas"]');
        if (canvas) canvas.dataset.refHidden = e.target.checked ? '' : '1';
    });
    root.querySelector('[data-action="toggle-contour-visibility"]')?.addEventListener('change', e => {
        const canvas = root.querySelector('[data-el="editor-canvas"]');
        if (canvas) canvas.dataset.contourHidden = e.target.checked ? '' : '1';
    });
    root.querySelector('[data-action="toggle-modified-visibility"]')?.addEventListener('change', e => {
        const canvas = root.querySelector('[data-el="editor-canvas"]');
        if (canvas) canvas.dataset.showModified = e.target.checked ? '1' : '';
    });
    // Submit on Enter / Escape in entrambi gli input del popup
    const popupKeyHandler = e => {
        if (e.key === 'Enter') { e.preventDefault(); confirmReference(root); }
        if (e.key === 'Escape') { e.preventDefault(); cancelReference(root); }
    };
    root.querySelector('[data-el="ref-length-input"]')?.addEventListener('keydown', popupKeyHandler);
    root.querySelector('[data-el="ref-trunk-input"]')?.addEventListener('keydown', popupKeyHandler);
    const refreshDraftReferenceMetrics = () => {
        if (!editor.refMode || !editor.refDraft?.editing) return;
        updateMetricsFromCircles(root);
        renderCircleDiameters(root);
    };
    root.querySelector('[data-el="ref-length-input"]')?.addEventListener('input', refreshDraftReferenceMetrics);
    root.querySelector('[data-el="ref-length-unit"]')?.addEventListener('change', refreshDraftReferenceMetrics);

    // Sync live: se l'utente cambia la lunghezza nel form, aggiorna editor.lengthM e ricalcola i volumi visualizzati
    const lunghezzaInput = root.querySelector('[data-field="form-lunghezza"]');
    lunghezzaInput?.addEventListener('input', e => {
        const v = parseFloat(e.target.value);
        if (v > 0) {
            editor.lengthM = v;
            renderCircleDiameters(root);
            updateMetricsFromCircles(root);
            requestEstimate({ root });
        }
    });

    // Lo stepper aggiorna la lunghezza e attiva il ricalcolo delle metriche
    root.querySelector('[data-el="stepper-lunghezza"]')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-stepper-delta]');
        if (!btn || !lunghezzaInput) return;
        const delta = parseFloat(btn.dataset.stepperDelta);
        const current = parseFloat(lunghezzaInput.value) || 0;
        const next = Math.max(0.5, Math.round((current + delta) * 2) / 2); // step 0.5
        lunghezzaInput.value = next;
        lunghezzaInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Aggiorna il numero di carri e salva il valore nel backend
    const carriInput = root.querySelector('[data-field="form-n-carri"]');
    if (carriInput) {
        editor.nCarri = Math.max(0, Math.floor(Number(carriInput.value) || 0));
        let carriPatchTimer = null;
        carriInput.addEventListener('input', e => {
            const v = Math.max(0, Math.floor(Number(e.target.value) || 0));
            editor.nCarri = v;
            updateMetricsFromCircles(root);
            clearTimeout(carriPatchTimer);
            carriPatchTimer = setTimeout(() => {
                if (!editor.id) return;
                savePatch(editor.id, { n_carri: v })
                    .catch(err => console.error('PATCH n_carri failed', err));
            }, 400);
        });
    }

}
