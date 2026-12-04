// Funzioni e stato della pagina statistiche
import { listCatasteFull } from '../api.js?v=a5dd6aa967c0';
import { formatNumber } from '../utils/format.js?v=a5dd6aa967c0';
import { computeMpp } from '../editor/geometry.js?v=a5dd6aa967c0';
import { archiveRecordData, archiveDateOnly } from './archivio.js?v=a5dd6aa967c0';
import { archiveCsvValue } from '../scheda/export.js?v=a5dd6aa967c0';
export const STATS_CATEGORY_LABELS = {
    'schianti-vento': 'Legname da schianti da vento',
    'schianti-neve': 'Legname da schianti da neve',
    'ripresa-ordinaria': 'Da ripresa ordinaria',
    bostrico: 'Bostrico',
    altro: 'Altro',
    normale: 'Normale',
    azzurramento: 'Azzurramento',
};

// Liste canoniche: devono rispecchiare le opzioni nei select del form scheda
export const STATS_CATEGORIE_ALL = ['schianti-vento', 'schianti-neve', 'ripresa-ordinaria', 'bostrico', 'altro'];
export const STATS_SPECIE_ALL = ['Abete (misto con bianco)', 'Abete rosso', 'Larice', 'Faggio'];
export const STATS_ASSORTIMENTI_ALL = [
    'Tronchi da sega',
    'Paleria / sotto misure',
    'Botoli',
    'Travame',
    'Materiale uso energetico / da cippato',
];
export const STATS_DIAMETER_BINS = ['<20', '20–25', '25–30', '30–35', '35–40', '40–45', '45+'];
export let statisticsRecords = [];

export function statsCategoryLabel(value) {
    return STATS_CATEGORY_LABELS[value] || value || '';
}

export function statsFilteredRecords(root = document) {
    const from = root.querySelector('[data-stats-from]')?.value || '';
    const to = root.querySelector('[data-stats-to]')?.value || '';
    const category = root.querySelector('[data-stats-category]')?.value || '';
    const species = root.querySelector('[data-stats-species]')?.value || '';
    const assortment = root.querySelector('[data-stats-assortimento]')?.value || '';
    const zone = root.querySelector('[data-stats-zona]')?.value || '';
    const classification = root.querySelector('[data-stats-classificazione]')?.value || '';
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

export function statsArchiveHref(extra = {}, root = document) {
    const params = new URLSearchParams();
    const filters = {
        dal: root.querySelector('[data-stats-from]')?.value || '',
        al: root.querySelector('[data-stats-to]')?.value || '',
        categoria: root.querySelector('[data-stats-category]')?.value || '',
        specie: root.querySelector('[data-stats-species]')?.value || '',
        assortimento: root.querySelector('[data-stats-assortimento]')?.value || '',
        zona: root.querySelector('[data-stats-zona]')?.value || '',
        classificazione: root.querySelector('[data-stats-classificazione]')?.value || '',
        ...extra,
    };
    Object.entries(filters).forEach(([key, value]) => { if (value) params.set(key, value); });
    const query = params.toString();
    return `./archivio.html${query ? `?${query}` : ''}`;
}

export function statsGroupBy(records, keyFor, labelFor = keyFor) {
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

// Aggiunge al grafico le voci canoniche mancanti con volume zero
export function padStatsGroups(groups, canonicalKeys, labelFn = (key) => key) {
    const existing = new Set(groups.map(group => group.key));
    const padded = [...groups];
    canonicalKeys.forEach(key => {
        if (!existing.has(key)) padded.push({ key, label: labelFn(key), volume: 0, count: 0, trunks: 0 });
    });
    return padded.sort((a, b) => a.label.localeCompare(b.label, 'it'));
}

export function renderStatsRows(container, groups, filterName, root = document) {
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
        link.href = statsArchiveHref(group.key ? { [filterName]: group.key } : {}, root);
        link.title = `Apri nell’archivio: ${group.label}`;
        const top = document.createElement('div');
        top.className = 'stat-row-top';
        const label = document.createElement(filterName === 'categoria' ? 'span' : 'strong');
        if (filterName === 'categoria') {
            label.className = `badge badge--cat-${group.key}`;
        } else {
            label.className = 'stats-row-label';
        }
        label.textContent = group.label;
        const totals = document.createElement('span');
        totals.className = 'stat-row-total';
        const volume = document.createElement('strong');
        volume.textContent = `${formatNumber(group.volume, 2)} m³`;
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
        const color = filterName === 'categoria' && group.key ? ` stat-row-bar-fill--${group.key}` : '';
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

export function renderStatsMonths(records, root = document) {
    const container = root.querySelector('[data-chart="stats-months"]');
    const legend = root.querySelector('[data-stats-month-legend]');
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
        }, root);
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
            segment.className = `stacked-segment stacked-segment--${category}`;
            segment.style.setProperty('--w', String(volume || 0.01));
            segment.title = `${statsCategoryLabel(category)}: ${formatNumber(volume, 2)} m³`;
            if (month.total && volume / month.total > 0.16) segment.textContent = formatNumber(volume, 2);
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
        swatch.className = `legend-swatch legend-swatch--${category}`;
        item.append(swatch, document.createTextNode(statsCategoryLabel(category)));
        legend.appendChild(item);
    });
}

