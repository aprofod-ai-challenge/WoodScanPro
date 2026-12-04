// Gestisce metriche e distribuzione dei diametri nell’editor e nell’anteprima PDF
import { editor } from '../state.js?v=a5dd6aa967c0';
import { setText } from '../utils/dom.js?v=a5dd6aa967c0';
import { formatNumber } from '../utils/format.js?v=a5dd6aa967c0';

export function renderFillEmptyRatio(ratio, root = document) {
    if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) {
        setText(root, 'pieni-vuoti-ratio', '—');
        setText(root, 'pieni-vuoti-percent', '—');
        root.querySelector('[data-field="pieni-bar"]')?.style.setProperty('--p', '0%');
        setText(root, 'preview-pieni', '—');
        root.querySelector('[data-field="preview-pieni-bar"]')?.style.setProperty('--p', '0%');
        return;
    }

    const pieniPercent = Math.round(ratio * 100);
    setText(root, 'pieni-vuoti-ratio', formatNumber(ratio, 2));
    setText(root, 'pieni-vuoti-percent', `${pieniPercent}% pieni · ${100 - pieniPercent}% vuoti`);
    const barPercent = Math.max(0, Math.min(100, pieniPercent));
    root.querySelector('[data-field="pieni-bar"]')?.style.setProperty('--p', `${barPercent}%`);
    setText(root, 'preview-pieni', formatNumber(ratio, 2));
    root.querySelector('[data-field="preview-pieni-bar"]')?.style.setProperty('--p', `${barPercent}%`);
}

export function renderDiametriTable(circleDiameters, root = document) {
    const formBody = root.querySelector('[data-field="form-diametri-body"]');
    if (!formBody) return;

    if (!circleDiameters || circleDiameters.length === 0) {
        formBody.innerHTML = `<div class="diametri-empty">Imposta il riferimento per vedere la distribuzione dei diametri.</div>`;
        renderDiametriChart([], root.querySelector('[data-field="form-diametri-chart"]'));
        renderDiametriChart([], root.querySelector('[data-field="preview-diametri-chart"]'));
        renderPreviewDiameterPages([], root);
        return;
    }

    const bins = new Map();
    for (const { id, diameter } of circleDiameters) {
        const bin = Math.round(diameter * 10) / 10;
        if (!bins.has(bin)) bins.set(bin, []);
        bins.get(bin).push(id);
    }

    const length = editor.lengthM || 4;
    const groups = [...bins.keys()]
        .sort((a, b) => a - b)
        .map(diameter => ({ diameter, ids: bins.get(diameter) }));
    const formRows = groups.map(({ diameter, ids }) => `
            <div class="diametri-table-row">
                <span>${formatNumber(diameter, 1)}</span>
                <span>${formatNumber(length, 2)}</span>
                <span>${ids.length}</span>
            </div>
        `);
    formBody.innerHTML = formRows.join('');

    // Grafico gaussiano: usa i diametri grezzi
    const rawDiameters = circleDiameters.map(c => Number(c.diameter)).filter(Number.isFinite);
    renderDiametriChart(rawDiameters, root.querySelector('[data-field="form-diametri-chart"]'));
    renderDiametriChart(rawDiameters, root.querySelector('[data-field="preview-diametri-chart"]'));

    const previewThumb = root.querySelector('[data-field="preview-thumb"]');
    const includeCircleIds = previewThumb?.dataset.circleNumbers === 'true';
    const previewRows = groups.map(({ diameter, ids }) => {
        const idList = ids.join(', ');
        return `
                <div class="diametri-table-row">
                    <span>${formatNumber(diameter, 1)}</span>
                    <span>${formatNumber(length, 2)}</span>
                    <span>${ids.length}</span>
                    ${includeCircleIds ? `<span>${idList}</span>` : ''}
                </div>
            `;
    });
    renderPreviewDiameterPages(previewRows, root);
}

