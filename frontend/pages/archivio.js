// Funzioni e stato della pagina archivio
import { listCatasteFull, stitchedUrl } from '../api.js?v=a5dd6aa967c0';
import { formatNumber } from '../utils/format.js?v=a5dd6aa967c0';
import { setText } from '../utils/dom.js?v=a5dd6aa967c0';
import { pointsToLinearPath } from '../utils/svg-path.js?v=a5dd6aa967c0';
import { openArchiveModal, wireArchiveModal } from '../scheda/archive-modal.js?v=a5dd6aa967c0';
import { confidenceColor } from '../editor/confidence.js?v=a5dd6aa967c0';
import { adaptCatastaFromBackend } from '../editor/patch.js?v=a5dd6aa967c0';

let archivioCataste = [];
let archivioFiltersWired = false;
export function renderArchiveAnnotatedImage(catasta, container) {
    if (!(catasta.has_stitched || catasta.stitched_key)) return;

    const widthHint = Number(catasta.stitched_width);
    const heightHint = Number(catasta.stitched_height);
    const image = document.createElement('img');
    image.alt = `Catasta ${catasta.codice} con bordo e tronchi`;
    image.className = 'archive-annotated-image';
    container.appendChild(image);

    let annotationsRendered = false;
    const renderAnnotations = () => {
        if (annotationsRendered) return;
        const width = widthHint || image.naturalWidth;
        const height = heightHint || image.naturalHeight;
        if (!(width > 0) || !(height > 0)) return;
        annotationsRendered = true;
        container.classList.add('catasta-thumbnail--annotated');
        container.style.setProperty('--archive-image-ratio', `${width} / ${height}`);

        const contour = (catasta.contour || []).filter(p => Array.isArray(p) && p.length >= 2);
        if (contour.length >= 3) {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
            svg.setAttribute('preserveAspectRatio', 'none');
            svg.classList.add('archive-annotated-contour');
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            path.setAttribute('d', pointsToLinearPath(contour));
            svg.appendChild(path);
            container.appendChild(svg);
        }

        const circles = document.createElement('div');
        circles.className = 'archive-annotated-circles';
        const circleData = Array.isArray(catasta.circles) ? catasta.circles : [];
        circleData.forEach(circle => {
            const radius = Number(circle.r);
            const x = Number(circle.x);
            const y = Number(circle.y);
            if (!(radius > 0) || !Number.isFinite(x) || !Number.isFinite(y)) return;
            const marker = document.createElement('div');
            const confidence = circle.confidence == null ? null : Number(circle.confidence);
            const color = confidenceColor({
                confidence: Number.isFinite(confidence) ? confidence : null,
                confidenceConfirmed: !!circle.confidence_confirmed,
            });
            marker.className = 'archive-annotated-circle';
            marker.style.setProperty('--x', `${(x - radius) / width * 100}%`);
            marker.style.setProperty('--y', `${(y - radius) / height * 100}%`);
            marker.style.setProperty('--diameter', `${radius * 2 / width * 100}%`);
            marker.style.setProperty('--circle-color', color);

            circles.appendChild(marker);
        });
        container.appendChild(circles);
    };
    image.addEventListener('load', renderAnnotations, { once: true });
    image.src = stitchedUrl(catasta.id);
    if (image.complete && image.naturalWidth) renderAnnotations();
}

export function renderArchivioRow(catasta, root = document) {
    const localForm = catasta._localForm || {};
    const zona = localForm.zona || catasta.zona || '';
    const specie = localForm.specie || catasta.specie || '';
    const categoria = localForm.categoria || catasta.categoria || '';
    const categoryLabels = {
        'schianti-vento': 'Legname da schianti da vento',
        'schianti-neve': 'Legname da schianti da neve',
        'ripresa-ordinaria': 'Da ripresa ordinaria',
        bostrico: 'Bostrico',
        altro: localForm.categoria_altro || catasta.categoria_altro || 'Altro',
        normale: 'Normale',
        azzurramento: 'Azzurramento',
    };
    const row = document.createElement('div');
    row.className = 'archivio-table-row';
    row.dataset.catastaId = catasta.id;
    row.role = 'button';
    row.tabIndex = 0;
    const rowCount = catasta._tronchiCount ?? catasta.n_tronchi_con_carri;
    const rowVolume = catasta._volume ?? catasta.volume_m3_con_carri;
    const rowDiameter = catasta.diametro_medio_cm;
    const rowRatio = catasta.pieni_vuoti_ratio;
    const volume = rowVolume != null && Number.isFinite(Number(rowVolume)) ? formatNumber(Number(rowVolume), 2) : '—';
    const diam = rowDiameter != null && Number.isFinite(Number(rowDiameter)) ? formatNumber(Number(rowDiameter), 1) : '—';
    const pieniRatio = rowRatio != null && Number.isFinite(Number(rowRatio))
        ? Number(rowRatio) : null;
    row.innerHTML = `
        <div class="catasta-thumbnail"></div>
        <div>
            <div class="catasta-row-code">${catasta.codice}</div>
            <div class="catasta-row-sub">${zona || '—'}</div>
        </div>
        <span class="table-row-muted">${new Date(catasta.confirmed_at || catasta.created_at).toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric' })}</span>
        <span class="table-cell--right">${rowCount ?? '—'}</span>
        <span class="table-cell--right-strong">${volume} m³</span>
        <span class="table-cell--right">${diam} cm</span>
        <span class="table-cell--right">${pieniRatio !== null ? pieniRatio.toFixed(2) : '—'}</span>
        <span class="icon icon--muted">chevron_right</span>
    `;
    const thumbnail = row.querySelector('.catasta-thumbnail');
    if (thumbnail) renderArchiveAnnotatedImage(catasta, thumbnail);
    return row;
}

