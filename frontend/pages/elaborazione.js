// Inizializzazione e azioni della pagina di elaborazione
import { getCatasta, deleteCatasta, deleteScansione, stitchedUrl, scansionePreviewUrl } from '../api.js?v=a5dd6aa967c0';
import { processScan } from './scan-processing.js?v=a5dd6aa967c0';
import { editor } from '../state.js?v=a5dd6aa967c0';
import { computeMpp } from '../editor/geometry.js?v=a5dd6aa967c0';
import { setValue } from '../utils/dom.js?v=a5dd6aa967c0';
import { pushHistory } from '../editor/history.js?v=a5dd6aa967c0';
import { renderCircles, applyTransform, renderReference, renderContour, updateMetricsFromCircles } from '../editor/render.js?v=a5dd6aa967c0';
import { setAddMode, updateNoRefState } from '../editor/modes.js?v=a5dd6aa967c0';
import { wireCanvasEvents } from '../editor/events.js?v=a5dd6aa967c0';
import { requestEstimate } from '../editor/estimate.js?v=a5dd6aa967c0';
import { wireDiametriToggles } from '../editor/metrics-ui.js?v=a5dd6aa967c0';
import { savePatch, adaptCatastaFromBackend } from '../editor/patch.js?v=a5dd6aa967c0';
import { zoomFit } from '../editor/zoom.js?v=a5dd6aa967c0';
import { renderEditorMetrics, updatePreviewFromForm, wirePreviewForm, fillHeader, editorPatchPayload, wireCategoriaSegmented } from '../scheda/form.js?v=a5dd6aa967c0';
import { wireEditorToolbar } from '../editor/toolbar.js?v=a5dd6aa967c0';
import { setDiscardButtonsDisabled } from './archivio.js?v=a5dd6aa967c0';
import { showError, showWarning } from '../utils/feedback.js?v=a5dd6aa967c0';
export function showView(subName, root = document) {
    root.querySelectorAll('[data-sub]').forEach(el => {
        el.hidden = el.dataset.sub !== subName;
    });
}

export function loadCirclesIntoEditor(catasta, root = document) {
    editor.id = catasta.id;
    editor.W = catasta.stitched_width || 0;
    editor.H = catasta.stitched_height || 0;
    editor.circles = (catasta.circles || []).map((c, i) => ({
        cid: i + 1,
        x: c.x,
        y: c.y,
        r: c.r,
        confidence: c.confidence ?? null,
        confidenceConfirmed: !!c.confidence_confirmed,
        modified: !!c.modified,
        selected: false,
    }));
    editor.nextCid = editor.circles.length + 1;
    editor.reference = catasta.reference_measurement || null;
    editor.mpp = computeMpp(editor.reference);
    editor.refDraft = null;
    editor.estimate = null;
    editor.lengthM = catasta.lunghezza_tronchi || 4;
    editor.nCarri = Math.max(0, Math.floor(Number(catasta.n_carri) || 0));
    setValue(root, 'form-n-carri', editor.nCarri);
    editor.contour = (catasta.contour || []).map(p => [p[0], p[1]]);
    editor.contourFull = (catasta.contour_full || catasta.contour || []).map(p => [p[0], p[1]]);
    editor.contourIndices = (catasta.contour_indices || []).slice();
    editor.contourManual = !!catasta.contour_manual;
    editor.contourSelectedIdx = -1;
    editor.history = [];
    editor.historyIdx = -1;
    editor.zoom = 1;
    editor.pan = { x: 0, y: 0 };
    pushHistory(root);
    renderCircles(root);
    renderReference(root);
    renderContour(root);
    updateNoRefState(root);
    applyTransform(root);
}

// Aggiorna la visibilità dei controlli in base alla presenza del riferimento metrico
export function setupEditor(catasta, root = document) {
    // Carica l’immagine alle dimensioni originali e adatta la vista con zoomFit.
    // Larghezza e altezza si leggono al caricamento: D1 non le salva.
    const img = root.querySelector('[data-el="stitched-image"]');
    if (img) {
        img.addEventListener('load', () => {
            editor.W = img.naturalWidth || 1;
            editor.H = img.naturalHeight || 1;
            zoomFit(root);
            renderCircles(root);
            renderContour(root);
            renderReference(root);
        }, { once: true });
        img.src = stitchedUrl(catasta.id);
    }

    loadCirclesIntoEditor(catasta, root);
    fillHeader(catasta, root);
    renderEditorMetrics(catasta, root);
    updateMetricsFromCircles(root);
    requestEstimate({ immediate: true, root });
    wireCategoriaSegmented(root);
    wirePreviewForm(root);
    updatePreviewFromForm(root);
    wireEditorToolbar(root);
    wireCanvasEvents(root);
    wireDiametriToggles(root);
    setAddMode(false, root);
}

