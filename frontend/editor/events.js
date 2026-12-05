// Gestisce gli eventi dell’editor e coordina i relativi moduli
import { editor } from '../state.js?v=a5dd6aa967c0';
import { setText } from '../utils/dom.js?v=a5dd6aa967c0';
import { screenToImage, computeMpp, toMeters } from './geometry.js?v=a5dd6aa967c0';
import {
    renderCircles,
    renderContour,
    renderReference,
    renderCircleDiameters,
    updateReferenceDraftLine,
    updateMetricsFromCircles,
    renderMeanDiameter,
    applyTransform,
    showStretchHandle,
    updateStretchHandle,
    hideStretchHandle,
} from './render.js?v=a5dd6aa967c0';
import {
    setAddMode,
    setContourMode,
    setRefMode,
    setTrunksEditMode,
    showRefPopup,
    toggleAddMode,
    toggleContourMode,
    toggleRefMode,
    toggleTrunksEditMode,
} from './modes.js?v=a5dd6aa967c0';
import {
    captureArcSnapshot,
    moveContourHandle,
    markContourManual,
    scheduleContourPatch,
} from './contour.js?v=a5dd6aa967c0';
import { savePatch, schedulePatch } from './patch.js?v=a5dd6aa967c0';
import { pushHistory, undo, redo } from './history.js?v=a5dd6aa967c0';
import {
    selectOnly,
    clearSelection,
    toggleSelect,
    deleteSelected,
} from './selection.js?v=a5dd6aa967c0';
import { zoomBy, zoomFit, onWheel } from './zoom.js?v=a5dd6aa967c0';
import { requestEstimate } from './estimate.js?v=a5dd6aa967c0';
import { confidenceLevel } from './confidence.js?v=a5dd6aa967c0';

let editorRoot = document;
let liveReferenceFrame = 0;
let pendingReferenceMpp = null;

function scheduleLiveReferenceRender(mpp) {
    pendingReferenceMpp = mpp;
    if (liveReferenceFrame) return;
    liveReferenceFrame = requestAnimationFrame(() => {
        liveReferenceFrame = 0;
        renderReference(editorRoot, pendingReferenceMpp);
        renderMeanDiameter(editorRoot, pendingReferenceMpp);
    });
}

function flushLiveReferenceRender() {
    if (liveReferenceFrame) cancelAnimationFrame(liveReferenceFrame);
    liveReferenceFrame = 0;
    renderReference(editorRoot, editor.mpp);
    renderMeanDiameter(editorRoot, editor.mpp);
}

// Review dei cerchi a bassa confidence
function focusOnConfidenceCircle(circle) {
    const canvas = editorRoot.querySelector('[data-el="editor-canvas"]');
    if (!canvas || !circle) return;
    const rect = canvas.getBoundingClientRect();
    const diameter = Math.max(circle.r * 2, 1);
    const targetZoom = Math.min(rect.width * 0.42 / diameter, rect.height * 0.42 / diameter);
    editor.zoom = Math.max(editor.fitZoom || 0.1, Math.min(6, targetZoom));
    editor.pan.x = rect.width / 2 - circle.x * editor.zoom;
    editor.pan.y = rect.height / 2 - circle.y * editor.zoom;
    editor.confidenceReviewTargetCid = circle.cid;
    selectOnly(circle.cid);
    setTrunksEditMode(true);
    applyTransform();
    renderCircles();
    canvas.tabIndex = -1;
    canvas.focus({ preventScroll: true });
}

export function updateConfidenceReviewControls() {
    const button = editorRoot.querySelector('[data-action="confidence-review"]');
    if (!button) return;
    const status = editorRoot.querySelector('[data-field="confidence-review-status"]');
    if (editor.confidenceReviewActive) {
        button.textContent = 'Prossimo';
        const circle = editor.confidenceReviewQueue[editor.confidenceReviewIndex];
        const group = circle?.confidence < 0.65 ? 'rosso' : 'arancione';
        setText(editorRoot, 'confidence-review-status', circle
            ? `${circle.confidenceConfirmed ? 'Verificato come corretto' : `${group[0].toUpperCase()}${group.slice(1)} · ${editor.confidenceReviewIndex + 1} di ${editor.confidenceReviewQueue.length}`} · Invio per confermare`
            : 'Controllo completato');
    } else {
        button.textContent = 'Controlla';
        if (status && editor.confidenceReviewIndex >= 0) status.textContent = 'Controllo completato';
    }
}