// Disegna la curva dei diametri o segnala se i dati sono insufficienti
export function renderDiametriChart(diameters, container) {
    if (!container) return;
    const values = (diameters || []).map(Number).filter(v => Number.isFinite(v) && v > 0);
    if (values.length < 2) {
        container.innerHTML = `<div class="diametri-empty">${
            values.length === 0
                ? 'Imposta il riferimento per vedere la curva dei diametri.'
                : 'Servono almeno due tronchi misurati per stimare la distribuzione.'
        }</div>`;
        return;
    }

    const n = values.length;
    const mean = values.reduce((sum, v) => sum + v, 0) / n;
    const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / Math.max(1, n - 1);
    const std = Math.sqrt(Math.max(variance, 1e-6));
    const minVal = Math.min(...values);
    const maxVal = Math.max(...values);
    // Intervallo asse X: ±3σ attorno alla media, esteso ai valori reali se sforano
    const xMin = Math.max(0, Math.min(mean - 3 * std, minVal - std));
    const xMax = Math.max(mean + 3 * std, maxVal + std);
    const peak = 1 / (std * Math.sqrt(2 * Math.PI));

    const viewW = 600;
    const viewH = 260;
    const padL = 48, padR = 16, padT = 16, padB = 36;
    const plotW = viewW - padL - padR;
    const plotH = viewH - padT - padB;
    const xPx = v => padL + ((v - xMin) / (xMax - xMin)) * plotW;
    const yPx = p => padT + plotH - (p / peak) * plotH;

    const samples = 120;
    const path = [];
    for (let i = 0; i <= samples; i += 1) {
        const x = xMin + (xMax - xMin) * (i / samples);
        const z = (x - mean) / std;
        const p = Math.exp(-0.5 * z * z) / (std * Math.sqrt(2 * Math.PI));
        path.push(`${i === 0 ? 'M' : 'L'}${xPx(x).toFixed(2)},${yPx(p).toFixed(2)}`);
    }
    const area = `${path.join(' ')} L${xPx(xMax).toFixed(2)},${(padT + plotH).toFixed(2)} L${xPx(xMin).toFixed(2)},${(padT + plotH).toFixed(2)} Z`;

    // Tick su asse X: 5 divisioni
    const ticks = 5;
    const tickMarks = [];
    for (let i = 0; i <= ticks; i += 1) {
        const v = xMin + ((xMax - xMin) * i) / ticks;
        const x = xPx(v);
        tickMarks.push(`<line x1="${x}" y1="${padT + plotH}" x2="${x}" y2="${padT + plotH + 4}" stroke="#B0BAB2" stroke-width="1"/>`);
        tickMarks.push(`<text x="${x}" y="${padT + plotH + 18}" text-anchor="middle" font-size="11" fill="#6B7570">${v.toFixed(0)}</text>`);
    }
    // Linee verticali media, media±σ
    const refs = [
        { v: mean - std, dash: '3,3', label: 'μ−σ' },
        { v: mean, dash: null, label: 'μ' },
        { v: mean + std, dash: '3,3', label: 'μ+σ' },
    ].map(ref => {
        const x = xPx(ref.v);
        const color = ref.dash ? '#B0BAB2' : '#3C5E45';
        return `
            <line x1="${x}" y1="${padT}" x2="${x}" y2="${padT + plotH}" stroke="${color}" stroke-width="${ref.dash ? 1 : 1.5}" ${ref.dash ? `stroke-dasharray="${ref.dash}"` : ''}/>
            <text x="${x}" y="${padT - 4}" text-anchor="middle" font-size="10" fill="${color}" font-weight="600">${ref.label}</text>
        `;
    }).join('');

    container.innerHTML = `
        <svg viewBox="0 0 ${viewW} ${viewH}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Curva gaussiana dei diametri">
            <!-- box plot area -->
            <line x1="${padL}" y1="${padT + plotH}" x2="${viewW - padR}" y2="${padT + plotH}" stroke="#B0BAB2" stroke-width="1"/>
            ${tickMarks.join('')}
            <path d="${area}" fill="#3C5E45" fill-opacity="0.12"/>
            <path d="${path.join(' ')}" fill="none" stroke="#3C5E45" stroke-width="2"/>
            ${refs}
            <text x="${viewW / 2}" y="${viewH - 6}" text-anchor="middle" font-size="11" fill="#6B7570">Diametro (cm)</text>
        </svg>
        <div style="text-align:center; font-size:12px; color:#6B7570; margin-top:4px;">
            μ = ${formatNumber(mean, 1)} cm · σ = ${formatNumber(std, 1)} cm · N = ${n}
        </div>
    `;
}

