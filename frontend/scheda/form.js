// Form della scheda e anteprima associata all’editor
import { stitchedUrl } from '../api.js?v=a5dd6aa967c0';
import { formatNumber, formatVolumeMeasures, formatCubicMeters, formatSteri, timeAgo } from '../utils/format.js?v=a5dd6aa967c0';
import { setText, setValue } from '../utils/dom.js?v=a5dd6aa967c0';
import { editor } from '../state.js?v=a5dd6aa967c0';
import { diameterCmFor } from '../editor/geometry.js?v=a5dd6aa967c0';
import { renderFillEmptyRatio } from '../editor/metrics-ui.js?v=a5dd6aa967c0';
import { metricsFromEstimate } from '../editor/render.js?v=a5dd6aa967c0';
import { renderSheetPreviewImage } from './preview.js?v=a5dd6aa967c0';

export function renderEditorMetrics(catasta, root = document) {
    setText(root, 'tronchi-count', catasta.tronchi_count ?? '—');
    setText(root, 'volume', catasta.volume_m3_con_carri !== null ? formatNumber(catasta.volume_m3_con_carri, 2) : '—');
    setText(root, 'diametro', catasta.diametro_medio_cm !== null ? formatNumber(catasta.diametro_medio_cm, 1) : '—');
    renderFillEmptyRatio(catasta.pieni_vuoti_ratio, root);

    // Anteprima scheda
    setText(root, 'preview-codice', catasta.codice);
    setText(root, 'preview-tronchi', catasta.tronchi_count ?? '—');
    const visibleCount = catasta.circles?.length ?? Math.max(
        0, (catasta.tronchi_count || 0) - (catasta.n_carri || 0),
    );
    setText(root, 'preview-quantita-senza-carri', visibleCount || '—');
    setText(root, 'preview-quantita', catasta.tronchi_count ?? '—');
    setText(root, 'preview-volume', catasta.volume_m3_con_carri !== null ? formatNumber(catasta.volume_m3_con_carri, 2) : '—');
    setText(root, 'preview-volume-senza-carri', formatVolumeMeasures(
        catasta.volume_m3_senza_carri, catasta.volume_mst_senza_carri,
    ));
    setText(root, 'preview-volume-dati', formatVolumeMeasures(
        catasta.volume_m3_con_carri, catasta.volume_steri_con_carri,
    ));
    setValue(root, 'form-volume-senza-carri', formatCubicMeters(catasta.volume_m3_senza_carri));
    setValue(root, 'form-volume-senza-carri-mst', formatSteri(catasta.volume_mst_senza_carri));
    setValue(root, 'form-volume-con-carri-m3', formatCubicMeters(catasta.volume_m3_con_carri));
    setValue(root, 'form-volume-con-carri-mst', formatSteri(catasta.volume_steri_con_carri));
    setValue(root, 'form-quantita-senza-carri', visibleCount || '—');
    setValue(root, 'form-quantita-tronchi', catasta.tronchi_count ?? '—');
    const diameterText = catasta.diametro_medio_cm !== null ? formatNumber(catasta.diametro_medio_cm, 1) : '—';
    setText(root, 'preview-diametro', diameterText);
    setText(root, 'preview-diametro-dettaglio', diameterText);
    const previewThumb = root.querySelector('[data-field="preview-thumb"]');
    const previewImage = previewThumb?.querySelector('[data-el="preview-image"]');
    if (previewThumb && previewImage && previewThumb.dataset.catastaId !== String(catasta.id)) {
        previewThumb.dataset.catastaId = String(catasta.id);
        previewImage.src = stitchedUrl(catasta.id);
    }
    updatePreviewFromForm(root);
}

export function updatePreviewFromForm(root = document) {
    const fieldValue = name => root.querySelector(`[data-field="form-${name}"]`)?.value?.trim() || '';
    const setPreview = (name, value, fallback = '—') => setText(root, `preview-${name}`, value || fallback);
    const deposito = fieldValue('deposito');
    const specie = fieldValue('specie');
    const assortimento = fieldValue('assortimento');
    const categoria = root.querySelector('[data-field="form-categoria"]');
    const selectedCategory = categoria?.selectedOptions?.[0];
    const categoriaText = selectedCategory && categoria.value ? selectedCategory.textContent.trim() : '';
    const categoriaAltro = fieldValue('categoria-altro');
    const classification = getSelectedClassification(root);
    const length = fieldValue('lunghezza');
    const formula = root.querySelector('[data-field="form-formula"]')?.selectedOptions?.[0]?.textContent?.trim() || '';
    const date = fieldValue('data');
    const lat = fieldValue('latitudine');
    const lng = fieldValue('longitudine');
    const notes = fieldValue('note');
    const operator = fieldValue('operatore');

    setPreview('deposito', deposito);
    setPreview('operatore', operator);
    setPreview('specie', specie);
    setPreview('assortimento', assortimento);
    setPreview('classificazione', classification);
    setPreview('categoria-altro', categoriaAltro);
    const lengthNumber = Number(length);
    setPreview('lunghezza', length && Number.isFinite(lengthNumber) ? `${formatNumber(lengthNumber)} m` : '');
    setPreview('formula', formula);
    setPreview('data', date ? date.split('-').reverse().join('/') : '');
    setPreview('coordinate', lat || lng ? `${lat || '—'} · ${lng || '—'}` : '');
    setPreview('note', notes);

    setPreview('categoria', categoriaText ? (categoria?.value === 'altro' && categoriaAltro ? categoriaAltro : categoriaText) : '');
    const noteRow = root.querySelector('[data-field="preview-note-row"]');
    if (noteRow) noteRow.hidden = !notes;
    const otherCategoryRow = root.querySelector('[data-el="preview-category-row"]');
    const otherCategoryValue = root.querySelector('[data-field="preview-categoria-altro-wrap"]');
    if (otherCategoryRow) otherCategoryRow.classList.toggle('scheda-preview-category-row--other', categoria?.value === 'altro');
    if (otherCategoryValue) otherCategoryValue.hidden = categoria?.value !== 'altro';
    renderSheetPreviewImage(root);
}

