// Funzioni e stato della home
import { listCataste, listCatasteFull, deleteCatasta, deleteScansione, listScansioni, scansionePreviewUrl, stitchedUrl } from '../api.js?v=a5dd6aa967c0';
import { formatNumber, timeAgo } from '../utils/format.js?v=a5dd6aa967c0';
import { setText } from '../utils/dom.js?v=a5dd6aa967c0';
import { computeMpp } from '../editor/geometry.js?v=a5dd6aa967c0';
import { showError } from '../utils/feedback.js?v=a5dd6aa967c0';
import { archiveRecordData, updateZoneStats } from './archivio.js?v=a5dd6aa967c0';

function pendingItemUrl(item) {
    const source = item.source === 'scansione' ? '&source=scansione' : '';
    return `./elaborazione.html?id=${encodeURIComponent(item.id)}${source}`;
}

function confirmPendingDeletion(card) {
    const codice = card.querySelector('.catasta-code')?.textContent?.trim() || 'questa catasta';
    const isScansione = card.dataset.source === 'scansione';
    const message = isScansione
        ? `Eliminare il video caricato per ${codice}? Non sarà più disponibile per l’elaborazione. L'operazione non si può annullare.`
        : `Eliminare ${codice}? L'operazione non si può annullare.`;
    return window.confirm(message);
}

async function deletePendingItem(card) {
    const id = card.dataset.catastaId;
    if (card.dataset.source === 'scansione') return deleteScansione(id);

    // La bozza conserva il TAR per poterla rifare; eliminarla dalla coda rimuove entrambi
    if (card.dataset.sourceScan === 'true') await deleteScansione(id);
    await deleteCatasta(id);
}