export function badgeClassFor(cat) {
    return { bostrico: 'danger', azzurramento: 'azzurra', normale: 'neutral' }[cat] || 'neutral';
}

export function capitalize(s) {
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}


export function archiveRecordData(catasta) {
    catasta = adaptCatastaFromBackend(catasta);
    // Nuovo schema: gli aggregati sono colonne dirette su D1 (nessun JSON scheda_dati).
    // Il volume "canonico" per archivio/statistiche è quello con carri.
    const volume = catasta.volume_m3_con_carri ?? null;
    const scheda = {
        zona: catasta.zona || '',
        operatore: catasta.operatore || '',
        data: catasta.data || '',
        specie: catasta.specie || '',
        assortimento: catasta.assortimento || '',
        categoria: catasta.categoria || '',
        categoria_altro: catasta.categoria_altro || '',
        classificazione: catasta.classificazione || '',
        lunghezza_tronchi: catasta.lunghezza ?? null,
        n_carri: catasta.n_carri ?? 0,
        latitudine: catasta.latitudine ?? null,
        longitudine: catasta.longitudine ?? null,
        note: catasta.note || '',
    };
    return {
        ...catasta,
        id: catasta.codice,
        _tronchiCount: catasta.n_tronchi_con_carri ?? (catasta.cerchi || []).length ?? null,
        _localForm: scheda,
        _zona: scheda.zona,
        _specie: scheda.specie,
        _categoria: scheda.categoria,
        _assortimento: scheda.assortimento,
        _classificazione: scheda.classificazione,
        _data: catasta.confirmed_at || catasta.created_at || scheda.data || '',
        _volume: volume == null ? null : Number(volume),
    };
}

export function archiveDateOnly(record) {
    const date = new Date(record._data);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}

export function applyArchiveFilters(root = document) {
    const table = root.querySelector('[data-list="archived"]');
    if (!table) return;

    const zone = root.querySelector('.zone-filter--active[data-archive-zone]')?.dataset.archiveZone || '';
    const category = root.querySelector('[data-archive-category]')?.value || '';
    const species = root.querySelector('[data-archive-species]')?.value || '';
    const assortment = root.querySelector('[data-archive-assortimento]')?.value || '';
    const classification = root.querySelector('[data-archive-classificazione]')?.value || '';
    const search = root.querySelector('[data-archive-search]')?.value.trim().toLocaleLowerCase('it') || '';
    const from = root.querySelector('[data-archive-from]')?.value || '';
    const to = root.querySelector('[data-archive-to]')?.value || '';
    const sort = root.querySelector('[data-archive-sort]')?.value || 'recenti';

    const filtered = archivioCataste.filter(record => {
        const date = archiveDateOnly(record);
        return (!zone || record._zona === zone)
            && (!category || (category === '__missing__' ? !record._categoria : record._categoria === category))
            && (!species || (species === '__missing__' ? !record._specie : record._specie === species))
            && (!assortment || (assortment === '__missing__' ? !record._assortimento : record._assortimento === assortment))
            && (!classification || (classification === '__missing__' ? !record._classificazione : record._classificazione === classification))
            && (!search || String(record.codice || '').toLocaleLowerCase('it').includes(search))
            && (!from || (date && date >= from))
            && (!to || (date && date <= to));
    });

    filtered.sort((a, b) => {
        if (sort === 'volume-' || sort === 'volume+') {
            const aVolume = a._volume ?? (sort === 'volume-' ? -Infinity : Infinity);
            const bVolume = b._volume ?? (sort === 'volume-' ? -Infinity : Infinity);
            return sort === 'volume-' ? bVolume - aVolume : aVolume - bVolume;
        }
        const dateDelta = new Date(b._data || 0) - new Date(a._data || 0);
        return sort === 'vecchie' ? -dateDelta : dateDelta;
    });

    table.querySelectorAll('.archivio-table-row, .archive-empty').forEach(row => row.remove());
    if (filtered.length) {
        filtered.forEach(record => table.appendChild(renderArchivioRow(record, root)));
    } else {
        const empty = document.createElement('div');
        empty.className = 'archive-empty';
        empty.textContent = archivioCataste.length
            ? 'Nessuna catasta corrisponde ai filtri selezionati.'
            : 'Nessuna catasta confermata in archivio.';
        table.appendChild(empty);
    }

    const totalVolume = filtered.reduce((sum, record) => sum + (record._volume ?? 0), 0);
    setText(root, 'archive-results-count', `${filtered.length} ${filtered.length === 1 ? 'catasta' : 'cataste'}, ${formatNumber(totalVolume, 2)} m³`);
    setText(root, 'archive-results-sub', `su ${archivioCataste.length} in archivio`);
    const exportNote = root.querySelector('.export-note');
    if (exportNote) exportNote.textContent = `Esporta ${filtered.length} ${filtered.length === 1 ? 'catasta' : 'cataste'}`;
}