export function statsDiameterValues(records) {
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

// Mostra ogni classificazione come barra propria, con le singole prima delle composite
export function renderStatsClassifications(records, root = document) {
    const container = root.querySelector('[data-chart="stats-classifications"]');
    if (!container) return;

    const groups = new Map();
    records.forEach(record => {
        const raw = String(record._classificazione || '').trim().toUpperCase();
        if (!raw) return;
        let group = groups.get(raw);
        if (!group) {
            group = { key: raw, label: raw, volume: 0, count: 0, trunks: 0 };
            groups.set(raw, group);
        }
        group.volume += Number(record._volume) || 0;
        group.count += 1;
        group.trunks += Number(record._tronchiCount) || 0;
    });

    const sorted = [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));

    container.replaceChildren();
    if (!sorted.length) {
        container.style.gridTemplateColumns = '';
        const empty = document.createElement('p');
        empty.className = 'stats-empty';
        empty.textContent = 'Nessuna classificazione.';
        container.appendChild(empty);
        return;
    }

    container.style.gridTemplateColumns = `repeat(${sorted.length}, minmax(0, 1fr))`;
    const max = Math.max(...sorted.map(group => group.volume), 0);

    sorted.forEach(group => {
        const bar = document.createElement('a');
        bar.className = 'diameter-bar';
        bar.href = statsArchiveHref({ classificazione: group.key.toLowerCase() }, root);
        bar.title = `${group.key}: ${formatNumber(group.volume, 2)} m³ · ${group.count} ${group.count === 1 ? 'catasta' : 'cataste'} · ${group.trunks.toLocaleString('it-IT')} tronchi`;

        const value = document.createElement('span');
        value.className = 'diameter-bar-value';
        value.textContent = formatNumber(group.volume, 1);

        const fill = document.createElement('div');
        fill.className = `diameter-bar-fill${max && group.volume === max ? ' diameter-bar-fill--active' : ''}`;
        fill.style.setProperty('--h', `${max ? Math.max(3, group.volume / max * 180) : 0}px`);

        const label = document.createElement('span');
        label.className = 'classif-bar-label';
        label.textContent = group.key;

        bar.append(value, fill, label);
        container.appendChild(bar);
    });
}

export function renderStatsDiameters(records, root = document) {
    const container = root.querySelector('[data-chart="stats-diameters"]');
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
    const caption = root.querySelector('.stats-diameter-card .chart-caption');
    if (caption) caption.textContent = average === null
        ? 'Diametro della testata (cm) · nessuna misura disponibile'
        : `Diametro della testata (cm) · media ${formatNumber(average, 1)} cm`;
}

export function setStatsSelectOptions(selector, placeholder, values, selected = '', root = document) {
    const select = root.querySelector(selector);
    if (!select) return;
    select.replaceChildren(new Option(placeholder, ''));
    [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b, 'it')).forEach(value => {
        select.add(new Option(value, value));
    });
    if ([...select.options].some(option => option.value === selected)) select.value = selected;
}

export function renderStatsCategoryOptions(selected = '', root = document) {
    const select = root.querySelector('[data-stats-category]');
    if (!select) return;
    select.replaceChildren(new Option('Tutte le categorie', ''));
    const categories = [...new Set(statisticsRecords.map(record => record._categoria).filter(Boolean))]
        .sort((a, b) => statsCategoryLabel(a).localeCompare(statsCategoryLabel(b), 'it'));
    categories.forEach(value => select.add(new Option(statsCategoryLabel(value), value)));
    if ([...select.options].some(option => option.value === selected)) select.value = selected;
}