export function advanceConfidenceReview() {
    if (!editor.confidenceReviewActive) {
        // Prima tutti i rossi, poi gli arancioni
        editor.confidenceReviewQueue = editor.circles
            .filter(c => c.confidence != null && c.confidence < 0.85 && !c.confidenceConfirmed)
            .sort((a, b) => {
                const bandA = a.confidence < 0.65 ? 0 : 1;
                const bandB = b.confidence < 0.65 ? 0 : 1;
                return bandA - bandB || a.confidence - b.confidence || a.cid - b.cid;
            });
        editor.confidenceReviewIndex = -1;
        editor.confidenceReviewActive = editor.confidenceReviewQueue.length > 0;
        if (!editor.confidenceReviewActive) {
            editor.confidenceReviewTargetCid = null;
            setText(editorRoot, 'confidence-review-status', 'Nessun cerchio rosso o arancione da controllare');
            renderCircles();
            updateConfidenceReviewControls();
            return;
        }
    }
    editor.confidenceReviewIndex += 1;
    if (editor.confidenceReviewIndex >= editor.confidenceReviewQueue.length) {
        editor.confidenceReviewActive = false;
        editor.confidenceReviewTargetCid = null;
        renderCircles();
        updateConfidenceReviewControls();
        return;
    }
    focusOnConfidenceCircle(editor.confidenceReviewQueue[editor.confidenceReviewIndex]);
    updateConfidenceReviewControls();
}

function confirmCurrentConfidenceCircle() {
    if (!editor.confidenceReviewActive) return;
    const circle = editor.confidenceReviewQueue[editor.confidenceReviewIndex];
    if (!circle) return;
    circle.confidenceConfirmed = true;
    selectOnly(circle.cid);
    renderCircles();
    updateMetricsFromCircles();
    setText(editorRoot, 'confidence-review-status', 'Verificato come corretto · Invio');
    schedulePatch({ immediate: true });
}

// Conferma il cerchio selezionato e aggiorna il suo stato
function confirmSelectedCircle() {
    const circle = editor.circles.find(c => c.selected);
    if (!circle) return;
    const level = confidenceLevel(circle);
    if (level !== 'medium' && level !== 'low') return;
    circle.confidenceConfirmed = true;
    renderCircles(editorRoot);
    updateMetricsFromCircles(editorRoot);
    schedulePatch({ immediate: true });
}

// Fullscreen
export function setFullscreen(on) {
    editor.fullscreen = !!on;
    const card = editorRoot.querySelector('[data-el="editor-card"]');
    if (card) card.classList.toggle('card--fullscreen', on);
    const icon = editorRoot.querySelector('[data-field="fullscreen-icon"]');
    if (icon) icon.textContent = on ? 'fullscreen_exit' : 'fullscreen';
    const fullscreenButton = editorRoot.querySelector('[data-action="toggle-fullscreen"]');
    if (fullscreenButton) {
        const label = on ? 'Esci da schermo intero' : 'Schermo intero';
        fullscreenButton.title = `${label} (F)`;
        fullscreenButton.setAttribute('aria-label', label);
    }
    requestAnimationFrame(zoomFit);
}

export function toggleFullscreen() {
    setFullscreen(!editor.fullscreen);
}

