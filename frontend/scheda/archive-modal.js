// Modal per consultare e aggiornare una scheda archivio
import { getCatasta, deleteCatasta, stitchedUrl } from '../api.js?v=a5dd6aa967c0';
import { formatNumber, formatVolumeMeasures, formatCubicMeters, formatSteri } from '../utils/format.js?v=a5dd6aa967c0';
import { setText, setValue } from '../utils/dom.js?v=a5dd6aa967c0';
import { editor } from '../state.js?v=a5dd6aa967c0';
import { computeMpp, diameterCmFor } from '../editor/geometry.js?v=a5dd6aa967c0';
import { updateMetricsFromCircles, metricsFromEstimate } from '../editor/render.js?v=a5dd6aa967c0';
import { renderFillEmptyRatio, wireDiametriToggles } from '../editor/metrics-ui.js?v=a5dd6aa967c0';
import { savePatch, adaptCatastaFromBackend } from '../editor/patch.js?v=a5dd6aa967c0';
import { wirePreviewForm, updatePreviewFromForm, wireCategoriaSegmented, toggleCategoriaAltroInput, getSelectedClassification, setSelectedClassification } from './form.js?v=a5dd6aa967c0';
import { renderSheetPreviewImage } from './preview.js?v=a5dd6aa967c0';
import { exportArchiveCsv, exportArchivePdf } from './export.js?v=a5dd6aa967c0';

let archiveModalTemplatePromise = null;
let activeArchiveRecord = null;
let archiveHooks = {};

export async function getArchiveModalTemplate() {
    if (!archiveModalTemplatePromise) {
        archiveModalTemplatePromise = fetch('./elaborazione.html?v=a5dd6aa967c0')
            .then(response => {
                if (!response.ok) throw new Error(`Scheda non disponibile (${response.status})`);
                return response.text();
            })
            .then(html => {
                const documentTemplate = new DOMParser().parseFromString(html, 'text/html');
                const cards = documentTemplate.querySelectorAll('.summary-grid > .form-section');
                if (cards.length < 2) throw new Error('Non trovo il form e l’anteprima della scheda.');
                return [cards[0].cloneNode(true), cards[1].cloneNode(true)];
            })
            .catch(error => {
                archiveModalTemplatePromise = null;
                throw error;
            });
    }
    return archiveModalTemplatePromise;
}

export function setArchiveEditorState(catasta, root = document) {
    editor.id = catasta.id;
    editor.W = Number(catasta.stitched_width) || 0;
    editor.H = Number(catasta.stitched_height) || 0;
    editor.circles = (catasta.circles || []).map((circle, index) => ({
        cid: circle.cid ?? index + 1,
        x: Number(circle.x),
        y: Number(circle.y),
        r: Number(circle.r),
        confidence: circle.confidence ?? null,
        confidenceConfirmed: !!circle.confidence_confirmed,
        modified: !!circle.modified,
        selected: false,
    }));
    editor.reference = catasta.reference_measurement || null;
    editor.mpp = computeMpp(editor.reference);
    editor.lengthM = Number(catasta.lunghezza_tronchi) || 4;
    editor.nCarri = Math.max(0, Math.floor(Number(catasta.n_carri) || 0));
    editor.estimate = null;
    setValue(root, 'form-n-carri', editor.nCarri);
    editor.contour = (catasta.contour || []).map(point => [Number(point[0]), Number(point[1])]);
    editor.contourFull = editor.contour.slice();
    editor.contourIndices = [];
    editor.contourManual = false;
}