// Collega i toggle di tabella e grafico al form e alla preview PDF. Entrambi attivi all’apertura; lo stato non viene salvato
export function wireDiametriToggles(root = document) {
    const toggles = root.querySelector('[data-field="diametri-toggles"]');
    if (!toggles || toggles.dataset.wired === '1') return;
    toggles.dataset.wired = '1';

    const applyVisibility = () => {
        const tabellaOn = !!root.querySelector('[data-field="toggle-tabella-diametri"]:checked');
        const graficoOn = !!root.querySelector('[data-field="toggle-grafico-diametri"]:checked');

        // Form: nascondi/mostra tabella e grafico
        const formTable = root.querySelector('[data-field="form-diametri"]');
        const formChart = root.querySelector('[data-field="form-diametri-chart"]');
        if (formTable) formTable.hidden = !tabellaOn;
        if (formChart) formChart.hidden = !graficoOn;

        // Preview PDF: nascondi/mostra le pagine corrispondenti e rinumera
        const container = root.querySelector('.pdf-preview-pages');
        if (container) {
            const pages = [...container.children];
            pages.forEach(page => {
                if (page.classList.contains('pdf-preview-page--diametri')) page.hidden = !tabellaOn;
                else if (page.classList.contains('pdf-preview-page--grafico')) page.hidden = !graficoOn;
            });
            renumberPreviewPages(root);
        }
    };

    toggles.addEventListener('change', applyVisibility);
    applyVisibility();
}

function renumberPreviewPages(root) {
    const container = root.querySelector('.pdf-preview-pages');
    if (!container) return;
    const visible = [...container.children].filter(page => !page.hidden);
    const total = visible.length;
    setText(root, 'preview-page-count', `PDF · ${total} pagin${total === 1 ? 'a' : 'e'} A4`);
    visible.forEach((page, index) => {
        const num = index + 1;
        page.setAttribute('aria-label', `Pagina ${num} di ${total}`);
        setText(page, 'pdf-preview-page-number', `Pagina ${num} di ${total}`);
    });
}

export function renderPreviewDiameterPages(rows, root = document) {
    const container = root.querySelector('.pdf-preview-pages');
    if (!container) return;
    let diameterPages = [...container.children].filter(page => page.classList.contains('pdf-preview-page--diametri'));
    if (!diameterPages.length) return;

    const template = diameterPages[0].cloneNode(true);
    diameterPages.slice(1).forEach(page => page.remove());
    diameterPages = [diameterPages[0]];
    const markupFor = row => typeof row === 'string' ? row : row.markup ?? row;
    const rowPages = [diameterPages[0]];
    let activePage = diameterPages[0];
    let body = activePage.querySelector('[data-field="preview-diametri-body"]');
    if (!body) return;
    body.replaceChildren();
    const exceedsPage = target => {
        const page = target.closest('.pdf-preview-page');
        const footer = page?.querySelector('.pdf-preview-page-number');
        const lastRow = target.lastElementChild;
        if (!page || !footer || !lastRow) return false;
        const pageRect = page.getBoundingClientRect();
        const footerRect = footer.getBoundingClientRect();
        const pageStyle = getComputedStyle(page);
        const bottomPadding = Number.parseFloat(pageStyle.paddingBottom) || 0;
        const pageGap = Number.parseFloat(pageStyle.rowGap) || 0;
        const availableBottom = pageRect.bottom - bottomPadding - footerRect.height - pageGap;
        return lastRow.getBoundingClientRect().bottom > availableBottom + 1;
    };

    // Grafico, se presente, deve restare alla fine: inserisco le nuove pagine della tabella prima di esso, non in coda al container
    const graficoPageRef = container.querySelector('.pdf-preview-page--grafico');
    for (const row of rows) {
        const rowMarkup = markupFor(row);
        body.insertAdjacentHTML('beforeend', rowMarkup);
        if (!exceedsPage(body) || body.children.length === 1) continue;

        const overflowingRow = body.lastElementChild;
        overflowingRow.remove();
        activePage = template.cloneNode(true);
        if (graficoPageRef) container.insertBefore(activePage, graficoPageRef);
        else container.appendChild(activePage);
        rowPages.push(activePage);
        body = activePage.querySelector('[data-field="preview-diametri-body"]');
        if (!body) return;
        body.replaceChildren();
        body.insertAdjacentHTML('beforeend', rowMarkup);
    }

    if (!rows.length) {
        body.innerHTML = `<div class="diametri-empty">Imposta il riferimento per vedere la distribuzione dei diametri.</div>`;
    }
    // Riapplica lo stato dei toggle (le pagine appena duplicate ereditano hidden=false) e delega il conteggio pagine a renumberPreviewPages
    const tabellaOn = root.querySelector('[data-field="toggle-tabella-diametri"]')?.checked ?? true;
    rowPages.forEach(page => { page.hidden = !tabellaOn; });
    const graficoPage = container.querySelector('.pdf-preview-page--grafico');
    if (graficoPage) {
        const graficoOn = root.querySelector('[data-field="toggle-grafico-diametri"]')?.checked ?? true;
        graficoPage.hidden = !graficoOn;
    }
    renumberPreviewPages(root);
}