export async function initElaborazione(root = document) {
    const params = new URLSearchParams(window.location.search);
    const id = params.get('id');
    if (!id) {
        document.body.innerHTML = '<p style="padding:48px">Nessun id catasta. <a href="./home.html">Torna alla home</a>.</p>';
        return;
    }

    const editorRoot = root.querySelector('[data-sub="editor"]') || root;
    if (params.get('source') === 'scansione') {
        await initScanProcessing(id, root, editorRoot);
        return;
    }

    try {
        const catasta = adaptCatastaFromBackend(await getCatasta(id));
        showView('editor', root);
        fillHeader(catasta, editorRoot);
        setDiscardButtonsDisabled(false, editorRoot);
        setupEditor(catasta, editorRoot);
    } catch (err) {
        setDiscardButtonsDisabled(false, editorRoot);
        showError(`Errore caricamento catasta: ${err.message}`);
    }

    wireEditorActions(id, editorRoot);
}

const scanPhases = [
    ['stitching', 'Unione dei fotogrammi'],
    ['analysis', 'Analisi della catasta'],
    ['saving', 'Salvataggio'],
];
const analysisSubtitles = [
    ['recognition', 'Riconoscimento dei tronchi'],
    ['circles', 'Calcolo dei cerchi'],
    ['contour', 'Calcolo del contorno'],
];

function renderScanProgress(root, {
    activePhase,
    analysisSubtitle,
    completedPhases,
    percent,
    error = null,
    complete = false,
}) {
    const bar = root.querySelector('[data-field="progress-bar"]');
    const track = bar?.parentElement;
    const value = root.querySelector('[data-field="progress-percent"]');
    const title = root.querySelector('[data-field="progress-title"]');
    const note = root.querySelector('[data-field="progress-note"]');
    const analysisSubtitleEl = root.querySelector('[data-field="analysis-subtitle"]');
    const spinner = root.querySelector('.progress-status-line .spinner');
    const discard = root.querySelector('[data-sub="proc"] [data-action="discard-reprocess"]');

    const phaseTitle = scanPhases.find(([phase]) => phase === activePhase)?.[1];
    const progressTitle = error
        ? 'Elaborazione interrotta'
        : complete
            ? 'Elaborazione completata'
            : phaseTitle || 'Preparazione…';

    if (bar) bar.style.setProperty('--p', `${percent}%`);
    if (track) {
        track.classList.toggle('progress-bar--active', Boolean(activePhase) && !error && !complete);
        track.classList.toggle('progress-bar--error', Boolean(error));
        track.setAttribute('aria-valuenow', String(percent));
        track.setAttribute('aria-valuetext', `${percent}%: ${progressTitle}`);
    }
    if (value) value.textContent = `${percent}%`;
    if (note) note.textContent = 'Avanzamento per fasi';
    if (title) title.textContent = progressTitle;
    if (analysisSubtitleEl && analysisSubtitle) analysisSubtitleEl.textContent = analysisSubtitle;
    if (spinner) spinner.style.display = error || complete ? 'none' : '';
    if (discard) {
        discard.hidden = !error;
        discard.dataset.scanError = error ? '1' : '';
    }
    const statusBadge = root.querySelector('[data-sub="proc"] [data-field="stato-badge"]');
    if (statusBadge) {
        statusBadge.className = `badge ${error ? 'badge--danger' : 'badge--accent'}`;
        statusBadge.textContent = error ? 'Errore' : complete ? 'Da revisionare' : 'In elaborazione';
    }

    for (const [index, [phase]] of scanPhases.entries()) {
        const card = root.querySelector(`[data-step="${phase}"]`);
        if (!card) continue;
        const done = completedPhases.has(phase);
        const active = phase === activePhase && !done && !error;
        card.classList.toggle('step-card--active', active);
        if (active) card.setAttribute('aria-current', 'step');
        else card.removeAttribute('aria-current');

        const marker = card.querySelector('.step-marker');
        if (marker) {
            marker.className = `step-marker${done ? ' step-marker--done' : active ? ' step-marker--active' : ''}`;
            marker.innerHTML = done
                ? '<span class="icon icon--sm">check</span>'
                : String(index + 1);
        }
        const stepTitle = card.querySelector('.step-title');
        stepTitle?.classList.toggle('step-title--muted', !active && !done);
        const meta = card.querySelector('.step-meta');
        if (meta) {
            meta.textContent = done ? 'Completato' : active ? 'In corso' : error && phase === activePhase ? 'Interrotto' : 'In attesa';
            meta.classList.toggle('step-meta--strong', active || done);
        }
        const fill = card.querySelector('.step-progress-fill');
        if (fill) {
            fill.classList.toggle('step-progress-fill--done', done);
            fill.classList.toggle('step-progress-fill--active', active);
        }
    }
}

