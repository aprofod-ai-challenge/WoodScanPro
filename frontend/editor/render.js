// Aggiorna l’editor usando lo stato corrente e le metriche API. Non modifica lo stato
import { editor } from '../state.js?v=a5dd6aa967c0';
import { setText, setValue } from '../utils/dom.js?v=a5dd6aa967c0';
import {
    formatNumber,
    formatCubicMeters,
    formatSteri,
    formatVolumeMeasures,
} from '../utils/format.js?v=a5dd6aa967c0';
import { diameterCmFor, metersPerPixel } from './geometry.js?v=a5dd6aa967c0';
import { pointsToLinearPath } from '../utils/svg-path.js?v=a5dd6aa967c0';
import { renderSheetPreviewImage } from '../scheda/preview.js?v=a5dd6aa967c0';
import { confidenceLevel, confidenceClass } from './confidence.js?v=a5dd6aa967c0';

// Metriche derivate da /estimate e dal numero di carri
export function metricsFromEstimate() {
    const est = editor.estimate;
    if (!est || !Number.isFinite(est.wood_volume)) return null;
    const nCarri = Math.max(0, Math.floor(Number(editor.nCarri) || 0));
    const visibleVolume = est.wood_volume;
    const meanVolume = Number.isFinite(est.mean_log_volume) ? est.mean_log_volume : 0;
    const totalVolume = visibleVolume + nCarri * meanVolume;
    const ratio = est.wood_volume_ratio;
    const visibleSteri = ratio && ratio > 0 ? visibleVolume / ratio : null;
    const totalSteri = visibleSteri !== null && visibleVolume > 0
        ? visibleSteri * totalVolume / visibleVolume : visibleSteri;
    return {
        visibleVolume, totalVolume, meanVolume,
        visibleSteri, totalSteri,
        pieniVuoti: ratio ?? null,
        nCarri,
    };
}
import { renderFillEmptyRatio, renderDiametriTable } from './metrics-ui.js?v=a5dd6aa967c0';