// Gestisce il puntatore e il doppio clic
function onCanvasMouseDown(e) {
    // I controlli del popup gestiscono i propri click; sul canvas, il focus passa all’editor per abilitare le scorciatoie
    if (e.button !== 0) return;
    if (e.target.closest('[data-el="ref-popup"]')) return;
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
        active.blur();
    }
    const canvas = editorRoot.querySelector('[data-el="editor-canvas"]');

    // Drag di un marker del riferimento già salvato
    const refMarker = e.target.closest('.ref-marker[data-ref-end]');
    if (editor.refMode && editor.refDraft?.editing && refMarker && editor.reference) {
        editor.refDragging = { end: refMarker.dataset.refEnd, moved: false };
        if (canvas) canvas.dataset.refDragging = '1';
        e.preventDefault();
        return;
    }

    // In modalità riferimento, trascina fuori dagli estremi per spostare l’immagine
    if (editor.refMode && editor.refDraft?.editing) {
        editor.panStart = {
            screenX: e.clientX,
            screenY: e.clientY,
            origPanX: editor.pan.x,
            origPanY: editor.pan.y,
            moved: false,
        };
        canvas.dataset.panning = '1';
        e.preventDefault();
        return;
    }

    // Modifica bordo: drag su un handle del bordo
    const contourHandle = e.target.closest('.contour-handle');
    if (editor.contourMode && contourHandle) {
        const idx = parseInt(contourHandle.getAttribute('data-idx'), 10);
        // Calcola lo spostamento dal bordo iniziale per evitare errori di arrotondamento accumulati
        const handle = editor.contour[idx];
        const origHandle = handle ? [handle[0], handle[1]] : null;
        const origArc = captureArcSnapshot(idx);
        editor.contourDragging = { idx, moved: false, origHandle, origArc };
        e.preventDefault();
        return;
    }

    // Aggiungi riferimento: raccogli 2 click, poi popup.
    if (editor.refMode) {
        const img = screenToImage(e.clientX, e.clientY);
        if (img.x < 0 || img.x > editor.W || img.y < 0 || img.y > editor.H) return;
        if (!editor.refDraft) {
            editor.refDraft = { start: { x: img.x, y: img.y }, end: null, cursor: null };
            setText(editorRoot, 'ref-banner-title', 'Primo punto piazzato. Ora seleziona il secondo.');
            setText(editorRoot, 'ref-banner-desc', 'Il secondo punto deve essere un punto con distanza nota dal primo.');
        } else if (!editor.refDraft.end) {
            editor.refDraft.end = { x: img.x, y: img.y };
            editor.refDraft.cursor = null;
            showRefPopup();
        }
        renderReference();
        e.preventDefault();
        return;
    }

    // Cerchio: seleziona + decide move o resize-stretch in base al punto
    const tronco = e.target.closest('.tronco');
    if (editor.editTrunksMode && tronco) {
        const cid = parseInt(tronco.dataset.cid, 10);
        const c = editor.circles.find(c => c.cid === cid);
        if (!c) return;

        if (e.shiftKey) {
            toggleSelect(cid);
        } else if (!c.selected) {
            selectOnly(cid);
        }
        renderCircles();
        if (!c.selected) { e.preventDefault(); return; }

        const img = screenToImage(e.clientX, e.clientY);
        const dx = img.x - c.x;
        const dy = img.y - c.y;
        const distFromCenter = Math.hypot(dx, dy);
        const moveThreshold = Math.max(c.r * 0.4, 5);

        if (distFromCenter < moveThreshold) {
            editor.dragging = {
                cid, startImgX: img.x, startImgY: img.y,
                origX: c.x, origY: c.y, moved: false,
            };
            tronco.classList.add('tronco--dragging');
        } else {
            const dir = distFromCenter || 1;
            const anchorX = c.x - (dx / dir) * c.r;
            const anchorY = c.y - (dy / dir) * c.r;
            editor.stretching = {
                cid,
                anchorX, anchorY,
                startClientX: e.clientX,
                startClientY: e.clientY,
                origX: c.x, origY: c.y, origR: c.r,
                moved: false,
            };
        }
        e.preventDefault();
        return;
    }

    // Area vuota del canvas
    if (editor.addMode) {
        const img = screenToImage(e.clientX, e.clientY);
        if (img.x < 0 || img.x > editor.W || img.y < 0 || img.y > editor.H) return;
        editor.addingCircle = {
            startX: img.x,
            startY: img.y,
            startClientX: e.clientX,
            startClientY: e.clientY,
            circle: null,
        };
        e.preventDefault();
        return;
    }

    // Inizia come pan; se non si sposta, il rilascio deseleziona
    editor.panStart = {
        screenX: e.clientX,
        screenY: e.clientY,
        origPanX: editor.pan.x,
        origPanY: editor.pan.y,
        moved: false,
    };
    canvas.dataset.panning = '1';
    e.preventDefault();
}

