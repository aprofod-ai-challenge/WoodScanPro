/* ------------------------------------------------------------------
   Logica client della webapp Anelli.

   Questo file viene incluso in ogni pagina. All'avvio guarda il
   `data-page` su .app-shell e lancia la logica appropriata:

       data-page="home"          → lista pending + bottone upload
       data-page="elaborazione"  → proc view con SSE + editor
       data-page="archivio"      → lista confermate

   Le statistiche aggregate sono calcolate sui record confermati restituiti
   dal backend; i dati live delle diverse pagine vengono caricati qui.
   ------------------------------------------------------------------ */

import {
    confirmCatasta,
    deleteCatasta,
    getCatasta,
    importFromCloudflare,
    listCataste,
    openEventStream,
    patchCatasta,
    refreshCatastaConfidence,
    startProcessing,
    stitchedUrl,
    thumbnailUrl,
} from './api.js?v=icons-ready-20261129';

/* ============================================================
   Mock di fallback (card senza data-live, grafici statistiche)
   ============================================================ */

const TRONCHI_ROWS = [
    { y: 79, h: 9.5, count: 8 },
    { y: 65, h: 9.6, count: 7 },
    { y: 51, h: 9.7, count: 7 },
    { y: 37, h: 9.7, count: 6 },
    { y: 24, h: 10,  count: 5 }
];

function seededRandom(seed) {
    let s = seed;
    return () => {
        s = (s * 16807) % 2147483647;
        return s / 2147483647;
    };
}

function populateTronchiMock(preview, seed) {
    const rand = seededRandom(seed || 1);
    const fragment = document.createDocumentFragment();
    const missCount = 1 + Math.floor(rand() * 2);
    const total = TRONCHI_ROWS.reduce((n, r) => n + r.count, 0);
    const missIndexes = new Set();
    while (missIndexes.size < missCount) {
        missIndexes.add(Math.floor(rand() * total));
    }
    let i = 0;
    TRONCHI_ROWS.forEach((row, rowIdx) => {
        const offset = rowIdx % 2 === 0 ? 7.5 : 13;
        const gap = (100 - offset * 2) / row.count;
        for (let col = 0; col < row.count; col++) {
            const c = document.createElement('div');
            c.className = 'tronco' + (missIndexes.has(i) ? ' tronco--miss' : '');
            c.style.setProperty('--x', (offset + col * gap + (rand() - 0.5) * 1.5).toFixed(2) + '%');
            c.style.setProperty('--y', (row.y + (rand() - 0.5) * 2).toFixed(2) + '%');
            c.style.setProperty('--w', (row.h + (rand() - 0.5) * 1.5).toFixed(2) + '%');
            fragment.appendChild(c);
            i++;
        }
    });
    preview.appendChild(fragment);
}

function paintMockTronchi() {
    // Solo card che NON sono live (quelle con data-live le riempie il backend)
    document.querySelectorAll('.catasta-card:not([data-live])').forEach(card => {
        const preview = card.querySelector('[data-tronchi]');
        if (!preview || preview.dataset.painted === '1') return;
        const seed = parseInt(card.dataset.tronchiSeed || '1', 10);
        populateTronchiMock(preview, seed);
        preview.dataset.painted = '1';
    });
}

const CHARTS = {
    'volume-mesi': [
        { label: 'giu', h: 72.3 },
        { label: 'lug', h: 82.6 },
        { label: 'ago', h: 54.9 },
        { label: 'set', h: 86.1 },
        { label: 'ott', h: 89.3 },
        { label: 'nov', h: 100, active: true }
    ],
    'diametri': [
        { label: '10',  h: 5.7 },
        { label: '15',  h: 27.0 },
        { label: '20',  h: 70.0 },
        { label: '25',  h: 100, active: true },
        { label: '30',  h: 85.6 },
        { label: '35',  h: 49.6 },
        { label: '40',  h: 19.4 },
        { label: '45+', h: 4.4 }
    ]
};

function paintCharts() {
    document.querySelectorAll('[data-chart]').forEach(container => {
        const data = CHARTS[container.dataset.chart];
        if (!data) return;
        const frag = document.createDocumentFragment();
        for (const item of data) {
            const bar = document.createElement('div');
            bar.className = 'bar' + (item.active ? ' bar--active' : '');
            const track = document.createElement('div');
            track.className = 'bar-track';
            const fill = document.createElement('div');
            fill.className = 'bar-fill';
            fill.style.setProperty('--h', item.h + '%');
            const label = document.createElement('span');
            label.className = 'bar-label';
            label.textContent = item.label;
            track.appendChild(fill);
            bar.appendChild(track);
            bar.appendChild(label);
            frag.appendChild(bar);
        }
        container.appendChild(frag);
    });
}

/* ============================================================
   Helper DOM
   ============================================================ */

function setText(root, name, value) {
    const el = (root || document).querySelector(`[data-field="${name}"]`);
    if (el) el.textContent = value;
}

function setValue(root, name, value) {
    const el = (root || document).querySelector(`[data-field="${name}"]`);
    if (el) el.value = value;
}