export function updateZoneStats(records, root = document) {
    root.querySelectorAll('[data-zone-stats]').forEach(element => {
        const zone = element.dataset.zoneStats;
        const rows = records.filter(record => !zone || record._zona === zone);
        element.textContent = `${rows.length} ${rows.length === 1 ? 'catasta' : 'cataste'}`;
    });
}

export function updateArchiveZoneStats(root = document) {
    updateZoneStats(archivioCataste, root);
}

export function wireArchiveFilters(root = document) {
    if (archivioFiltersWired) return;
    archivioFiltersWired = true;

    root.querySelectorAll('[data-archive-zone]').forEach(button => {
        button.addEventListener('click', () => {
            root.querySelectorAll('[data-archive-zone]').forEach(item => item.classList.remove('zone-filter--active'));
            button.classList.add('zone-filter--active');
            applyArchiveFilters(root);
        });
    });
    const requestedZone = new URLSearchParams(window.location.search).get('zona');
    if (requestedZone) {
        const requestedButton = [...root.querySelectorAll('[data-archive-zone]')]
            .find(button => button.dataset.archiveZone === requestedZone);
        if (requestedButton) {
            root.querySelectorAll('[data-archive-zone]').forEach(item => item.classList.remove('zone-filter--active'));
            requestedButton.classList.add('zone-filter--active');
        }
    }
    ['[data-archive-category]', '[data-archive-species]', '[data-archive-assortimento]', '[data-archive-classificazione]', '[data-archive-sort]'].forEach(selector => {
        root.querySelector(selector)?.addEventListener('change', () => applyArchiveFilters(root));
    });
    const params = new URLSearchParams(window.location.search);
    const requestedCategory = params.get('categoria') || '';
    const requestedSpecies = params.get('specie') || '';
    const requestedAssortment = params.get('assortimento') || '';
    const requestedClassification = params.get('classificazione') || '';
    const requestedFrom = params.get('dal') || '';
    const requestedTo = params.get('al') || '';
    const requestedQuery = params.get('q') || '';
    const searchInput = root.querySelector('[data-archive-search]');
    if (searchInput && requestedQuery) searchInput.value = requestedQuery;
    const categoryFilter = root.querySelector('[data-archive-category]');
    if (requestedCategory && categoryFilter) categoryFilter.value = requestedCategory;
    const setDynamicSelect = (selector, value, placeholder) => {
        const select = root.querySelector(selector);
        if (!select || !value) return;
        if (![...select.options].some(option => option.value === value)) {
            const option = new Option(value, value);
            select.add(option);
        }
        select.value = value;
    };
    setDynamicSelect('[data-archive-species]', requestedSpecies, 'Tutte le specie');
    setDynamicSelect('[data-archive-assortimento]', requestedAssortment, 'Tutti gli assortimenti');
    const classificationFilter = root.querySelector('[data-archive-classificazione]');
    if (classificationFilter && requestedClassification) classificationFilter.value = requestedClassification;
    const fromInput = root.querySelector('[data-archive-from]');
    const toInput = root.querySelector('[data-archive-to]');
    if (fromInput && requestedFrom) fromInput.value = requestedFrom;
    if (toInput && requestedTo) toInput.value = requestedTo;
    [fromInput, toInput].forEach(input => input?.classList.toggle('date-input--filled', !!input.value));
    root.querySelectorAll('[data-archive-from], [data-archive-to]').forEach(input => {
        const syncDateColor = () => input.classList.toggle('date-input--filled', !!input.value);
        syncDateColor();
        input.addEventListener('change', () => {
            syncDateColor();
            applyArchiveFilters(root);
        });
    });
    root.querySelector('[data-archive-search]')?.addEventListener('input', () => applyArchiveFilters(root));
    root.querySelector('[data-archive-clear]')?.addEventListener('click', () => {
        root.querySelector('[data-archive-search]').value = '';
        root.querySelector('[data-archive-category]').value = '';
        root.querySelector('[data-archive-species]').value = '';
        const assortmentFilter = root.querySelector('[data-archive-assortimento]');
        if (assortmentFilter) assortmentFilter.value = '';
        const classificationFilter = root.querySelector('[data-archive-classificazione]');
        if (classificationFilter) classificationFilter.value = '';
        root.querySelector('[data-archive-sort]').value = 'recenti';
        root.querySelectorAll('[data-archive-from], [data-archive-to]').forEach(input => {
            input.value = '';
            input.classList.remove('date-input--filled');
        });
        root.querySelector('[data-archive-zone=""]').click();
        applyArchiveFilters(root);
    });
}