function onCanvasMouseMove(e) {
    if (editor.refMode && editor.refDraft?.start && !editor.refDraft.end && !editor.refDraft.editing) {
        const img = screenToImage(e.clientX, e.clientY);
        updateReferenceDraftLine({
            x: Math.max(0, Math.min(editor.W, img.x)),
            y: Math.max(0, Math.min(editor.H, img.y)),
        });
        return;
    }
    if (editor.addingCircle) {
        const draft = editor.addingCircle;
        const movedOnScreen = Math.hypot(
            e.clientX - draft.startClientX,
            e.clientY - draft.startClientY,
        );
        if (movedOnScreen < 3) return;

        const img = screenToImage(e.clientX, e.clientY);
        const x = Math.max(0, Math.min(editor.W, img.x));
        const y = Math.max(0, Math.min(editor.H, img.y));
        const radius = Math.max(2, Math.hypot(x - draft.startX, y - draft.startY) / 2);
        const centerX = (draft.startX + x) / 2;
        const centerY = (draft.startY + y) / 2;
        if (!draft.circle) {
            clearSelection();
            draft.circle = {
                cid: editor.nextCid++,
                x: centerX,
                y: centerY,
                r: radius,
                // Un cerchio aggiunto a mano è implicitamente "verificato": lo trattiamo come confidence alta (bordo verde)
                confidenceConfirmed: true,
                selected: true,
                modified: true,
            };
            editor.circles.push(draft.circle);
        } else {
            draft.circle.x = centerX;
            draft.circle.y = centerY;
            draft.circle.r = radius;
        }
        renderCircles();
        updateMetricsFromCircles();
        return;
    }
    if (editor.contourDragging) {
        // Sposta solo il punto selezionato; arrotonda le coordinate al salvataggio
        const img = screenToImage(e.clientX, e.clientY);
        const p = editor.contour[editor.contourDragging.idx];
        if (p) {
            const drag = editor.contourDragging;
            moveContourHandle(
                drag.idx,
                [img.x, img.y],
                drag.origHandle,
                drag.origArc,
            );
            drag.moved = true;
            renderContour();
            updateMetricsFromCircles();
        }
        return;
    }
    if (editor.refDragging) {
        const img = screenToImage(e.clientX, e.clientY);
        if (editor.refDraft?.editing) {
            const target = editor.refDragging.end === 'start'
                ? editor.refDraft.start
                : editor.refDraft.end;
            target.x = img.x;
            target.y = img.y;
            const rawLength = Number.parseFloat(editorRoot.querySelector('[data-el="ref-length-input"]')?.value);
            const lengthUnit = editorRoot.querySelector('[data-el="ref-length-unit"]')?.value || 'm';
            const actualLength = Number.isFinite(rawLength) && rawLength > 0
                ? toMeters(rawLength, lengthUnit)
                : editor.reference.actual_length;
            editor.reference = {
                ...editor.reference,
                start_x: editor.refDraft.start.x,
                start_y: editor.refDraft.start.y,
                end_x: editor.refDraft.end.x,
                end_y: editor.refDraft.end.y,
                actual_length: actualLength,
            };
            editor.mpp = computeMpp(editor.reference);
            editor.refDragging.moved = true;
            scheduleLiveReferenceRender(editor.mpp);
            return;
        } else {
            const ref = editor.reference;
            if (editor.refDragging.end === 'start') {
                ref.start_x = img.x;
                ref.start_y = img.y;
            } else {
                ref.end_x = img.x;
                ref.end_y = img.y;
            }
            editor.mpp = computeMpp(ref);
            updateMetricsFromCircles();
            renderCircleDiameters();
        }
        editor.refDragging.moved = true;
        renderReference();
        return;
    }
    if (editor.panStart) {
        const dx = e.clientX - editor.panStart.screenX;
        const dy = e.clientY - editor.panStart.screenY;
        if (!editor.panStart.moved && Math.hypot(dx, dy) > 3) {
            editor.panStart.moved = true;
        }
        if (editor.panStart.moved) {
            editor.pan.x = editor.panStart.origPanX + dx;
            editor.pan.y = editor.panStart.origPanY + dy;
            applyTransform();
        }
        return;
    }
    if (editor.dragging) {
        const img = screenToImage(e.clientX, e.clientY);
        const c = editor.circles.find(c => c.cid === editor.dragging.cid);
        if (!c) return;
        c.x = editor.dragging.origX + (img.x - editor.dragging.startImgX);
        c.y = editor.dragging.origY + (img.y - editor.dragging.startImgY);
        editor.dragging.moved = true;
        renderCircles();
        updateMetricsFromCircles();
        return;
    }
    if (editor.stretching) {
        const st = editor.stretching;
        const dxScreen = e.clientX - st.startClientX;
        const dyScreen = e.clientY - st.startClientY;
        if (!st.moved && Math.hypot(dxScreen, dyScreen) < 3) return;

        const img = screenToImage(e.clientX, e.clientY);
        const c = editor.circles.find(c => c.cid === st.cid);
        if (!c) return;
        if (!st.moved) {
            showStretchHandle(img.x, img.y);
        }
        const { anchorX, anchorY } = st;
        c.x = (anchorX + img.x) / 2;
        c.y = (anchorY + img.y) / 2;
        c.r = Math.max(2, Math.hypot(img.x - anchorX, img.y - anchorY) / 2);
        st.moved = true;
        renderCircles();
        updateMetricsFromCircles();
        updateStretchHandle(img.x, img.y);
    }
}