async function initScanProcessing(id, root, editorRoot) {
    showView('proc', root);
    const discardButton = root.querySelector('[data-sub="proc"] [data-action="discard-reprocess"]');
    if (discardButton) {
        discardButton.hidden = true;
        discardButton.addEventListener('click', event => {
            if (discardButton.dataset.scanError !== '1') return;
            event.preventDefault();
            if (window.confirm('Tornare alla home? La scansione resterà in coda e potrai avviarla di nuovo.')) {
                window.location.href = './home.html';
            }
        });
    }
    const code = root.querySelector('[data-sub="proc"] [data-field="codice"]');
    if (code) code.textContent = id;
    const badge = root.querySelector('[data-sub="proc"] [data-field="stato-badge"]');
    if (badge) {
        badge.className = 'badge badge--accent';
        badge.textContent = 'In elaborazione';
    }
    const preview = root.querySelector('[data-el="progress-preview-image"]');
    if (preview) {
        preview.src = scansionePreviewUrl(id);
        preview.alt = 'Anteprima del video della scansione';
        preview.hidden = false;
    }

    let running = false;
    let previewObjectUrl = null;
    const run = async () => {
        if (running) return;
        running = true;
        const completedPhases = new Set();
        let activePhase = 'stitching';
        let analysisSubtitle = 'Preparazione dell’analisi';
        let percent = 10;
        let pipelineCompleted = false;
        renderScanProgress(root, { activePhase, analysisSubtitle, completedPhases, percent });
        try {
            await processScan(id, event => {
                percent = event.percent;
                if (event.phase === 'analysis' && event.substep) {
                    activePhase = 'analysis';
                    if (event.state === 'active') {
                        analysisSubtitle = analysisSubtitles.find(([step]) => step === event.substep)?.[1] || 'Analisi in corso';
                    }
                } else if (event.state === 'active') {
                    activePhase = event.phase;
                } else {
                    completedPhases.add(event.phase);
                    activePhase = null;
                }
                if (event.previewBlob && preview) {
                    if (previewObjectUrl) URL.revokeObjectURL(previewObjectUrl);
                    previewObjectUrl = URL.createObjectURL(event.previewBlob);
                    preview.src = previewObjectUrl;
                    preview.alt = 'Immagine stitchata della catasta';
                }
                renderScanProgress(root, { activePhase, analysisSubtitle, completedPhases, percent });
            });
            pipelineCompleted = true;
            renderScanProgress(root, { activePhase: null, analysisSubtitle, completedPhases, percent: 100, complete: true });
            window.history.replaceState(null, '', `?id=${encodeURIComponent(id)}`);
            const catasta = adaptCatastaFromBackend(await getCatasta(id));
            showView('editor', root);
            fillHeader(catasta, editorRoot);
            setDiscardButtonsDisabled(false, editorRoot);
            setupEditor(catasta, editorRoot);
            wireEditorActions(id, editorRoot);
        } catch (error) {
            if (pipelineCompleted) {
                renderScanProgress(root, { activePhase: null, analysisSubtitle, completedPhases, percent: 100, complete: true });
                showError(`Bozza salvata, ma non riesco a caricarla per la revisione: ${error.message}`);
            } else {
                renderScanProgress(root, { activePhase, analysisSubtitle, completedPhases, percent, error });
                showError(`Elaborazione fallita: ${error.message}`);
            }
        } finally {
            running = false;
        }
    };

    await run();
}

export function wireEditorActions(id, root = document) {
    root.addEventListener('click', async e => {
        if (e.target.closest('[data-action="discard-reprocess"]')) {
            // Elimina la bozza e conserva la scansione per una nuova elaborazione
            if (confirm('Vuoi eliminare questa bozza?')) {
                try {
                    await deleteCatasta(id);
                    window.location.href = './home.html';
                } catch (err) {
                    showError(`Eliminazione non riuscita: ${err.message}`);
                }
            }
            return;
        }
        if (e.target.closest('[data-action="save-draft"]')) {
            try {
                clearTimeout(editor.patchTimer);
                clearTimeout(editor.contourPatchTimer);
                await savePatch(id, editorPatchPayload(root));
                alert('Bozza salvata nel database. Puoi riprendere la compilazione in seguito.');
            } catch (err) {
                showError(err.message);
            }
        }
        if (e.target.closest('[data-action="confirm"]')) {
            try {
                if (!editor.reference || !(Number(editor.reference.actual_length) > 0)) {
                    throw new Error('Imposta e conferma il riferimento metrico prima di archiviare la scheda.');
                }
                const ok = window.confirm(
                    'Confermando archivi la scheda e il video originale della scansione '
                    + 'viene eliminato definitivamente. L\'immagine elaborata, i cerchi, '
                    + 'il bordo e i dati della scheda resteranno modificabili dall\'archivio.\n\n'
                    + 'Vuoi procedere?'
                );
                if (!ok) return;
                clearTimeout(editor.patchTimer);
                clearTimeout(editor.contourPatchTimer);
                await savePatch(id, {
                    ...editorPatchPayload(root),
                    stato: 'confirmed',
                    confirmed_at: new Date().toISOString(),
                });
                // Elimina la scansione originale; ignora il 404 se era già stata rimossa
                try { await deleteScansione(id); } catch (err) {
                    console.warn('deleteScansione dopo conferma fallita:', err);
                    if (!String(err.message).startsWith('[404]')) {
                        showWarning(`Catasta archiviata, ma non è stato possibile eliminare i file della scansione: ${err.message}. Puoi riprovare l’eliminazione dalla home.`);
                        return;
                    }
                }
                window.location.href = './archivio.html';
            } catch (err) {
                showError(err.message);
            }
        }
    });
}