export async function loadArchivio(root = document) {
    const table = root.querySelector('[data-list="archived"]');
    if (!table) return;

    wireArchiveFilters(root);
    wireArchiveModal({
        root,
        getRecords: () => archivioCataste,
        removeRecord: id => { archivioCataste = archivioCataste.filter(record => record.id !== id); },
        archiveRecordData,
        updateArchiveZoneStats: () => updateArchiveZoneStats(root),
        applyArchiveFilters: () => applyArchiveFilters(root),
    });
    table.querySelectorAll('.archivio-table-row').forEach(row => row.remove());
    try {
        const all = await listCatasteFull();
        const cataste = all.filter(c => c.stato === 'confirmed');
        archivioCataste = cataste.map(archiveRecordData);
        const appendFilterOptions = (selector, values, labels = {}) => {
            const select = root.querySelector(selector);
            if (!select) return;
            values.filter(Boolean).sort((a, b) => a.localeCompare(b, 'it')).forEach(value => {
                if ([...select.options].some(option => option.value === value)) return;
                select.add(new Option(labels[value] || value, value));
            });
        };
        appendFilterOptions('[data-archive-category]', [...new Set(archivioCataste.map(record => record._categoria))], {
            'schianti-vento': 'Legname da schianti da vento',
            'schianti-neve': 'Legname da schianti da neve',
            'ripresa-ordinaria': 'Da ripresa ordinaria',
            bostrico: 'Bostrico', altro: 'Altro', normale: 'Normale', azzurramento: 'Azzurramento',
        });
        appendFilterOptions('[data-archive-species]', [...new Set(archivioCataste.map(record => record._specie))]);
        appendFilterOptions('[data-archive-assortimento]', [...new Set(archivioCataste.map(record => record._assortimento))]);
        const addMissingOption = selector => {
            const select = root.querySelector(selector);
            if (select && ![...select.options].some(option => option.value === '__missing__')) {
                select.add(new Option('Non specificata', '__missing__'));
            }
        };
        if (archivioCataste.some(record => !record._categoria)) addMissingOption('[data-archive-category]');
        if (archivioCataste.some(record => !record._specie)) addMissingOption('[data-archive-species]');
        if (archivioCataste.some(record => !record._assortimento)) addMissingOption('[data-archive-assortimento]');
        if (archivioCataste.some(record => !record._classificazione)) addMissingOption('[data-archive-classificazione]');
        const params = new URLSearchParams(window.location.search);
        [['[data-archive-category]', 'categoria'], ['[data-archive-species]', 'specie'], ['[data-archive-assortimento]', 'assortimento'], ['[data-archive-classificazione]', 'classificazione']]
            .forEach(([selector, key]) => {
                const select = root.querySelector(selector);
                const value = params.get(key);
                if (select && value) select.value = value;
            });
        updateArchiveZoneStats(root);
        applyArchiveFilters(root);
        const requestedId = new URLSearchParams(window.location.search).get('id');
        const requestedRecord = requestedId && archivioCataste.find(record => record.id === requestedId);
        if (requestedRecord) openArchiveModal(requestedRecord, root);
    } catch (err) {
        console.error('loadArchivio:', err);
        const empty = document.createElement('div');
        empty.className = 'archive-empty';
        empty.textContent = `Archivio non raggiungibile: ${err.message}`;
        table.appendChild(empty);
    }
}


export function setDiscardButtonsDisabled(disabled, root = document) {
    root.querySelectorAll("[data-action=\"discard-reprocess\"]").forEach(button => {
        button.disabled = disabled;
    });
}