export function renderPendingCard(catasta) {
    const card = document.createElement('article');
    card.className = 'catasta-card';
    card.dataset.live = 'pending';
    card.dataset.catastaId = catasta.id;
    const isScansione = catasta.source === 'scansione';
    if (isScansione) card.dataset.source = 'scansione';
    if (catasta.has_source_scan) card.dataset.sourceScan = 'true';

    const link = document.createElement('a');
    link.href = pendingItemUrl(catasta);
    link.className = 'catasta-card-link';
    link.setAttribute('aria-label', `Apri catasta ${catasta.codice}`);
    const preview = document.createElement('div');
    preview.className = 'catasta-preview';
    const label = document.createElement('span');
    label.className = 'catasta-preview-label';
    label.textContent = isScansione ? 'anteprima video' : 'foto catasta';
    if (isScansione || catasta.has_thumbnail) {
        const img = document.createElement('img');
        img.src = isScansione ? scansionePreviewUrl(catasta.id) : stitchedUrl(catasta.id);
        img.alt = isScansione ? 'Frame del video della scansione' : 'Foto stitched della catasta';
        img.loading = 'lazy';
        img.style.width = '100%';
        img.style.height = '100%';
        img.style.objectFit = 'cover';
        img.style.display = 'block';
        img.addEventListener('error', () => {
            img.remove();
            if (isScansione) label.textContent = 'anteprima non disponibile';
        }, { once: true });
        preview.appendChild(img);
    }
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
            ${catasta.stato === 'ready_to_review' || catasta.stato === 'bozza' ? 'Controlla' : catasta.stato === 'failed' ? 'Riprova' : 'Elabora'}
            <span class="icon icon--sm">chevron_right</span>
        </div>
    `;

    link.appendChild(preview);
    link.appendChild(body);
    card.appendChild(link);

    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'btn--round-sm catasta-card-delete';
    removeButton.dataset.action = 'delete-pending-catasta';
    removeButton.setAttribute('aria-label', `Elimina ${isScansione ? 'scansione' : 'catasta'} ${catasta.codice}`);
    removeButton.title = isScansione ? 'Elimina scansione' : 'Elimina catasta';
    removeButton.innerHTML = '<span class="icon">delete</span>';
    card.appendChild(removeButton);

    return card;
}

async function getPendingItems() {
    const [scansioniRaw, allCataste] = await Promise.all([
        listScansioni().catch(() => []),
        listCataste(),
    ]);
    const scanIds = new Set(scansioniRaw.map(scansione => scansione.id));
    const bozze = allCataste.filter(catasta => catasta.stato === 'bozza').map(catasta => ({
        ...catasta,
        id: catasta.codice,
        has_thumbnail: Boolean(catasta.stitched_key),
        has_source_scan: scanIds.has(catasta.codice),
        source: 'local',
    }));
    const draftIds = new Set(bozze.map(catasta => catasta.id));
    const scansioni = scansioniRaw.filter(scansione => !draftIds.has(scansione.id)).map(scansione => ({
        id: scansione.id,
        codice: scansione.id,
        stato: 'uploaded',
        source: 'scansione',
        created_at: scansione.data,
        has_thumbnail: false,
    }));
    return [...scansioni, ...bozze];
}

export function buildPendingModal() {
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

export function wirePendingModal(root = document) {
    const navLinks = [...root.querySelectorAll('.sidebar-nav a.nav-item[href="./elaborazione.html"]')];
    if (!navLinks.length) return;

    const dialog = buildPendingModal();
    const list = dialog.querySelector('[data-list="pending-modal"]');
    const count = dialog.querySelector('[data-field="pending-modal-count"]');
    document.body.appendChild(dialog);

    const load = async () => {
        list.innerHTML = '<div class="pending-modal-status" role="status">Caricamento cataste…</div>';
        try {
            const cataste = await getPendingItems();
            count.textContent = `${cataste.length} ${cataste.length === 1 ? 'catasta' : 'cataste'}`;
            root.querySelectorAll('.sidebar-nav .nav-item-badge').forEach(badge => {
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
            root.querySelectorAll('.sidebar-nav .nav-item-badge').forEach(badge => {
                badge.textContent = '—';
            });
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
        if (!confirmPendingDeletion(card)) return;

        removeButton.disabled = true;
        try {
            await deletePendingItem(card);
            await load();
            if (root.querySelector('[data-list="pending"]')) await loadHomePending(root);
        } catch (error) {
            removeButton.disabled = false;
            showError(`Eliminazione non riuscita: ${error.message}`);
        }
    });
}

export function statoBadgeText(stato) {
    return {
        uploaded: 'Da elaborare',
        bozza: 'Da revisionare',
        processing: 'In elaborazione',
        ready_to_review: 'Da revisionare',
        confirmed: 'confermata',
        failed: 'Errore',
    }[stato] || stato;
}

export function statoBadgeClass(stato) {
    return {
        uploaded: 'badge--neutral',
        bozza: 'badge--azzurra',
        processing: 'badge--accent',
        ready_to_review: 'badge--azzurra',
        failed: 'badge--danger',
    }[stato] || 'badge--neutral';
}

export async function loadPendingBadge(root = document) {
    const badges = root.querySelectorAll('.sidebar-nav .nav-item-badge');
    if (!badges.length) return;

    try {
        const cataste = await getPendingItems();
        badges.forEach(badge => { badge.textContent = String(cataste.length); });
    } catch (error) {
        console.error('loadPendingBadge:', error);
        badges.forEach(badge => { badge.textContent = '—'; });
    }
}

export async function loadHomePending(root = document) {
    const container = root.querySelector('[data-list="pending"]');
    if (!container) return;

    try {
        // Home, modal sidebar e badge condividono la stessa coda
        const cataste = await getPendingItems();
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
        setHomeStartFirstTarget(cataste, root);
        renderPendingPagination(container, cataste.length, root);

        setText(root, 'pending-count', cataste.length);
        setText(root, 'pending-subtitle', `${cataste.length} cataste in gestione`);
        setText(root, 'pending-badge', cataste.length);
        container.dataset.listLoaded = '1';
    } catch (err) {
        console.error('loadHomePending:', err);
        setHomeStartFirstTarget([], root);
        container.innerHTML = `<div style="grid-column:1/-1;text-align:center;color:var(--color-danger);padding:24px">Backend non raggiungibile: ${err.message}</div>`;
        container.dataset.listLoaded = 'error';
    }
}

export function setHomeStartFirstTarget(cataste, root = document) {
    const link = root.querySelector('[data-action="start-first-pending"]');
    if (!link) return;
    if (cataste.length) {
        link.href = pendingItemUrl(cataste[0]);
        link.setAttribute('aria-disabled', 'false');
    } else {
        link.href = '#';
        link.setAttribute('aria-disabled', 'true');
    }
}

function filterPendingCards(root, query) {
    const container = root.querySelector('[data-list="pending"]');
    if (!container) return;
    const banner = root.querySelector('[data-el="home-search-banner"]');
    const pagination = root.querySelector('[data-el="pending-pagination"]');

    // Senza query: ripristina lo stato normale ricaricando la lista
    if (!query) {
        banner?.remove();
        loadHomePending(root);
        return;
    }

    const qLower = query.toLowerCase();
    const cards = [...container.querySelectorAll(':scope > .catasta-card')];
    let visible = 0;
    cards.forEach(card => {
        const codice = card.querySelector('.catasta-code')?.textContent?.trim().toLowerCase() || '';
        const match = codice.includes(qLower);
        card.hidden = !match;
        card.style.display = match ? '' : 'none';
        if (match) visible += 1;
    });
    if (pagination) pagination.hidden = true;

    let currentBanner = banner;
    if (!currentBanner) {
        currentBanner = document.createElement('div');
        currentBanner.dataset.el = 'home-search-banner';
        currentBanner.className = 'home-search-banner';
        container.before(currentBanner);
    }
    currentBanner.innerHTML = `
        <span class="home-search-banner-label">Filtrato per <strong>${query}</strong> · ${visible} ${visible === 1 ? 'catasta' : 'cataste'}</span>
        <button type="button" class="link-ghost" data-action="home-search-clear">
            <span class="icon icon--sm">close</span> Azzera
        </button>`;
    currentBanner.querySelector('[data-action="home-search-clear"]')?.addEventListener('click', () => {
        const input = root.querySelector('[data-home-search] input[name="q"]');
        if (input) input.value = '';
        filterPendingCards(root, '');
    });
}

export function wireHomeSearch(root = document) {
    const form = root.querySelector('[data-home-search]');
    if (!form) return;
    form.addEventListener('submit', async event => {
        event.preventDefault();
        const query = form.querySelector('input[name="q"]')?.value.trim() || '';
        if (!query) {
            filterPendingCards(root, '');
            return;
        }
        try {
            const cataste = await listCataste().catch(() => []);
            const qLower = query.toLowerCase();
            const exactConfirmed = cataste.find(c =>
                String(c.codice || '').toLowerCase() === qLower && c.stato === 'confirmed');
            if (exactConfirmed) {
                window.location.href = `./archivio.html?id=${encodeURIComponent(exactConfirmed.codice)}`;
                return;
            }
        } catch (_) { /* ignora: se l'API fallisce, filtra comunque la coda */ }
        // Altrimenti filtra le cataste "da elaborare / da controllare" sulla home
        filterPendingCards(root, query);
    });
}

export function wireHomeStartFirst(root = document) {
    const link = root.querySelector('[data-action="start-first-pending"]');
    if (!link) return;
    link.addEventListener('click', event => {
        const firstCard = root.querySelector('[data-list="pending"] .catasta-card[data-catasta-id]');
        if (!firstCard) {
            event.preventDefault();
            return;
        }
        link.href = pendingItemUrl({
            id: firstCard.dataset.catastaId,
            source: firstCard.dataset.source,
        });
    });
}

export function renderPendingPagination(container, total, root = document) {
    const pagination = root.querySelector('[data-el="pending-pagination"]');
    if (!pagination) return;
    const pageCount = Math.ceil(total / 6);
    pendingCurrentPage = Math.min(pendingCurrentPage, Math.max(1, pageCount));
    pagination.replaceChildren();
    pagination.hidden = pageCount <= 1;
    if (pageCount <= 1) {
        requestAnimationFrame(() => fitHomeZonesToPendingCard(root));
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
            renderPendingPagination(container, total, root);
        });
        pagination.appendChild(button);
    }
    requestAnimationFrame(() => fitHomeZonesToPendingCard(root));
}

let pendingCurrentPage = 1;

export function fitHomeZonesToPendingCard(root = document) {
    const pendingCard = root.querySelector('.pending-card');
    const zonesCard = root.querySelector('.home-grid > .card--list');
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

export function wireHomeZonesToggle(root = document) {
    const toggle = root.querySelector('[data-action="toggle-home-zones"]');
    if (!toggle) return;
    toggle.addEventListener('click', () => {
        homeZonesExpanded = !homeZonesExpanded;
        fitHomeZonesToPendingCard(root);
    });
}

export function observeHomeZonesLayout(root = document) {
    const pendingCard = root.querySelector('.pending-card');
    if (!pendingCard || homeZonesResizeObserver) return;
    homeZonesResizeObserver = new ResizeObserver(() => requestAnimationFrame(() => fitHomeZonesToPendingCard(root)));
    homeZonesResizeObserver.observe(pendingCard);
    window.addEventListener('resize', () => requestAnimationFrame(() => fitHomeZonesToPendingCard(root)));
}

export async function loadHomeZoneStats(root = document) {
    try {
        const all = await listCatasteFull();
        const cataste = all.filter(c => c.stato === 'confirmed');
        homeSummaryRecords = cataste.map(archiveRecordData);
        updateZoneStats(homeSummaryRecords, root);
        updateHomeSummary(root);
        renderHomeConfirmedRows(homeSummaryRecords, null, root);
    } catch (err) {
        console.error('loadHomeZoneStats:', err);
        renderHomeConfirmedRows(null, err, root);
    }
}

export function renderHomeConfirmedRows(records, error = null, root = document) {
    const table = root.querySelector('[data-list="home-confirmed"]');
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
            ? `${formatNumber(Number(record._volume), 2)} m³`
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

export function getSummaryRecords(year, month = null) {
    return (homeSummaryRecords || []).filter(record => {
        const date = new Date(record._data);
        return !Number.isNaN(date.getTime())
            && date.getFullYear() === year
            && (month === null || date.getMonth() === month);
    });
}

export function summaryVolume(records) {
    return records.reduce((total, record) => total + (Number(record._volume) || 0), 0);
}

export function renderSummaryBars(container, items) {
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

export function updateHomeSummary(root = document) {
    const titleNote = root.querySelector('[data-summary-title-note]');
    const periodLabel = root.querySelector('[data-summary-period]');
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

    root.querySelectorAll('[data-summary-mode]').forEach(button => {
        const active = button.dataset.summaryMode === summaryMode;
        button.classList.toggle('segmented-option--active', active);
        button.setAttribute('aria-pressed', String(active));
    });
    const nextButton = root.querySelector('[data-summary-step="1"]');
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
        const element = root.querySelector(`[data-summary-${name}]`);
        if (element) element.textContent = value;
    };
    setSummaryValue('volume', formatNumber(volume, 2));
    setSummaryValue('count', dataAvailable ? count.toLocaleString('it-IT') : '—');
    setSummaryValue('trunks', dataAvailable ? trunks.toLocaleString('it-IT') : '—');
    setSummaryValue('diameter', weightedDiameter.weight
        ? formatNumber(weightedDiameter.sum / weightedDiameter.weight, 1)
        : '—');

    const previousYear = summaryMode === 'year' ? summaryYear - 1 : summaryYear;
    const previousMonth = summaryMode === 'month' ? (summaryMonth + 11) % 12 : null;
    const comparisonYear = summaryMode === 'month' && summaryMonth === 0 ? summaryYear - 1 : previousYear;
    const previousVolume = dataAvailable ? summaryVolume(getSummaryRecords(comparisonYear, previousMonth)) : null;
    const trend = root.querySelector('[data-summary-volume-trend]');
    const trendNote = root.querySelector('[data-summary-volume-trend-note]');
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
    renderSummaryBars(root.querySelector('[data-chart="volume-breakdown"]'), volumeBreakdown);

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
    renderSummaryBars(root.querySelector('[data-chart="diametri"]'), dataAvailable
        ? SUMMARY_DIAMETER_BINS.map((label, index) => ({ label: String(label), value: diameterCounts[index], unit: 'tronchi' }))
        : []);
}

export function wireHomeSummaryControls(root = document) {
    root.querySelectorAll('[data-summary-mode]').forEach(button => {
        button.addEventListener('click', () => {
            summaryMode = button.dataset.summaryMode;
            updateHomeSummary(root);
        });
    });
    root.querySelectorAll('[data-summary-step]').forEach(button => {
        button.addEventListener('click', () => {
            const step = Number(button.dataset.summaryStep);
            if (summaryMode === 'month') {
                const date = new Date(summaryYear, summaryMonth + step, 1);
                summaryYear = date.getFullYear();
                summaryMonth = date.getMonth();
            } else {
                summaryYear += step;
            }
            updateHomeSummary(root);
        });
    });
    root.querySelectorAll('[data-summary-breakdown]').forEach(button => {
        button.addEventListener('click', () => {
            summaryBreakdown = button.dataset.summaryBreakdown;
            root.querySelectorAll('[data-summary-breakdown]').forEach(item => {
                const active = item === button;
                item.classList.toggle('summary-breakdown-button--active', active);
                item.setAttribute('aria-pressed', String(active));
            });
            updateHomeSummary(root);
        });
    });
    updateHomeSummary(root);
}

export function wirePendingDeletion(root = document) {
    const container = root.querySelector('[data-list="pending"]');
    if (!container) return;

    container.addEventListener('click', async event => {
        const button = event.target.closest('[data-action="delete-pending-catasta"]');
        if (!button) return;
        event.preventDefault();

        const card = button.closest('[data-catasta-id]');
        if (!card || !confirmPendingDeletion(card)) return;

        button.disabled = true;
        try {
            await deletePendingItem(card);
            await loadHomePending(root);
        } catch (err) {
            button.disabled = false;
            showError(`Eliminazione non riuscita: ${err.message}`);
        }
    });
}

export function wireHomeZoneLinks(root = document) {
    root.querySelectorAll('.zone-item[data-zona]').forEach(link => {
        link.addEventListener('click', event => {
            event.preventDefault();
            const params = new URLSearchParams({ zona: link.dataset.zona });
            window.location.href = `./archivio.html?${params}`;
        });
    });
}