function onCanvasMouseUp(_e) {
    const canvas = editorRoot.querySelector('[data-el="editor-canvas"]');
    if (canvas) canvas.dataset.panning = '';

    if (editor.addingCircle) {
        const created = !!editor.addingCircle.circle;
        editor.addingCircle = null;
        if (created) {
            pushHistory();
            schedulePatch({ immediate: true });
            requestEstimate();
        }
    }

    if (editor.contourDragging) {
        const moved = editor.contourDragging.moved;
        editor.contourDragging = null;
        if (moved) {
            markContourManual();
            scheduleContourPatch();
            requestEstimate();
        }
    }
    if (editor.refDragging) {
        const moved = editor.refDragging.moved;
        const wasEditing = editor.refDraft?.editing;
        editor.refDragging = null;
        const canvas2 = editorRoot.querySelector('[data-el="editor-canvas"]');
        if (canvas2) delete canvas2.dataset.refDragging;
        if (moved) {
            if (wasEditing) {
                flushLiveReferenceRender();
                updateMetricsFromCircles(editorRoot);
                // Aggiorna i volumi, ma salva il riferimento solo alla conferma
                requestEstimate({ root: editorRoot });
            } else {
                savePatch(editor.id, { reference_measurement: editor.reference })
                    .catch(err => console.error('PATCH ref move failed', err));
                requestEstimate({ root: editorRoot });
            }
        }
    }

    if (editor.dragging) {
        const moved = editor.dragging.moved;
        const cid = editor.dragging.cid;
        editor.dragging = null;
        editorRoot.querySelectorAll('.tronco--dragging').forEach(el => el.classList.remove('tronco--dragging'));
        if (moved) {
            const c = editor.circles.find(c => c.cid === cid);
            if (c) c.modified = true;
            pushHistory();
            schedulePatch({ immediate: true });
            updateMetricsFromCircles();
            renderCircles();
            requestEstimate();
        }
    }
    if (editor.stretching) {
        const moved = editor.stretching.moved;
        const cid = editor.stretching.cid;
        editor.stretching = null;
        hideStretchHandle();
        if (moved) {
            const c = editor.circles.find(c => c.cid === cid);
            if (c) c.modified = true;
            pushHistory();
            schedulePatch({ immediate: true });
            renderCircles();
            requestEstimate();
        }
    }
    if (editor.panStart) {
        if (!editor.panStart.moved && !editor.refMode) {
            if (editor.circles.some(c => c.selected)) {
                clearSelection();
                renderCircles();
            }
        }
        editor.panStart = null;
    }
}

