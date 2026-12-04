// Gestisce le modalità esclusive dell’editor e i controlli del riferimento metrico
import { editor } from '../state.js?v=a5dd6aa967c0';
import { setText, setValue } from '../utils/dom.js?v=a5dd6aa967c0';
import { toMeters, computeMpp } from './geometry.js?v=a5dd6aa967c0';
import { savePatch } from './patch.js?v=a5dd6aa967c0';
import { requestEstimate } from './estimate.js?v=a5dd6aa967c0';
import {
    renderContour,
    renderReference,
    updateMetricsFromCircles,
    applyTransform,
} from './render.js?v=a5dd6aa967c0';

export function setAddMode(on, root = document) {
    editor.addMode = !!on;
    if (on) { setRefMode(false, root); setContourMode(false, root); setTrunksEditMode(false, root); }
    const canvas = root.querySelector('[data-el="editor-canvas"]');
    if (canvas) canvas.dataset.addMode = on ? '1' : '';
    const btn = root.querySelector('[data-action="toggle-add-mode"]');
    if (btn) {
        btn.classList.toggle('btn--primary', on);
        btn.classList.toggle('btn--outline', !on);
    }
}

export function toggleAddMode(root = document) {
    setAddMode(!editor.addMode, root);
}

export function setTrunksEditMode(on, root = document) {
    editor.editTrunksMode = !!on;
    if (on) { setAddMode(false, root); setRefMode(false, root); setContourMode(false, root); }
    const instructions = root.querySelector('[data-el="trunks-edit-instructions"]');
    if (instructions) instructions.hidden = !on;
    const canvas = root.querySelector('[data-el="editor-canvas"]');
    if (canvas) canvas.dataset.editTrunksMode = on ? '1' : '';
    const btn = root.querySelector('[data-action="toggle-trunks-edit-mode"]');
    if (btn) {
        btn.classList.toggle('btn--primary', on);
        btn.classList.toggle('btn--outline', !on);
    }
}

export function toggleTrunksEditMode(root = document) {
    setTrunksEditMode(!editor.editTrunksMode, root);
}

export function setContourMode(on, root = document) {
    editor.contourMode = !!on;
    if (on) { setAddMode(false, root); setRefMode(false, root); setTrunksEditMode(false, root); }
    const canvas = root.querySelector('[data-el="editor-canvas"]');
    if (canvas) canvas.dataset.contourMode = on ? '1' : '';
    const btn = root.querySelector('[data-el="contour-toolbar-btn"]');
    const contourInstructions = root.querySelector('[data-el="contour-edit-instructions"]');
    if (contourInstructions) contourInstructions.hidden = !on;
    root.querySelector('[data-el="ref-edit-instructions"]')?.setAttribute('hidden', '');
    root.querySelector('[data-el="ref-create-instructions"]')?.setAttribute('hidden', '');
    if (btn) {
        btn.classList.toggle('btn--primary', on);
        btn.classList.toggle('btn--outline', !on);
    }
    if (!on) {
        editor.contourDragging = null;
        renderContour(root);
    }
}

export function toggleContourMode(root = document) {
    setContourMode(!editor.contourMode, root);
}