export function renderCircles(root = document) {
    const container = root.querySelector('[data-list="circles"]');
    if (!container) return;
    container.innerHTML = '';
    const { W, H } = editor;
    if (!W || !H) return;
    const counts = { high: 0, medium: 0, low: 0 };
    for (const c of editor.circles) {
        const level = confidenceLevel(c);
        if (level !== 'none') counts[level] += 1;
        const d = document.createElement('div');
        d.className = 'tronco' + confidenceClass(c)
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
    setText(root, 'confidence-high-count', counts.high);
    setText(root, 'confidence-medium-count', counts.medium);
    setText(root, 'confidence-low-count', counts.low);
    renderCircleDiameters(root);
    renderSheetPreviewImage(root);
}

export function applyTransform(root = document) {
    const inner = root.querySelector('[data-el="editor-canvas-inner"]');
    if (!inner) return;
    inner.style.transform = `translate(${editor.pan.x}px, ${editor.pan.y}px) scale(${editor.zoom})`;
    setText(root, 'zoom-label', Math.round(editor.zoom * 100) + '%');
    // Ricalcola i volumi quando cambia lo zoom
    renderCircleDiameters(root);
}

// Maniglia temporanea per ridimensionare un cerchio
export function showStretchHandle(imgX, imgY, root = document) {
    const overlay = root.querySelector('[data-el="editor-overlay"]');
    if (!overlay) return;
    let h = overlay.querySelector('.tronco-handle');
    if (!h) {
        h = document.createElement('div');
        h.className = 'tronco-handle';
        overlay.appendChild(h);
    }
    updateStretchHandle(imgX, imgY, root);
}

export function updateStretchHandle(imgX, imgY, root = document) {
    const h = root.querySelector('[data-el="editor-overlay"] .tronco-handle');
    if (!h) return;
    h.style.setProperty('--hx', (imgX / editor.W * 100) + '%');
    h.style.setProperty('--hy', (imgY / editor.H * 100) + '%');
}

export function hideStretchHandle(root = document) {
    const h = root.querySelector('[data-el="editor-overlay"] .tronco-handle');
    if (h) h.remove();
}

export function renderCircleDiameters(root = document, mppOverride = null) {
    const layer = root.querySelector('[data-list="volumes"]');
    if (!layer) return;
    layer.innerHTML = '';
    if (!editor.reference) return;
    const mpp = mppOverride ?? metersPerPixel(root);
    if (!mpp) return;

    // Mostra i diametri solo quando lo zoom supera la vista d’insieme
    if (editor.fitZoom && editor.zoom <= editor.fitZoom * 1.01) return;

    const innerRect = root.querySelector('[data-el="editor-canvas-inner"]')?.getBoundingClientRect();
    if (!innerRect) return;
    const scale = innerRect.width / editor.W;

    for (const c of editor.circles) {
        const screenDiameter = c.r * 2 * scale;
        if (screenDiameter < 10) continue;

        const diameterCm = diameterCmFor(c, root, mpp);
        if (!Number.isFinite(diameterCm) || diameterCm <= 0) continue;

        // Dimensiona il testo in proporzione al cerchio, con un limite massimo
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

export function renderMeanDiameter(root = document, mppOverride = null) {
    const mpp = mppOverride ?? metersPerPixel(root);
    const diametersCm = mpp
        ? editor.circles.map(circle => diameterCmFor(circle, root, mpp)).filter(value => Number.isFinite(value) && value > 0)
        : [];
    const mean = diametersCm.length
        ? diametersCm.reduce((sum, diameter) => sum + diameter, 0) / diametersCm.length
        : null;
    const value = mean === null ? '—' : formatNumber(mean, 0);
    setText(root, 'diametro', value);
    setText(root, 'preview-diametro', value);
    setText(root, 'preview-diametro-dettaglio', value);
}

export function renderReference(root = document, mppOverride = null) {
    const layer = root.querySelector('[data-el="reference-layer"]');
    if (!layer) return;
    // Attende il caricamento dell’immagine per posizionare i marker con dimensioni valide
    if (!editor.W || !editor.H) return;
    layer.innerHTML = '';

    const draft = editor.refDraft;
    const ref = editor.reference;
    let A, B, labelMeters = null;

    if (draft && draft.start && draft.end) {
        A = draft.start; B = draft.end;
        if (draft.editing && editor.reference) labelMeters = editor.reference.actual_length;
    } else if (draft && draft.start && !draft.end) {
        A = draft.start; B = draft.cursor || null;
    } else if (ref) {
        A = { x: ref.start_x, y: ref.start_y };
        B = { x: ref.end_x, y: ref.end_y };
        labelMeters = ref.actual_length;
    } else {
        renderCircleDiameters(root, mppOverride);
        return;
    }

    // Gli estremi si trascinano solo in modalità modifica; altrimenti il riferimento resta fermo
    const isEditable = !!editor.reference && !!editor.refMode && !!editor.refDraft?.editing;
    const mA = document.createElement('div');
    mA.className = 'ref-marker';
    mA.style.setProperty('--mx', (A.x / editor.W * 100) + '%');
    mA.style.setProperty('--my', (A.y / editor.H * 100) + '%');
    if (isEditable) {
        mA.dataset.refEnd = 'start';
    }
    layer.appendChild(mA);

    if (!B) { renderCircleDiameters(root, mppOverride); return; }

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
        chip.textContent = String(labelMeters).replace('.', ',') + ' m';
        layer.appendChild(chip);
    }

    renderCircleDiameters(root, mppOverride);
}

export function updateReferenceDraftLine(point, root = document) {
    const layer = root.querySelector('[data-el="reference-layer"]');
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

export function renderContour(root = document) {
    const svg = root.querySelector('[data-el="contour-svg"]');
    const polygon = root.querySelector('[data-el="contour-polygon"]');
    const handlesGroup = root.querySelector('[data-el="contour-handles"]');
    if (!svg || !polygon || !handlesGroup) return;

    if (!editor.W || !editor.H) return;
    // viewBox in coord immagine: i punti si scrivono nel sistema nativo
    svg.setAttribute('viewBox', `0 0 ${editor.W} ${editor.H}`);

    const pts = editor.contour;
    const fullPts = editor.contourFull.length >= 3 ? editor.contourFull : pts;
    polygon.setAttribute('d', pointsToLinearPath(fullPts));

    // Crea una maniglia per ogni punto del contorno semplificato dal backend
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
    renderSheetPreviewImage(root);
}

export function updateMetricsFromCircles(root = document) {
    // Aggiorna le metriche: sidebar senza carri, scheda e anteprima con carri
    const visibleCount = editor.circles.length;
    const nCarriSafe = Math.max(0, Math.floor(Number(editor.nCarri) || 0));
    const totalCount = visibleCount + nCarriSafe;
    // Senza riferimento, nasconde il conteggio e le altre metriche
    const hasRef = !!editor.reference;
    setText(root, 'tronchi-count', hasRef ? visibleCount : '—');
    setText(root, 'preview-tronchi', totalCount);
    setText(root, 'preview-quantita-senza-carri', visibleCount || '—');
    setText(root, 'preview-quantita', totalCount || '—');
    setValue(root, 'form-quantita-senza-carri', visibleCount || '—');
    setValue(root, 'form-quantita-tronchi', totalCount || '—');

    // Ratio pieni/vuoti: letto da /estimate (wood_volume_ratio)
    const estMetrics = metricsFromEstimate();
    renderFillEmptyRatio(estMetrics?.pieniVuoti ?? null, root);

    if (editor.reference && editor.reference.actual_length) {
        setValue(root, 'form-misura-riferimento', `${String(editor.reference.actual_length).replace('.', ',')} m`);
        setText(root, 'preview-riferimento', `${String(editor.reference.actual_length).replace('.', ',')} m`);
    } else {
        setValue(root, 'form-misura-riferimento', '—');
        setText(root, 'preview-riferimento', '—');
    }

    if (!editor.mpp || editor.mpp <= 0) {
        setText(root, 'volume', '—');
        setText(root, 'diametro', '—');
        setText(root, 'preview-volume', '—');
        setText(root, 'preview-volume-dati', '—');
        setText(root, 'preview-volume-senza-carri', '—');
        setText(root, 'preview-diametro', '—');
        setText(root, 'preview-diametro-dettaglio', '—');
        setValue(root, 'form-volume-con-carri-m3', '—');
        setValue(root, 'form-volume-con-carri-mst', '—');
        setValue(root, 'form-volume-senza-carri', '—');
        setValue(root, 'form-volume-senza-carri-mst', '—');
        setValue(root, 'form-volume-unitario', '—');
        renderDiametriTable(null, root);
        return;
    }

    // Volumi e aree arrivano da /estimate. Durante il drag possono essere momentaneamente non disponibili
    const visibleVolume = estMetrics?.visibleVolume ?? null;
    const totalVolume = estMetrics?.totalVolume ?? null;
    const visibleSteri = estMetrics?.visibleSteri ?? null;
    const totalSteri = estMetrics?.totalSteri ?? null;

    // Il diametro si calcola dal raggio e dalla scala
    const circleDiameters = editor.circles
        .map((circle, index) => ({ id: index + 1, diameter: diameterCmFor(circle, root) }))
        .filter(item => Number.isFinite(item.diameter) && item.diameter > 0);
    const diametersCm = circleDiameters.map(item => item.diameter);
    const meanDiameterCm = diametersCm.length
        ? diametersCm.reduce((sum, diameter) => sum + diameter, 0) / diametersCm.length
        : null;

    const diameterText = meanDiameterCm === null ? '—' : formatNumber(meanDiameterCm, 1);
    const visibleVolumeText = visibleVolume !== null ? formatNumber(visibleVolume, 2) : '—';
    const totalVolumeText = totalVolume !== null ? formatNumber(totalVolume, 2) : '—';
    const meanVolume = estMetrics?.meanVolume ?? 0;
    const n = editor.circles.length;
    setText(root, 'volume', visibleVolumeText);
    setText(root, 'diametro', diameterText);
    setText(root, 'preview-volume', totalVolumeText);
    setText(root, 'preview-volume-senza-carri', formatVolumeMeasures(visibleVolume, visibleSteri));
    setText(root, 'preview-volume-dati', formatVolumeMeasures(totalVolume, totalSteri));
    setText(root, 'preview-diametro', diameterText);
    setText(root, 'preview-diametro-dettaglio', diameterText);
    setValue(root, 'form-volume-senza-carri', formatCubicMeters(visibleVolume));
    setValue(root, 'form-volume-senza-carri-mst', formatSteri(visibleSteri));
    setValue(root, 'form-volume-con-carri-m3', formatCubicMeters(totalVolume));
    setValue(root, 'form-volume-con-carri-mst', formatSteri(totalSteri));
    setValue(root, 'form-volume-unitario',
        n > 0 && meanVolume > 0 ? `${formatNumber(meanVolume, 3)} m³` : '—');

    renderDiametriTable(circleDiameters, root);
}