function readCoordinate(root, name) {
    const raw = root.querySelector(`[data-field="form-${name}"]`)?.value?.trim() || '';
    if (!raw) return null;
    const value = Number(raw.replace(',', '.'));
    return Number.isFinite(value) ? value : null;
}

export function wirePreviewForm(root = document) {
    const form = root.querySelector('.form-section');
    if (!form || form.dataset.previewWired === '1') return;
    form.dataset.previewWired = '1';
    form.addEventListener('input', updatePreviewFromForm);
    form.addEventListener('change', updatePreviewFromForm);
    form.addEventListener('click', event => {
        if (event.target.closest('.segmented-option')) requestAnimationFrame(() => updatePreviewFromForm(root));
    });
}

export function fillHeader(catasta, root = document) {
    setText(root, 'codice', catasta.codice);
    setText(root, 'metadata', [
        catasta.zona || 'zona non indicata',
        timeAgo(catasta.created_at),
    ].join(' · '));

    // Form — campi salvati (codice è un no-op se rimosso dal form)
    setValue(root, 'form-codice', catasta.codice);
    setValue(root, 'form-latitudine', catasta.latitudine ?? '');
    setValue(root, 'form-longitudine', catasta.longitudine ?? '');
    setValue(root, 'form-lunghezza', catasta.lunghezza_tronchi);
    const specieEl = root.querySelector('[data-field="form-specie"]');
    if (specieEl) specieEl.value = catasta.specie || '';
    const noteEl = root.querySelector('[data-field="form-note"]');
    if (noteEl) noteEl.value = catasta.note || '';
    const categoriaEl = root.querySelector('[data-field="form-categoria"]');
    if (categoriaEl) categoriaEl.value = catasta.categoria || '';
    const savedSheet = {
        assortimento: catasta.assortimento,
        categoria: catasta.categoria,
    };
    root.querySelectorAll('[data-field^="form-"]').forEach(field => {
        if (!['INPUT', 'SELECT', 'TEXTAREA'].includes(field.tagName)) return;
        const key = field.dataset.field.slice(5);
        if (Object.hasOwn(savedSheet, key)) field.value = savedSheet[key];
    });
    setSelectedClassification(catasta.classificazione, root);
    toggleCategoriaAltroInput(root);

    const dataEl = root.querySelector('[data-field="form-data"]');
    if (dataEl && !dataEl.value) dataEl.value = new Date().toISOString().slice(0, 10);
    setValue(root, 'form-operatore', '—');
}

export function readForm(root = document) {
    const lengthValue = Number.parseFloat(root.querySelector('[data-field="form-lunghezza"]')?.value);
    const categoryValue = root.querySelector('[data-field="form-categoria"]')?.value || '';
    const backendCategories = new Set(['normale', 'azzurramento', 'bostrico']);
    const nCarri = Math.max(0, Math.floor(Number(root.querySelector('[data-field="form-n-carri"]')?.value) || 0));

    const m = metricsFromEstimate();
    const diameters = editor.circles.map(circle => diameterCmFor(circle)).filter(v => Number.isFinite(v) && v > 0);
    const diametroMedio = diameters.length
        ? diameters.reduce((a, b) => a + b, 0) / diameters.length
        : null;

    return {
        codice: root.querySelector('[data-field="form-codice"]')?.value || undefined,
        zona: root.querySelector('[data-field="form-deposito"]')?.value || null,
        latitudine: readCoordinate(root, 'latitudine'),
        longitudine: readCoordinate(root, 'longitudine'),
        lunghezza_tronchi: Number.isFinite(lengthValue) && lengthValue > 0 ? lengthValue : (Number(editor.lengthM) || 4),
        n_carri: nCarri,
        specie: root.querySelector('[data-field="form-specie"]')?.value || null,
        assortimento: root.querySelector('[data-field="form-assortimento"]')?.value || null,
        categoria_scheda: categoryValue || null,
        note: root.querySelector('[data-field="form-note"]')?.value || null,
        categoria: !categoryValue ? null : backendCategories.has(categoryValue) ? categoryValue : undefined,
        volume_m3_senza_carri: m?.visibleVolume ?? null,
        volume_m3_con_carri: m?.totalVolume ?? null,
        volume_mst_senza_carri: m?.visibleSteri ?? null,
        volume_mst_con_carri: m?.totalSteri ?? null,
        volume_unitario_m3: m?.meanVolume ?? null,
        n_tronchi_senza_carri: editor.circles.length,
        n_tronchi_con_carri: editor.circles.length + nCarri,
        diametro_medio_cm: diametroMedio,
        pieni_vuoti_ratio: m?.pieniVuoti ?? null,
    };
}