export function setRefMode(on, root = document) {
    editor.refMode = !!on;
    if (on) { setAddMode(false, root); setContourMode(false, root); setTrunksEditMode(false, root); }
    const refEditInstructions = root.querySelector('[data-el="ref-edit-instructions"]');
    const refCreateInstructions = root.querySelector('[data-el="ref-create-instructions"]');
    if (refEditInstructions) refEditInstructions.hidden = !on || !editor.reference;
    if (refCreateInstructions) refCreateInstructions.hidden = !on || !!editor.reference;
    const canvas = root.querySelector('[data-el="editor-canvas"]');
    if (canvas) {
        canvas.dataset.refMode = on ? '1' : '';
        canvas.dataset.refEditing = on && !!editor.refDraft?.editing ? '1' : '';
    }
    root.querySelectorAll('[data-action="toggle-ref-mode"]').forEach(btn => {
        btn.classList.toggle('btn--primary', on);
        btn.classList.toggle('btn--outline', !on);
    });

    // Banner iniziale: riflette lo stato della raccolta punti
    const banner = root.querySelector('[data-el="ref-banner"]');
    if (banner && !editor.reference) {
        banner.hidden = false;
        if (on) {
            setText(root, 'ref-banner-title', 'Seleziona il primo punto sulla foto');
            setText(root, 'ref-banner-desc', 'Clicca sull\'immagine un punto di cui conosci la posizione (es. un estremo di un metro da riferimento).');
            const btn = root.querySelector('[data-field="ref-banner-btn"]');
            if (btn) {
                btn.innerHTML = '<span class="icon icon--sm">close</span> Annulla';
            }
        } else {
            setText(root, 'ref-banner-title', 'Aggiungi il riferimento metrico');
            setText(root, 'ref-banner-desc', 'Seleziona due punti sull\'immagine e inserisci la distanza reale e la lunghezza dei tronchi, per visualizzare i volumi.');
            const btn = root.querySelector('[data-field="ref-banner-btn"]');
            if (btn) {
                btn.innerHTML = '<span class="icon icon--sm">add_location</span> Aggiungi riferimento';
            }
        }
    }

    let restoredReference = false;
    if (!on) {
        if (editor.refDraft?.editing && editor.refDraft.originalReference) {
            editor.reference = { ...editor.refDraft.originalReference };
            editor.mpp = computeMpp(editor.reference);
            restoredReference = true;
        }
        editor.refDraft = null;
        hideRefPopup(root);
    }
    renderReference(root);
    if (!on) {
        updateMetricsFromCircles(root);
        if (restoredReference) requestEstimate({ root });
    }
}

/**
 * Toggle "Aggiungi/Modifica riferimento":
 * - Se non c'è un riferimento salvato: entra in modalità pick 2 punti.
 * - Se c'è già: apre subito il popup precompilato (l'utente può modificare i numeri, trascinare gli estremi sulla foto, oppure confermare)
 */
export function toggleRefMode(root = document) {
    if (editor.refMode) {
        setRefMode(false, root);
        return;
    }
    if (editor.reference) {
        editor.refDraft = {
            start: { x: editor.reference.start_x, y: editor.reference.start_y },
            end:   { x: editor.reference.end_x,   y: editor.reference.end_y   },
            originalReference: { ...editor.reference },
            editing: true,
        };
        setRefMode(true, root);
        centerOnReference(root);
        showRefPopup({
            refMeters:   editor.reference.actual_length,
            trunkMeters: editor.lengthM,
        }, root);
    } else {
        setRefMode(true, root);
    }
}

// Centra e ingrandisce il riferimento per facilitarne la modifica
export function centerOnReference(root = document) {
    const ref = editor.reference;
    const canvas = root.querySelector('[data-el="editor-canvas"]');
    if (!ref || !canvas) return;
    const rect = canvas.getBoundingClientRect();

    const midImgX = (ref.start_x + ref.end_x) / 2;
    const midImgY = (ref.start_y + ref.end_y) / 2;

    const refW = Math.abs(ref.end_x - ref.start_x);
    const refH = Math.abs(ref.end_y - ref.start_y);

    const targetFraction = 0.6;
    const minZoom = editor.fitZoom || 1;
    const zoomX = refW > 1 ? (rect.width * targetFraction) / refW : Infinity;
    const zoomY = refH > 1 ? (rect.height * targetFraction) / refH : Infinity;
    let newZoom = Math.min(zoomX, zoomY);
    if (!isFinite(newZoom)) newZoom = editor.zoom;
    newZoom = Math.max(minZoom, Math.min(4, newZoom));

    editor.zoom = newZoom;
    editor.pan.x = rect.width / 2 - midImgX * newZoom;
    editor.pan.y = rect.height / 2 - midImgY * newZoom;
    applyTransform(root);
}