export function updateStatistics(root = document) {
    const records = statsFilteredRecords(root);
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
        const element = root.querySelector(`[data-stats-kpi="${name}"]`);
        if (element) element.textContent = value;
    };
    setValue('count', records.length.toLocaleString('it-IT'));
    setValue('volume', formatNumber(volume, 2));
    setValue('trunks', trunks.toLocaleString('it-IT'));
    setValue('diameter', Number.isFinite(diameter) && diameter > 0 ? formatNumber(diameter, 1) : '—');
    setValue('ratio', ratio === null ? '—' : `${formatNumber(ratio * 100, 1)}%`);
    setValue('voids', ratio === null ? '' : `/ ${formatNumber((1 - ratio) * 100, 1)}%`);
    root.querySelector('[data-stats-ratio-bar]')?.style.setProperty('--p', `${ratio === null ? 0 : Math.max(0, Math.min(100, ratio * 100))}%`);
    const from = root.querySelector('[data-stats-from]')?.value || '';
    const to = root.querySelector('[data-stats-to]')?.value || '';
    const itDate = value => value ? value.split('-').reverse().join('/') : '';
    const dateText = from && to ? `${itDate(from)} – ${itDate(to)}` : from ? `dal ${itDate(from)}` : to ? `fino al ${itDate(to)}` : 'tutto il periodo';
    const period = root.querySelector('[data-stats-period]');
    if (period) period.textContent = `${records.length} ${records.length === 1 ? 'catasta confermata' : 'cataste confermate'} · ${dateText}`;

    renderStatsMonths(records.filter(record => record._categoria), root);

    const categoryGroups = statsGroupBy(records, record => record._categoria, record => statsCategoryLabel(record._categoria));
    renderStatsRows(root.querySelector('[data-chart="stats-categories"]'),
        padStatsGroups(categoryGroups, STATS_CATEGORIE_ALL, statsCategoryLabel), 'categoria', root);

    const speciesGroups = statsGroupBy(records, record => record._specie);
    renderStatsRows(root.querySelector('[data-chart="stats-species"]'),
        padStatsGroups(speciesGroups, STATS_SPECIE_ALL), 'specie', root);

    const assortmentGroups = statsGroupBy(records, record => record._assortimento);
    renderStatsRows(root.querySelector('[data-chart="stats-assortimenti"]'),
        padStatsGroups(assortmentGroups, STATS_ASSORTIMENTI_ALL), 'assortimento', root);

    renderStatsClassifications(records, root);
    renderStatsDiameters(records, root);
}

export async function initStatistics(root = document) {
    const status = root.querySelector('[data-stats-status]');
    try {
        statisticsRecords = (await listCatasteFull()).filter(c => c.stato === 'confirmed').map(archiveRecordData);
        const dates = statisticsRecords.map(archiveDateOnly).filter(Boolean).sort();
        const from = root.querySelector('[data-stats-from]');
        const to = root.querySelector('[data-stats-to]');
        if (from && dates.length) from.value = dates[0];
        if (to && dates.length) to.value = dates.at(-1);
        renderStatsCategoryOptions('', root);
        setStatsSelectOptions('[data-stats-species]', 'Tutte le specie', statisticsRecords.map(record => record._specie), '', root);
        setStatsSelectOptions('[data-stats-assortimento]', 'Tutti gli assortimenti', statisticsRecords.map(record => record._assortimento), '', root);
        setStatsSelectOptions('[data-stats-zona]', 'Tutti i depositi', statisticsRecords.map(record => record._zona), '', root);
        const classificationSelect = root.querySelector('[data-stats-classificazione]');
        if (classificationSelect) {
            classificationSelect.replaceChildren(new Option('Tutte', ''));
            const classificationKeys = [...new Set(statisticsRecords
                .map(record => String(record._classificazione || '').trim().toUpperCase())
                .filter(Boolean))]
                .sort((a, b) => a.length - b.length || a.localeCompare(b));
            classificationKeys.forEach(key => classificationSelect.add(new Option(key, key.toLowerCase())));
        }

        ['[data-stats-from]', '[data-stats-to]', '[data-stats-category]', '[data-stats-species]', '[data-stats-assortimento]', '[data-stats-zona]', '[data-stats-classificazione]']
            .forEach(selector => root.querySelector(selector)?.addEventListener('change', () => updateStatistics(root)));
        root.querySelector('[data-action="stats-clear"]')?.addEventListener('click', () => {
            if (from && dates.length) from.value = dates[0];
            if (to && dates.length) to.value = dates.at(-1);
            root.querySelector('[data-stats-species]').value = '';
            root.querySelector('[data-stats-assortimento]').value = '';
            root.querySelector('[data-stats-zona]').value = '';
            root.querySelector('[data-stats-classificazione]').value = '';
            root.querySelector('[data-stats-category]').value = '';
            updateStatistics(root);
        });
        root.querySelector('[data-action="stats-export"]')?.addEventListener('click', () => {
            const fields = ['codice', '_zona', '_specie', '_assortimento', '_categoria', '_classificazione', '_tronchiCount', '_volume', 'diametro_medio_cm', 'pieni_vuoti_ratio'];
            const header = ['Codice', 'Deposito', 'Specie', 'Assortimento', 'Categoria', 'Classificazione', 'Tronchi', 'Volume m³', 'Diametro medio cm', 'Pieni/vuoti'];
            const rows = statsFilteredRecords(root).map(record => fields.map(key => record[key] ?? ''));
            const csv = [header, ...rows].map(row => row.map(archiveCsvValue).join(',')).join('\r\n');
            const url = URL.createObjectURL(new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' }));
            const link = document.createElement('a');
            link.href = url;
            link.download = 'statistiche-cataste.csv';
            link.click();
            URL.revokeObjectURL(url);
        });
        updateStatistics(root);
    } catch (error) {
        if (status) status.textContent = `Statistiche non disponibili: ${error.message}`;
        root.querySelectorAll('[data-chart^="stats-"]').forEach(container => {
            container.innerHTML = '<p class="stats-empty">Archivio non raggiungibile.</p>';
        });
    }
}