function onCanvasDblClick(e) {
    if (!editor.contourMode || editor.contour.length < 3) return;

    const handle = e.target.closest?.('.contour-handle');
    if (handle) {
        e.preventDefault();
        e.stopPropagation();
        const idx = Number(handle.getAttribute('data-idx'));
        if (!Number.isInteger(idx) || editor.contour.length <= 3) return;
        const count = editor.contourFull.length;
        if (count >= 3 && editor.contourIndices.length === editor.contour.length) {
            const prev = editor.contourIndices[(idx - 1 + editor.contour.length) % editor.contour.length];
            const next = editor.contourIndices[(idx + 1) % editor.contour.length];
            const distance = (next - prev + count) % count;
            const a = editor.contourFull[prev];
            const b = editor.contourFull[next];
            for (let step = 1; step < distance; step++) {
                const pos = (prev + step) % count;
                const t = step / distance;
                editor.contourFull[pos] = [
                    Math.round(a[0] + (b[0] - a[0]) * t),
                    Math.round(a[1] + (b[1] - a[1]) * t),
                ];
            }
        }
        editor.contour.splice(idx, 1);
        editor.contourIndices.splice(idx, 1);
    } else {
        const click = screenToImage(e.clientX, e.clientY);
        const inner = editorRoot.querySelector('[data-el="editor-canvas-inner"]');
        if (!inner || click.x < 0 || click.x > editor.W || click.y < 0 || click.y > editor.H) return;

        // Inserisce il vertice sul segmento esistente più vicino al click
        const scale = inner.getBoundingClientRect().width / editor.W;
        const maxDistance = 14 / scale;
        const full = editor.contourFull.length >= 3 ? editor.contourFull : editor.contour;
        let closest = null;
        for (let i = 0; i < full.length; i++) {
            const a = full[i];
            const b = full[(i + 1) % full.length];
            const dx = b[0] - a[0];
            const dy = b[1] - a[1];
            const lengthSq = dx * dx + dy * dy;
            const t = lengthSq ? Math.max(0, Math.min(1,
                ((click.x - a[0]) * dx + (click.y - a[1]) * dy) / lengthSq
            )) : 0;
            const point = [a[0] + t * dx, a[1] + t * dy];
            const distance = Math.hypot(click.x - point[0], click.y - point[1]);
            if (!closest || distance < closest.distance) {
                closest = { segmentIndex: i, point, distance };
            }
        }
        if (!closest || closest.distance > maxDistance) return;
        e.preventDefault();
        e.stopPropagation();
        if (editor.contourFull.length < 3 || editor.contourIndices.length !== editor.contour.length) {
            const handleIndex = Math.min(closest.segmentIndex + 1, editor.contour.length);
            editor.contour.splice(handleIndex, 0, closest.point.map(Math.round));
            editor.contourIndices.splice(handleIndex, 0, handleIndex);
        } else {
            const oldCount = editor.contourFull.length;
            const insertAt = closest.segmentIndex + 1;
            let handleInsertAt = editor.contour.length;
            for (let i = 0; i < editor.contourIndices.length; i++) {
                const start = editor.contourIndices[i];
                const end = editor.contourIndices[(i + 1) % editor.contourIndices.length];
                const arcLength = (end - start + oldCount) % oldCount;
                const offset = (insertAt - start + oldCount) % oldCount;
                if (offset > 0 && offset < arcLength) {
                    handleInsertAt = i + 1;
                    break;
                }
            }
            const point = closest.point.map(Math.round);
            editor.contourFull.splice(insertAt, 0, point);
            editor.contourIndices = editor.contourIndices.map(i => i >= insertAt ? i + 1 : i);
            editor.contour.splice(handleInsertAt, 0, point);
            editor.contourIndices.splice(handleInsertAt, 0, insertAt);
        }
    }

    markContourManual();
    renderContour();
    updateMetricsFromCircles();
    scheduleContourPatch();
}

// Keyboard
function onKeyDown(e) {
    const t = e.target;
    if (t?.isContentEditable || t?.closest?.('input, textarea, select, button, [contenteditable="true"], [role="textbox"], [role="combobox"]')) return;

    if (e.key === 'Enter' && !t?.closest?.('button')) {
        if (editor.confidenceReviewActive) {
            e.preventDefault();
            confirmCurrentConfidenceCircle();
            return;
        }
        // Fuori dal flusso "Controlla": Invio conferma il cerchio selezionato se è giallo o rosso, portandolo al verde
        if (editor.circles.some(c => c.selected)) {
            e.preventDefault();
            confirmSelectedCircle();
            return;
        }
    }

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
        return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
        return;
    }

    switch (e.key.toLowerCase()) {
        case 'c': toggleAddMode(); break;
        case 'm': toggleTrunksEditMode(); break;
        case 'r': toggleRefMode(); break;
        case 'b': toggleContourMode(); break;
        case 'f': toggleFullscreen(); break;
        case 'escape':
            if (editor.fullscreen) setFullscreen(false);
            else if (editor.refMode) setRefMode(false);
            else if (editor.contourMode) setContourMode(false);
            else if (editor.addMode) setAddMode(false);
            else if (editor.circles.some(c => c.selected)) {
                clearSelection();
                renderCircles();
            }
            break;
        case '+': case '=': zoomBy(1.2); break;
        case '-': case '_': zoomBy(1 / 1.2); break;
        case '0': zoomFit(); break;
        case 'delete': case 'backspace':
            deleteSelected();
            e.preventDefault();
            break;
    }
}

// Wire
export function wireCanvasEvents(root = document) {
    editorRoot = root;
    const canvas = editorRoot.querySelector('[data-el="editor-canvas"]');
    if (!canvas) return;
    canvas.addEventListener('pointerdown', event => {
        onCanvasMouseDown(event);
        if (
            editor.refDragging || editor.dragging || editor.stretching ||
            editor.contourDragging || editor.addingCircle || editor.panStart
        ) {
            canvas.setPointerCapture(event.pointerId);
        }
    });
    window.addEventListener('pointermove', onCanvasMouseMove);
    window.addEventListener('pointerup', onCanvasMouseUp);
    canvas.addEventListener('dblclick', onCanvasDblClick);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    // Keydown globale: la tastiera agisce sull'editor anche se il focus non è dentro editorRoot
    document.addEventListener('keydown', onKeyDown);
}