export function showRefPopup({ refMeters = null, trunkMeters = null } = {}, root = document) {
    const popup = root.querySelector('[data-el="ref-popup"]');
    const refInput = root.querySelector('[data-el="ref-length-input"]');
    const refUnit = root.querySelector('[data-el="ref-length-unit"]');
    const trunkInput = root.querySelector('[data-el="ref-trunk-input"]');
    const trunkUnit = root.querySelector('[data-el="ref-trunk-unit"]');
    if (!popup || !refInput || !trunkInput) return;
    popup.hidden = false;
    refInput.value = refMeters != null ? refMeters : '';
    if (refUnit) refUnit.value = 'm';
    trunkInput.value = trunkMeters != null ? trunkMeters : (editor.lengthM || '');
    if (trunkUnit) trunkUnit.value = 'm';
    setTimeout(() => refInput.focus(), 50);
}

export function hideRefPopup(root = document) {
    const popup = root.querySelector('[data-el="ref-popup"]');
    if (popup) popup.hidden = true;
}

export function confirmReference(root = document) {
    const refInput = root.querySelector('[data-el="ref-length-input"]');
    const refUnit = root.querySelector('[data-el="ref-length-unit"]')?.value || 'm';
    const trunkInput = root.querySelector('[data-el="ref-trunk-input"]');
    const trunkUnit = root.querySelector('[data-el="ref-trunk-unit"]')?.value || 'm';

    const refValueRaw = parseFloat(refInput?.value);
    const trunkValueRaw = parseFloat(trunkInput?.value);

    if (!refValueRaw || refValueRaw <= 0) { refInput?.focus(); return; }
    if (!trunkValueRaw || trunkValueRaw <= 0) { trunkInput?.focus(); return; }

    const refMeters = toMeters(refValueRaw, refUnit);
    const trunkMeters = toMeters(trunkValueRaw, trunkUnit);

    const d = editor.refDraft;
    if (!d || !d.start || !d.end) return;

    editor.reference = {
        start_x: d.start.x,
        start_y: d.start.y,
        end_x: d.end.x,
        end_y: d.end.y,
        actual_length: refMeters,
    };
    // Snapshot mpp aggiornato solo qui: da ora i volumi usano questa scala finché non riapri il popup
    editor.mpp = computeMpp(editor.reference);
    editor.lengthM = trunkMeters;
    editor.refDraft = null;
    requestEstimate({ immediate: true, root });

    setValue(root, 'form-lunghezza', trunkMeters);

    hideRefPopup(root);
    setRefMode(false, root);
    renderReference(root);
    updateMetricsFromCircles(root);
    updateNoRefState(root);

    savePatch(editor.id, {
        reference_measurement: editor.reference,
        lunghezza_tronchi: trunkMeters,
    }).catch(err => {
        console.error('PATCH reference failed', err);
    });
}

export function cancelReference(root = document) {
    setRefMode(false, root);
}

export function updateNoRefState(root = document) {
    const canvas = root.querySelector('[data-el="editor-canvas"]');
    const banner = root.querySelector('[data-el="ref-banner"]');
    const refToolbarBtn = root.querySelector('[data-el="ref-toolbar-btn"]');
    const contourToolbarBtn = root.querySelector('[data-el="contour-toolbar-btn"]');
    const refVisibilityToggle = root.querySelector('[data-el="ref-visibility-toggle"]');
    const contourVisibilityToggle = root.querySelector('[data-el="contour-visibility-toggle"]');
    const hasRef = !!editor.reference;
    if (canvas) canvas.dataset.noRef = hasRef ? '' : '1';
    if (banner) banner.hidden = hasRef;
    if (refToolbarBtn) refToolbarBtn.hidden = !hasRef;
    if (contourToolbarBtn) contourToolbarBtn.hidden = !hasRef;
    if (refVisibilityToggle) refVisibilityToggle.hidden = !hasRef;
    if (contourVisibilityToggle) contourVisibilityToggle.hidden = !hasRef;
}