export function fillArchiveModal(catasta, formCard, previewCard, root = document) {
    const savedForm = {
        assortimento: catasta.assortimento,
        categoria: catasta.categoria,
        classificazione: catasta.classificazione,
    };
    setArchiveEditorState(catasta, root);

    const body = root.querySelector('[data-el="archive-modal-body"]');
    formCard.classList.add('archive-modal-form');
    previewCard.classList.add('archive-modal-preview');
    const numberedPreviewThumb = previewCard.querySelector('[data-field="preview-thumb"]');
    if (numberedPreviewThumb) numberedPreviewThumb.dataset.circleNumbers = 'true';
    const diameterTable = previewCard.querySelector('.scheda-preview-diametri');
    if (diameterTable) {
        diameterTable.classList.add('scheda-preview-diametri--with-ids');
        const header = diameterTable.querySelector('.diametri-table-head');
        if (header) {
            const idHeading = document.createElement('span');
            idHeading.textContent = 'ID tronchi';
            header.appendChild(idHeading);
        }
    }
    body.replaceChildren(formCard, previewCard);
    setValue(body, 'form-n-carri', editor.nCarri);

    const fallback = {
        deposito: catasta.zona || '',
        latitudine: catasta.latitudine ?? '',
        longitudine: catasta.longitudine ?? '',
        specie: catasta.specie || '',
        categoria: catasta.categoria_scheda || catasta.categoria || '',
        note: catasta.note || '',
        lunghezza: catasta.lunghezza_tronchi || 4,
        data: (catasta.confirmed_at || catasta.created_at || '').slice(0, 10),
        formula: 'cilindrica',
    };
    body.querySelectorAll('[data-field^="form-"]').forEach(field => {
        if (!['INPUT', 'SELECT', 'TEXTAREA'].includes(field.tagName)) return;
        const key = field.dataset.field.slice(5);
        const value = Object.hasOwn(savedForm, key) ? savedForm[key] : fallback[key];
        if (value !== undefined && value !== null) field.value = value;
    });

    setSelectedClassification(savedForm.classificazione, body);
    toggleCategoriaAltroInput(root);

    const codiceCatasta = catasta.codice || catasta.id || '—';
    const modalCode = root.querySelector('[data-el="archive-modal-code"]');
    if (modalCode) modalCode.textContent = codiceCatasta;
    setText(root, 'preview-codice', codiceCatasta);
    const count = catasta.n_tronchi_con_carri ?? editor.circles.length;
    const volume = catasta.volume_m3_con_carri;
    const volumeNoCarri = catasta.volume_m3_senza_carri;
    const steriNoCarri = catasta.volume_mst_senza_carri;
    const steriWithCarri = catasta.volume_mst_con_carri;
    const unitVolume = catasta.volume_unitario_m3;
    const diameter = catasta.diametro_medio_cm;
    setText(root, 'preview-tronchi', count ?? '—');
    const countNoCarri = catasta.circles?.length ?? Math.max(0, Number(count || 0) - Number(catasta.n_carri || 0));
    setText(root, 'preview-quantita-senza-carri', countNoCarri || '—');
    setText(root, 'preview-quantita', count ?? '—');
    setValue(root, 'form-quantita-tronchi', count ?? '—');
    setValue(root, 'form-quantita-senza-carri', countNoCarri || '—');
    if (editor.reference?.actual_length) {
        const referenceText = `${String(editor.reference.actual_length).replace('.', ',')} m`;
        setValue(root, 'form-misura-riferimento', referenceText);
        setText(root, 'preview-riferimento', referenceText);
    }

    const previewThumb = body.querySelector('[data-field="preview-thumb"]');
    const previewImage = body.querySelector('[data-el="preview-image"]');
    if (previewThumb && previewImage && (catasta.has_stitched || catasta.stitched_key)) {
        previewThumb.dataset.catastaId = String(catasta.id);
        const syncImageDimensions = () => {
            if (!previewImage.naturalWidth || !previewImage.naturalHeight) return;
            editor.W = previewImage.naturalWidth;
            editor.H = previewImage.naturalHeight;
            renderSheetPreviewImage(body);
        };
        previewImage.addEventListener('load', syncImageDimensions, { once: true });
        previewImage.src = stitchedUrl(catasta.id);
        if (previewImage.complete) syncImageDimensions();
    }
    wirePreviewForm(root);
    wireCategoriaSegmented(root);
    wireDiametriToggles(root);
    const form = formCard;
    form.addEventListener('input', event => {
        if (event.target.matches('[data-field="form-lunghezza"]')) {
            const nextLength = Number(event.target.value);
            if (Number.isFinite(nextLength) && nextLength > 0) {
                editor.lengthM = nextLength;
                updateMetricsFromCircles(root);
            }
        }
        if (event.target.matches('[data-field="form-n-carri"]')) {
            editor.nCarri = Math.max(0, Math.floor(Number(event.target.value) || 0));
            updateMetricsFromCircles(root);
        }
    });
    form.addEventListener('click', event => {
        const step = event.target.closest('[data-stepper-delta]');
        if (!step) return;
        const input = form.querySelector('[data-field="form-lunghezza"]');
        const next = Math.max(0.5, (Number(input.value) || editor.lengthM) + Number(step.dataset.stepperDelta));
        input.value = String(next);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    updateMetricsFromCircles(root);
    setText(root, 'preview-volume', volume == null ? '—' : formatNumber(Number(volume), 2));
    setText(root, 'preview-volume-senza-carri', formatVolumeMeasures(volumeNoCarri, steriNoCarri));
    setText(root, 'preview-volume-dati', formatVolumeMeasures(volume, steriWithCarri));
    const diameterText = diameter == null ? '—' : formatNumber(Number(diameter), 1);
    setText(root, 'preview-diametro', diameterText);
    setText(root, 'preview-diametro-dettaglio', diameterText);
    renderFillEmptyRatio(catasta.pieni_vuoti_ratio ?? null, root);
    setValue(root, 'form-volume-senza-carri', formatCubicMeters(volumeNoCarri));
    setValue(root, 'form-volume-senza-carri-mst', formatSteri(steriNoCarri));
    setValue(root, 'form-volume-con-carri-m3', formatCubicMeters(volume));
    setValue(root, 'form-volume-con-carri-mst', formatSteri(steriWithCarri));
    setValue(root, 'form-volume-unitario', unitVolume == null ? '—' : `${formatNumber(Number(unitVolume), 3)} m³`);
    updatePreviewFromForm(root);
}

export async function openArchiveModal(catasta, root = document) {
    const dialog = root.querySelector('[data-el="archive-modal"]');
    const body = root.querySelector('[data-el="archive-modal-body"]');
    const status = root.querySelector('[data-el="archive-modal-status"]');
    activeArchiveRecord = adaptCatastaFromBackend(catasta);
    status.textContent = '';
    body.innerHTML = '<p class="archive-modal-loading">Caricamento scheda…</p>';
    dialog.querySelectorAll('[data-action="archive-save"], [data-action="archive-export-csv"], [data-action="archive-export-pdf"], [data-action="archive-delete"]').forEach(button => {
        button.disabled = true;
    });
    if (!dialog.open) dialog.showModal();
    try {
        try {
            activeArchiveRecord = adaptCatastaFromBackend({ ...catasta, ...await getCatasta(catasta.id) });
        } catch {
            // La copia locale della scheda resta consultabile anche se il servizio locale è momentaneamente indisponibile
        }
        const [formCard, previewCard] = await getArchiveModalTemplate();
        fillArchiveModal(activeArchiveRecord, formCard.cloneNode(true), previewCard.cloneNode(true), root);
        dialog.querySelectorAll('[data-action="archive-save"], [data-action="archive-export-csv"], [data-action="archive-export-pdf"], [data-action="archive-delete"]').forEach(button => {
            button.disabled = false;
        });
    } catch (error) {
        body.innerHTML = `<p class="archive-modal-loading">${error.message}</p>`;
    }
}

export async function saveArchiveModalToDatabase(root = archiveHooks.root || document) {
    if (!activeArchiveRecord) return;
    const form = readArchiveModalForm(root);
    const length = Number.parseFloat(form.lunghezza);
    const metrics = archiveMetricsFromEditor(root);
    const saved = await savePatch(activeArchiveRecord.id, {
        zona: form.deposito || null,
        latitudine: form.latitudine,
        longitudine: form.longitudine,
        specie: form.specie || null,
        categoria: form.categoria || null,
        assortimento: form.assortimento || null,
        classificazione: form.classificazione || null,
        note: form.note || null,
        lunghezza_tronchi: Number.isFinite(length) && length > 0 ? length : activeArchiveRecord.lunghezza,
        n_carri: metrics.n_carri,
        volume_m3_senza_carri: metrics.volume_m3_senza_carri ?? activeArchiveRecord.volume_m3_senza_carri,
        volume_m3_con_carri: metrics.volume_m3_con_carri ?? activeArchiveRecord.volume_m3_con_carri,
        volume_mst_senza_carri: metrics.volume_steri_senza_carri ?? activeArchiveRecord.volume_mst_senza_carri,
        volume_mst_con_carri: metrics.volume_steri_con_carri ?? activeArchiveRecord.volume_mst_con_carri,
        volume_unitario_m3: metrics.volume_unitario_m3 ?? activeArchiveRecord.volume_unitario_m3,
        n_tronchi_senza_carri: metrics.tronchi_count_senza_carri ?? activeArchiveRecord.n_tronchi_senza_carri,
        n_tronchi_con_carri: metrics.tronchi_count ?? activeArchiveRecord.n_tronchi_con_carri,
        diametro_medio_cm: metrics.diametro_medio_cm ?? activeArchiveRecord.diametro_medio_cm,
        pieni_vuoti_ratio: metrics.pieni_vuoti_ratio ?? activeArchiveRecord.pieni_vuoti_ratio,
    });
    const adapted = adaptCatastaFromBackend(saved);
    activeArchiveRecord = adapted;
    const index = archiveHooks.getRecords().findIndex(record => record.id === adapted.id);
    if (index !== -1) archiveHooks.getRecords()[index] = archiveHooks.archiveRecordData(adapted);
    archiveHooks.updateArchiveZoneStats();
    archiveHooks.applyArchiveFilters();
    root.querySelector('[data-el="archive-modal-status"]').textContent = 'Scheda salvata nel database.';
}

export function readArchiveModalForm(root = archiveHooks.root || document) {
    const body = root.querySelector('[data-el="archive-modal-body"]');
    const form = {};
    body.querySelectorAll('[data-field^="form-"]').forEach(field => {
        if (!['INPUT', 'SELECT', 'TEXTAREA'].includes(field.tagName)) return;
        form[field.dataset.field.slice(5)] = field.value;
    });
    form.codice = activeArchiveRecord.codice;
    form.classificazione = getSelectedClassification(body);
    form.diametri = [...body.querySelectorAll('[data-field="form-diametri-body"] .diametri-table-row')].map(row =>
        [...row.querySelectorAll('span')].map(cell => cell.textContent.trim()));
    return form;
}

export function archiveMetricsFromEditor(root = document) {
    const nCarri = Math.max(0, Math.floor(Number(editor.nCarri) || 0));
    const diameters = editor.circles.map(circle => diameterCmFor(circle, root)).filter(Number.isFinite);
    const m = metricsFromEstimate();
    return {
        tronchi_count_senza_carri: editor.circles.length,
        tronchi_count: editor.circles.length + nCarri,
        n_carri: nCarri,
        volume_m3_senza_carri: m?.visibleVolume ?? null,
        volume_m3_con_carri: m?.totalVolume ?? null,
        volume_steri_senza_carri: m?.visibleSteri ?? null,
        volume_steri_con_carri: m?.totalSteri ?? null,
        volume_unitario_m3: m?.meanVolume ?? null,
        diametro_medio_cm: diameters.length
            ? diameters.reduce((sum, d) => sum + d, 0) / diameters.length : null,
        pieni_vuoti_ratio: m?.pieniVuoti ?? null,
    };
}

export function wireArchiveModal(hooks = {}) {
    archiveHooks = hooks;
    const root = hooks.root || document;
    const table = root.querySelector('[data-list="archived"]');
    const dialog = root.querySelector('[data-el="archive-modal"]');
    if (!table || !dialog || dialog.dataset.wired) return;
    dialog.dataset.wired = '1';

    table.addEventListener('click', event => {
        const row = event.target.closest('[data-catasta-id]');
        if (!row) return;
        const record = archiveHooks.getRecords().find(catasta => catasta.id === row.dataset.catastaId);
        if (record) openArchiveModal(record, root);
    });
    table.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const row = event.target.closest('[data-catasta-id]');
        if (!row) return;
        event.preventDefault();
        const record = archiveHooks.getRecords().find(catasta => catasta.id === row.dataset.catastaId);
        if (record) openArchiveModal(record, root);
    });
    dialog.addEventListener('click', event => {
        const action = event.target.closest('[data-action]')?.dataset.action;
        if (action === 'archive-close') dialog.close();
        if (action === 'archive-save') {
            const button = event.target.closest('[data-action="archive-save"]');
            const status = root.querySelector('[data-el="archive-modal-status"]');
            if (button.disabled) return;
            button.disabled = true;
            status.textContent = 'Salvataggio nel database…';
            saveArchiveModalToDatabase(root).then(() => dialog.close()).catch(error => {
                status.textContent = `Salvataggio non riuscito: ${error.message}`;
            }).finally(() => { button.disabled = false; });
        }
        if (action === 'archive-delete') {
            const id = activeArchiveRecord?.id;
            if (!id) return;
            const codice = activeArchiveRecord.codice || 'questa catasta';
            if (!window.confirm(`Eliminare ${codice} dall’archivio? L’operazione non si può annullare.`)) return;

            const button = dialog.querySelector('[data-action="archive-delete"]');
            const status = dialog.querySelector('[data-el="archive-modal-status"]');
            button.disabled = true;
            status.textContent = 'Eliminazione in corso…';
            deleteCatasta(id).then(() => {
                archiveHooks.removeRecord(id);
                activeArchiveRecord = null;
                dialog.close();
                archiveHooks.updateArchiveZoneStats();
                archiveHooks.applyArchiveFilters();
            }).catch(error => {
                button.disabled = false;
                status.textContent = `Eliminazione non riuscita: ${error.message}`;
            });
        }
        if (action === 'archive-open-editor') {
            const id = activeArchiveRecord?.id;
            if (id) {
                window.location.href = `./elaborazione.html?id=${encodeURIComponent(id)}`;
            }
        }
        if (action === 'archive-export-csv') exportArchiveCsv({ record: activeArchiveRecord, form: readArchiveModalForm(root), metrics: archiveMetricsFromEditor(root), circles: editor.circles, lengthM: editor.lengthM, reference: editor.reference, diameterCmFor: circle => diameterCmFor(circle, root) });
        if (action === 'archive-export-pdf') exportArchivePdf(activeArchiveRecord, root);
    });
}