function formatNumber(n, decimals = 1) {
    if (n === null || n === undefined) return '—';
    return n.toLocaleString('it-IT', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function formatVolumeMeasures(volumeM3, volumeSteri) {
    if (volumeM3 == null && volumeSteri == null) return '—';
    const m3 = volumeM3 == null ? '—' : formatNumber(Number(volumeM3));
    const mst = volumeSteri == null ? '—' : formatNumber(Number(volumeSteri));
    return `${m3} m³ · ${mst} mst`;
}

function formatCubicMeters(volumeM3) {
    return volumeM3 == null ? '—' : `${formatNumber(Number(volumeM3))} m³`;
}

function formatSteri(volumeSteri) {
    return volumeSteri == null ? '—' : `${formatNumber(Number(volumeSteri))} mst`;
}

function showError(msg) {
    console.error(msg);
    alert(msg);
}

/* ============================================================
   HOME — lista pending + upload
   ============================================================ */

function renderPendingCard(catasta) {
    const card = document.createElement('article');
    card.className = 'catasta-card';
    card.dataset.live = 'pending';
    card.dataset.catastaId = catasta.id;
    const fromCloudflare = catasta.source === 'cloudflare';
    if (fromCloudflare) card.dataset.source = 'cloudflare';

    const link = document.createElement('a');
    // Per le scansioni Cloudflare l'href e' un fallback: il click intercettato
    // piu' sotto fa prima l'import e poi la navigazione all'id reale.
    link.href = fromCloudflare
        ? '#'
        : `./elaborazione.html?id=${encodeURIComponent(catasta.id)}`;
    link.className = 'catasta-card-link';
    link.setAttribute('aria-label', `Apri catasta ${catasta.codice}`);
    if (fromCloudflare) {
        link.addEventListener('click', async (event) => {
            event.preventDefault();
            if (card.dataset.importing === '1') return;
            card.dataset.importing = '1';
            card.classList.add('catasta-card--importing');
            try {
                const created = await importFromCloudflare(catasta.codice);
                window.location.href =
                    `./elaborazione.html?id=${encodeURIComponent(created.id)}`;
            } catch (err) {
                card.dataset.importing = '';
                card.classList.remove('catasta-card--importing');
                alert(`Impossibile importare la scansione: ${err.message}`);
            }
        });
    }

    const preview = document.createElement('div');
    preview.className = 'catasta-preview';
    if (catasta.has_thumbnail) {
        const img = document.createElement('img');
        img.src = thumbnailUrl(catasta.id);
        img.alt = '';
        img.style.width = '100%';
        img.style.height = '100%';
        img.style.objectFit = 'cover';
        img.style.display = 'block';
        preview.appendChild(img);
    }
    const label = document.createElement('span');
    label.className = 'catasta-preview-label';
    label.textContent = 'foto catasta';
    preview.appendChild(label);

    const body = document.createElement('div');
    body.className = 'catasta-card-body';
    body.innerHTML = `
        <div class="catasta-card-heading">
            <div class="catasta-code">${catasta.codice}</div>
            <span class="badge badge--sm ${statoBadgeClass(catasta.stato)}">${statoBadgeText(catasta.stato)}</span>
        </div>
        <div class="catasta-byline">caricata ${timeAgo(catasta.created_at)}</div>
        <div class="catasta-cta">
            ${catasta.stato === 'ready_to_review' ? 'Controlla' : 'Elabora'}
            <span class="icon icon--sm">chevron_right</span>
        </div>
    `;

    link.appendChild(preview);
    link.appendChild(body);
    card.appendChild(link);

    // Le scansioni ancora solo su Cloudflare non si possono cancellare da qui:
    // la tabella Cloudflare e' protetta in scrittura dal worker.
    if (!fromCloudflare) {
        const removeButton = document.createElement('button');
        removeButton.type = 'button';
        removeButton.className = 'btn--round-sm catasta-card-delete';
        removeButton.dataset.action = 'delete-pending-catasta';
        removeButton.setAttribute('aria-label', `Elimina catasta ${catasta.codice}`);
        removeButton.title = 'Elimina catasta';
        removeButton.innerHTML = '<span class="icon">delete</span>';
        card.appendChild(removeButton);
    }

    return card;
}

function buildPendingModal() {
    const dialog = document.createElement('dialog');
    dialog.className = 'pending-modal';
    dialog.dataset.el = 'pending-modal';
    dialog.setAttribute('aria-labelledby', 'pending-modal-title');
    dialog.innerHTML = `
        <div class="pending-modal-shell">
            <header class="pending-modal-header">
                <div class="pending-modal-heading">
                    <span class="badge badge--danger">Da elaborare</span>
                    <h2 id="pending-modal-title">Scegli una catasta</h2>
                    <p>Apri una catasta per avviarne l’elaborazione o continuare il controllo.</p>
                </div>
                <div class="pending-modal-header-actions">
                    <span class="pending-modal-count" data-field="pending-modal-count">— cataste</span>
                    <button type="button" class="btn--round" data-action="pending-modal-close" aria-label="Chiudi elenco">
                        <span class="icon">close</span>
                    </button>
                </div>
            </header>
            <div class="pending-modal-body">
                <div class="pending-modal-grid" data-list="pending-modal" role="list">
                    <div class="pending-modal-status" role="status">Caricamento cataste…</div>
                </div>
            </div>
        </div>`;
    return dialog;
}

function wirePendingModal() {
    const navLinks = [...document.querySelectorAll('.sidebar-nav a.nav-item[href="./elaborazione.html"]')];
    if (!navLinks.length) return;

    const dialog = buildPendingModal();
    const list = dialog.querySelector('[data-list="pending-modal"]');
    const count = dialog.querySelector('[data-field="pending-modal-count"]');
    document.body.appendChild(dialog);

    const load = async () => {
        list.innerHTML = '<div class="pending-modal-status" role="status">Caricamento cataste…</div>';
        try {
            const cataste = await listCataste({
                stato: ['uploaded', 'processing', 'ready_to_review', 'failed'],
            });
            count.textContent = `${cataste.length} ${cataste.length === 1 ? 'catasta' : 'cataste'}`;
            document.querySelectorAll('[data-field="pending-badge"], .sidebar-nav .nav-item-badge').forEach(badge => {
                badge.textContent = String(cataste.length);
            });

            if (!cataste.length) {
                list.innerHTML = '<div class="pending-modal-status" role="status">Nessuna catasta da elaborare. Carica un video dalla home.</div>';
                return;
            }
            list.replaceChildren(...cataste.map(catasta => {
                const card = renderPendingCard(catasta);
                card.setAttribute('role', 'listitem');
                return card;
            }));
        } catch (error) {
            count.textContent = '— cataste';
            const message = document.createElement('div');
            message.className = 'pending-modal-status pending-modal-status--error';
            message.setAttribute('role', 'status');
            message.textContent = `Elenco non disponibile: ${error.message}`;
            list.replaceChildren(message);
        }
    };

    navLinks.forEach(link => link.addEventListener('click', event => {
        event.preventDefault();
        if (!dialog.open) dialog.showModal();
        load();
    }));

    dialog.addEventListener('click', async event => {
        if (event.target.closest('[data-action="pending-modal-close"]') || event.target === dialog) {
            dialog.close();
            return;
        }

        const removeButton = event.target.closest('[data-action="delete-pending-catasta"]');
        if (!removeButton) return;
        event.preventDefault();
        const card = removeButton.closest('[data-catasta-id]');
        if (!card) return;
        const codice = card.querySelector('.catasta-code')?.textContent?.trim() || 'questa catasta';
        if (!window.confirm(`Eliminare ${codice}? L'operazione non si può annullare.`)) return;

        removeButton.disabled = true;
        try {
            await deleteCatasta(card.dataset.catastaId);
            await load();
            if (document.querySelector('[data-list="pending"]')) await loadHomePending();
        } catch (error) {
            removeButton.disabled = false;
            showError(`Eliminazione non riuscita: ${error.message}`);
        }
    });
}

function statoBadgeText(stato) {
    return {
        uploaded: 'Da elaborare',
        processing: 'In elaborazione',
        ready_to_review: 'Da revisionare',
        confirmed: 'confermata',
        failed: 'Errore',
    }[stato] || stato;
}

function statoBadgeClass(stato) {
    return {
        uploaded: 'badge--neutral',
        processing: 'badge--accent',
        ready_to_review: 'badge--azzurra',
        failed: 'badge--danger',
    }[stato] || 'badge--neutral';
}

function timeAgo(iso) {
    try {
        const d = new Date(iso);
        const diffMin = Math.round((Date.now() - d.getTime()) / 60000);
        if (diffMin < 1) return 'adesso';
        if (diffMin < 60) return `${diffMin} min fa`;
        if (diffMin < 1440) return `${Math.round(diffMin / 60)} h fa`;
        return d.toLocaleDateString('it-IT', { day: 'numeric', month: 'short' });
    } catch {
        return '';
    }
}

async function loadHomePending() {
    const container = document.querySelector('[data-list="pending"]');
    if (!container) return;

    try {
        const cataste = await listCataste({
            stato: ['uploaded', 'processing', 'ready_to_review', 'failed'],
        });
        container.innerHTML = '';
        if (cataste.length === 0) {
            const empty = document.createElement('div');
            empty.style.gridColumn = '1 / -1';
            empty.style.textAlign = 'center';
            empty.style.color = 'var(--color-text-muted)';
            empty.style.padding = '32px';
            empty.textContent = 'Nessuna catasta da elaborare. Carica un video per iniziare.';
            container.appendChild(empty);
        } else {
            for (const c of cataste) container.appendChild(renderPendingCard(c));
        }
        setHomeStartFirstTarget(cataste);
        renderPendingPagination(container, cataste.length);

        setText(document, 'pending-count', cataste.length);
        setText(document, 'pending-subtitle', `${cataste.length} cataste in gestione`);
        setText(document, 'pending-badge', cataste.length);
        container.dataset.listLoaded = '1';
    } catch (err) {
        console.error('loadHomePending:', err);
        setHomeStartFirstTarget([]);
        container.innerHTML = `<div style="grid-column:1/-1;text-align:center;color:var(--color-danger);padding:24px">Backend non raggiungibile: ${err.message}</div>`;
        container.dataset.listLoaded = 'error';
    }
}

function setHomeStartFirstTarget(cataste) {
    const link = document.querySelector('[data-action="start-first-pending"]');
    if (!link) return;
    if (cataste.length) {
        link.href = `./elaborazione.html?id=${encodeURIComponent(cataste[0].id)}`;
        link.setAttribute('aria-disabled', 'false');
    } else {
        link.href = '#';
        link.setAttribute('aria-disabled', 'true');
    }
}

function wireHomeStartFirst() {
    const link = document.querySelector('[data-action="start-first-pending"]');
    if (!link) return;
    link.addEventListener('click', event => {
        const firstCard = document.querySelector('[data-list="pending"] .catasta-card[data-catasta-id]');
        if (!firstCard) {
            event.preventDefault();
            return;
        }
        link.href = `./elaborazione.html?id=${encodeURIComponent(firstCard.dataset.catastaId)}`;
    });
}

function renderPendingPagination(container, total) {
    const pagination = document.querySelector('[data-el="pending-pagination"]');
    if (!pagination) return;
    const pageCount = Math.ceil(total / 6);
    pendingCurrentPage = Math.min(pendingCurrentPage, Math.max(1, pageCount));
    pagination.replaceChildren();
    pagination.hidden = pageCount <= 1;
    if (pageCount <= 1) {
        requestAnimationFrame(fitHomeZonesToPendingCard);
        return;
    }

    const cards = [...container.querySelectorAll(':scope > .catasta-card')];
    cards.forEach((card, index) => {
        const visible = Math.floor(index / 6) + 1 === pendingCurrentPage;
        card.hidden = !visible;
        card.style.display = visible ? '' : 'none';
    });

    for (let page = 1; page <= pageCount; page += 1) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'pending-page-button';
        button.textContent = String(page);
        button.setAttribute('aria-label', `Pagina ${page} di ${pageCount}`);
        if (page === pendingCurrentPage) button.setAttribute('aria-current', 'page');
        button.addEventListener('click', () => {
            pendingCurrentPage = page;
            renderPendingPagination(container, total);
        });
        pagination.appendChild(button);
    }
    requestAnimationFrame(fitHomeZonesToPendingCard);
}

let pendingCurrentPage = 1;

function fitHomeZonesToPendingCard() {
    const pendingCard = document.querySelector('.pending-card');
    const zonesCard = document.querySelector('.home-grid > .card--list');
    const header = zonesCard?.querySelector('.zone-list-header');
    if (!pendingCard || !zonesCard || !header) return;

    const toggle = zonesCard.querySelector('[data-action="toggle-home-zones"]');
    const items = [...zonesCard.querySelectorAll('.zone-item')];
    zonesCard.style.height = 'auto';
    items.forEach(item => {
        item.hidden = false;
        item.style.display = '';
    });

    const targetHeight = pendingCard.getBoundingClientRect().height;
    zonesCard.style.height = `${targetHeight}px`;
    const styles = getComputedStyle(zonesCard);
    const availableHeight = targetHeight
        - parseFloat(styles.paddingTop)
        - parseFloat(styles.paddingBottom)
        - header.getBoundingClientRect().height;

    let usedHeight = 0;
    let fitCount = 0;
    const itemHeights = items.map(item => {
        const itemStyles = getComputedStyle(item);
        return item.getBoundingClientRect().height
            + parseFloat(itemStyles.marginTop)
            + parseFloat(itemStyles.marginBottom);
    });
    for (const itemHeight of itemHeights) {
        if (usedHeight + itemHeight > availableHeight + 1) break;
        usedHeight += itemHeight;
        fitCount += 1;
    }

    if (toggle) {
        toggle.hidden = fitCount >= items.length;
        toggle.setAttribute('aria-expanded', String(homeZonesExpanded));
        toggle.innerHTML = homeZonesExpanded
            ? 'Mostra meno <span class="icon icon--sm">expand_less</span>'
            : 'Mostra tutte <span class="icon icon--sm">expand_more</span>';
    }

    if (homeZonesExpanded && fitCount < items.length) {
        items.forEach(item => {
            item.hidden = false;
            item.style.display = '';
        });
        zonesCard.style.height = 'auto';
        return;
    }

    homeZonesExpanded = false;
    if (toggle) toggle.setAttribute('aria-expanded', 'false');
    zonesCard.style.height = `${targetHeight}px`;
    usedHeight = 0;
    let hasRoom = true;
    items.forEach((item, index) => {
        const itemHeight = itemHeights[index];
        const fits = hasRoom && usedHeight + itemHeight <= availableHeight + 1;
        item.hidden = !fits;
        item.style.display = fits ? '' : 'none';
        if (fits) usedHeight += itemHeight;
        else hasRoom = false;
    });
}

let homeZonesResizeObserver = null;
let homeZonesExpanded = false;

function wireHomeZonesToggle() {
    const toggle = document.querySelector('[data-action="toggle-home-zones"]');
    if (!toggle) return;
    toggle.addEventListener('click', () => {
        homeZonesExpanded = !homeZonesExpanded;
        fitHomeZonesToPendingCard();
    });
}

function observeHomeZonesLayout() {
    const pendingCard = document.querySelector('.pending-card');
    if (!pendingCard || homeZonesResizeObserver) return;
    homeZonesResizeObserver = new ResizeObserver(() => requestAnimationFrame(fitHomeZonesToPendingCard));
    homeZonesResizeObserver.observe(pendingCard);
    window.addEventListener('resize', () => requestAnimationFrame(fitHomeZonesToPendingCard));
}

async function loadHomeZoneStats() {
    try {
        const cataste = await listCataste({ stato: ['confirmed'] });
        homeSummaryRecords = cataste.map(archiveRecordData);
        updateZoneStats(homeSummaryRecords);
        updateHomeSummary();
        renderHomeConfirmedRows(homeSummaryRecords);
    } catch (err) {
        console.error('loadHomeZoneStats:', err);
        renderHomeConfirmedRows(null, err);
    }
}

function renderHomeConfirmedRows(records, error = null) {
    const table = document.querySelector('[data-list="home-confirmed"]');
    if (!table) return;
    table.querySelectorAll('.home-confirmed-row, .table-empty').forEach(row => row.remove());

    if (error || !records?.length) {
        const empty = document.createElement('div');
        empty.className = 'table-row table-row--body table-empty';
        empty.setAttribute('role', 'status');
        empty.textContent = error ? `Archivio non raggiungibile: ${error.message}` : 'Nessuna catasta confermata in archivio.';
        table.appendChild(empty);
        return;
    }

    const latest = [...records]
        .sort((a, b) => new Date(b._data || 0) - new Date(a._data || 0))
        .slice(0, 5);
    latest.forEach(record => {
        const row = document.createElement('a');
        row.className = 'table-row table-row--body home-confirmed-row';
        row.href = `./archivio.html?id=${encodeURIComponent(record.id)}`;
        row.setAttribute('aria-label', `Apri ${record.codice} nell’archivio`);

        const code = document.createElement('span');
        code.className = 'table-row-code';
        code.textContent = record.codice || '—';
        const deposit = document.createElement('span');
        deposit.className = 'table-row-strong';
        deposit.textContent = record._zona || '—';
        const operator = document.createElement('span');
        operator.textContent = record._localForm?.operatore || '—';
        const rawDate = new Date(record._data);
        const date = document.createElement('span');
        date.className = 'table-row-muted';
        date.textContent = Number.isNaN(rawDate.getTime())
            ? '—'
            : rawDate.toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric' });
        const trunks = document.createElement('span');
        trunks.className = 'table-cell--right';
        trunks.textContent = record._tronchiCount != null && Number.isFinite(Number(record._tronchiCount))
            ? Number(record._tronchiCount).toLocaleString('it-IT')
            : '—';
        const volume = document.createElement('span');
        volume.className = 'table-cell--right-strong';
        volume.textContent = record._volume != null && Number.isFinite(Number(record._volume))
            ? `${formatNumber(Number(record._volume), 1)} m³`
            : '—';
        const status = document.createElement('span');
        status.innerHTML = '<span class="badge badge--success">Confermata</span>';
        row.append(code, deposit, operator, date, trunks, volume, status);
        table.appendChild(row);
    });
}

const SUMMARY_DIAMETER_BINS = ['<20', 20, 25, 30, 35, 40, 45, '50+'];
const summaryToday = new Date();
let homeSummaryRecords = null;
let summaryMode = 'month';
let summaryBreakdown = 'specie';
let summaryYear = summaryToday.getFullYear();
let summaryMonth = summaryToday.getMonth();

function getSummaryRecords(year, month = null) {
    return (homeSummaryRecords || []).filter(record => {
        const date = new Date(record._data);
        return !Number.isNaN(date.getTime())
            && date.getFullYear() === year
            && (month === null || date.getMonth() === month);
    });
}

function summaryVolume(records) {
    return records.reduce((total, record) => total + (Number(record._volume) || 0), 0);
}

function renderSummaryBars(container, items) {
    if (!container) return;
    const max = Math.max(0, ...items.map(item => item.value));
    const total = items.reduce((sum, item) => sum + item.value, 0);
    const fragment = document.createDocumentFragment();
    items.forEach(item => {
        const bar = document.createElement('div');
        bar.className = `bar${item.active ? ' bar--active' : ''}`;
        const percent = total > 0 ? item.value / total * 100 : null;
        const barHeight = `${max > 0 ? item.value / max * 100 : 0}%`;
        const percentLabel = document.createElement('span');
        percentLabel.className = 'bar-percent';
        percentLabel.textContent = percent === null ? '—' : `${Math.round(percent)}%`;
        percentLabel.style.setProperty('--bar-height', barHeight);
        const track = document.createElement('div');
        track.className = 'bar-track';
        const fill = document.createElement('div');
        fill.className = 'bar-fill';
        fill.style.setProperty('--h', barHeight);
        fill.title = `${item.title || item.label}: ${formatNumber(item.value, 1)} ${item.unit || ''}`.trim();
        const label = document.createElement('span');
        label.className = 'bar-label';
        label.textContent = item.label;
        track.append(fill, percentLabel);
        bar.setAttribute('aria-label', `${item.title || item.label}: ${percent === null ? 'nessun dato' : `${Math.round(percent)}%`}`);
        bar.append(track, label);
        fragment.appendChild(bar);
    });
    container.replaceChildren(fragment);
}

function updateHomeSummary() {
    const titleNote = document.querySelector('[data-summary-title-note]');
    const periodLabel = document.querySelector('[data-summary-period]');
    if (!titleNote || !periodLabel) return;

    const isCurrentYear = summaryYear === summaryToday.getFullYear();
    const isCurrentMonth = isCurrentYear && summaryMonth === summaryToday.getMonth();
    if (summaryMode === 'month') {
        const date = new Date(summaryYear, summaryMonth, 1);
        const monthName = new Intl.DateTimeFormat('it-IT', { month: 'long' }).format(date);
        periodLabel.textContent = new Intl.DateTimeFormat('it-IT', { month: 'long', year: 'numeric' })
            .format(date).replace(/^./, char => char.toLocaleUpperCase('it-IT'));
        titleNote.textContent = isCurrentMonth
            ? '· questo mese'
            : `· ${monthName}${isCurrentYear ? '' : ` ${summaryYear}`}`;
    } else {
        periodLabel.textContent = String(summaryYear);
        titleNote.textContent = isCurrentYear ? '· quest’anno' : `· ${summaryYear}`;
    }

    document.querySelectorAll('[data-summary-mode]').forEach(button => {
        const active = button.dataset.summaryMode === summaryMode;
        button.classList.toggle('segmented-option--active', active);
        button.setAttribute('aria-pressed', String(active));
    });
    const nextButton = document.querySelector('[data-summary-step="1"]');
    if (nextButton) nextButton.disabled = summaryMode === 'month'
        ? isCurrentMonth
        : isCurrentYear;

    const dataAvailable = Array.isArray(homeSummaryRecords);
    const records = dataAvailable
        ? getSummaryRecords(summaryYear, summaryMode === 'month' ? summaryMonth : null)
        : null;
    const count = records?.length ?? 0;
    const trunks = records?.reduce((total, record) => total + (Number(record._tronchiCount) || 0), 0) ?? 0;
    const volume = records ? summaryVolume(records) : null;
    const weightedDiameter = (records || []).reduce((result, record) => {
        const diameter = Number(record.diametro_medio_cm);
        const weight = Number(record._tronchiCount) || 0;
        if (Number.isFinite(diameter) && weight > 0) {
            result.sum += diameter * weight;
            result.weight += weight;
        }
        return result;
    }, { sum: 0, weight: 0 });
    const setSummaryValue = (name, value) => {
        const element = document.querySelector(`[data-summary-${name}]`);
        if (element) element.textContent = value;
    };
    setSummaryValue('volume', formatNumber(volume, 1));
    setSummaryValue('count', dataAvailable ? count.toLocaleString('it-IT') : '—');
    setSummaryValue('trunks', dataAvailable ? trunks.toLocaleString('it-IT') : '—');
    setSummaryValue('diameter', weightedDiameter.weight
        ? formatNumber(weightedDiameter.sum / weightedDiameter.weight, 1)
        : '—');

    const previousYear = summaryMode === 'year' ? summaryYear - 1 : summaryYear;
    const previousMonth = summaryMode === 'month' ? (summaryMonth + 11) % 12 : null;
    const comparisonYear = summaryMode === 'month' && summaryMonth === 0 ? summaryYear - 1 : previousYear;
    const previousVolume = dataAvailable ? summaryVolume(getSummaryRecords(comparisonYear, previousMonth)) : null;
    const trend = document.querySelector('[data-summary-volume-trend]');
    const trendNote = document.querySelector('[data-summary-volume-trend-note]');
    if (trend) {
        const delta = previousVolume > 0 && volume !== null ? ((volume - previousVolume) / previousVolume) * 100 : null;
        trend.textContent = delta === null ? '—' : `${delta >= 0 ? '+' : ''}${Math.round(delta)}%`;
    }
    if (trendNote) {
        const previousLabel = summaryMode === 'month'
            ? new Intl.DateTimeFormat('it-IT', { month: 'long' }).format(new Date(comparisonYear, previousMonth, 1))
            : String(summaryYear - 1);
        trendNote.textContent = `rispetto a ${previousLabel}`;
    }

    const categoryLabels = {
        'schianti-vento': ['Schianti vento', 'Vento'],
        'schianti-neve': ['Schianti neve', 'Neve'],
        'ripresa-ordinaria': ['Da ripresa ordinaria', 'Ordinaria'],
        bostrico: ['Bostrico', 'Bostrico'],
        altro: ['Altro', 'Altro'],
    };
    const groups = new Map();
    (records || []).forEach(record => {
        if (summaryBreakdown === 'specie' && !record._specie) return;
        if (summaryBreakdown === 'categoria' && !record._categoria) return;
        let key;
        let label;
        let title;
        if (summaryBreakdown === 'specie') {
            key = record._specie;
            label = record._specie;
            if (label === 'Abete (misto con bianco)') label = 'Abete misto';
            title = record._specie;
        } else {
            const categoryKey = record._categoria;
            key = categoryKey;
            const category = categoryLabels[categoryKey] || [categoryKey, categoryKey];
            title = category[0];
            label = category[1];
            if (categoryKey === 'altro') {
                const other = record._localForm?.['categoria-altro'] || record._localForm?.categoria_altro || '';
                if (other) {
                    key = `altro:${other}`;
                    title = `Altro: ${other}`;
                    label = other;
                }
            }
        }
        const group = groups.get(key) || { label, title, value: 0, unit: 'm³' };
        group.value += Number(record._volume) || 0;
        groups.set(key, group);
    });
    const volumeBreakdown = [...groups.values()].sort((a, b) => b.value - a.value);
    renderSummaryBars(document.querySelector('[data-chart="volume-breakdown"]'), volumeBreakdown);

    const diameterCounts = Array(SUMMARY_DIAMETER_BINS.length).fill(0);
    (records || []).forEach(record => {
        const mpp = computeMpp(record.reference_measurement);
        if (!mpp) return;
        (record.circles || []).forEach(circle => {
            const diameter = Number(circle.r) * 2 * mpp * 100;
            if (!Number.isFinite(diameter)) return;
            const index = Math.min(SUMMARY_DIAMETER_BINS.length - 1,
                Math.max(0, Math.floor((diameter + 2.5) / 5) - 3));
            diameterCounts[index] += 1;
        });
    });
    renderSummaryBars(document.querySelector('[data-chart="diametri"]'), dataAvailable
        ? SUMMARY_DIAMETER_BINS.map((label, index) => ({ label: String(label), value: diameterCounts[index], unit: 'tronchi' }))
        : []);
}

function wireHomeSummaryControls() {
    document.querySelectorAll('[data-summary-mode]').forEach(button => {
        button.addEventListener('click', () => {
            summaryMode = button.dataset.summaryMode;
            updateHomeSummary();
        });
    });
    document.querySelectorAll('[data-summary-step]').forEach(button => {
        button.addEventListener('click', () => {
            const step = Number(button.dataset.summaryStep);
            if (summaryMode === 'month') {
                const date = new Date(summaryYear, summaryMonth + step, 1);
                summaryYear = date.getFullYear();
                summaryMonth = date.getMonth();
            } else {
                summaryYear += step;
            }
            updateHomeSummary();
        });
    });
    document.querySelectorAll('[data-summary-breakdown]').forEach(button => {
        button.addEventListener('click', () => {
            summaryBreakdown = button.dataset.summaryBreakdown;
            document.querySelectorAll('[data-summary-breakdown]').forEach(item => {
                const active = item === button;
                item.classList.toggle('summary-breakdown-button--active', active);
                item.setAttribute('aria-pressed', String(active));
            });
            updateHomeSummary();
        });
    });
    updateHomeSummary();
}

function wirePendingDeletion() {
    const container = document.querySelector('[data-list="pending"]');
    if (!container) return;

    container.addEventListener('click', async event => {
        const button = event.target.closest('[data-action="delete-pending-catasta"]');
        if (!button) return;
        event.preventDefault();

        const card = button.closest('[data-catasta-id]');
        const codice = card?.querySelector('.catasta-code')?.textContent?.trim() || 'questa catasta';
        if (!card || !window.confirm(`Eliminare ${codice}? L'operazione non si può annullare.`)) return;

        button.disabled = true;
        try {
            await deleteCatasta(card.dataset.catastaId);
            await loadHomePending();
        } catch (err) {
            button.disabled = false;
            showError(`Eliminazione non riuscita: ${err.message}`);
        }
    });
}

function wireHomeZoneLinks() {
    document.querySelectorAll('.zone-item[data-zona]').forEach(link => {
        link.addEventListener('click', event => {
            event.preventDefault();
            const params = new URLSearchParams({ zona: link.dataset.zona });
            window.location.href = `./archivio.html?${params}`;
        });
    });
}

function wireUploadDialog() {
    const dialog = document.querySelector('[data-el="upload-dialog"]');
    const form = document.querySelector('[data-el="upload-form"]');
    const errorBox = document.querySelector('[data-el="upload-error"]');
    if (!dialog || !form) return;

    document.addEventListener('click', e => {
        if (e.target.closest('[data-action="upload-close"]')) {
            dialog.close();
        }
    });

}

/* ============================================================
   ELABORAZIONE — proc view con SSE + editor interattivo
   ============================================================ */

let _eventSource = null;
let _progressPollTimer = null;
let _progressFinalized = false;
let _progressPreviewId = null;

/* ------------------------------------------------------------
   Stato dell'editor (vive solo in questa pagina)
   ------------------------------------------------------------ */
const editor = {
    id: null,
    W: 0,                 // larghezza immagine stitched (px originali)
    H: 0,                 // altezza immagine stitched (px originali)
    circles: [],          // [{cid, x, y, r, selected}]
    confidenceReviewQueue: [],
    confidenceReviewIndex: -1,
    confidenceReviewActive: false,
    confidenceReviewTargetCid: null,
    nextCid: 1,
    addMode: false,       // se true, click + trascinamento disegna un cerchio
    addingCircle: null,   // {startX, startY, startClientX, startClientY, circle}
    editTrunksMode: false, // se true, i cerchi sono interattivi per drag/resize
    refMode: false,       // se true, click su canvas acquisisce i 2 punti riferimento
    contourMode: false,   // se true, mostra pallini bordo e li rende editabili
    refDraft: null,       // {start, end, cursor} durante acquisizione/modifica
    reference: null,      // {start_x, start_y, end_x, end_y, actual_length} salvato
    lengthM: 4,           // lunghezza media tronchi (da form), per volumi
    nCarri: 0,            // n° "carri" (sostegni non visibili): correzione volume
                          //   = volume_cerchi + nCarri · volume_unitario_medio
    fullscreen: false,
    zoom: 1,              // fattore di scala corrente
    pan: { x: 0, y: 0 },  // offset in px schermo
    dragging: null,       // {cid, startImgX, startImgY, origX, origY, moved}
    stretching: null,     // {cid, anchorX, anchorY, moved}  resize dal lato opposto
    refDragging: null,    // {end: 'start'|'end', moved: bool}
    contour: [],          // lista [[x, y], ...] in coord immagine
    contourFull: [],      // bordo backend completo ad alta risoluzione
    contourIndices: [],   // indice sul bordo completo per ciascun handle
    contourManual: false, // true dopo prima modifica locale (anche nel DB)
    contourDragging: null, // {idx, origPts: Map<i,[x,y]>, startImgX, startImgY, moved}
    contourPatchTimer: null,
    panStart: null,       // {screenX, screenY, origPanX, origPanY, moved}
    history: [],
    historyIdx: -1,
    patchTimer: null,
};

/* ------------------------------------------------------------
   Rendering
   ------------------------------------------------------------ */

function renderCircles() {
    const container = document.querySelector('[data-list="circles"]');
    if (!container) return;
    container.innerHTML = '';
    const { W, H } = editor;
    for (const c of editor.circles) {
        const d = document.createElement('div');
        const confidenceClass = c.confidenceConfirmed ? ' tronco--confidence-high'
            : c.confidence == null ? ''
            : c.confidence >= 0.85 ? ' tronco--confidence-high'
            : c.confidence >= 0.65 ? ' tronco--confidence-medium'
            : ' tronco--confidence-low';
        d.className = 'tronco' + confidenceClass
            + (c.selected ? ' tronco--selected' : '')
            + (c.modified ? ' tronco--modified' : '');
        d.dataset.cid = c.cid;
        const leftPct = (c.x - c.r) / W * 100;
        const topPct  = (c.y - c.r) / H * 100;
        const wPct    = (c.r * 2) / W * 100;
        d.style.setProperty('--x', leftPct + '%');
        d.style.setProperty('--y', topPct + '%');
        d.style.setProperty('--w', wPct + '%');
        container.appendChild(d);
    }
    const scored = editor.circles.filter(c => c.confidence != null);
    setText(document, 'confidence-high-count', scored.filter(c => c.confidenceConfirmed || c.confidence >= 0.85).length);
    setText(document, 'confidence-medium-count', scored.filter(c => !c.confidenceConfirmed && c.confidence >= 0.65 && c.confidence < 0.85).length);
    setText(document, 'confidence-low-count', scored.filter(c => !c.confidenceConfirmed && c.confidence < 0.65).length);
    renderCircleDiameters();
    renderSheetPreviewImage();
}

function applyTransform() {
    const inner = document.querySelector('[data-el="editor-canvas-inner"]');
    if (!inner) return;
    inner.style.transform = `translate(${editor.pan.x}px, ${editor.pan.y}px) scale(${editor.zoom})`;
    setText(document, 'zoom-label', Math.round(editor.zoom * 100) + '%');
    // I volumi hanno una soglia sulla dimensione schermo → ricalcola al zoom.
    renderCircleDiameters();
}

/* Pallino visivo mostrato durante il resize-stretch di un cerchio.
   Vive dentro .editor-canvas-overlay (fratello dei cerchi, non-reset
   da renderCircles). Posizione in % delle coord immagine. */
function showStretchHandle(imgX, imgY) {
    const overlay = document.querySelector('[data-el="editor-overlay"]');
    if (!overlay) return;
    let h = overlay.querySelector('.tronco-handle');
    if (!h) {
        h = document.createElement('div');
        h.className = 'tronco-handle';
        overlay.appendChild(h);
    }
    updateStretchHandle(imgX, imgY);
}

function updateStretchHandle(imgX, imgY) {
    const h = document.querySelector('[data-el="editor-overlay"] .tronco-handle');
    if (!h) return;
    h.style.setProperty('--hx', (imgX / editor.W * 100) + '%');
    h.style.setProperty('--hy', (imgY / editor.H * 100) + '%');
}

function hideStretchHandle() {
    const h = document.querySelector('[data-el="editor-overlay"] .tronco-handle');
    if (h) h.remove();
}

/* ------------------------------------------------------------
   Riferimento metrico: rendering + popup + salvataggio
   ------------------------------------------------------------ */

/**
 * Metri per pixel: durante la modifica usa gli estremi correnti della bozza,
 * così diametri e volumi si aggiornano mentre si trascinano. Fuori dalla
 * modifica usa la scala confermata salvata in editor.mpp.
 */
function metersPerPixel() {
    const draft = editor.refDraft;
    if (editor.refMode && draft?.editing && draft.start && draft.end && editor.reference) {
        const input = document.querySelector('[data-el="ref-length-input"]');
        const unit = document.querySelector('[data-el="ref-length-unit"]')?.value || 'm';
        const rawLength = Number.parseFloat(input?.value);
        const actualLength = Number.isFinite(rawLength) && rawLength > 0
            ? toMeters(rawLength, unit)
            : editor.reference.actual_length;
        return computeMpp({
            start_x: draft.start.x,
            start_y: draft.start.y,
            end_x: draft.end.x,
            end_y: draft.end.y,
            actual_length: actualLength,
        });
    }
    return editor.mpp || null;
}

function computeMpp(ref) {
    if (!ref) return null;
    const dx = ref.end_x - ref.start_x;
    const dy = ref.end_y - ref.start_y;
    const distPx = Math.hypot(dx, dy);
    if (!distPx) return null;
    return ref.actual_length / distPx;
}

function volumeM3For(circle) {
    const mpp = metersPerPixel();
    if (!mpp) return null;
    const rM = circle.r * mpp;
    const L = editor.lengthM || 4;
    return Math.PI * rM * rM * L;
}

/**
 * Diametro in cm di un cerchio, derivato da raggio pixel × scala.
 * Equivalente alla formula backend `2 · √(real_area/π) · 100` con
 * `real_area = π · r² · mpp²`. Finché il backend non introduce correzioni
 * (sovrapposizioni, prospettiva) i due valori sono bit-identical.
 * Ritorna null se non c'è ancora una scala valida.
 */
function diameterCmFor(circle) {
    const mpp = metersPerPixel();
    if (!mpp) return null;
    return circle.r * 2 * mpp * 100;
}

function renderCircleDiameters() {
    const layer = document.querySelector('[data-list="volumes"]');
    if (!layer) return;
    layer.innerHTML = '';
    if (!editor.reference) return;
    const mpp = metersPerPixel();
    if (!mpp) return;

    // A zoom "adatta" non mostriamo i diametri — canvas pulito a vista
    // d'insieme. Appena zoomi oltre (anche di pochissimo) le label appaiono.
    if (editor.fitZoom && editor.zoom <= editor.fitZoom * 1.01) return;

    const innerRect = document.querySelector('[data-el="editor-canvas-inner"]')?.getBoundingClientRect();
    if (!innerRect) return;
    const scale = innerRect.width / editor.W;

    for (const c of editor.circles) {
        const screenDiameter = c.r * 2 * scale;
        if (screenDiameter < 10) continue;

        const diameterCm = diameterCmFor(c);
        if (!Number.isFinite(diameterCm) || diameterCm <= 0) continue;

        // Font proporzionale al diametro del cerchio: 25% del diametro
        // schermo, cap a 24 px per non diventare sproporzionata su tronchi
        // molto grandi.
        const fontScreen = Math.min(24, screenDiameter * 0.25);
        const fontNative = fontScreen / scale;

        const text = diameterCm.toFixed(1);

        const label = document.createElement('div');
        label.className = 'tronco-diameter';
        label.title = `Diametro: ${formatNumber(diameterCm, 1)} cm`;
        label.style.setProperty('--cx', (c.x / editor.W * 100) + '%');
        label.style.setProperty('--cy', (c.y / editor.H * 100) + '%');
        label.style.fontSize = fontNative + 'px';
        label.style.padding = (fontNative * 0.15) + 'px ' + (fontNative * 0.35) + 'px';
        label.style.borderRadius = (fontNative * 0.3) + 'px';
        label.textContent = text;
        layer.appendChild(label);
    }
}

function renderSheetPreviewImage() {
    const preview = document.querySelector('[data-field="preview-thumb"]');
    if (!preview || !editor.W || !editor.H) return;
    preview.style.setProperty('--preview-image-ratio', `${editor.W} / ${editor.H}`);

    const svg = preview.querySelector('[data-el="preview-contour"]');
    const path = preview.querySelector('[data-el="preview-contour-path"]');
    if (svg && path) {
        svg.setAttribute('viewBox', `0 0 ${editor.W} ${editor.H}`);
        const contour = editor.contourFull.length >= 3 ? editor.contourFull : editor.contour;
        path.setAttribute('d', pointsToLinearPath(contour));
    }

    const circlesLayer = preview.querySelector('[data-list="preview-circles"]');
    if (circlesLayer) {
        circlesLayer.replaceChildren();
        for (const circle of editor.circles) {
            const color = circle.confidenceConfirmed || circle.confidence >= 0.85 ? '#22a06b'
                : circle.confidence >= 0.65 ? '#e69524'
                : circle.confidence != null ? '#d64545' : '#87919b';
            const marker = document.createElement('div');
            marker.className = 'scheda-preview-circle';
            marker.style.setProperty('--x', `${(circle.x - circle.r) / editor.W * 100}%`);
            marker.style.setProperty('--y', `${(circle.y - circle.r) / editor.H * 100}%`);
            marker.style.setProperty('--w', `${circle.r * 2 / editor.W * 100}%`);
            marker.style.setProperty('--circle-color', color);
            circlesLayer.appendChild(marker);
        }
    }

    const referenceLayer = preview.querySelector('[data-list="preview-reference"]');
    if (referenceLayer) {
        referenceLayer.replaceChildren();
        const ref = editor.reference;
        if (ref) {
            const A = { x: ref.start_x, y: ref.start_y };
            const B = { x: ref.end_x, y: ref.end_y };
            const line = document.createElement('div');
            line.className = 'ref-line';
            line.style.setProperty('--x1', `${A.x / editor.W * 100}%`);
            line.style.setProperty('--y1', `${A.y / editor.H * 100}%`);
            line.style.setProperty('--len', `${Math.hypot(B.x - A.x, B.y - A.y) / editor.W * 100}%`);
            line.style.setProperty('--angle', `${Math.atan2(B.y - A.y, B.x - A.x)}rad`);
            referenceLayer.appendChild(line);
            for (const point of [A, B]) {
                const marker = document.createElement('div');
                marker.className = 'ref-marker';
                marker.style.setProperty('--mx', `${point.x / editor.W * 100}%`);
                marker.style.setProperty('--my', `${point.y / editor.H * 100}%`);
                referenceLayer.appendChild(marker);
            }
            const label = document.createElement('div');
            label.className = 'ref-label';
            label.style.setProperty('--lx', `${(A.x + B.x) / 2 / editor.W * 100}%`);
            label.style.setProperty('--ly', `${(A.y + B.y) / 2 / editor.H * 100}%`);
            label.textContent = `${Number(ref.actual_length).toFixed(2).replace('.', ',')} m`;
            referenceLayer.appendChild(label);
        }
    }
}

function renderReference() {
    const layer = document.querySelector('[data-el="reference-layer"]');
    if (!layer) return;
    layer.innerHTML = '';

    const draft = editor.refDraft;
    const ref = editor.reference;
    let A, B, labelMeters = null;

    if (draft && draft.start && draft.end) {
        A = draft.start; B = draft.end;
    } else if (draft && draft.start && !draft.end) {
        A = draft.start; B = draft.cursor || null;
    } else if (ref) {
        A = { x: ref.start_x, y: ref.start_y };
        B = { x: ref.end_x, y: ref.end_y };
        labelMeters = ref.actual_length;
    } else {
        renderCircleDiameters();
        renderSheetPreviewImage();
        return;
    }

    // Gli estremi sono hit-area invisibili e trascinabili solo nella modalità
    // esplicita di modifica; in visualizzazione normale il riferimento è statico.
    const isEditable = !!editor.reference && !!editor.refMode && !!editor.refDraft?.editing;
    const mA = document.createElement('div');
    mA.className = 'ref-marker';
    mA.style.setProperty('--mx', (A.x / editor.W * 100) + '%');
    mA.style.setProperty('--my', (A.y / editor.H * 100) + '%');
    if (isEditable) {
        mA.dataset.refEnd = 'start';
    }
    layer.appendChild(mA);

    if (!B) { renderCircleDiameters(); renderSheetPreviewImage(); return; }

    // Marker finale
    const mB = document.createElement('div');
    mB.className = 'ref-marker';
    mB.style.setProperty('--mx', (B.x / editor.W * 100) + '%');
    mB.style.setProperty('--my', (B.y / editor.H * 100) + '%');
    if (isEditable) {
        mB.dataset.refEnd = 'end';
    }
    layer.appendChild(mB);

    // Linea (div ruotato da A a B)
    const dx = B.x - A.x;
    const dy = B.y - A.y;
    const lenPx = Math.hypot(dx, dy);
    const angleRad = Math.atan2(dy, dx);
    // In coord % della larghezza immagine; height resta fissa in px (via CSS)
    const line = document.createElement('div');
    line.className = 'ref-line';
    line.style.setProperty('--x1', (A.x / editor.W * 100) + '%');
    line.style.setProperty('--y1', (A.y / editor.H * 100) + '%');
    line.style.setProperty('--len', (lenPx / editor.W * 100) + '%');
    line.style.setProperty('--angle', angleRad + 'rad');
    layer.appendChild(line);

    // Chip con la distanza al centro (solo se abbiamo la misura confermata)
    if (labelMeters !== null) {
        const chip = document.createElement('div');
        chip.className = 'ref-label';
        chip.style.setProperty('--lx', ((A.x + B.x) / 2 / editor.W * 100) + '%');
        chip.style.setProperty('--ly', ((A.y + B.y) / 2 / editor.H * 100) + '%');
        chip.textContent = labelMeters.toFixed(2).replace('.', ',') + ' m';
        layer.appendChild(chip);
    }

    renderCircleDiameters();
    renderSheetPreviewImage();
}

function updateReferenceDraftLine(point) {
    const layer = document.querySelector('[data-el="reference-layer"]');
    const draft = editor.refDraft;
    if (!layer || !draft?.start || draft.end) return;
    draft.cursor = point;

    let line = layer.querySelector('[data-ref-draft-line]');
    if (!line) {
        line = document.createElement('div');
        line.className = 'ref-line ref-line--draft';
        line.dataset.refDraftLine = '1';
        layer.appendChild(line);
    }
    const dx = point.x - draft.start.x;
    const dy = point.y - draft.start.y;
    line.style.setProperty('--x1', `${draft.start.x / editor.W * 100}%`);
    line.style.setProperty('--y1', `${draft.start.y / editor.H * 100}%`);
    line.style.setProperty('--len', `${Math.hypot(dx, dy) / editor.W * 100}%`);
    line.style.setProperty('--angle', `${Math.atan2(dy, dx)}rad`);
}

/**
 * Mostra il popup della scheda-riferimento.
 * Se chiamata senza argomenti (flow "aggiungi"), precompila solo la
 * lunghezza-tronchi (default 4 m) e lascia il campo distanza vuoto.
 * Se chiamata con `{refMeters, trunkMeters}` (flow "modifica"), li precompila.
 */
function showRefPopup({ refMeters = null, trunkMeters = null } = {}) {
    const popup = document.querySelector('[data-el="ref-popup"]');
    const refInput = document.querySelector('[data-el="ref-length-input"]');
    const refUnit = document.querySelector('[data-el="ref-length-unit"]');
    const trunkInput = document.querySelector('[data-el="ref-trunk-input"]');
    const trunkUnit = document.querySelector('[data-el="ref-trunk-unit"]');
    if (!popup || !refInput || !trunkInput) return;
    popup.hidden = false;
    refInput.value = refMeters != null ? refMeters : '';
    if (refUnit) refUnit.value = 'm';
    trunkInput.value = trunkMeters != null ? trunkMeters : (editor.lengthM || '');
    if (trunkUnit) trunkUnit.value = 'm';
    setTimeout(() => refInput.focus(), 50);
}

function hideRefPopup() {
    const popup = document.querySelector('[data-el="ref-popup"]');
    if (popup) popup.hidden = true;
}

/** Converte un valore in unità (m|cm) verso metri. */
function toMeters(value, unit) {
    return unit === 'cm' ? value / 100 : value;
}

function confirmReference() {
    const refInput = document.querySelector('[data-el="ref-length-input"]');
    const refUnit = document.querySelector('[data-el="ref-length-unit"]')?.value || 'm';
    const trunkInput = document.querySelector('[data-el="ref-trunk-input"]');
    const trunkUnit = document.querySelector('[data-el="ref-trunk-unit"]')?.value || 'm';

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
    // Aggiorna lo snapshot mpp SOLO qui (quando l'utente conferma il popup):
    // da ora in poi i volumi usano questa scala finché non riaprirai il popup.
    editor.mpp = computeMpp(editor.reference);
    editor.lengthM = trunkMeters;
    editor.refDraft = null;

    // Sync del form dati catasta: lunghezza_tronchi
    setValue(document, 'form-lunghezza', trunkMeters);

    hideRefPopup();
    setRefMode(false);
    renderReference();
    updateMetricsFromCircles();
    updateNoRefState();

    patchCatasta(editor.id, {
        reference_measurement: editor.reference,
        lunghezza_tronchi: trunkMeters,
    }).catch(err => {
        console.error('PATCH reference failed', err);
    });
}

function cancelReference() {
    editor.refDraft = null;
    hideRefPopup();
    renderReference();
    updateMetricsFromCircles();
}

/* ------------------------------------------------------------
   Bordo catasta (contour): rendering SVG + interazione
   ------------------------------------------------------------ */

function renderContour() {
    const svg = document.querySelector('[data-el="contour-svg"]');
    const polygon = document.querySelector('[data-el="contour-polygon"]');
    const handlesGroup = document.querySelector('[data-el="contour-handles"]');
    if (!svg || !polygon || !handlesGroup) return;

    if (!editor.W || !editor.H) return;
    // viewBox nelle coordinate dell'immagine: così possiamo scrivere i
    // punti nel sistema di riferimento nativo.
    svg.setAttribute('viewBox', `0 0 ${editor.W} ${editor.H}`);

    const pts = editor.contour;
    const fullPts = editor.contourFull.length >= 3 ? editor.contourFull : pts;
    polygon.setAttribute('d', pointsToLinearPath(fullPts));

    // Un handle per ogni punto del contour: il backend lo semplifica a
    // circa 150 punti per rendere il drag puntuale gestibile.
    handlesGroup.innerHTML = '';
    const r = Math.max(editor.W, editor.H) * 0.0008;
    pts.forEach(([x, y], i) => {
        const c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        c.setAttribute('cx', x);
        c.setAttribute('cy', y);
        c.setAttribute('r', r);
        c.setAttribute('data-idx', i);
        c.setAttribute('class', 'contour-handle');
        handlesGroup.appendChild(c);
    });
    renderSheetPreviewImage();
}

/**
 * Cattura la posizione originale dell'arco di bordo tra l'handle precedente
 * e quello successivo rispetto a `index`. Lo snapshot è una Map<pos, [x,y]>
 * dei soli punti del full-contour coinvolti nella deformazione.
 * Usarlo come riferimento ad ogni mousemove impedisce l'accumulo di errori
 * di rounding (il motivo per cui prima il bordo faceva "a scatti").
 */
function captureArcSnapshot(index) {
    const full = editor.contourFull;
    const indices = editor.contourIndices;
    if (!full.length || indices.length !== editor.contour.length) return null;
    const count = full.length;
    const at = indices[index];
    const before = indices[(index - 1 + indices.length) % indices.length];
    const after = indices[(index + 1) % indices.length];
    const snap = new Map();
    const take = (start, end, includeEnd) => {
        const distance = (end - start + count) % count;
        if (!distance) return;
        const lastStep = includeEnd ? distance : distance - 1;
        for (let step = 1; step <= lastStep; step++) {
            const pos = (start + step) % count;
            if (!snap.has(pos)) {
                snap.set(pos, [full[pos][0], full[pos][1]]);
            }
        }
    };
    take(before, at, true);
    take(at, after, false);
    return { before, at, after, count, snap };
}

/**
 * Sposta l'handle `index` alla posizione `nextPoint` deformando SOLO l'arco
 * tra l'handle precedente e quello successivo. Gli altri handle restano
 * fermi; il bordo si adatta con un'interpolazione lineare del peso lungo
 * l'arco (0 agli estremi, 1 nel punto spostato).
 *
 * Parte sempre dallo SNAPSHOT iniziale dell'arco (origArc) + delta ASSOLUTO
 * dalla posizione iniziale dell'handle (origHandle). Senza questo, piccoli
 * movimenti venivano persi per rounding e il bordo sembrava "incollato".
 */
function moveContourHandle(index, nextPoint, origHandle, origArc) {
    const handle = editor.contour[index];
    const full = editor.contourFull;
    const indices = editor.contourIndices;
    if (!handle) return;

    // Fallback: niente full-contour → semplice edit del punto.
    if (!full.length || indices.length !== editor.contour.length || !origArc || !origHandle) {
        editor.contour[index] = nextPoint;
        if (full.length && indices.length === editor.contour.length) {
            full[indices[index]] = [nextPoint[0], nextPoint[1]];
        } else {
            editor.contourFull = editor.contour.map(p => [...p]);
            editor.contourIndices = editor.contour.map((_, i) => i);
        }
        return;
    }

    const dx = nextPoint[0] - origHandle[0];
    const dy = nextPoint[1] - origHandle[1];
    const { before, at, after, count, snap } = origArc;

    // Peso smooth (cosine) invece che lineare: elimina lo spigolo (forma
    // a V) che la rampa triangolare lineare crea al punto spostato,
    // generando una campana morbida. Stessi limiti (0 e 1) ai bordi.
    const smoothStep = (t) => 0.5 - 0.5 * Math.cos(Math.PI * t);

    const applyArc = (start, end, fromWeight, toWeight, includeEnd) => {
        const distance = (end - start + count) % count;
        if (!distance) return;
        const lastStep = includeEnd ? distance : distance - 1;
        for (let step = 1; step <= lastStep; step++) {
            const t = step / distance;
            const weight = fromWeight + (toWeight - fromWeight) * smoothStep(t);
            const pos = (start + step) % count;
            const base = snap.get(pos);
            if (!base) continue;
            // Float: niente Math.round qui — l'arrotondamento in loop
            // su delta piccoli creava step visibili lungo l'arco.
            // Si arrotonda solo prima di inviare la PATCH al backend.
            full[pos] = [base[0] + dx * weight, base[1] + dy * weight];
        }
    };
    applyArc(before, at, 0, 1, true);
    applyArc(at, after, 1, 0, false);
    editor.contour[index] = nextPoint;
}

/** Disegna il contorno usando solo i vertici ricevuti/salvati dal backend. */
function pointsToLinearPath(pts) {
    if (pts.length < 3) return '';
    return `M ${pts.map(([x, y]) => `${x} ${y}`).join(' L ')} Z`;
}

function markContourManual() {
    editor.contourManual = true;
}

function scheduleContourPatch() {
    clearTimeout(editor.contourPatchTimer);
    editor.contourPatchTimer = setTimeout(() => {
        // Il backend attende list[list[int]]: arrotondiamo QUI, non durante
        // l'edit. Così a schermo il bordo scorre liscio in float e solo al
        // salvataggio torna a coordinate pixel coerenti con il contorno
        // del backend.
        const roundPts = pts => pts.map(([x, y]) => [Math.round(x), Math.round(y)]);
        patchCatasta(editor.id, {
            contour: roundPts(editor.contour),
            contour_full: roundPts(editor.contourFull),
            contour_indices: editor.contourIndices,
        })
            .catch(err => console.error('PATCH contour failed', err));
    }, 500);
}


function setAddMode(on) {
    editor.addMode = !!on;
    if (on) { setRefMode(false); setContourMode(false); setTrunksEditMode(false); }
    const canvas = document.querySelector('[data-el="editor-canvas"]');
    if (canvas) canvas.dataset.addMode = on ? '1' : '';
    const btn = document.querySelector('[data-action="toggle-add-mode"]');
    if (btn) {
        btn.classList.toggle('btn--primary', on);
        btn.classList.toggle('btn--outline', !on);
    }
}

function setTrunksEditMode(on) {
    editor.editTrunksMode = !!on;
    if (on) { setAddMode(false); setRefMode(false); setContourMode(false); }
    const instructions = document.querySelector('[data-el="trunks-edit-instructions"]');
    if (instructions) instructions.hidden = !on;
    const canvas = document.querySelector('[data-el="editor-canvas"]');
    if (canvas) canvas.dataset.editTrunksMode = on ? '1' : '';
    const btn = document.querySelector('[data-action="toggle-trunks-edit-mode"]');
    if (btn) {
        btn.classList.toggle('btn--primary', on);
        btn.classList.toggle('btn--outline', !on);
    }
}

function toggleTrunksEditMode() {
    setTrunksEditMode(!editor.editTrunksMode);
}

function setContourMode(on) {
    editor.contourMode = !!on;
    if (on) { setAddMode(false); setRefMode(false); setTrunksEditMode(false); }
    const canvas = document.querySelector('[data-el="editor-canvas"]');
    if (canvas) canvas.dataset.contourMode = on ? '1' : '';
    const btn = document.querySelector('[data-el="contour-toolbar-btn"]');
    const contourInstructions = document.querySelector('[data-el="contour-edit-instructions"]');
    if (contourInstructions) contourInstructions.hidden = !on;
    document.querySelector('[data-el="ref-edit-instructions"]')?.setAttribute('hidden', '');
    document.querySelector('[data-el="ref-create-instructions"]')?.setAttribute('hidden', '');
    if (btn) {
        btn.classList.toggle('btn--primary', on);
        btn.classList.toggle('btn--outline', !on);
    }
    if (!on) {
        editor.contourDragging = null;
        renderContour();
    }
}

function toggleContourMode() {
    setContourMode(!editor.contourMode);
}

function toggleAddMode() {
    setAddMode(!editor.addMode);
}

function setRefMode(on) {
    editor.refMode = !!on;
    if (on) { setAddMode(false); setContourMode(false); setTrunksEditMode(false); }
    const refEditInstructions = document.querySelector('[data-el="ref-edit-instructions"]');
    const refCreateInstructions = document.querySelector('[data-el="ref-create-instructions"]');
    if (refEditInstructions) refEditInstructions.hidden = !on || !editor.reference;
    if (refCreateInstructions) refCreateInstructions.hidden = !on || !!editor.reference;
    const canvas = document.querySelector('[data-el="editor-canvas"]');
    if (canvas) {
        canvas.dataset.refMode = on ? '1' : '';
        canvas.dataset.refEditing = on && !!editor.refDraft?.editing ? '1' : '';
    }
    // Tutti i bottoni con data-action="toggle-ref-mode" cambiano stile
    // (c'è n'è uno nel toolbar e, in alcuni stati, uno nel banner).
    document.querySelectorAll('[data-action="toggle-ref-mode"]').forEach(btn => {
        btn.classList.toggle('btn--primary', on);
        btn.classList.toggle('btn--outline', !on);
    });

    // Banner iniziale: riflette lo stato della raccolta punti.
    const banner = document.querySelector('[data-el="ref-banner"]');
    if (banner && !editor.reference) {
        banner.hidden = false;  // stay visible: diamo feedback vicino al canvas
        if (on) {
            setText(document, 'ref-banner-title', 'Seleziona il primo punto sulla foto');
            setText(document, 'ref-banner-desc', 'Clicca sull\'immagine un punto di cui conosci la posizione (es. un estremo di un metro da riferimento).');
            const btn = document.querySelector('[data-field="ref-banner-btn"]');
            if (btn) {
                btn.innerHTML = '<span class="icon icon--sm">close</span> Annulla';
            }
        } else {
            setText(document, 'ref-banner-title', 'Aggiungi il riferimento metrico');
            setText(document, 'ref-banner-desc', 'Seleziona due punti sull\'immagine e inserisci la distanza reale e la lunghezza dei tronchi, per visualizzare i volumi.');
            const btn = document.querySelector('[data-field="ref-banner-btn"]');
            if (btn) {
                btn.innerHTML = '<span class="icon icon--sm">add_location</span> Aggiungi riferimento';
            }
        }
    }

    if (!on) {
        editor.refDraft = null;
        hideRefPopup();
    }
    renderReference();
    if (!on) updateMetricsFromCircles();
}

/**
 * Toggle "Aggiungi/Modifica riferimento":
 * - Se NON c'è un riferimento salvato → entra in modalità pick 2 punti.
 * - Se C'È già → apre subito il popup precompilato. L'utente può:
 *     a) modificare i numeri nel popup (distanza + lunghezza tronchi)
 *     b) trascinare gli estremi sulla foto solo mentre Modifica riferimento è attivo
 *     c) confermare → aggiorna il mpp con i valori attuali + salva al backend.
 */
function toggleRefMode() {
    if (editor.refMode) {
        setRefMode(false);
        return;
    }
    if (editor.reference) {
        // Modalità "modifica": popup con valori correnti, nessun pick.
        editor.refDraft = {
            start: { x: editor.reference.start_x, y: editor.reference.start_y },
            end:   { x: editor.reference.end_x,   y: editor.reference.end_y   },
            editing: true,
        };
        // Attiva la modalità (diventa verde il bottone, disattiva altri modi).
        setRefMode(true);
        // Centra la vista sul riferimento attuale per facilitarne la modifica.
        centerOnReference();
        showRefPopup({
            refMeters:   editor.reference.actual_length,
            trunkMeters: editor.lengthM,
        });
    } else {
        setRefMode(true);
    }
}

/**
 * Zooma e panna per far entrare il segmento di riferimento in ~60% del
 * canvas, al centro. Facilita la modifica dei due pallini.
 */
function centerOnReference() {
    const ref = editor.reference;
    const canvas = document.querySelector('[data-el="editor-canvas"]');
    if (!ref || !canvas) return;
    const rect = canvas.getBoundingClientRect();

    const midImgX = (ref.start_x + ref.end_x) / 2;
    const midImgY = (ref.start_y + ref.end_y) / 2;

    // Bounding box del riferimento in px immagine
    const refW = Math.abs(ref.end_x - ref.start_x);
    const refH = Math.abs(ref.end_y - ref.start_y);

    // Target: la linea deve occupare ~60% del canvas sul suo asse principale.
    // Prendiamo l'asse più lungo come riferimento per il fit; capiamo a
    // max 4x il zoom di fit (per evitare pixel giganti su schermi molto
    // zoom-outati) e min al fit corrente (non zoom-out oltre il fit).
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
    applyTransform();
}

function focusOnConfidenceCircle(circle) {
    const canvas = document.querySelector('[data-el="editor-canvas"]');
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

function updateConfidenceReviewControls() {
    const button = document.querySelector('[data-action="confidence-review"]');
    if (!button) return;
    const status = document.querySelector('[data-field="confidence-review-status"]');
    if (editor.confidenceReviewActive) {
        button.textContent = 'Prossimo';
        const circle = editor.confidenceReviewQueue[editor.confidenceReviewIndex];
        const group = circle?.confidence < 0.65 ? 'rosso' : 'arancione';
        setText(document, 'confidence-review-status', circle
            ? `${circle.confidenceConfirmed ? 'Verificato come corretto' : `${group[0].toUpperCase()}${group.slice(1)} · ${editor.confidenceReviewIndex + 1} di ${editor.confidenceReviewQueue.length}`} · Invio per confermare`
            : 'Controllo completato');
    } else {
        button.textContent = 'Controlla';
        if (status && editor.confidenceReviewIndex >= 0) status.textContent = 'Controllo completato';
    }
}

function advanceConfidenceReview() {
    if (!editor.confidenceReviewActive) {
        // Prima tutti i rossi (dal punteggio più basso), poi gli arancioni.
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
            setText(document, 'confidence-review-status', 'Nessun cerchio rosso o arancione da controllare');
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
    setText(document, 'confidence-review-status', 'Verificato come corretto · Invio');
    schedulePatch({ immediate: true });
}

function setFullscreen(on) {
    editor.fullscreen = !!on;
    const card = document.querySelector('[data-el="editor-card"]');
    if (card) card.classList.toggle('card--fullscreen', on);
    const icon = document.querySelector('[data-field="fullscreen-icon"]');
    if (icon) icon.textContent = on ? 'fullscreen_exit' : 'fullscreen';
    const fullscreenButton = document.querySelector('[data-action="toggle-fullscreen"]');
    if (fullscreenButton) {
        const label = on ? 'Esci da schermo intero' : 'Schermo intero';
        fullscreenButton.title = `${label} (F)`;
        fullscreenButton.setAttribute('aria-label', label);
    }
    // Dopo il cambio dimensioni del canvas, rifit l'immagine.
    requestAnimationFrame(zoomFit);
}

function toggleFullscreen() {
    setFullscreen(!editor.fullscreen);
}

function renderFillEmptyRatio(ratio) {
    if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) {
        setText(document, 'pieni-vuoti-ratio', '—');
        setText(document, 'pieni-vuoti-percent', '—');
        document.querySelector('[data-field="pieni-bar"]')?.style.setProperty('--p', '0%');
        setText(document, 'preview-pieni', '—');
        document.querySelector('[data-field="preview-pieni-bar"]')?.style.setProperty('--p', '0%');
        return;
    }

    const pieniPercent = Math.round(ratio * 100);
    setText(document, 'pieni-vuoti-ratio', formatNumber(ratio, 2));
    setText(document, 'pieni-vuoti-percent', `${pieniPercent}% pieni · ${100 - pieniPercent}% vuoti`);
    const barPercent = Math.max(0, Math.min(100, pieniPercent));
    document.querySelector('[data-field="pieni-bar"]')?.style.setProperty('--p', `${barPercent}%`);
    setText(document, 'preview-pieni', formatNumber(ratio, 2));
    document.querySelector('[data-field="preview-pieni-bar"]')?.style.setProperty('--p', `${barPercent}%`);
}

function updateMetricsFromCircles() {
    // Ricalcola le metriche live dai cerchi confermati nell'editor.
    // Convenzione: la SIDEBAR (banner valori a destra della foto) mostra i
    // valori dei soli tronchi VISIBILI; la SCHEDA e l'anteprima mostrano
    // i valori CON la correzione carri.
    const visibleCount = editor.circles.length;
    const nCarriSafe = Math.max(0, Math.floor(Number(editor.nCarri) || 0));
    const totalCount = visibleCount + nCarriSafe;
    // Sidebar → senza carri
    setText(document, 'tronchi-count', visibleCount);
    // Preview scheda + form → con carri
    setText(document, 'preview-tronchi', totalCount);
    setText(document, 'preview-quantita-senza-carri', visibleCount || '—');
    setText(document, 'preview-quantita', totalCount || '—');
    setValue(document, 'form-quantita-senza-carri', visibleCount || '—');
    setValue(document, 'form-quantita-tronchi', totalCount || '—');

    const areaPoints = editor.contourFull.length >= 3 ? editor.contourFull : editor.contour;
    const contourArea = areaPoints.length >= 3
        ? Math.abs(areaPoints.reduce((sum, point, i) => {
            const next = areaPoints[(i + 1) % areaPoints.length];
            return sum + point[0] * next[1] - next[0] * point[1];
        }, 0)) / 2
        : 0;
    const woodArea = editor.circles.reduce((sum, circle) => sum + Math.PI * circle.r ** 2, 0);
    if (contourArea > 0 && editor.circles.length > 0) {
        renderFillEmptyRatio(woodArea / contourArea);
    } else {
        renderFillEmptyRatio(null);
    }

    // Misura del riferimento (auto, read-only): distanza reale tra i due punti.
    if (editor.reference && editor.reference.actual_length) {
        setValue(document, 'form-misura-riferimento', `${formatNumber(editor.reference.actual_length, 2)} m`);
        setText(document, 'preview-riferimento', `${formatNumber(editor.reference.actual_length, 2)} m`);
    } else {
        setValue(document, 'form-misura-riferimento', '—');
        setText(document, 'preview-riferimento', '—');
    }

    if (!editor.mpp || editor.mpp <= 0) {
        setText(document, 'volume', '—');
        setText(document, 'diametro', '—');
        setText(document, 'preview-volume', '—');
        setText(document, 'preview-volume-dati', '—');
        setText(document, 'preview-volume-senza-carri', '—');
        setText(document, 'preview-diametro', '—');
        setValue(document, 'form-volume-con-carri-m3', '—');
        setValue(document, 'form-volume-con-carri-mst', '—');
        setValue(document, 'form-volume-senza-carri', '—');
        setValue(document, 'form-volume-unitario', '—');
        renderDiametriTable(null);
        return;
    }

    // Volume dei tronchi visibili (somma dei cilindri π·r²·L)
    const visibleVolume = editor.circles.reduce((sum, circle) => sum + volumeM3For(circle), 0);
    const n = editor.circles.length;

    // Volume unitario medio: stima di un tronco "tipico" tra i visibili.
    // Serve a stimare i carri (sostegni non visibili ma parte della catasta).
    const meanVolume = n > 0 ? visibleVolume / n : 0;

    // Volume totale con correzione carri. nCarri è intero ≥ 0 inserito a mano.
    const nCarri = Math.max(0, Math.floor(Number(editor.nCarri) || 0));
    const carriVolume = nCarri * meanVolume;
    const totalVolume = visibleVolume + carriVolume;
    const visibleSteri = contourArea > 0
        ? contourArea * editor.mpp ** 2 * (editor.lengthM || 4)
        : null;
    const totalSteri = visibleSteri !== null && visibleVolume > 0
        ? visibleSteri * totalVolume / visibleVolume
        : visibleSteri;

    const diametersCm = editor.circles
        .map(diameterCmFor)
        .filter(d => Number.isFinite(d) && d > 0);
    const meanDiameterCm = diametersCm.length
        ? diametersCm.reduce((sum, diameter) => sum + diameter, 0) / diametersCm.length
        : null;

    // Sidebar → volume dei soli visibili (senza correzione carri)
    const visibleVolumeText = formatNumber(visibleVolume);
    // Preview + form → volume totale con carri
    const totalVolumeText = formatNumber(totalVolume);
    // Diametro medio: con "carri di Ø = media" la media non cambia (per
    // definizione), quindi sidebar e preview mostrano lo stesso valore.
    const diameterText = meanDiameterCm === null ? '—' : formatNumber(meanDiameterCm, 0);
    setText(document, 'volume', visibleVolumeText);
    setText(document, 'diametro', diameterText);
    setText(document, 'preview-volume', totalVolumeText);
    setText(document, 'preview-volume-senza-carri', formatCubicMeters(visibleVolume));
    setText(document, 'preview-volume-dati', formatVolumeMeasures(totalVolume, totalSteri));
    setText(document, 'preview-diametro', diameterText);
    setValue(document, 'form-volume-senza-carri', formatCubicMeters(visibleVolume));
    setValue(document, 'form-volume-con-carri-m3', formatCubicMeters(totalVolume));
    setValue(document, 'form-volume-con-carri-mst', formatSteri(totalSteri));
    setValue(document, 'form-volume-unitario',
        n > 0 ? `${formatNumber(meanVolume, 3)} m³` : '—');

    renderDiametriTable(diametersCm);
}

/**
 * Popola la tabella Diametri raggruppando i tronchi per diametro intero
 * (cm). Ordine crescente, solo diametri presenti (niente righe a zero).
 * Lunghezza = `editor.lengthM` per tutte le righe (quando avremo la
 * lunghezza per tronco potremo calcolare la media).
 */
function renderDiametriTable(diametersCm) {
    const formBody = document.querySelector('[data-field="form-diametri-body"]');
    if (!formBody) return;

    if (!diametersCm || diametersCm.length === 0) {
        formBody.innerHTML = `<div class="diametri-empty">Imposta il riferimento per vedere la distribuzione dei diametri.</div>`;
        renderPreviewDiameterPages([]);
        return;
    }

    const bins = new Map();
    for (const diam of diametersCm) {
        const bin = Math.round(diam);
        bins.set(bin, (bins.get(bin) || 0) + 1);
    }

    const length = editor.lengthM || 4;
    const rows = [...bins.keys()]
        .sort((a, b) => a - b)
        .map(cm => `
            <div class="diametri-table-row">
                <span>${cm}</span>
                <span>${formatNumber(length, 2)}</span>
                <span>${bins.get(cm)}</span>
            </div>
        `);
    formBody.innerHTML = rows.join('');
    renderPreviewDiameterPages(rows);
}

function renderPreviewDiameterPages(rows) {
    const container = document.querySelector('.pdf-preview-pages');
    if (!container) return;
    let diameterPages = [...container.children].filter(page => page.classList.contains('pdf-preview-page--diametri'));
    if (!diameterPages.length) return;

    // Mantiene le righe leggibili e bilancia i diametri tra i fogli A4:
    // la paginazione non dipende dalla larghezza della finestra/modal.
    const maxRowsPerPage = 20;
    const diameterPageCount = Math.max(1, Math.ceil(rows.length / maxRowsPerPage));
    const rowsPerPage = rows.length
        ? Math.ceil(rows.length / diameterPageCount)
        : 1;

    while (diameterPages.length < diameterPageCount) {
        const page = diameterPages[diameterPages.length - 1].cloneNode(true);
        container.appendChild(page);
        diameterPages.push(page);
    }
    while (diameterPages.length > diameterPageCount) {
        diameterPages.pop().remove();
    }

    const totalPages = diameterPageCount + 1;
    setText(document, 'preview-page-count', `PDF · ${totalPages} pagin${totalPages === 1 ? 'a' : 'e'} A4`);
    const firstPage = [...container.children].find(page => !page.classList.contains('pdf-preview-page--diametri'));
    if (firstPage) {
        firstPage.setAttribute('aria-label', `Pagina 1 di ${totalPages}`);
        setText(firstPage, 'pdf-preview-page-number', `Pagina 1 di ${totalPages}`);
    }

    diameterPages.forEach((page, index) => {
        const pageNumber = index + 2;
        page.setAttribute('aria-label', `Pagina ${pageNumber} di ${totalPages}`);
        setText(page, 'pdf-preview-page-number', `Pagina ${pageNumber} di ${totalPages}`);
        const body = page.querySelector('[data-field="preview-diametri-body"]');
        if (!body) return;
        const pageRows = rows.slice(index * rowsPerPage, (index + 1) * rowsPerPage);
        body.innerHTML = pageRows.length
            ? pageRows.join('')
            : `<div class="diametri-empty">Imposta il riferimento per vedere la distribuzione dei diametri.</div>`;
    });
}

function selectOnly(cid) {
    for (const c of editor.circles) c.selected = (c.cid === cid);
}

function clearSelection() {
    for (const c of editor.circles) c.selected = false;
}

function toggleSelect(cid) {
    const c = editor.circles.find(c => c.cid === cid);
    if (c) c.selected = !c.selected;
}

function getSelected() {
    return editor.circles.filter(c => c.selected);
}

/* ------------------------------------------------------------
   History (undo/redo)
   ------------------------------------------------------------ */

function pushHistory() {
    editor.history = editor.history.slice(0, editor.historyIdx + 1);
    editor.history.push(editor.circles.map(c => ({ ...c, selected: false })));
    editor.historyIdx++;
    if (editor.history.length > 100) {
        editor.history.shift();
        editor.historyIdx--;
    }
    updateHistoryButtons();
}

function undo() {
    if (editor.historyIdx <= 0) return;
    editor.historyIdx--;
    editor.circles = editor.history[editor.historyIdx].map(c => ({ ...c }));
    renderCircles();
    updateMetricsFromCircles();
    updateHistoryButtons();
    schedulePatch();
}

function redo() {
    if (editor.historyIdx >= editor.history.length - 1) return;
    editor.historyIdx++;
    editor.circles = editor.history[editor.historyIdx].map(c => ({ ...c }));
    renderCircles();
    updateMetricsFromCircles();
    updateHistoryButtons();
    schedulePatch();
}

function updateHistoryButtons() {
    const undoBtn = document.querySelector('[data-action="undo"]');
    const redoBtn = document.querySelector('[data-action="redo"]');
    if (undoBtn) undoBtn.disabled = editor.historyIdx <= 0;
    if (redoBtn) redoBtn.disabled = editor.historyIdx >= editor.history.length - 1;
}

/* ------------------------------------------------------------
   Coordinate conversion
   ------------------------------------------------------------ */

function screenToImage(clientX, clientY) {
    const inner = document.querySelector('[data-el="editor-canvas-inner"]');
    if (!inner) return { x: 0, y: 0 };
    const rect = inner.getBoundingClientRect();
    // rect già riflette zoom + pan. Riportiamo dentro all'immagine sorgente.
    const relX = (clientX - rect.left) / rect.width;
    const relY = (clientY - rect.top) / rect.height;
    return { x: relX * editor.W, y: relY * editor.H };
}

/* ------------------------------------------------------------
   Interazione — mouse
   ------------------------------------------------------------ */

function onCanvasMouseDown(e) {
    if (e.button !== 0) return;
    // Click sul popup del riferimento: lascia stare, il popup ha i suoi
    // handler (input/select nativi). Senza questa guardia, il preventDefault
    // qui sotto bloccherebbe focus dell'input e apertura del dropdown unità.
    if (e.target.closest('[data-el="ref-popup"]')) return;
    const canvas = document.querySelector('[data-el="editor-canvas"]');

    // 0a. Drag di un marker del riferimento già salvato.
    const refMarker = e.target.closest('.ref-marker[data-ref-end]');
    if (editor.refMode && editor.refDraft?.editing && refMarker && editor.reference) {
        editor.refDragging = { end: refMarker.dataset.refEnd, moved: false };
        if (canvas) canvas.dataset.refDragging = '1';
        e.preventDefault();
        return;
    }

    // In modifica riferimento, l'area fuori dai due estremi serve per
    // trascinare la vista; solo i marker spostano i punti della misura.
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

    // 0b. Modalità "Modifica bordo": drag su un handle del bordo.
    //     Sposta solo quel singolo punto; i segmenti adiacenti si aggiornano.
    const contourHandle = e.target.closest('.contour-handle');
    if (editor.contourMode && contourHandle) {
        const idx = parseInt(contourHandle.getAttribute('data-idx'), 10);
        // Snapshot delle posizioni originali: così ogni mousemove calcola
        // uno shift ASSOLUTO (nuovaPos - posIniziale) partendo sempre dal
        // bordo originale. Senza snapshot, i delta incrementali si
        // perdono per rounding sui movimenti piccoli → bordo "a scatti".
        const handle = editor.contour[idx];
        const origHandle = handle ? [handle[0], handle[1]] : null;
        const origArc = captureArcSnapshot(idx);
        editor.contourDragging = { idx, moved: false, origHandle, origArc };
        e.preventDefault();
        return;
    }

    // 0b. Modalità "Aggiungi riferimento": raccogli 2 click, poi popup.
    if (editor.refMode) {
        const img = screenToImage(e.clientX, e.clientY);
        if (img.x < 0 || img.x > editor.W || img.y < 0 || img.y > editor.H) return;
        if (!editor.refDraft) {
            editor.refDraft = { start: { x: img.x, y: img.y }, end: null, cursor: null };
            // Feedback: aggiorna banner dopo primo click.
            setText(document, 'ref-banner-title', 'Primo punto piazzato. Ora seleziona il secondo.');
            setText(document, 'ref-banner-desc', 'Il secondo punto deve essere un punto con distanza nota dal primo.');
        } else if (!editor.refDraft.end) {
            editor.refDraft.end = { x: img.x, y: img.y };
            editor.refDraft.cursor = null;
            showRefPopup();
        }
        renderReference();
        e.preventDefault();
        return;
    }

    // 1. Cerchio: seleziona + decide move o resize-stretch in base al punto.
    //    In addMode i tronchi hanno pointer-events: none → cadiamo al case 2.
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
        // Soglia: entro il 40% del raggio (o almeno 5 px immagine) = move;
        // oltre = resize con ancoraggio al lato opposto.
        const moveThreshold = Math.max(c.r * 0.4, 5);

        if (distFromCenter < moveThreshold) {
            editor.dragging = {
                cid, startImgX: img.x, startImgY: img.y,
                origX: c.x, origY: c.y, moved: false,
            };
            tronco.classList.add('tronco--dragging');
        } else {
            // Ancoraggio: il punto sul bordo OPPOSTO al click, in direzione
            // radiale. Memorizziamo anche lo stato originale del cerchio
            // per ripristinarlo se il click NON si trasforma in drag (così
            // un click accidentale sul bordo non modifica il cerchio).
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

    // 2. Area vuota del canvas.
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

    // Default: pan tentativo. Se mouseup senza spostamento significativo → click
    // vuoto → deselezionerà.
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
        // Sposta solo il punto cliccato; gli altri vertici restano invariati.
        const img = screenToImage(e.clientX, e.clientY);
        const p = editor.contour[editor.contourDragging.idx];
        if (p) {
            const drag = editor.contourDragging;
            // Niente Math.round: durante il drag teniamo coordinate float
            // per evitare che lo shift smussato produca step di 1 px.
            // L'arrotondamento avviene solo nella PATCH (scheduleContourPatch).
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
            // Drag dentro "Modifica riferimento": aggiorna la bozza e ricalcola
            // subito le metriche dalla nuova distanza in pixel.
            const target = editor.refDragging.end === 'start'
                ? editor.refDraft.start
                : editor.refDraft.end;
            target.x = img.x;
            target.y = img.y;
            updateMetricsFromCircles();
            renderCircleDiameters();
        } else {
            // Drag dell'endpoint senza popup: lo spostamento cambia la
            // scala perché `actual_length` resta la stessa ma la distanza
            // in pixel cambia. Ricalcoliamo mpp e le metriche in tempo
            // reale così l'operatore vede subito i diametri aggiornati.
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
        // Soglia schermo: se il movimento dal mousedown è < 3 px non
        // facciamo nulla (è un click, non un drag → niente resize).
        const st = editor.stretching;
        const dxScreen = e.clientX - st.startClientX;
        const dyScreen = e.clientY - st.startClientY;
        if (!st.moved && Math.hypot(dxScreen, dyScreen) < 3) return;

        const img = screenToImage(e.clientX, e.clientY);
        const c = editor.circles.find(c => c.cid === st.cid);
        if (!c) return;
        if (!st.moved) {
            // Prima volta che oltrepassiamo la soglia: mostra il pallino.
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
    const canvas = document.querySelector('[data-el="editor-canvas"]');
    if (canvas) canvas.dataset.panning = '';

    if (editor.addingCircle) {
        const created = !!editor.addingCircle.circle;
        editor.addingCircle = null;
        if (created) {
            pushHistory();
            schedulePatch({ immediate: true });
        }
    }

    if (editor.contourDragging) {
        const moved = editor.contourDragging.moved;
        editor.contourDragging = null;
        if (moved) {
            markContourManual();
            scheduleContourPatch();
        }
    }
    if (editor.refDragging) {
        const moved = editor.refDragging.moved;
        const wasEditing = editor.refDraft?.editing;
        editor.refDragging = null;
        const canvas = document.querySelector('[data-el="editor-canvas"]');
        if (canvas) delete canvas.dataset.refDragging;
        // Patch del backend solo se stavamo spostando il riferimento salvato
        // (non quello in editing: quello verrà salvato al Conferma del popup).
        if (moved && !wasEditing) {
            patchCatasta(editor.id, { reference_measurement: editor.reference })
                .catch(err => console.error('PATCH ref move failed', err));
        }
    }

    if (editor.dragging) {
        const moved = editor.dragging.moved;
        const cid = editor.dragging.cid;
        editor.dragging = null;
        document.querySelectorAll('.tronco--dragging').forEach(el => el.classList.remove('tronco--dragging'));
        if (moved) {
            const c = editor.circles.find(c => c.cid === cid);
            if (c) c.modified = true;
            pushHistory();
            // Patch immediato: il bordo si aggiorna subito dopo il rilascio,
            // senza i 500ms di debounce.
            schedulePatch({ immediate: true });
            updateMetricsFromCircles();
            renderCircles();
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
        }
    }
    if (editor.panStart) {
        // Click vuoto senza spostamento → deseleziona tutto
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
        const inner = document.querySelector('[data-el="editor-canvas-inner"]');
        if (!inner || click.x < 0 || click.x > editor.W || click.y < 0 || click.y > editor.H) return;

        // Inserisce il vertice sul segmento esistente più vicino al click.
        // La soglia è espressa in pixel schermo per restare comoda a ogni zoom.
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

/**
 * Zoom preservando un punto schermo (clientX, clientY). Funziona
 * indipendentemente da dove sia posizionato .editor-canvas-inner
 * dentro al canvas (p.es. centrato dal grid): usiamo il rect reale.
 */
function zoomAt(clientX, clientY, factor) {
    const inner = document.querySelector('[data-el="editor-canvas-inner"]');
    if (!inner) return;
    const innerRect = inner.getBoundingClientRect();
    const dx = clientX - innerRect.left;
    const dy = clientY - innerRect.top;
    // Non permettere di rimpicciolire oltre la scala "Adatta" corrente.
    const minZoom = editor.fitZoom > 0 ? editor.fitZoom : 0.1;
    const newZoom = Math.min(10, Math.max(minZoom, editor.zoom * factor));
    const ratio = newZoom / editor.zoom;
    editor.pan.x += dx - dx * ratio;
    editor.pan.y += dy - dy * ratio;
    editor.zoom = newZoom;
    applyTransform();
}

function onWheel(e) {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    zoomAt(e.clientX, e.clientY, factor);
}

function zoomBy(factor) {
    const canvas = document.querySelector('[data-el="editor-canvas"]');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    // Zoom al centro del canvas visibile
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
}

function zoomFit() {
    const canvas = document.querySelector('[data-el="editor-canvas"]');
    if (!canvas || !editor.W || !editor.H) return;
    const rect = canvas.getBoundingClientRect();
    const fitZ = Math.min(rect.width / editor.W, rect.height / editor.H);
    editor.fitZoom = fitZ;  // memorizzato per decidere se mostrare i volumi
    editor.zoom = fitZ;
    editor.pan.x = (rect.width - editor.W * fitZ) / 2;
    editor.pan.y = (rect.height - editor.H * fitZ) / 2;
    applyTransform();
}

function deleteSelected() {
    const before = editor.circles.length;
    editor.circles = editor.circles.filter(c => !c.selected);
    if (editor.circles.length !== before) {
        renderCircles();
        updateMetricsFromCircles();
        pushHistory();
        schedulePatch();
    }
}

/* ------------------------------------------------------------
   Patch debounced
   ------------------------------------------------------------ */

async function doPatchCircles() {
    const payload = {
        circles: editor.circles.map(c => ({
            x: c.x, y: c.y, r: c.r,
            confidence: c.confidence ?? null,
            confidence_confirmed: !!c.confidenceConfirmed,
            modified: !!c.modified,
        })),
    };
    const indicator = document.querySelector('[data-el="contour-updating"]');
    if (indicator) indicator.hidden = false;
    try {
        const updated = await patchCatasta(editor.id, payload);
        // Il backend ricalcola sempre il bordo quando cambiano i cerchi:
        // aggiorniamo il nostro stato locale di conseguenza.
        if (updated?.contour) {
            editor.contour = updated.contour.map(p => [p[0], p[1]]);
            editor.contourFull = (updated.contour_full || updated.contour).map(p => [p[0], p[1]]);
            editor.contourIndices = (updated.contour_indices || []).slice();
            editor.contourSelectedIdx = -1;
            renderContour();
            updateMetricsFromCircles();
        }
    } catch (err) {
        console.error('PATCH failed', err);
    } finally {
        if (indicator) indicator.hidden = true;
    }
}

function schedulePatch({ immediate = false } = {}) {
    clearTimeout(editor.patchTimer);
    if (immediate) {
        doPatchCircles();
    } else {
        editor.patchTimer = setTimeout(doPatchCircles, 500);
    }
}

/* ------------------------------------------------------------
   Keyboard
   ------------------------------------------------------------ */

function onKeyDown(e) {
    // Ignora quando si scrive in input/textarea
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;

    if (e.key === 'Enter' && editor.confidenceReviewActive && !t?.closest?.('button')) {
        e.preventDefault();
        confirmCurrentConfidenceCircle();
        return;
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

/* ------------------------------------------------------------
   Wire everything
   ------------------------------------------------------------ */

function wireEditorToolbar() {
    // Event delegation a livello document: funziona su qualunque bottone
    // (anche se cambia dal banner al toolbar), e non si duplica se chiamato
    // più volte (attachiamo l'handler SOLO al document).
    if (!document._editorActionsWired) {
        document.addEventListener('click', e => {
            const target = e.target.closest('[data-action]');
            if (!target) return;
            switch (target.dataset.action) {
                case 'toggle-add-mode': toggleAddMode(); break;
                case 'toggle-trunks-edit-mode': toggleTrunksEditMode(); break;
                case 'toggle-ref-mode': toggleRefMode(); break;
                case 'toggle-contour-mode': toggleContourMode(); break;
                case 'toggle-fullscreen': toggleFullscreen(); break;
                case 'undo': undo(); break;
                case 'redo': redo(); break;
                case 'delete-selected': deleteSelected(); break;
                case 'zoom-in': zoomBy(1.2); break;
                case 'zoom-out': zoomBy(1 / 1.2); break;
                case 'zoom-fit': zoomFit(); break;
                case 'confidence-review': advanceConfidenceReview(); break;
                case 'ref-confirm': confirmReference(); break;
                case 'ref-cancel': cancelReference(); break;
            }
        });
        document._editorActionsWired = true;
    }
    document.querySelector('[data-action="toggle-ref-visibility"]')?.addEventListener('change', e => {
        const canvas = document.querySelector('[data-el="editor-canvas"]');
        if (canvas) canvas.dataset.refHidden = e.target.checked ? '' : '1';
    });
    document.querySelector('[data-action="toggle-contour-visibility"]')?.addEventListener('change', e => {
        const canvas = document.querySelector('[data-el="editor-canvas"]');
        if (canvas) canvas.dataset.contourHidden = e.target.checked ? '' : '1';
    });
    document.querySelector('[data-action="toggle-modified-visibility"]')?.addEventListener('change', e => {
        const canvas = document.querySelector('[data-el="editor-canvas"]');
        if (canvas) canvas.dataset.showModified = e.target.checked ? '1' : '';
    });
    // Submit on Enter / Escape in entrambi gli input del popup
    const popupKeyHandler = e => {
        if (e.key === 'Enter') { e.preventDefault(); confirmReference(); }
        if (e.key === 'Escape') { e.preventDefault(); cancelReference(); }
    };
    document.querySelector('[data-el="ref-length-input"]')?.addEventListener('keydown', popupKeyHandler);
    document.querySelector('[data-el="ref-trunk-input"]')?.addEventListener('keydown', popupKeyHandler);
    const refreshDraftReferenceMetrics = () => {
        if (!editor.refMode || !editor.refDraft?.editing) return;
        updateMetricsFromCircles();
        renderCircleDiameters();
    };
    document.querySelector('[data-el="ref-length-input"]')?.addEventListener('input', refreshDraftReferenceMetrics);
    document.querySelector('[data-el="ref-length-unit"]')?.addEventListener('change', refreshDraftReferenceMetrics);

    // Sync live: se l'utente cambia la lunghezza nel form, aggiorna
    // editor.lengthM e ricalcola i volumi visualizzati.
    const lunghezzaInput = document.querySelector('[data-field="form-lunghezza"]');
    lunghezzaInput?.addEventListener('input', e => {
        const v = parseFloat(e.target.value);
        if (v > 0) {
            editor.lengthM = v;
            renderCircleDiameters();
            updateMetricsFromCircles();
        }
    });

    // Stepper +/- della lunghezza tronco. Cambia il valore dell'input e
    // dispatcha `input` così il listener qui sopra fa l'unico path di
    // aggiornamento (editor.lengthM + diametri per tronco + metriche).
    document.querySelector('[data-el="stepper-lunghezza"]')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-stepper-delta]');
        if (!btn || !lunghezzaInput) return;
        const delta = parseFloat(btn.dataset.stepperDelta);
        const current = parseFloat(lunghezzaInput.value) || 0;
        const next = Math.max(0.5, Math.round((current + delta) * 2) / 2); // step 0.5
        lunghezzaInput.value = next;
        lunghezzaInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // "Numero carri": input manuale intero ≥ 0 che corregge il volume totale.
    // Volume_totale = Vol_cerchi + nCarri · volume_unitario_medio.
    // Persistenza nel backend via PATCH debounced (n_carri è una colonna
    // del DB catasta; sopravvive al refresh).
    const carriInput = document.querySelector('[data-field="form-n-carri"]');
    if (carriInput) {
        editor.nCarri = Math.max(0, Math.floor(Number(carriInput.value) || 0));
        let carriPatchTimer = null;
        carriInput.addEventListener('input', e => {
            const v = Math.max(0, Math.floor(Number(e.target.value) || 0));
            editor.nCarri = v;
            updateMetricsFromCircles();
            clearTimeout(carriPatchTimer);
            carriPatchTimer = setTimeout(() => {
                if (!editor.id) return;
                patchCatasta(editor.id, { n_carri: v })
                    .catch(err => console.error('PATCH n_carri failed', err));
            }, 400);
        });
    }

    // Auto-fill Latitudine / Longitudine in base al deposito selezionato.
    // Se l'utente aveva già scritto lat/long a mano NON le sovrascriviamo —
    // l'autofill si attiva solo quando i campi sono vuoti (o uguali al valore
    // precedente della zona precedente, così un cambio di deposito li rinfresca).
    const depositoEl = document.querySelector('[data-field="form-deposito"]');
    if (depositoEl) {
        depositoEl.addEventListener('change', e => {
            const coords = ZONE_COORDINATES[e.target.value];
            const latEl = document.querySelector('[data-field="form-latitudine"]');
            const lngEl = document.querySelector('[data-field="form-longitudine"]');
            if (!coords) return;
            if (latEl && (!latEl.value || latEl.dataset.autofilled === '1')) {
                latEl.value = coords.lat.toFixed(5);
                latEl.dataset.autofilled = '1';
            }
            if (lngEl && (!lngEl.value || lngEl.dataset.autofilled === '1')) {
                lngEl.value = coords.lng.toFixed(5);
                lngEl.dataset.autofilled = '1';
            }
        });
        // Se l'utente modifica a mano uno dei due campi, togliamo il flag
        // autofill così il prossimo cambio di deposito non lo sovrascrive.
        ['form-latitudine', 'form-longitudine'].forEach(name => {
            document.querySelector(`[data-field="${name}"]`)?.addEventListener('input', ev => {
                ev.target.dataset.autofilled = '';
            });
        });
    }
}

/**
 * Coordinate indicative (centroidi approssimati) delle 9 Foreste Demaniali
 * del Trentino, usate per l'autofill di lat/long nel form.
 * Verificare contro dati ufficiali prima di produzione.
 */
const ZONE_COORDINATES = {
    'Foresta demaniale di Cadino':                        { lat: 46.31700, lng: 11.42000 },
    'Foresta demaniale di Paneveggio':                    { lat: 46.30300, lng: 11.75000 },
    'Foresta demaniale di San Martino di Castrozza':      { lat: 46.26110, lng: 11.80170 },
    'Foresta demaniale di Valzanca':                      { lat: 46.20000, lng: 11.66000 },
    'Foresta demaniale di Valsorda':                      { lat: 46.15300, lng: 11.15300 },
    'Foresta demaniale del monte Bondone':                { lat: 46.01680, lng: 11.05060 },
    'Foresta demaniale di Campobrun':                     { lat: 45.73000, lng: 11.05500 },
    'Foresta demaniale della Scanuppia':                  { lat: 45.93000, lng: 11.13300 },
    'Foresta demaniale di Monte San Pietro':              { lat: 45.66700, lng: 10.88300 },
};

function wireCanvasEvents() {
    const canvas = document.querySelector('[data-el="editor-canvas"]');
    if (!canvas) return;
    canvas.addEventListener('mousedown', onCanvasMouseDown);
    window.addEventListener('mousemove', onCanvasMouseMove);
    window.addEventListener('mouseup', onCanvasMouseUp);
    canvas.addEventListener('dblclick', onCanvasDblClick);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    document.addEventListener('keydown', onKeyDown);
}

function updateStepCards(phase, stato, percent = 0) {
    const order = ['stitching', 'predicting', 'fitting_circles'];
    const ranges = {
        stitching: [0, 25],
        predicting: [25, 90],
        fitting_circles: [90, 95],
    };
    const idx = order.indexOf(phase);
    const done = (stato === 'ready_to_review' || stato === 'confirmed');

    for (let i = 0; i < order.length; i++) {
        const card = document.querySelector(`[data-step="${order[i]}"]`);
        if (!card) continue;
        card.classList.remove('step-card--active');
        const marker = card.querySelector('.step-marker');
        const title = card.querySelector('.step-title');
        const meta = card.querySelector('.step-meta');
        const fill = card.querySelector('.step-progress-fill');
        const stepNum = i + 2;  // 2,3,4 (step 1 = upload, già done)

        if (done || i < idx) {
            // completato
            marker.className = 'step-marker step-marker--done';
            marker.innerHTML = '<span class="icon icon--sm">check</span>';
            title.classList.remove('step-title--muted');
            meta.textContent = 'Fatto';
            meta.classList.remove('step-meta--strong');
            fill.classList.add('step-progress-fill--done');
            fill.style.removeProperty('--p');
        } else if (i === idx) {
            // attivo
            card.classList.add('step-card--active');
            marker.className = 'step-marker step-marker--active';
            marker.innerHTML = '<span class="spinner spinner--lg"></span>';
            title.classList.remove('step-title--muted');
            const [start, end] = ranges[phase] || [0, 100];
            const stepPercent = Math.max(0, Math.min(100, ((percent - start) / Math.max(1, end - start)) * 100));
            meta.textContent = `In corso · ${Math.round(stepPercent)}%`;
            meta.classList.add('step-meta--strong');
            fill.classList.remove('step-progress-fill--done');
            fill.style.setProperty('--p', `${stepPercent}%`);
        } else {
            // in attesa
            marker.className = 'step-marker';
            marker.innerHTML = String(stepNum);
            title.classList.add('step-title--muted');
            meta.textContent = 'In attesa';
            meta.classList.remove('step-meta--strong');
            fill.classList.remove('step-progress-fill--done');
            fill.style.setProperty('--p', '0%');
        }
    }
}

function showView(subName) {
    document.querySelectorAll('[data-sub]').forEach(el => {
        el.hidden = el.dataset.sub !== subName;
    });
}

function loadCirclesIntoEditor(catasta) {
    editor.id = catasta.id;
    editor.W = catasta.stitched_width || 1;
    editor.H = catasta.stitched_height || 1;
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
    editor.lengthM = catasta.lunghezza_tronchi || 4;
    // n_carri persistito nel backend (colonna DB). Se la catasta è nuova
    // il backend lo restituisce come 0.
    editor.nCarri = Math.max(0, Math.floor(Number(catasta.n_carri) || 0));
    setValue(document, 'form-n-carri', editor.nCarri);
    editor.contour = (catasta.contour || []).map(p => [p[0], p[1]]);
    editor.contourFull = (catasta.contour_full || catasta.contour || []).map(p => [p[0], p[1]]);
    editor.contourIndices = (catasta.contour_indices || []).slice();
    editor.contourManual = !!catasta.contour_manual;
    editor.contourSelectedIdx = -1;
    editor.history = [];
    editor.historyIdx = -1;
    // Zoom e pan verranno impostati da zoomFit() quando l'img sarà caricata.
    editor.zoom = 1;
    editor.pan = { x: 0, y: 0 };
    pushHistory();
    renderCircles();
    renderReference();
    renderContour();
    updateNoRefState();
    applyTransform();
}

/**
 * Senza riferimento: cerchi+volumi nascosti, banner mostrato, bottone
 * "Modifica riferimento" nascosto (c'è già quello nel banner).
 * Con riferimento: tutto visibile, banner nascosto, nel toolbar compaiono
 * "Modifica riferimento" e la checkbox "Mostra riferimento".
 */
function updateNoRefState() {
    const canvas = document.querySelector('[data-el="editor-canvas"]');
    const banner = document.querySelector('[data-el="ref-banner"]');
    const refToolbarBtn = document.querySelector('[data-el="ref-toolbar-btn"]');
    const contourToolbarBtn = document.querySelector('[data-el="contour-toolbar-btn"]');
    const refVisibilityToggle = document.querySelector('[data-el="ref-visibility-toggle"]');
    const contourVisibilityToggle = document.querySelector('[data-el="contour-visibility-toggle"]');
    const hasRef = !!editor.reference;
    if (canvas) canvas.dataset.noRef = hasRef ? '' : '1';
    if (banner) banner.hidden = hasRef;
    if (refToolbarBtn) refToolbarBtn.hidden = !hasRef;
    if (contourToolbarBtn) contourToolbarBtn.hidden = !hasRef;
    if (refVisibilityToggle) refVisibilityToggle.hidden = !hasRef;
    if (contourVisibilityToggle) contourVisibilityToggle.hidden = !hasRef;
}

function renderEditorMetrics(catasta) {
    setText(document, 'tronchi-count', catasta.tronchi_count ?? '—');
    setText(document, 'volume', catasta.volume_m3_con_carri !== null ? formatNumber(catasta.volume_m3_con_carri) : '—');
    setText(document, 'diametro', catasta.diametro_medio_cm !== null ? formatNumber(catasta.diametro_medio_cm, 0) : '—');
    renderFillEmptyRatio(catasta.pieni_vuoti_ratio);

    // Anteprima scheda
    setText(document, 'preview-codice', catasta.codice);
    setText(document, 'preview-tronchi', catasta.tronchi_count ?? '—');
    const visibleCount = catasta.circles?.length ?? Math.max(
        0, (catasta.tronchi_count || 0) - (catasta.n_carri || 0),
    );
    setText(document, 'preview-quantita-senza-carri', visibleCount || '—');
    setText(document, 'preview-quantita', catasta.tronchi_count ?? '—');
    setText(document, 'preview-volume', catasta.volume_m3_con_carri !== null ? formatNumber(catasta.volume_m3_con_carri) : '—');
    setText(document, 'preview-volume-senza-carri', formatCubicMeters(catasta.volume_m3_senza_carri));
    setText(document, 'preview-volume-dati', formatVolumeMeasures(
        catasta.volume_m3_con_carri, catasta.volume_steri_con_carri,
    ));
    setValue(document, 'form-volume-senza-carri', formatCubicMeters(catasta.volume_m3_senza_carri));
    setValue(document, 'form-volume-con-carri-m3', formatCubicMeters(catasta.volume_m3_con_carri));
    setValue(document, 'form-volume-con-carri-mst', formatSteri(catasta.volume_steri_con_carri));
    setValue(document, 'form-quantita-senza-carri', visibleCount || '—');
    setValue(document, 'form-quantita-tronchi', catasta.tronchi_count ?? '—');
    setText(document, 'preview-diametro', catasta.diametro_medio_cm !== null ? formatNumber(catasta.diametro_medio_cm, 0) : '—');
    const previewThumb = document.querySelector('[data-field="preview-thumb"]');
    const previewImage = previewThumb?.querySelector('[data-el="preview-image"]');
    if (previewThumb && previewImage && previewThumb.dataset.catastaId !== String(catasta.id)) {
        previewThumb.dataset.catastaId = String(catasta.id);
        previewImage.src = stitchedUrl(catasta.id);
    }
    updatePreviewFromForm();
}

function updatePreviewFromForm() {
    const fieldValue = name => document.querySelector(`[data-field="form-${name}"]`)?.value?.trim() || '';
    const setPreview = (name, value, fallback = '—') => setText(document, `preview-${name}`, value || fallback);
    const deposito = fieldValue('deposito');
    const specie = fieldValue('specie');
    const assortimento = fieldValue('assortimento');
    const categoria = document.querySelector('[data-field="form-categoria"]');
    const selectedCategory = categoria?.selectedOptions?.[0];
    const categoriaText = selectedCategory && categoria.value ? selectedCategory.textContent.trim() : '';
    const categoriaAltro = fieldValue('categoria-altro');
    const classification = document.querySelector('[data-field="form-classificazione"] .segmented-option--active')?.dataset.value;
    const length = fieldValue('lunghezza');
    const formula = document.querySelector('[data-field="form-formula"]')?.selectedOptions?.[0]?.textContent?.trim() || '';
    const date = fieldValue('data');
    const lat = fieldValue('latitudine');
    const lng = fieldValue('longitudine');
    const notes = fieldValue('note');
    const operator = fieldValue('operatore');

    setPreview('deposito', deposito);
    setPreview('operatore', operator);
    setPreview('specie', specie);
    setPreview('assortimento', assortimento);
    setPreview('classificazione', classification?.toUpperCase());
    setPreview('categoria-altro', categoriaAltro);
    const lengthNumber = Number(length);
    setPreview('lunghezza', length && Number.isFinite(lengthNumber) ? `${formatNumber(lengthNumber)} m` : '');
    setPreview('formula', formula);
    setPreview('data', date ? date.split('-').reverse().join('/') : '');
    setPreview('coordinate', lat || lng ? `${lat || '—'} · ${lng || '—'}` : '');
    setPreview('note', notes);

    setPreview('categoria', categoriaText ? (categoria?.value === 'altro' && categoriaAltro ? categoriaAltro : categoriaText) : '');
    const noteRow = document.querySelector('[data-field="preview-note-row"]');
    if (noteRow) noteRow.hidden = !notes;
    const otherCategoryRow = document.querySelector('[data-el="preview-category-row"]');
    const otherCategoryValue = document.querySelector('[data-field="preview-categoria-altro-wrap"]');
    if (otherCategoryRow) otherCategoryRow.classList.toggle('scheda-preview-category-row--other', categoria?.value === 'altro');
    if (otherCategoryValue) otherCategoryValue.hidden = categoria?.value !== 'altro';
    renderSheetPreviewImage();
}

function wirePreviewForm() {
    const form = document.querySelector('.form-section');
    if (!form || form.dataset.previewWired === '1') return;
    form.dataset.previewWired = '1';
    form.addEventListener('input', updatePreviewFromForm);
    form.addEventListener('change', updatePreviewFromForm);
    form.addEventListener('click', event => {
        if (event.target.closest('.segmented-option')) requestAnimationFrame(updatePreviewFromForm);
    });
}

function fillHeader(catasta) {
    setText(document, 'codice', catasta.codice);
    setText(document, 'metadata', [
        catasta.zona || 'zona non indicata',
        timeAgo(catasta.created_at),
    ].join(' · '));

    // Form — campi salvati (codice è un no-op se rimosso dal form)
    setValue(document, 'form-codice', catasta.codice);
    setValue(document, 'form-lunghezza', catasta.lunghezza_tronchi);
    const specieEl = document.querySelector('[data-field="form-specie"]');
    if (specieEl) specieEl.value = catasta.specie || '';
    const noteEl = document.querySelector('[data-field="form-note"]');
    if (noteEl) noteEl.value = catasta.note || '';
    // Categoria: ora è una select. Gestisce anche l'input "Altro"
    // (un text input che si mostra solo quando la categoria è "altro").
    const categoriaEl = document.querySelector('[data-field="form-categoria"]');
    if (categoriaEl) categoriaEl.value = catasta.categoria || '';
    const savedSheet = {
        ...(readLocalCatasta(catasta.id)?.form || {}),
        assortimento: catasta.assortimento,
        categoria: catasta.categoria_scheda || catasta.categoria,
        ...(catasta.scheda_dati || {}),
    };
    document.querySelectorAll('[data-field^="form-"]').forEach(field => {
        if (!['INPUT', 'SELECT', 'TEXTAREA'].includes(field.tagName)) return;
        const key = field.dataset.field.slice(5);
        if (Object.hasOwn(savedSheet, key)) field.value = savedSheet[key];
    });
    document.querySelector('[data-field="form-classificazione"]')?.querySelectorAll('.segmented-option').forEach(button => {
        button.classList.toggle('segmented-option--active', button.dataset.value === savedSheet.classificazione);
    });
    toggleCategoriaAltroInput();

    // Placeholder di sezioni non ancora collegate al backend:
    //   - Data: oggi (compilazione scheda = elaborazione in corso)
    //   - Operatore: TBD quando ci sarà il login
    //   - Deposito / Lat / Long / Assortimento / Classificazione: placeholder
    const dataEl = document.querySelector('[data-field="form-data"]');
    if (dataEl && !dataEl.value) dataEl.value = new Date().toISOString().slice(0, 10);
    setValue(document, 'form-operatore', '—');
}

const LOCAL_CATASTE_STORAGE_KEY = 'woodvision.local-cataste.v1';

function readLocalCataste() {
    try {
        return JSON.parse(localStorage.getItem(LOCAL_CATASTE_STORAGE_KEY) || '{}');
    } catch {
        return {};
    }
}

function readLocalCatasta(id) {
    return readLocalCataste()[id] || null;
}

function saveLocalCatasta(id, status = 'draft') {
    const records = readLocalCataste();
    const form = {};
    document.querySelectorAll('[data-field^="form-"]').forEach(element => {
        if (!['INPUT', 'SELECT', 'TEXTAREA'].includes(element.tagName)) return;
        form[element.dataset.field.slice(5)] = element.value;
    });
    form.codice = document.querySelector('[data-field="codice"]')?.textContent?.trim() || '';
    form.classificazione = document.querySelector('[data-field="form-classificazione"] .segmented-option--active')?.dataset.value || '';
    const savedCircles = editor.circles.map(circle => ({
        ...circle,
        selected: false,
        volume_m3: volumeM3For(circle),
    }));
    const contourPoints = editor.contourFull.length >= 3 ? editor.contourFull : editor.contour;
    const contourArea = contourPoints.length >= 3
        ? Math.abs(contourPoints.reduce((sum, point, index) => {
            const next = contourPoints[(index + 1) % contourPoints.length];
            return sum + point[0] * next[1] - next[0] * point[1];
        }, 0)) / 2
        : 0;
    const woodArea = editor.circles.reduce((sum, circle) => sum + Math.PI * circle.r ** 2, 0);
    const diameters = editor.circles.map(diameterCmFor).filter(Number.isFinite);
    const circleVolumes = savedCircles.map(circle => circle.volume_m3);
    const editorData = {
        circles: savedCircles,
        contour: editor.contour.map(point => [...point]),
        contourFull: editor.contourFull.map(point => [...point]),
        contourIndices: [...editor.contourIndices],
        contourManual: editor.contourManual,
        reference: editor.reference ? { ...editor.reference } : null,
        lengthM: editor.lengthM,
        nCarri: Math.max(0, Math.floor(Number(editor.nCarri) || 0)),
    };
    const nCarriSave = editorData.nCarri;
    const visibleVolumeSave = circleVolumes.every(Number.isFinite)
        ? circleVolumes.reduce((sum, value) => sum + value, 0)
        : null;
    const meanVolumeSave = visibleVolumeSave !== null && savedCircles.length > 0
        ? visibleVolumeSave / savedCircles.length : 0;
    const totalVolumeSave = visibleVolumeSave === null ? null : visibleVolumeSave + nCarriSave * meanVolumeSave;
    const visibleSteriSave = contourArea > 0 && editor.mpp > 0
        ? contourArea * editor.mpp ** 2 * (editor.lengthM || 4)
        : null;
    const metrics = {
        tronchi_count_senza_carri: savedCircles.length,
        tronchi_count: savedCircles.length + nCarriSave,
        n_carri: nCarriSave,
        volume_m3_senza_carri: visibleVolumeSave,
        volume_m3_con_carri: totalVolumeSave,
        volume_steri_senza_carri: visibleSteriSave,
        volume_steri_con_carri: visibleSteriSave !== null && visibleVolumeSave > 0
            ? visibleSteriSave * totalVolumeSave / visibleVolumeSave
            : visibleSteriSave,
        diametro_medio_cm: diameters.length ? diameters.reduce((sum, value) => sum + value, 0) / diameters.length : null,
        pieni_vuoti_ratio: contourArea > 0 ? woodArea / contourArea : null,
        circle_volumes_m3: circleVolumes,
    };
    const record = { id, status, savedAt: new Date().toISOString(), form, editor: editorData, metrics };
    records[id] = record;
    localStorage.setItem(LOCAL_CATASTE_STORAGE_KEY, JSON.stringify(records));
    return record;
}

function removeLocalCatasta(id) {
    const records = readLocalCataste();
    delete records[id];
    localStorage.setItem(LOCAL_CATASTE_STORAGE_KEY, JSON.stringify(records));
}

function restoreLocalCatasta(id, { preserveBackendSheet = false } = {}) {
    const record = readLocalCatasta(id);
    if (!record) return;

    if (!preserveBackendSheet) {
        for (const [name, value] of Object.entries(record.form || {})) {
            const field = document.querySelector(`[data-field="form-${name}"]`);
            if (field && ['INPUT', 'SELECT', 'TEXTAREA'].includes(field.tagName)) field.value = value ?? '';
        }
        const classification = record.form?.classificazione;
        document.querySelectorAll('[data-field="form-classificazione"] .segmented-option').forEach(button => {
            button.classList.toggle('segmented-option--active', button.dataset.value === classification);
        });
        toggleCategoriaAltroInput();
    }

    const saved = record.editor;
    if (saved && !preserveBackendSheet) {
        if (Array.isArray(saved.circles)) editor.circles = saved.circles.map(circle => ({ ...circle, selected: false }));
        if (Array.isArray(saved.contour)) editor.contour = saved.contour.map(point => [...point]);
        if (Array.isArray(saved.contourFull)) editor.contourFull = saved.contourFull.map(point => [...point]);
        if (Array.isArray(saved.contourIndices)) editor.contourIndices = [...saved.contourIndices];
        if (typeof saved.contourManual === 'boolean') editor.contourManual = saved.contourManual;
        if (Object.hasOwn(saved, 'reference')) editor.reference = saved.reference ? { ...saved.reference } : null;
        if (Number.isFinite(Number(saved.lengthM))) editor.lengthM = Number(saved.lengthM);
        if (Number.isFinite(Number(saved.nCarri))) {
            editor.nCarri = Math.max(0, Math.floor(Number(saved.nCarri)));
            setValue(document, 'form-n-carri', editor.nCarri);
        }
        editor.nextCid = Math.max(0, ...editor.circles.map(circle => Number(circle.cid) || 0)) + 1;
        editor.mpp = computeMpp(editor.reference);
        editor.history = [];
        editor.historyIdx = -1;
        pushHistory();
        renderCircles();
        renderReference();
        renderContour();
        updateNoRefState();
    }
}

function readForm() {
    const lengthValue = Number.parseFloat(document.querySelector('[data-field="form-lunghezza"]')?.value);
    const categoryValue = document.querySelector('[data-field="form-categoria"]')?.value || '';
    const backendCategories = new Set(['normale', 'azzurramento', 'bostrico']);
    return {
        codice: document.querySelector('[data-field="form-codice"]')?.value || undefined,
        zona: document.querySelector('[data-field="form-deposito"]')?.value || null,
        lunghezza_tronchi: Number.isFinite(lengthValue) && lengthValue > 0 ? lengthValue : (Number(editor.lengthM) || 4),
        n_carri: Math.max(0, Math.floor(Number(document.querySelector('[data-field="form-n-carri"]')?.value) || 0)),
        specie: document.querySelector('[data-field="form-specie"]')?.value || null,
        assortimento: document.querySelector('[data-field="form-assortimento"]')?.value || null,
        categoria_scheda: categoryValue || null,
        note: document.querySelector('[data-field="form-note"]')?.value || null,
        // Il form usa anche categorie più dettagliate dell'enum. In quel caso
        // la categoria completa resta nel JSON scheda_dati del database.
        categoria: !categoryValue ? null : backendCategories.has(categoryValue) ? categoryValue : undefined,
    };
}

function editorPatchPayload() {
    const roundPoints = points => points.map(([x, y]) => [Math.round(x), Math.round(y)]);
    return {
        ...readForm(),
        scheda_dati: readSheetData(document),
        circles: editor.circles.map(circle => ({
            x: circle.x, y: circle.y, r: circle.r,
            confidence: circle.confidence ?? null,
            confidence_confirmed: !!circle.confidenceConfirmed,
            modified: !!circle.modified,
        })),
        reference_measurement: editor.reference,
        contour: roundPoints(editor.contour),
        contour_full: roundPoints(editor.contourFull),
        contour_indices: [...editor.contourIndices],
    };
}

function readSheetData(root = document, base = {}) {
    const data = { ...base };
    root.querySelectorAll('[data-field^="form-"]').forEach(field => {
        if (!['INPUT', 'SELECT', 'TEXTAREA'].includes(field.tagName)) return;
        data[field.dataset.field.slice(5)] = field.value;
    });
    const classification = root.querySelector('[data-field="form-classificazione"]');
    if (classification) data.classificazione = classification.querySelector('.segmented-option--active')?.dataset.value || '';
    const diameterBody = root.querySelector('[data-field="form-diametri-body"]');
    if (diameterBody) {
        data.diametri = [...diameterBody.querySelectorAll('.diametri-table-row')].map(row =>
            [...row.querySelectorAll('span')].map(cell => cell.textContent.trim()));
    }
    return data;
}

function wireCategoriaSegmented() {
    // Hook per la select Categoria: al cambio mostra/nasconde il text
    // input "Altro" (specifica categoria libera).
    const sel = document.querySelector('[data-field="form-categoria"]');
    if (sel) sel.addEventListener('change', toggleCategoriaAltroInput);
    wireFormSegmentedGroups();
}

/**
 * Attiva la selezione a singolo bottone per ogni .segmented del form
 * (es. Classificazione = B/C/D). Al click togli lo stato attivo dagli
 * altri e mettilo sul bottone cliccato.
 */
function wireFormSegmentedGroups() {
    document.querySelectorAll('.form-section .segmented').forEach(group => {
        if (group.dataset.wired === '1') return;
        group.dataset.wired = '1';
        group.addEventListener('click', ev => {
            const btn = ev.target.closest('.segmented-option');
            if (!btn || !group.contains(btn)) return;
            group.querySelectorAll('.segmented-option').forEach(b => {
                b.classList.remove('segmented-option--active');
            });
            btn.classList.add('segmented-option--active');
        });
    });
}

function toggleCategoriaAltroInput() {
    const sel = document.querySelector('[data-field="form-categoria"]');
    const wrapper = document.querySelector('[data-field="form-categoria-altro-wrapper"]');
    const input = document.querySelector('[data-field="form-categoria-altro"]');
    const row = document.querySelector('[data-el="categoria-row"]');
    if (!sel || !wrapper || !input) return;
    const show = sel.value === 'altro';
    // hidden sul wrapper → esce dal flow grid.
    wrapper.hidden = !show;
    if (!show) input.value = '';
    // La classe sulla riga passa la grid da 2 a 3 colonne così
    // Classificazione resta sulla stessa riga (a destra) invece di
    // slittare sotto Categoria.
    if (row) row.classList.toggle('form-row-categoria--altro', show);
}

function setupEditor(catasta) {
    // Immagine stitched: caricata a risoluzione nativa (W×H originali),
    // il fit nel canvas è fatto da zoomFit() usando CSS transform.
    const img = document.querySelector('[data-el="stitched-image"]');
    if (img) {
        img.addEventListener('load', zoomFit, { once: true });
        img.src = stitchedUrl(catasta.id);
    }

    loadCirclesIntoEditor(catasta);
    fillHeader(catasta);
    restoreLocalCatasta(catasta.id, { preserveBackendSheet: !!catasta.scheda_dati });
    if (editor.circles.some(c => c.confidence == null)) {
        const requestedCids = editor.circles.map(c => c.cid);
        refreshCatastaConfidence(catasta.id).then(updated => {
            if (!updated?.circles) return;
            const scoreByCid = new Map(requestedCids.map((cid, i) => [cid, updated.circles[i]?.confidence]));
            editor.circles = editor.circles.map(circle => ({
                ...circle,
                confidence: scoreByCid.get(circle.cid) ?? circle.confidence,
            }));
            renderCircles();
        }).catch(err => console.warn('Confidenza dei cerchi non aggiornata:', err));
    }
    renderEditorMetrics(catasta);
    updateMetricsFromCircles();
    wireCategoriaSegmented();
    wirePreviewForm();
    updatePreviewFromForm();
    wireEditorToolbar();
    wireCanvasEvents();
    setAddMode(false);
}

function updateProgress(evt) {
    setText(document, 'progress-percent', `${evt.percent}%`);
    setText(document, 'progress-title', evt.message || 'In corso...');
    const phaseLabels = {
        stitching: 'Unione fotogrammi',
        predicting: 'Riconoscimento tronchi',
        fitting_circles: 'Preparazione immagine',
        done: 'Completata',
    };
    setText(document, 'progress-note', phaseLabels[evt.phase] || '');
    const bar = document.querySelector('[data-field="progress-bar"]');
    if (bar) bar.style.setProperty('--p', evt.percent + '%');
    updateProgressPreview(evt);
    updateStepCards(evt.phase, evt.stato, evt.percent);
}

function updateProgressPreview(evt) {
    const image = document.querySelector('[data-el="progress-preview-image"]');
    const scanner = document.querySelector('[data-el="progress-preview-scanner"]');
    if (!image || !scanner || !_progressPreviewId || !evt.has_stitched) return;

    if (image.dataset.catastaId !== _progressPreviewId) {
        image.dataset.catastaId = _progressPreviewId;
        image.hidden = true;
        scanner.hidden = true;
        image.onload = () => {
            image.hidden = false;
            scanner.hidden = false;
        };
        image.onerror = () => {
            image.hidden = true;
            scanner.hidden = true;
            delete image.dataset.catastaId;
        };
        image.src = `${stitchedUrl(_progressPreviewId)}?v=${Date.now()}`;
    }
}

function setDiscardButtonsDisabled(disabled) {
    document.querySelectorAll('[data-action="discard-reprocess"]').forEach(button => {
        button.disabled = disabled;
    });
}

async function initElaborazione() {
    const params = new URLSearchParams(window.location.search);
    const id = params.get('id');
    if (!id) {
        document.body.innerHTML = '<p style="padding:48px">Nessun id catasta. <a href="./home.html">Torna alla home</a>.</p>';
        return;
    }

    try {
        const catasta = await getCatasta(id);
        fillHeader(catasta);

        if (catasta.stato === 'uploaded') {
            showView('proc');
            setDiscardButtonsDisabled(true);
            await startProcessing(id);
            streamProgress(id);
        } else if (catasta.stato === 'processing') {
            showView('proc');
            setDiscardButtonsDisabled(true);
            streamProgress(id);
        } else if (catasta.stato === 'ready_to_review' || catasta.stato === 'confirmed') {
            showView('editor');
            setDiscardButtonsDisabled(false);
            setupEditor(catasta);
        } else if (catasta.stato === 'failed') {
            showView('proc');
            setDiscardButtonsDisabled(false);
            setText(document, 'progress-title', `Elaborazione fallita: ${catasta.error_message || 'errore sconosciuto'}`);
            setText(document, 'progress-percent', '—');
        }
    } catch (err) {
        setDiscardButtonsDisabled(false);
        showError(`Errore caricamento catasta: ${err.message}`);
    }

    wireEditorActions(id);
}

function streamProgress(id) {
    if (_eventSource) _eventSource.close();
    if (_progressPollTimer) clearInterval(_progressPollTimer);
    _progressFinalized = false;
    _progressPreviewId = id;
    const previewImage = document.querySelector('[data-el="progress-preview-image"]');
    const previewScanner = document.querySelector('[data-el="progress-preview-scanner"]');
    if (previewImage) {
        previewImage.hidden = true;
        previewImage.removeAttribute('src');
        delete previewImage.dataset.catastaId;
    }
    if (previewScanner) previewScanner.hidden = true;

    // Recupera immagine e cerchi anche se lo stream SSE si riconnette o il
    // backend attivo non invia ancora i dettagli estesi nell'evento.
    const refreshFromApi = async () => {
        if (_progressFinalized) return;
        try {
            const catasta = await getCatasta(id);
            const state = {
                stato: catasta.stato,
                phase: catasta.progress_phase,
                percent: catasta.progress_percent || 0,
                message: catasta.progress_message,
                error: catasta.error_message,
                has_stitched: catasta.has_stitched,
                stitched_width: catasta.stitched_width,
                stitched_height: catasta.stitched_height,
                circles: catasta.circles || [],
            };
            updateProgress(state);
            if (state.stato === 'ready_to_review' || state.stato === 'confirmed' || state.stato === 'failed') {
                await finishProgress(id, state);
            }
        } catch (err) {
            console.warn('Aggiornamento anteprima non riuscito:', err);
        }
    };
    refreshFromApi();
    _progressPollTimer = setInterval(refreshFromApi, 1500);

    _eventSource = openEventStream(id);
    _eventSource.onmessage = async e => {
        const data = JSON.parse(e.data);
        updateProgress(data);
        if (data.stato === 'ready_to_review' || data.stato === 'confirmed') {
            await finishProgress(id, data);
        } else if (data.stato === 'failed') {
            await finishProgress(id, data);
        }
    };
    _eventSource.onerror = () => {
        console.warn('SSE closed');
        _eventSource.close();
    };
}

async function finishProgress(id, state) {
    if (_progressFinalized) return;
    _progressFinalized = true;
    if (_progressPollTimer) clearInterval(_progressPollTimer);
    _progressPollTimer = null;
    if (_eventSource) _eventSource.close();
    if (state.stato === 'ready_to_review' || state.stato === 'confirmed') {
        const catasta = await getCatasta(id);
        showView('editor');
        setDiscardButtonsDisabled(false);
        setupEditor(catasta);
    } else {
        setDiscardButtonsDisabled(false);
        setText(document, 'progress-title', `Elaborazione fallita: ${state.error || 'errore sconosciuto'}`);
    }
}

async function discardAndReprocess(id) {
    const shouldRedo = window.confirm('Scartare le modifiche della scheda e ripetere stitching e riconoscimento del video?');
    if (!shouldRedo) return;

    setDiscardButtonsDisabled(true);
    clearTimeout(editor.patchTimer);
    clearTimeout(editor.contourPatchTimer);
    removeLocalCatasta(id);
    showView('proc');
    setText(document, 'progress-title', 'Preparazione di una nuova elaborazione…');
    setText(document, 'progress-percent', '0%');

    try {
        await patchCatasta(id, {
            specie: null,
            categoria: null,
            note: null,
            lunghezza_tronchi: 4,
            circles: [],
            reference_measurement: null,
            contour: [],
            contour_full: [],
            contour_indices: [],
        });
        await startProcessing(id);
        streamProgress(id);
    } catch (err) {
        setDiscardButtonsDisabled(false);
        showError(`Non riesco a riavviare l'elaborazione: ${err.message}`);
    }
}

function wireEditorActions(id) {
    document.addEventListener('click', async e => {
        if (e.target.closest('[data-action="discard-reprocess"]')) {
            await discardAndReprocess(id);
            return;
        }
        if (e.target.closest('[data-action="save-draft"]')) {
            try {
                clearTimeout(editor.patchTimer);
                clearTimeout(editor.contourPatchTimer);
                await patchCatasta(id, editorPatchPayload());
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
                clearTimeout(editor.patchTimer);
                clearTimeout(editor.contourPatchTimer);
                await patchCatasta(id, editorPatchPayload());
                await confirmCatasta(id, {
                    measurement: editor.reference,
                    lunghezza_tronchi: readForm().lunghezza_tronchi,
                });
                window.location.href = './archivio.html';
            } catch (err) {
                showError(err.message);
            }
        }
    });
}

/* ============================================================
   ARCHIVIO — lista confermate
   ============================================================ */

function renderArchiveAnnotatedImage(catasta, container) {
    const width = Number(catasta.stitched_width);
    const height = Number(catasta.stitched_height);
    if (!catasta.has_stitched || !width || !height) {
        if (catasta.has_thumbnail) container.style.backgroundImage = `url("${thumbnailUrl(catasta.id)}")`;
        return;
    }

    container.classList.add('catasta-thumbnail--annotated');
    container.style.setProperty('--archive-image-ratio', `${width} / ${height}`);
    const image = document.createElement('img');
    image.src = stitchedUrl(catasta.id);
    image.alt = `Catasta ${catasta.codice} con bordo, tronchi e riferimento`;
    image.className = 'archive-annotated-image';
    container.appendChild(image);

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

    const ref = catasta.reference_measurement;
    let referenceLayer = null;
    if (ref) {
        referenceLayer = document.createElement('div');
        referenceLayer.className = 'archive-annotated-reference';
        const A = { x: ref.start_x, y: ref.start_y };
        const B = { x: ref.end_x, y: ref.end_y };
        const line = document.createElement('span');
        line.className = 'archive-reference-line';
        line.style.setProperty('--x', `${A.x / width * 100}%`);
        line.style.setProperty('--y', `${A.y / height * 100}%`);
        line.style.setProperty('--length', `${Math.hypot(B.x - A.x, B.y - A.y) / width * 100}%`);
        line.style.setProperty('--angle', `${Math.atan2(B.y - A.y, B.x - A.x)}rad`);
        referenceLayer.appendChild(line);
        for (const point of [A, B]) {
            const marker = document.createElement('span');
            marker.className = 'archive-reference-marker';
            marker.style.setProperty('--x', `${point.x / width * 100}%`);
            marker.style.setProperty('--y', `${point.y / height * 100}%`);
            referenceLayer.appendChild(marker);
        }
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
        const color = circle.confidence_confirmed || confidence >= 0.85 ? '#22a06b'
            : confidence >= 0.65 ? '#e69524'
            : confidence != null && Number.isFinite(confidence) ? '#d64545' : '#87919b';
        marker.className = 'archive-annotated-circle';
        marker.style.setProperty('--x', `${(x - radius) / width * 100}%`);
        marker.style.setProperty('--y', `${(y - radius) / height * 100}%`);
        marker.style.setProperty('--diameter', `${radius * 2 / width * 100}%`);
        marker.style.setProperty('--circle-color', color);

        circles.appendChild(marker);
    });
    container.appendChild(circles);
    if (referenceLayer) container.appendChild(referenceLayer);
}

function renderArchivioRow(catasta) {
    const localForm = catasta._localForm || readLocalCatasta(catasta.id)?.form || {};
    const zona = localForm.deposito || catasta.zona || '';
    const specie = localForm.specie || catasta.specie || '';
    const categoria = localForm.categoria || catasta.categoria || '';
    const categoryLabels = {
        'schianti-vento': 'Legname da schianti da vento',
        'schianti-neve': 'Legname da schianti da neve',
        'ripresa-ordinaria': 'Da ripresa ordinaria',
        bostrico: 'Bostrico',
        altro: localForm['categoria-altro'] || localForm.categoria_altro || 'Altro',
        normale: 'Normale',
        azzurramento: 'Azzurramento',
    };
    const row = document.createElement('div');
    row.className = 'archivio-table-row';
    row.dataset.catastaId = catasta.id;
    row.role = 'button';
    row.tabIndex = 0;
    const localMetrics = readLocalCatasta(catasta.id)?.metrics || {};
    const rowCount = catasta._tronchiCount ?? catasta.tronchi_count ?? localMetrics.tronchi_count;
    // volume_m3 e' il nome pre-rename, lasciato come fallback per i draft vecchi.
    const rowVolume = catasta._volume
        ?? catasta.volume_m3_con_carri ?? catasta.volume_m3
        ?? localMetrics.volume_m3_con_carri ?? localMetrics.volume_m3;
    const rowDiameter = catasta.diametro_medio_cm ?? localMetrics.diametro_medio_cm;
    const rowRatio = catasta.pieni_vuoti_ratio ?? localMetrics.pieni_vuoti_ratio;
    const volume = rowVolume != null && Number.isFinite(Number(rowVolume)) ? formatNumber(Number(rowVolume)) : '—';
    const diam = rowDiameter != null && Number.isFinite(Number(rowDiameter)) ? formatNumber(Number(rowDiameter), 0) : '—';
    const pieniRatio = rowRatio != null && Number.isFinite(Number(rowRatio))
        ? Number(rowRatio) : null;
    row.innerHTML = `
        <div class="catasta-thumbnail"></div>
        <div>
            <div class="catasta-row-code">${catasta.codice}</div>
            <div class="catasta-row-sub">${zona || '—'}</div>
        </div>
        <span class="table-row-muted">${new Date(catasta.confirmed_at || catasta.created_at).toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric' })}</span>
        <span>${categoria ? `<span class="badge badge--${badgeClassFor(categoria)}">${categoryLabels[categoria] || capitalize(categoria)}</span>` : '—'}</span>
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

function badgeClassFor(cat) {
    return { bostrico: 'danger', azzurramento: 'azzurra', normale: 'neutral' }[cat] || 'neutral';
}

function capitalize(s) {
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

let archivioCataste = [];
let archivioFiltersWired = false;

function archiveRecordData(catasta) {
    const localRecord = readLocalCatasta(catasta.id);
    const localForm = {
        ...(localRecord?.form || {}),
        assortimento: catasta.assortimento,
        categoria: catasta.categoria_scheda || catasta.categoria,
        ...(catasta.scheda_dati || {}),
    };
    const localMetrics = localRecord?.metrics || {};
    // La scheda locale contiene anche i carri, che il backend non conosce:
    // quando il campo è presente, le sue metriche includono già la correzione.
    const hasLocalCarriMetrics = !catasta.scheda_dati && Object.hasOwn(localMetrics, 'n_carri');
    const count = hasLocalCarriMetrics
        ? (localMetrics.tronchi_count ?? catasta.tronchi_count)
        : (catasta.tronchi_count ?? localMetrics.tronchi_count);
    const apiVolume = catasta.volume_m3_con_carri ?? catasta.volume_m3;
    const localVolume = localMetrics.volume_m3_con_carri ?? localMetrics.volume_m3;
    const volumeValue = hasLocalCarriMetrics
        ? (localVolume ?? apiVolume)
        : (apiVolume ?? localVolume);
    const volume = volumeValue == null ? null : Number(volumeValue);
    return {
        ...catasta,
        _tronchiCount: count,
        _localForm: localForm,
        _zona: localForm.deposito || catasta.zona || '',
        _specie: localForm.specie || catasta.specie || '',
        _categoria: localForm.categoria || catasta.categoria_scheda || catasta.categoria || '',
        _assortimento: localForm.assortimento || catasta.assortimento || '',
        _classificazione: localForm.classificazione || '',
        _data: catasta.confirmed_at || catasta.created_at || localForm.data || '',
        _volume: Number.isFinite(volume) ? volume : null,
    };
}

function archiveDateOnly(record) {
    const date = new Date(record._data);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}

function applyArchiveFilters() {
    const table = document.querySelector('[data-list="archived"]');
    if (!table) return;

    const zone = document.querySelector('.zone-filter--active[data-archive-zone]')?.dataset.archiveZone || '';
    const category = document.querySelector('[data-archive-category]')?.value || '';
    const species = document.querySelector('[data-archive-species]')?.value || '';
    const assortment = document.querySelector('[data-archive-assortimento]')?.value || '';
    const classification = document.querySelector('[data-archive-classificazione]')?.value || '';
    const search = document.querySelector('[data-archive-search]')?.value.trim().toLocaleLowerCase('it') || '';
    const from = document.querySelector('[data-archive-from]')?.value || '';
    const to = document.querySelector('[data-archive-to]')?.value || '';
    const sort = document.querySelector('[data-archive-sort]')?.value || 'recenti';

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
        filtered.forEach(record => table.appendChild(renderArchivioRow(record)));
    } else {
        const empty = document.createElement('div');
        empty.className = 'archive-empty';
        empty.textContent = archivioCataste.length
            ? 'Nessuna catasta corrisponde ai filtri selezionati.'
            : 'Nessuna catasta confermata in archivio.';
        table.appendChild(empty);
    }

    const totalVolume = filtered.reduce((sum, record) => sum + (record._volume ?? 0), 0);
    setText(document, 'archive-results-count', `${filtered.length} ${filtered.length === 1 ? 'catasta' : 'cataste'}, ${formatNumber(totalVolume, 1)} m³`);
    setText(document, 'archive-results-sub', `su ${archivioCataste.length} in archivio`);
    const exportNote = document.querySelector('.export-note');
    if (exportNote) exportNote.textContent = `Esporta ${filtered.length} ${filtered.length === 1 ? 'catasta' : 'cataste'}`;
}

function updateZoneStats(records) {
    document.querySelectorAll('[data-zone-stats]').forEach(element => {
        const zone = element.dataset.zoneStats;
        const rows = records.filter(record => !zone || record._zona === zone);
        element.textContent = `${rows.length} ${rows.length === 1 ? 'catasta' : 'cataste'}`;
    });
}

function updateArchiveZoneStats() {
    updateZoneStats(archivioCataste);
}

function wireArchiveFilters() {
    if (archivioFiltersWired) return;
    archivioFiltersWired = true;

    document.querySelectorAll('[data-archive-zone]').forEach(button => {
        button.addEventListener('click', () => {
            document.querySelectorAll('[data-archive-zone]').forEach(item => item.classList.remove('zone-filter--active'));
            button.classList.add('zone-filter--active');
            applyArchiveFilters();
        });
    });
    const requestedZone = new URLSearchParams(window.location.search).get('zona');
    if (requestedZone) {
        const requestedButton = [...document.querySelectorAll('[data-archive-zone]')]
            .find(button => button.dataset.archiveZone === requestedZone);
        if (requestedButton) {
            document.querySelectorAll('[data-archive-zone]').forEach(item => item.classList.remove('zone-filter--active'));
            requestedButton.classList.add('zone-filter--active');
        }
    }
    ['[data-archive-category]', '[data-archive-species]', '[data-archive-assortimento]', '[data-archive-classificazione]', '[data-archive-sort]'].forEach(selector => {
        document.querySelector(selector)?.addEventListener('change', applyArchiveFilters);
    });
    const params = new URLSearchParams(window.location.search);
    const requestedCategory = params.get('categoria') || '';
    const requestedSpecies = params.get('specie') || '';
    const requestedAssortment = params.get('assortimento') || '';
    const requestedClassification = params.get('classificazione') || '';
    const requestedFrom = params.get('dal') || '';
    const requestedTo = params.get('al') || '';
    const categoryFilter = document.querySelector('[data-archive-category]');
    if (requestedCategory && categoryFilter) categoryFilter.value = requestedCategory;
    const setDynamicSelect = (selector, value, placeholder) => {
        const select = document.querySelector(selector);
        if (!select || !value) return;
        if (![...select.options].some(option => option.value === value)) {
            const option = new Option(value, value);
            select.add(option);
        }
        select.value = value;
    };
    setDynamicSelect('[data-archive-species]', requestedSpecies, 'Tutte le specie');
    setDynamicSelect('[data-archive-assortimento]', requestedAssortment, 'Tutti gli assortimenti');
    const classificationFilter = document.querySelector('[data-archive-classificazione]');
    if (classificationFilter && requestedClassification) classificationFilter.value = requestedClassification;
    const fromInput = document.querySelector('[data-archive-from]');
    const toInput = document.querySelector('[data-archive-to]');
    if (fromInput && requestedFrom) fromInput.value = requestedFrom;
    if (toInput && requestedTo) toInput.value = requestedTo;
    [fromInput, toInput].forEach(input => input?.classList.toggle('date-input--filled', !!input.value));
    document.querySelectorAll('[data-archive-from], [data-archive-to]').forEach(input => {
        const syncDateColor = () => input.classList.toggle('date-input--filled', !!input.value);
        syncDateColor();
        input.addEventListener('change', () => {
            syncDateColor();
            applyArchiveFilters();
        });
    });
    document.querySelector('[data-archive-search]')?.addEventListener('input', applyArchiveFilters);
    document.querySelector('[data-archive-clear]')?.addEventListener('click', () => {
        document.querySelector('[data-archive-search]').value = '';
        document.querySelector('[data-archive-category]').value = '';
        document.querySelector('[data-archive-species]').value = '';
        const assortmentFilter = document.querySelector('[data-archive-assortimento]');
        if (assortmentFilter) assortmentFilter.value = '';
        const classificationFilter = document.querySelector('[data-archive-classificazione]');
        if (classificationFilter) classificationFilter.value = '';
        document.querySelector('[data-archive-sort]').value = 'recenti';
        document.querySelectorAll('[data-archive-from], [data-archive-to]').forEach(input => {
            input.value = '';
            input.classList.remove('date-input--filled');
        });
        document.querySelector('[data-archive-zone=""]').click();
        applyArchiveFilters();
    });
}

async function loadArchivio() {
    const table = document.querySelector('[data-list="archived"]');
    if (!table) return;

    wireArchiveFilters();
    wireArchiveModal();
    table.querySelectorAll('.archivio-table-row').forEach(row => row.remove());
    try {
        const cataste = await listCataste({ stato: ['confirmed'] });
        archivioCataste = cataste.map(archiveRecordData);
        const appendFilterOptions = (selector, values, labels = {}) => {
            const select = document.querySelector(selector);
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
            const select = document.querySelector(selector);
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
                const select = document.querySelector(selector);
                const value = params.get(key);
                if (select && value) select.value = value;
            });
        updateArchiveZoneStats();
        applyArchiveFilters();
        const requestedId = new URLSearchParams(window.location.search).get('id');
        const requestedRecord = requestedId && archivioCataste.find(record => record.id === requestedId);
        if (requestedRecord) openArchiveModal(requestedRecord);
    } catch (err) {
        console.error('loadArchivio:', err);
        const empty = document.createElement('div');
        empty.className = 'archive-empty';
        empty.textContent = `Archivio non raggiungibile: ${err.message}`;
        table.appendChild(empty);
    }
}

let archiveModalTemplatePromise = null;
let activeArchiveRecord = null;

async function getArchiveModalTemplate() {
    if (!archiveModalTemplatePromise) {
        archiveModalTemplatePromise = fetch('./elaborazione.html')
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

function setArchiveEditorState(catasta, localRecord) {
    const saved = catasta.scheda_dati ? {} : (localRecord?.editor || {});
    editor.id = catasta.id;
    editor.W = Number(catasta.stitched_width) || 1;
    editor.H = Number(catasta.stitched_height) || 1;
    editor.circles = (saved.circles || catasta.circles || []).map((circle, index) => ({
        cid: circle.cid ?? index + 1,
        x: Number(circle.x),
        y: Number(circle.y),
        r: Number(circle.r),
        confidence: circle.confidence ?? null,
        confidenceConfirmed: !!(circle.confidenceConfirmed ?? circle.confidence_confirmed),
        modified: !!circle.modified,
        selected: false,
    }));
    editor.reference = saved.reference || catasta.reference_measurement || null;
    editor.mpp = computeMpp(editor.reference);
    editor.lengthM = Number(catasta.scheda_dati?.lunghezza || localRecord?.form?.lunghezza || saved.lengthM || catasta.lunghezza_tronchi) || 4;
    editor.nCarri = Math.max(0, Math.floor(Number(
        catasta.scheda_dati?.['n-carri'] ?? saved.nCarri ?? localRecord?.form?.n_carri ?? catasta.n_carri,
    ) || 0));
    setValue(document, 'form-n-carri', editor.nCarri);
    editor.contour = (saved.contour || catasta.contour || []).map(point => [Number(point[0]), Number(point[1])]);
    editor.contourFull = (saved.contourFull || catasta.contour_full || catasta.contour || []).map(point => [Number(point[0]), Number(point[1])]);
    editor.contourIndices = [...(saved.contourIndices || catasta.contour_indices || [])];
    editor.contourManual = !!(saved.contourManual || catasta.contour_manual);
}

function fillArchiveModal(catasta, formCard, previewCard) {
    const localRecord = readLocalCatasta(catasta.id);
    const savedForm = {
        ...(localRecord?.form || {}),
        assortimento: catasta.assortimento,
        categoria: catasta.categoria_scheda || catasta.categoria,
        ...(catasta.scheda_dati || {}),
    };
    setArchiveEditorState(catasta, localRecord);

    const body = document.querySelector('[data-el="archive-modal-body"]');
    formCard.classList.add('archive-modal-form');
    previewCard.classList.add('archive-modal-preview');
    body.replaceChildren(formCard, previewCard);
    setValue(body, 'form-n-carri', editor.nCarri);

    const fallback = {
        deposito: catasta.zona || '',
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

    const classification = body.querySelector('[data-field="form-classificazione"]');
    const selectedClass = savedForm.classificazione || '';
    classification?.querySelectorAll('.segmented-option').forEach(button => {
        button.classList.toggle('segmented-option--active', button.dataset.value === selectedClass);
    });
    toggleCategoriaAltroInput();

    setText(document, 'archive-modal-code', catasta.codice || '—');
    setText(document, 'preview-codice', catasta.codice || '—');
    const metrics = localRecord?.metrics || {};
    const count = catasta.tronchi_count ?? metrics.tronchi_count ?? editor.circles.length;
    const liveMetrics = archiveMetricsFromEditor();
    const volume = catasta.volume_m3_con_carri ?? catasta.volume_m3
        ?? metrics.volume_m3_con_carri ?? metrics.volume_m3
        ?? liveMetrics.volume_m3_con_carri;
    const volumeNoCarri = catasta.volume_m3_senza_carri
        ?? metrics.volume_m3_senza_carri ?? liveMetrics.volume_m3_senza_carri;
    const steriWithCarri = catasta.volume_steri_con_carri
        ?? metrics.volume_steri_con_carri ?? liveMetrics.volume_steri_con_carri;
    const diameter = catasta.diametro_medio_cm ?? metrics.diametro_medio_cm;
    setText(document, 'preview-tronchi', count ?? '—');
    const countNoCarri = metrics.tronchi_count_senza_carri
        ?? catasta.circles?.length ?? Math.max(0, Number(count || 0) - Number(catasta.n_carri || 0));
    setText(document, 'preview-quantita-senza-carri', countNoCarri || '—');
    setText(document, 'preview-quantita', count ?? '—');
    setText(document, 'preview-volume', volume == null ? '—' : formatNumber(Number(volume)));
    setText(document, 'preview-volume-senza-carri', formatCubicMeters(volumeNoCarri));
    setText(document, 'preview-volume-dati', formatVolumeMeasures(volume, steriWithCarri));
    setText(document, 'preview-diametro', diameter == null ? '—' : formatNumber(Number(diameter), 0));
    setValue(document, 'form-quantita-tronchi', count ?? '—');
    setValue(document, 'form-quantita-senza-carri', countNoCarri || '—');
    setValue(document, 'form-volume-senza-carri', formatCubicMeters(volumeNoCarri));
    setValue(document, 'form-volume-con-carri-m3', formatCubicMeters(volume));
    setValue(document, 'form-volume-con-carri-mst', formatSteri(steriWithCarri));
    if (editor.reference?.actual_length) {
        const referenceText = `${formatNumber(Number(editor.reference.actual_length), 2)} m`;
        setValue(document, 'form-misura-riferimento', referenceText);
        setText(document, 'preview-riferimento', referenceText);
    }

    const previewThumb = body.querySelector('[data-field="preview-thumb"]');
    const previewImage = body.querySelector('[data-el="preview-image"]');
    if (previewThumb && previewImage && catasta.has_stitched) {
        previewThumb.dataset.catastaId = String(catasta.id);
        previewImage.src = stitchedUrl(catasta.id);
    }
    wirePreviewForm();
    wireCategoriaSegmented();
    const form = formCard;
    form.addEventListener('input', event => {
        if (event.target.matches('[data-field="form-lunghezza"]')) {
            const nextLength = Number(event.target.value);
            if (Number.isFinite(nextLength) && nextLength > 0) {
                editor.lengthM = nextLength;
                updateMetricsFromCircles();
            }
        }
        if (event.target.matches('[data-field="form-n-carri"]')) {
            editor.nCarri = Math.max(0, Math.floor(Number(event.target.value) || 0));
            updateMetricsFromCircles();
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
    updateMetricsFromCircles();
    updatePreviewFromForm();
}

async function openArchiveModal(catasta) {
    const dialog = document.querySelector('[data-el="archive-modal"]');
    const body = document.querySelector('[data-el="archive-modal-body"]');
    const status = document.querySelector('[data-el="archive-modal-status"]');
    activeArchiveRecord = catasta;
    status.textContent = '';
    body.innerHTML = '<p class="archive-modal-loading">Caricamento scheda…</p>';
    dialog.querySelectorAll('[data-action="archive-save"], [data-action="archive-export-csv"], [data-action="archive-export-pdf"], [data-action="archive-delete"]').forEach(button => {
        button.disabled = true;
    });
    if (!dialog.open) dialog.showModal();
    try {
        try {
            activeArchiveRecord = { ...catasta, ...await getCatasta(catasta.id) };
        } catch {
            // La copia locale della scheda resta consultabile anche se il servizio locale è momentaneamente indisponibile.
        }
        const [formCard, previewCard] = await getArchiveModalTemplate();
        fillArchiveModal(activeArchiveRecord, formCard.cloneNode(true), previewCard.cloneNode(true));
        dialog.querySelectorAll('[data-action="archive-save"], [data-action="archive-export-csv"], [data-action="archive-export-pdf"], [data-action="archive-delete"]').forEach(button => {
            button.disabled = false;
        });
    } catch (error) {
        body.innerHTML = `<p class="archive-modal-loading">${error.message}</p>`;
    }
}

async function saveArchiveModalToDatabase() {
    if (!activeArchiveRecord) return;
    const form = readArchiveModalForm();
    const length = Number.parseFloat(form.lunghezza);
    let saved = await patchCatasta(activeArchiveRecord.id, {
        zona: form.deposito || null,
        specie: form.specie || null,
        categoria: form.categoria === 'bostrico' ? 'bostrico' : null,
        assortimento: form.assortimento || null,
        categoria_scheda: form.categoria || null,
        note: form.note || null,
        lunghezza_tronchi: Number.isFinite(length) && length > 0 ? length : activeArchiveRecord.lunghezza_tronchi,
        n_carri: Math.max(0, Math.floor(Number(form['n-carri']) || 0)),
        scheda_dati: form,
    });
    if (saved.stato === 'confirmed' && saved.reference_measurement && saved.circles?.length) {
        saved = await confirmCatasta(saved.id, { lunghezza_tronchi: Number.isFinite(length) && length > 0 ? length : saved.lunghezza_tronchi });
    }
    activeArchiveRecord = saved;
    const index = archivioCataste.findIndex(record => record.id === activeArchiveRecord.id);
    if (index !== -1) archivioCataste[index] = archiveRecordData(saved);
    updateArchiveZoneStats();
    applyArchiveFilters();
    document.querySelector('[data-el="archive-modal-status"]').textContent = 'Scheda salvata nel database.';
}

function readArchiveModalForm() {
    const body = document.querySelector('[data-el="archive-modal-body"]');
    const existing = readLocalCatasta(activeArchiveRecord.id);
    const form = { ...(activeArchiveRecord.scheda_dati || existing?.form || {}) };
    body.querySelectorAll('[data-field^="form-"]').forEach(field => {
        if (!['INPUT', 'SELECT', 'TEXTAREA'].includes(field.tagName)) return;
        form[field.dataset.field.slice(5)] = field.value;
    });
    form.codice = activeArchiveRecord.codice;
    form.classificazione = body.querySelector('[data-field="form-classificazione"] .segmented-option--active')?.dataset.value || '';
    form.diametri = [...body.querySelectorAll('[data-field="form-diametri-body"] .diametri-table-row')].map(row =>
        [...row.querySelectorAll('span')].map(cell => cell.textContent.trim()));
    return form;
}

function archiveMetricsFromEditor(contourArea = null, woodArea = null) {
    if (contourArea === null) {
        const points = editor.contourFull.length >= 3 ? editor.contourFull : editor.contour;
        contourArea = points.length >= 3
            ? Math.abs(points.reduce((sum, point, index) => {
                const next = points[(index + 1) % points.length];
                return sum + point[0] * next[1] - next[0] * point[1];
            }, 0)) / 2
            : 0;
    }
    if (woodArea === null) woodArea = editor.circles.reduce((sum, circle) => sum + Math.PI * circle.r ** 2, 0);
    const circleVolumes = editor.circles.map(circle => volumeM3For(circle));
    const diameters = editor.circles.map(diameterCmFor).filter(Number.isFinite);
    // Correzione "carri" (sostegni non visibili): aggiunge nCarri tronchi al
    // conteggio totale e nCarri · volume_unitario_medio al volume totale.
    const nCarri = Math.max(0, Math.floor(Number(editor.nCarri) || 0));
    const visibleVolume = circleVolumes.every(Number.isFinite)
        ? circleVolumes.reduce((sum, volume) => sum + volume, 0) : null;
    const meanVolume = visibleVolume !== null && editor.circles.length > 0
        ? visibleVolume / editor.circles.length : 0;
    const totalVolume = visibleVolume === null ? null : visibleVolume + nCarri * meanVolume;
    const volumeSteri = contourArea > 0 && editor.mpp > 0
        ? contourArea * editor.mpp ** 2 * (editor.lengthM || 4)
        : null;
    return {
        tronchi_count_senza_carri: editor.circles.length,
        tronchi_count: editor.circles.length + nCarri,
        n_carri: nCarri,
        volume_m3_senza_carri: visibleVolume,
        volume_m3_con_carri: totalVolume,
        volume_steri_senza_carri: volumeSteri,
        volume_steri_con_carri: volumeSteri !== null && visibleVolume > 0
            ? volumeSteri * totalVolume / visibleVolume
            : volumeSteri,
        diametro_medio_cm: diameters.length ? diameters.reduce((sum, diameter) => sum + diameter, 0) / diameters.length : null,
        pieni_vuoti_ratio: contourArea > 0 ? woodArea / contourArea : null,
    };
}

function archiveCsvValue(value) {
    const text = value == null ? '' : String(value);
    return `"${text.replaceAll('"', '""')}"`;
}

function exportArchiveCsv() {
    if (!activeArchiveRecord) return;
    const form = readArchiveModalForm();
    const metrics = archiveMetricsFromEditor();
    const bins = new Map();
    for (const circle of editor.circles) {
        const d = diameterCmFor(circle);
        if (!Number.isFinite(d)) continue;
        const diameter = Math.round(d);
        bins.set(diameter, (bins.get(diameter) || 0) + 1);
    }
    const header = [
        'Codice catasta', 'Deposito', 'Data', 'Operatore', 'Specie', 'Assortimento', 'Categoria',
        'Specifica categoria', 'Classificazione', 'Lunghezza tronco (m)', 'Misura riferimento (m)',
        'Formula', 'Quantità senza carri', 'Quantità con carri', 'Volume senza carri (m3)', 'Volume con carri (m3)',
        'Volume con carri (mst)', 'Diametro medio (cm)', 'Pieni/vuoti', 'Note',
        'Diametro classe (cm)', 'Lunghezza classe (m)', 'Tronchi classe',
    ];
    const base = [
        activeArchiveRecord.codice, form.deposito || activeArchiveRecord.zona, form.data, form.operatore,
        form.specie || activeArchiveRecord.specie, form.assortimento, form.categoria,
        form['categoria-altro'], form.classificazione, editor.lengthM, editor.reference?.actual_length,
        form.formula, metrics.tronchi_count_senza_carri ?? activeArchiveRecord.circles?.length,
        metrics.tronchi_count ?? activeArchiveRecord.tronchi_count,
        metrics.volume_m3_senza_carri ?? activeArchiveRecord.volume_m3_senza_carri,
        metrics.volume_m3_con_carri ?? activeArchiveRecord.volume_m3_con_carri,
        metrics.volume_steri_con_carri ?? activeArchiveRecord.volume_steri_con_carri,
        metrics.diametro_medio_cm ?? activeArchiveRecord.diametro_medio_cm,
        metrics.pieni_vuoti_ratio ?? activeArchiveRecord.pieni_vuoti_ratio, form.note,
    ];
    const diameterRows = bins.size
        ? [...bins].sort((a, b) => a[0] - b[0]).map(([diameter, count]) => [...base, diameter, editor.lengthM, count])
        : [[...base, '', '', '']];
    const csv = [header, ...diameterRows].map(row => row.map(archiveCsvValue).join(',')).join('\r\n');
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${String(activeArchiveRecord.codice || 'catasta').replace(/[^\w-]+/g, '_')}.csv`;
    link.click();
    URL.revokeObjectURL(url);
}

async function exportArchivePdf() {
    const pages = document.querySelector('[data-el="archive-modal-body"] .pdf-preview-pages');
    if (!pages) return;
    const status = document.querySelector('[data-el="archive-modal-status"]');
    const button = document.querySelector('[data-action="archive-export-pdf"]');
    const code = String(activeArchiveRecord?.codice || 'catasta').replace(/[^\w-]+/g, '_');
    const root = document.createElement('div');
    root.id = 'archive-pdf-export-root';
    const pageClone = pages.cloneNode(true);
    pageClone.querySelectorAll('.pdf-preview-page').forEach(page => {
        page.style.setProperty('width', '794px', 'important');
        page.style.setProperty('min-width', '794px', 'important');
        page.style.setProperty('max-width', '794px', 'important');
        page.style.setProperty('height', '1123px', 'important');
        page.style.setProperty('min-height', '1123px', 'important');
        page.style.setProperty('max-height', '1123px', 'important');
        page.style.setProperty('aspect-ratio', 'auto', 'important');
        page.style.setProperty('box-sizing', 'border-box', 'important');
        page.style.setProperty('padding', '45px', 'important');
        page.style.setProperty('margin', '0', 'important');
        page.style.setProperty('border', '0', 'important');
        page.style.setProperty('border-radius', '0', 'important');
        page.style.setProperty('box-shadow', 'none', 'important');
        page.style.setProperty('background', '#ffffff', 'important');
        page.style.setProperty('break-after', 'auto', 'important');
        page.style.setProperty('page-break-after', 'auto', 'important');
    });
    pageClone.style.setProperty('display', 'flex', 'important');
    pageClone.style.setProperty('flex-direction', 'column', 'important');
    pageClone.style.setProperty('gap', '0', 'important');
    pageClone.style.setProperty('width', '794px', 'important');
    pageClone.style.setProperty('margin', '0', 'important');
    pageClone.querySelectorAll('.scheda-preview').forEach(card => {
        card.style.setProperty('width', '100%', 'important');
        card.style.setProperty('box-sizing', 'border-box', 'important');
    });
    pageClone.querySelectorAll('.scheda-preview-record').forEach(record => {
        record.style.setProperty('flex', '1 1 auto', 'important');
        record.style.setProperty('justify-content', 'space-between', 'important');
    });
    pageClone.querySelectorAll('.scheda-preview-image').forEach(image => {
        const src = image.getAttribute('src');
        if (src) {
            image.removeAttribute('src');
            image.crossOrigin = 'anonymous';
            image.src = src;
        }
        image.style.setProperty('object-fit', 'contain', 'important');
    });
    pageClone.querySelectorAll('.scheda-preview-circle').forEach(circle => {
        circle.style.setProperty('background', 'transparent', 'important');
    });
    pageClone.querySelectorAll('.pdf-preview-page--diametri .diametri-table-body').forEach(body => {
        body.style.setProperty('display', 'flex', 'important');
        body.style.setProperty('flex', '1 1 auto', 'important');
        body.style.setProperty('flex-direction', 'column', 'important');
        body.style.setProperty('justify-content', 'stretch', 'important');
    });
    pageClone.querySelectorAll('.pdf-preview-page--diametri .diametri-table-row').forEach(row => {
        row.style.setProperty('height', 'auto', 'important');
        row.style.setProperty('min-height', '46px', 'important');
        row.style.setProperty('flex', '1 1 0', 'important');
    });
    root.appendChild(pageClone);
    document.body.appendChild(root);

    if (button) button.disabled = true;
    if (status) status.textContent = 'Preparazione del PDF…';
    try {
        if (typeof window.html2pdf !== 'function') throw new Error('La libreria di esportazione PDF non è disponibile.');
        await document.fonts?.ready;
        await Promise.allSettled([...root.querySelectorAll('img')].map(image => image.decode?.()));
        const worker = window.html2pdf().set({
            filename: `${code}.pdf`,
            margin: 0,
            image: { type: 'jpeg', quality: 0.98 },
            html2canvas: {
                scale: 2,
                scrollX: 0,
                scrollY: 0,
                useCORS: true,
                allowTaint: false,
                backgroundColor: '#ffffff',
            },
            jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait', compress: true },
            pagebreak: { mode: [] },
        }).from(root);
        const canvas = await worker.toCanvas().get('canvas');
        const pixels = canvas.getContext('2d', { willReadFrequently: true })
            .getImageData(0, 0, canvas.width, canvas.height).data;
        let hasVisibleContent = false;
        for (let index = 0; index < pixels.length; index += 64) {
            if (pixels[index] < 245 || pixels[index + 1] < 245 || pixels[index + 2] < 245) {
                hasVisibleContent = true;
                break;
            }
        }
        if (!hasVisibleContent) throw new Error('La scheda è risultata vuota; il PDF non è stato scaricato.');
        await worker.toPdf().save();
        if (status) status.textContent = 'PDF scaricato.';
    } catch (error) {
        console.error('Esportazione PDF non riuscita:', error);
        if (status) status.textContent = `Esportazione PDF non riuscita: ${error.message}`;
    } finally {
        root.remove();
        if (button) button.disabled = false;
    }
}

function wireArchiveModal() {
    const table = document.querySelector('[data-list="archived"]');
    const dialog = document.querySelector('[data-el="archive-modal"]');
    if (!table || !dialog || dialog.dataset.wired) return;
    dialog.dataset.wired = '1';

    table.addEventListener('click', event => {
        const row = event.target.closest('[data-catasta-id]');
        if (!row) return;
        const record = archivioCataste.find(catasta => catasta.id === row.dataset.catastaId);
        if (record) openArchiveModal(record);
    });
    table.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const row = event.target.closest('[data-catasta-id]');
        if (!row) return;
        event.preventDefault();
        const record = archivioCataste.find(catasta => catasta.id === row.dataset.catastaId);
        if (record) openArchiveModal(record);
    });
    dialog.addEventListener('click', event => {
        const action = event.target.closest('[data-action]')?.dataset.action;
        if (action === 'archive-close') dialog.close();
        if (action === 'archive-save') {
            const button = event.target.closest('[data-action="archive-save"]');
            const status = document.querySelector('[data-el="archive-modal-status"]');
            if (button.disabled) return;
            button.disabled = true;
            status.textContent = 'Salvataggio nel database…';
            saveArchiveModalToDatabase().then(() => dialog.close()).catch(error => {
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
                removeLocalCatasta(id);
                archivioCataste = archivioCataste.filter(record => record.id !== id);
                activeArchiveRecord = null;
                dialog.close();
                updateArchiveZoneStats();
                applyArchiveFilters();
            }).catch(error => {
                button.disabled = false;
                status.textContent = `Eliminazione non riuscita: ${error.message}`;
            });
        }
        if (action === 'archive-open-editor') {
            // Apre la catasta nell'editor completo (cerchi/bordo/riferimento)
            // senza ri-eseguire la pipeline. L'editor carica dati e immagine
            // stitched già salvati; il backend salta stitching/predict.
            const id = activeArchiveRecord?.id;
            if (id) {
                window.location.href = `./elaborazione.html?id=${encodeURIComponent(id)}`;
            }
        }
        if (action === 'archive-export-csv') exportArchiveCsv();
        if (action === 'archive-export-pdf') exportArchivePdf();
    });
}

/* ============================================================
   STATISTICHE — aggregate calcolate dalle cataste confermate
   ============================================================ */

const STATS_CATEGORY_LABELS = {
    'schianti-vento': 'Legname da schianti da vento',
    'schianti-neve': 'Legname da schianti da neve',
    'ripresa-ordinaria': 'Da ripresa ordinaria',
    bostrico: 'Bostrico',
    altro: 'Altro',
    normale: 'Normale',
    azzurramento: 'Azzurramento',
};
const STATS_DIAMETER_BINS = ['<20', '20–25', '25–30', '30–35', '35–40', '40–45', '45+'];
let statisticsRecords = [];

function statsCategoryLabel(value) {
    return STATS_CATEGORY_LABELS[value] || value || '';
}

function statsFilteredRecords() {
    const from = document.querySelector('[data-stats-from]')?.value || '';
    const to = document.querySelector('[data-stats-to]')?.value || '';
    const category = document.querySelector('[data-stats-category]')?.value || '';
    const species = document.querySelector('[data-stats-species]')?.value || '';
    const assortment = document.querySelector('[data-stats-assortimento]')?.value || '';
    const zone = document.querySelector('[data-stats-zona]')?.value || '';
    const classification = document.querySelector('[data-stats-classificazione]')?.value || '';
    return statisticsRecords.filter(record => {
        const date = archiveDateOnly(record);
        return (!from || (date && date >= from))
            && (!to || (date && date <= to))
            && (!category || (category === '__missing__' ? !record._categoria : record._categoria === category))
            && (!species || (species === '__missing__' ? !record._specie : record._specie === species))
            && (!assortment || (assortment === '__missing__' ? !record._assortimento : record._assortimento === assortment))
            && (!zone || record._zona === zone)
            && (!classification || String(record._classificazione || '').toLowerCase() === classification);
    });
}

function statsArchiveHref(extra = {}) {
    const params = new URLSearchParams();
    const filters = {
        dal: document.querySelector('[data-stats-from]')?.value || '',
        al: document.querySelector('[data-stats-to]')?.value || '',
        categoria: document.querySelector('[data-stats-category]')?.value || '',
        specie: document.querySelector('[data-stats-species]')?.value || '',
        assortimento: document.querySelector('[data-stats-assortimento]')?.value || '',
        zona: document.querySelector('[data-stats-zona]')?.value || '',
        classificazione: document.querySelector('[data-stats-classificazione]')?.value || '',
        ...extra,
    };
    Object.entries(filters).forEach(([key, value]) => { if (value) params.set(key, value); });
    const query = params.toString();
    return `./archivio.html${query ? `?${query}` : ''}`;
}

function statsGroupBy(records, keyFor, labelFor = keyFor) {
    const groups = new Map();
    records.forEach(record => {
        const raw = keyFor(record) || '';
        if (!raw) return;
        const key = raw;
        let group = groups.get(key);
        if (!group) {
            group = { key, label: labelFor(record) || '', volume: 0, count: 0, trunks: 0 };
            groups.set(key, group);
        }
        group.volume += Number(record._volume) || 0;
        group.count += 1;
        group.trunks += Number(record._tronchiCount) || 0;
    });
    return [...groups.values()].sort((a, b) => b.volume - a.volume || a.label.localeCompare(b.label, 'it'));
}

function renderStatsRows(container, groups, filterName) {
    if (!container) return;
    container.replaceChildren();
    const total = groups.reduce((sum, group) => sum + group.volume, 0);
    if (!groups.length) {
        const empty = document.createElement('p');
        empty.className = 'stats-empty';
        empty.textContent = 'Nessun dato con questi filtri.';
        container.appendChild(empty);
        return;
    }
    groups.forEach(group => {
        const link = document.createElement('a');
        link.className = 'stat-row';
        link.href = statsArchiveHref(group.key ? { [filterName]: group.key } : {});
        link.title = `Apri nell’archivio: ${group.label}`;
        const top = document.createElement('div');
        top.className = 'stat-row-top';
        const label = document.createElement(filterName === 'categoria' ? 'span' : 'strong');
        if (filterName === 'categoria') {
            const badge = group.key === 'bostrico' ? 'danger'
                : group.key === 'azzurramento' ? 'azzurra' : 'neutral';
            label.className = `badge badge--${badge}`;
        } else {
            label.className = 'stats-row-label';
        }
        label.textContent = group.label;
        const totals = document.createElement('span');
        totals.className = 'stat-row-total';
        const volume = document.createElement('strong');
        volume.textContent = `${formatNumber(group.volume, 1)} m³`;
        const detail = document.createElement('span');
        detail.className = 'stat-row-total-sub';
        detail.textContent = `· ${group.count} ${group.count === 1 ? 'catasta' : 'cataste'} · ${group.trunks.toLocaleString('it-IT')} tronchi`;
        totals.append(volume, document.createTextNode(' '), detail);
        top.append(label, totals);
        const barRow = document.createElement('div');
        barRow.className = 'stat-row-bar';
        const track = document.createElement('div');
        track.className = 'stat-row-bar-track';
        const fill = document.createElement('div');
        const color = group.key === 'bostrico' ? ' stat-row-bar-fill--bostrico'
            : group.key === 'azzurramento' ? ' stat-row-bar-fill--azzurra'
                : group.key === 'normale' ? ' stat-row-bar-fill--normale' : '';
        fill.className = `stat-row-bar-fill${color}`;
        const percentage = total > 0 ? group.volume / total * 100 : 0;
        fill.style.setProperty('--p', `${percentage}%`);
        track.appendChild(fill);
        const percent = document.createElement('span');
        percent.className = 'stat-row-pct';
        percent.textContent = `${Math.round(percentage)}%`;
        barRow.append(track, percent);
        link.append(top, barRow);
        container.appendChild(link);
    });
}

function renderStatsMonths(records) {
    const container = document.querySelector('[data-chart="stats-months"]');
    const legend = document.querySelector('[data-stats-month-legend]');
    if (!container || !legend) return;
    container.replaceChildren();
    legend.replaceChildren();
    const months = new Map();
    records.forEach(record => {
        if (!record._categoria) return;
        const date = archiveDateOnly(record);
        if (!date) return;
        const key = date.slice(0, 7);
        const month = months.get(key) || { key, records: [], categories: new Map(), total: 0 };
        month.records.push(record);
        const category = record._categoria;
        const volume = Number(record._volume) || 0;
        month.categories.set(category, (month.categories.get(category) || 0) + volume);
        month.total += volume;
        months.set(key, month);
    });
    const data = [...months.values()].sort((a, b) => a.key.localeCompare(b.key));
    if (!data.length) {
        container.innerHTML = '<p class="stats-empty">Nessun dato con questi filtri.</p>';
        return;
    }
    const maxVolume = Math.max(...data.map(month => month.total), 0);
    container.style.gridTemplateColumns = `repeat(${data.length}, minmax(78px, 1fr))`;
    const categories = new Set();
    data.forEach(month => {
        const [year, monthNum] = month.key.split('-').map(Number);
        const date = new Date(year, monthNum - 1, 1);
        const monthName = new Intl.DateTimeFormat('it-IT', { month: 'long' }).format(date);
        const link = document.createElement('a');
        link.className = 'stacked-column';
        link.href = statsArchiveHref({
            dal: `${month.key}-01`,
            al: new Date(Date.UTC(year, monthNum, 0)).toISOString().slice(0, 10),
        });
        link.title = `${monthName} ${year}: ${formatNumber(month.total, 1)} m³`;
        const area = document.createElement('div');
        area.className = 'stacked-column-area';
        const totalLabel = document.createElement('span');
        totalLabel.className = 'stacked-column-total';
        totalLabel.textContent = `${formatNumber(month.total, 1)} m³`;
        const bars = document.createElement('div');
        bars.className = 'stacked-column-bars';
        bars.style.height = `${maxVolume ? Math.max(18, month.total / maxVolume * 170) : 0}px`;
        [...month.categories.entries()].sort((a, b) => a[1] - b[1]).forEach(([category, volume]) => {
            categories.add(category);
            const segment = document.createElement('div');
            const segmentClass = category === 'bostrico' ? 'bostrico'
                : category === 'azzurramento' ? 'azzurra' : 'normale';
            segment.className = `stacked-segment stacked-segment--${segmentClass}`;
            segment.style.setProperty('--w', String(volume || 0.01));
            segment.title = `${statsCategoryLabel(category)}: ${formatNumber(volume, 1)} m³`;
            if (month.total && volume / month.total > 0.16) segment.textContent = formatNumber(volume, 1);
            bars.appendChild(segment);
        });
        const label = document.createElement('span');
        label.className = 'stacked-column-label';
        label.textContent = monthName;
        const count = document.createElement('span');
        count.className = 'stacked-column-sub';
        count.textContent = `${month.records.length} ${month.records.length === 1 ? 'catasta' : 'cataste'}`;
        area.append(totalLabel, bars);
        link.append(area, label, count);
        container.appendChild(link);
    });
    [...categories].sort((a, b) => statsCategoryLabel(a).localeCompare(statsCategoryLabel(b), 'it')).forEach(category => {
        const item = document.createElement('span');
        item.className = 'legend-item';
        const swatch = document.createElement('span');
        const swatchClass = category === 'bostrico' ? 'bostrico' : category === 'azzurramento' ? 'azzurra' : 'normale';
        swatch.className = `legend-swatch legend-swatch--${swatchClass}`;
        item.append(swatch, document.createTextNode(statsCategoryLabel(category)));
        legend.appendChild(item);
    });
}

function statsDiameterValues(records) {
    const values = [];
    records.forEach(record => {
        const mpp = computeMpp(record.reference_measurement);
        const circles = record.circles || [];
        if (mpp && circles.length) {
            circles.forEach(circle => {
                const diameter = Number(circle.r) * 2 * mpp * 100;
                if (Number.isFinite(diameter) && diameter > 0) values.push(diameter);
            });
            return;
        }
        (record._localForm?.diametri || []).forEach(row => {
            const diameter = Number(row[0]);
            const count = Math.max(0, Number.parseInt(row[2], 10) || 0);
            for (let index = 0; index < count; index += 1) if (diameter > 0) values.push(diameter);
        });
    });
    return values;
}

function renderStatsDiameters(records) {
    const container = document.querySelector('[data-chart="stats-diameters"]');
    if (!container) return;
    const counts = Array(STATS_DIAMETER_BINS.length).fill(0);
    const values = statsDiameterValues(records);
    values.forEach(diameter => {
        const index = diameter < 20 ? 0
            : diameter >= 45 ? 6
                : Math.min(5, Math.floor((diameter - 20) / 5) + 1);
        counts[index] += 1;
    });
    const max = Math.max(...counts, 0);
    container.replaceChildren();
    STATS_DIAMETER_BINS.forEach((label, index) => {
        const bar = document.createElement('div');
        bar.className = 'diameter-bar';
        bar.title = `${label} cm: ${counts[index]} tronchi`;
        const value = document.createElement('span');
        value.className = 'diameter-bar-value';
        value.textContent = counts[index].toLocaleString('it-IT');
        const fill = document.createElement('div');
        fill.className = `diameter-bar-fill${max && counts[index] === max ? ' diameter-bar-fill--active' : ''}`;
        fill.style.setProperty('--h', `${max ? Math.max(3, counts[index] / max * 180) : 0}px`);
        bar.append(value, fill);
        container.appendChild(bar);
    });
    const average = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
    const caption = document.querySelector('.stats-diameter-card .chart-caption');
    if (caption) caption.textContent = average === null
        ? 'Diametro della testata (cm) · nessuna misura disponibile'
        : `Diametro della testata (cm) · media ${formatNumber(average, 1)} cm`;
}

function setStatsSelectOptions(selector, placeholder, values, selected = '') {
    const select = document.querySelector(selector);
    if (!select) return;
    select.replaceChildren(new Option(placeholder, ''));
    [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b, 'it')).forEach(value => {
        select.add(new Option(value, value));
    });
    if ([...select.options].some(option => option.value === selected)) select.value = selected;
}

function renderStatsCategoryOptions(selected = '') {
    const select = document.querySelector('[data-stats-category]');
    if (!select) return;
    select.replaceChildren(new Option('Tutte le categorie', ''));
    const categories = [...new Set(statisticsRecords.map(record => record._categoria).filter(Boolean))]
        .sort((a, b) => statsCategoryLabel(a).localeCompare(statsCategoryLabel(b), 'it'));
    categories.forEach(value => select.add(new Option(statsCategoryLabel(value), value)));
    if ([...select.options].some(option => option.value === selected)) select.value = selected;
}

function updateStatistics() {
    const records = statsFilteredRecords();
    const volume = records.reduce((sum, record) => sum + (Number(record._volume) || 0), 0);
    const trunks = records.reduce((sum, record) => sum + (Number(record._tronchiCount) || 0), 0);
    const diameterValues = statsDiameterValues(records);
    const diameter = diameterValues.length
        ? diameterValues.reduce((sum, value) => sum + value, 0) / diameterValues.length
        : records.reduce((sum, record) => sum + (Number(record.diametro_medio_cm) || 0) * (Number(record._tronchiCount) || 0), 0)
            / Math.max(1, records.reduce((sum, record) => sum + (Number(record.diametro_medio_cm) ? Number(record._tronchiCount) || 0 : 0), 0));
    const ratios = records.map(record => Number(record.pieni_vuoti_ratio)).filter(Number.isFinite);
    const ratio = ratios.length ? ratios.reduce((sum, value) => sum + value, 0) / ratios.length : null;
    const setValue = (name, value) => {
        const element = document.querySelector(`[data-stats-kpi="${name}"]`);
        if (element) element.textContent = value;
    };
    setValue('count', records.length.toLocaleString('it-IT'));
    setValue('volume', formatNumber(volume, 1));
    setValue('trunks', trunks.toLocaleString('it-IT'));
    setValue('diameter', Number.isFinite(diameter) && diameter > 0 ? formatNumber(diameter, 1) : '—');
    setValue('ratio', ratio === null ? '—' : `${formatNumber(ratio * 100, 1)}%`);
    setValue('voids', ratio === null ? '' : `/ ${formatNumber((1 - ratio) * 100, 1)}%`);
    document.querySelector('[data-stats-ratio-bar]')?.style.setProperty('--p', `${ratio === null ? 0 : Math.max(0, Math.min(100, ratio * 100))}%`);
    const from = document.querySelector('[data-stats-from]')?.value || '';
    const to = document.querySelector('[data-stats-to]')?.value || '';
    const itDate = value => value ? value.split('-').reverse().join('/') : '';
    const dateText = from && to ? `${itDate(from)} – ${itDate(to)}` : from ? `dal ${itDate(from)}` : to ? `fino al ${itDate(to)}` : 'tutto il periodo';
    const period = document.querySelector('[data-stats-period]');
    if (period) period.textContent = `${records.length} ${records.length === 1 ? 'catasta confermata' : 'cataste confermate'} · ${dateText}`;

    renderStatsMonths(records.filter(record => record._categoria));
    renderStatsRows(document.querySelector('[data-chart="stats-categories"]'), statsGroupBy(records, record => record._categoria, record => statsCategoryLabel(record._categoria)), 'categoria');
    renderStatsRows(document.querySelector('[data-chart="stats-species"]'), statsGroupBy(records, record => record._specie), 'specie');
    renderStatsRows(document.querySelector('[data-chart="stats-assortimenti"]'), statsGroupBy(records, record => record._assortimento), 'assortimento');
    const classificationGroups = statsGroupBy(
        records,
        record => String(record._classificazione || '').toLowerCase(),
        record => String(record._classificazione || '').toUpperCase(),
    );
    const classificationRows = ['b', 'c', 'd'].map(value =>
        classificationGroups.find(group => group.key === value)
        || { key: value, label: value.toUpperCase(), volume: 0, count: 0, trunks: 0 });
    renderStatsRows(document.querySelector('[data-chart="stats-classifications"]'), classificationRows, 'classificazione');
    renderStatsDiameters(records);
}

async function initStatistics() {
    const status = document.querySelector('[data-stats-status]');
    try {
        statisticsRecords = (await listCataste({ stato: ['confirmed'] })).map(archiveRecordData);
        const dates = statisticsRecords.map(archiveDateOnly).filter(Boolean).sort();
        const from = document.querySelector('[data-stats-from]');
        const to = document.querySelector('[data-stats-to]');
        if (from && dates.length) from.value = dates[0];
        if (to && dates.length) to.value = dates.at(-1);
        renderStatsCategoryOptions();
        setStatsSelectOptions('[data-stats-species]', 'Tutte le specie', statisticsRecords.map(record => record._specie));
        setStatsSelectOptions('[data-stats-assortimento]', 'Tutti gli assortimenti', statisticsRecords.map(record => record._assortimento));
        setStatsSelectOptions('[data-stats-zona]', 'Tutti i depositi', statisticsRecords.map(record => record._zona));
        const classificationSelect = document.querySelector('[data-stats-classificazione]');
        if (classificationSelect) {
            classificationSelect.replaceChildren(new Option('Tutte', ''));
            [['b', 'B'], ['c', 'C'], ['d', 'D']].forEach(([value, label]) => classificationSelect.add(new Option(label, value)));
        }

        ['[data-stats-from]', '[data-stats-to]', '[data-stats-category]', '[data-stats-species]', '[data-stats-assortimento]', '[data-stats-zona]', '[data-stats-classificazione]']
            .forEach(selector => document.querySelector(selector)?.addEventListener('change', updateStatistics));
        document.querySelector('[data-action="stats-clear"]')?.addEventListener('click', () => {
            if (from && dates.length) from.value = dates[0];
            if (to && dates.length) to.value = dates.at(-1);
            document.querySelector('[data-stats-species]').value = '';
            document.querySelector('[data-stats-assortimento]').value = '';
            document.querySelector('[data-stats-zona]').value = '';
            document.querySelector('[data-stats-classificazione]').value = '';
            document.querySelector('[data-stats-category]').value = '';
            updateStatistics();
        });
        document.querySelector('[data-action="stats-export"]')?.addEventListener('click', () => {
            const fields = ['codice', '_zona', '_specie', '_assortimento', '_categoria', '_classificazione', '_tronchiCount', '_volume', 'diametro_medio_cm', 'pieni_vuoti_ratio'];
            const header = ['Codice', 'Deposito', 'Specie', 'Assortimento', 'Categoria', 'Classificazione', 'Tronchi', 'Volume m³', 'Diametro medio cm', 'Pieni/vuoti'];
            const rows = statsFilteredRecords().map(record => fields.map(key => record[key] ?? ''));
            const csv = [header, ...rows].map(row => row.map(archiveCsvValue).join(',')).join('\r\n');
            const url = URL.createObjectURL(new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' }));
            const link = document.createElement('a');
            link.href = url;
            link.download = 'statistiche-cataste.csv';
            link.click();
            URL.revokeObjectURL(url);
        });
        updateStatistics();
    } catch (error) {
        if (status) status.textContent = `Statistiche non disponibili: ${error.message}`;
        document.querySelectorAll('[data-chart^="stats-"]').forEach(container => {
            container.innerHTML = '<p class="stats-empty">Archivio non raggiungibile.</p>';
        });
    }
}

/* ============================================================
   Bootstrap
   ============================================================ */

document.addEventListener('DOMContentLoaded', () => {
    const page = document.querySelector('[data-page]')?.dataset.page;

    document.fonts.load('22px "Material Symbols Rounded"').finally(() => {
        document.body.classList.add('icons-ready');
    });

    wirePendingModal();

    if (page === 'home') {
        loadHomePending();
        loadHomeZoneStats();
        wireHomeSummaryControls();
        wireHomeZoneLinks();
        wireHomeStartFirst();
        wireHomeZonesToggle();
        observeHomeZonesLayout();
        wireUploadDialog();
        wirePendingDeletion();
    } else if (page === 'elaborazione') {
        initElaborazione();
    } else if (page === 'archivio') {
        loadArchivio();
    } else if (page === 'statistiche') {
        initStatistics();
    }

    // Mockup rendering per sezioni non ancora collegate
    paintMockTronchi();
    if (page !== 'home' && page !== 'statistiche') paintCharts();
});