export function editorPatchPayload(root = document) {
    const roundPoints = points => points.map(([x, y]) => [Math.round(x), Math.round(y)]);
    return {
        ...readForm(root),
        scheda_dati: readSheetData(root),
        circles: editor.circles.map(circle => ({
            x: circle.x, y: circle.y, r: circle.r,
            confidence: circle.confidence ?? null,
            confidence_confirmed: !!circle.confidenceConfirmed,
            modified: !!circle.modified,
            diametro: diameterCmFor(circle),
        })),
        reference_measurement: editor.reference,
        contour: roundPoints(editor.contour),
        contour_full: roundPoints(editor.contourFull),
        contour_indices: [...editor.contourIndices],
    };
}

export function readSheetData(root = document, base = {}) {
    const data = { ...base };
    root.querySelectorAll('[data-field^="form-"]').forEach(field => {
        if (!['INPUT', 'SELECT', 'TEXTAREA'].includes(field.tagName)) return;
        data[field.dataset.field.slice(5)] = field.value;
    });
    const classification = root.querySelector('[data-field="form-classificazione"]');
    if (classification) data.classificazione = getSelectedClassification(root);
    const diameterBody = root.querySelector('[data-field="form-diametri-body"]');
    if (diameterBody) {
        data.diametri = [...diameterBody.querySelectorAll('.diametri-table-row')].map(row =>
            [...row.querySelectorAll('span')].map(cell => cell.textContent.trim()));
    }
    return data;
}

export function wireCategoriaSegmented(root = document) {
    const sel = root.querySelector('[data-field="form-categoria"]');
    if (sel) sel.addEventListener('change', toggleCategoriaAltroInput);
    wireFormSegmentedGroups(root);
}

// Attiva la selezione a singolo bottone per i gruppi standard e multipla per la classificazione
export function wireFormSegmentedGroups(root = document) {
    root.querySelectorAll('.form-section .segmented').forEach(group => {
        if (group.dataset.wired === '1') return;
        group.dataset.wired = '1';
        group.addEventListener('click', ev => {
            const btn = ev.target.closest('.segmented-option');
            if (!btn || !group.contains(btn)) return;
            if (group.dataset.field === 'form-classificazione') {
                const active = !btn.classList.contains('segmented-option--active');
                btn.classList.toggle('segmented-option--active', active);
                btn.setAttribute('aria-pressed', String(active));
                return;
            }
            group.querySelectorAll('.segmented-option').forEach(b => {
                b.classList.remove('segmented-option--active');
            });
            btn.classList.add('segmented-option--active');
        });
    });
}

export function getSelectedClassification(root = document) {
    const group = root.querySelector('[data-field="form-classificazione"]');
    if (!group) return '';
    return [...group.querySelectorAll('.segmented-option--active')]
        .map(button => button.dataset.value?.toUpperCase())
        .filter(Boolean)
        .join('/');
}

export function setSelectedClassification(value, root = document) {
    const group = root.querySelector('[data-field="form-classificazione"]');
    if (!group) return;
    const selected = new Set(String(value || '').split('/').map(part => part.trim().toUpperCase()).filter(Boolean));
    group.querySelectorAll('.segmented-option').forEach(button => {
        const active = selected.has(button.dataset.value?.toUpperCase());
        button.classList.toggle('segmented-option--active', active);
        button.setAttribute('aria-pressed', String(active));
    });
}

export function toggleCategoriaAltroInput(root = document) {
    const sel = root.querySelector('[data-field="form-categoria"]');
    const wrapper = root.querySelector('[data-field="form-categoria-altro-wrapper"]');
    const input = root.querySelector('[data-field="form-categoria-altro"]');
    const row = root.querySelector('[data-el="categoria-row"]');
    if (!sel || !wrapper || !input) return;
    const show = sel.value === 'altro';
    wrapper.hidden = !show;
    if (!show) input.value = '';
    if (row) row.classList.toggle('form-row-categoria--altro', show);
}

