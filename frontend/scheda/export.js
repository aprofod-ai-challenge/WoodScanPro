// Export CSV e PDF della scheda archivio
import { renderPreviewDiameterPages } from '../editor/metrics-ui.js?v=a5dd6aa967c0';

export function archiveCsvValue(value) {
    const text = value == null ? '' : String(value);
    return `"${text.replaceAll('"', '""')}"`;
}

function preparePdfCircleAnnotations(root) {
    const annotations = [];
    root.querySelectorAll('.scheda-preview-thumb').forEach(thumb => {
        const circles = [...thumb.querySelectorAll('[data-list="preview-circles"] .scheda-preview-circle')];
        if (!circles.length) return;

        const existingLabels = [...thumb.querySelectorAll('[data-el="preview-circle-numbers"] text')]
            .map(label => label.textContent);
        const svgNumberLayer = thumb.querySelector('[data-el="preview-circle-numbers"]');
        if (svgNumberLayer) svgNumberLayer.style.visibility = 'hidden';
        const page = thumb.closest('.pdf-preview-page');
        if (!page) return;
        const pageRect = page.getBoundingClientRect();
        const pageIndex = [...root.querySelectorAll('.pdf-preview-page')].indexOf(page) + 1;

        circles.forEach((circle, index) => {
            const circleRect = circle.getBoundingClientRect();
            if (!circleRect.width || !circleRect.height) return;

            const color = getComputedStyle(circle).getPropertyValue('--circle-color').trim();
            const hex = color.match(/^#([\da-f]{6})$/i)?.[1];
            const fill = hex
                ? `rgba(${parseInt(hex.slice(0, 2), 16)}, ${parseInt(hex.slice(2, 4), 16)}, ${parseInt(hex.slice(4, 6), 16)}, 0.12)`
                : 'transparent';
            circle.style.setProperty('background', fill, 'important');
            circle.style.setProperty('border-width', '0.5px', 'important');

            annotations.push({
                pageIndex,
                label: existingLabels[index] || String(index + 1),
                x: circleRect.left - pageRect.left + circleRect.width / 2,
                y: circleRect.top - pageRect.top + circleRect.height / 2,
                fontSize: circleRect.width * 0.25,
                pageWidth: pageRect.width,
                pageHeight: pageRect.height,
            });
        });
    });
    return annotations;
}

function preparePdfContourAnnotations(root) {
    const annotations = [];
    root.querySelectorAll('.scheda-preview-thumb').forEach(thumb => {
        const svg = thumb.querySelector('[data-el="preview-contour"]');
        const path = svg?.querySelector('[data-el="preview-contour-path"]');
        const pathData = path?.getAttribute('d') || '';
        const { width: viewBoxWidth, height: viewBoxHeight } = svg?.viewBox?.baseVal || {};
        if (!pathData || !(viewBoxWidth > 0) || !(viewBoxHeight > 0)) return;

        const page = thumb.closest('.pdf-preview-page');
        if (!page) return;
        const pageRect = page.getBoundingClientRect();
        const thumbRect = thumb.getBoundingClientRect();
        const pageIndex = [...root.querySelectorAll('.pdf-preview-page')].indexOf(page) + 1;
        const values = pathData.match(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi)?.map(Number) || [];
        const points = [];
        for (let index = 0; index + 1 < values.length; index += 2) {
            points.push({
                x: thumbRect.left - pageRect.left + values[index] / viewBoxWidth * thumbRect.width,
                y: thumbRect.top - pageRect.top + values[index + 1] / viewBoxHeight * thumbRect.height,
            });
        }
        if (points.length < 3) return;

        const strokeWidthPx = Number.parseFloat(getComputedStyle(path).strokeWidth) || 1.5;
        svg.style.visibility = 'hidden';
        annotations.push({
            pageIndex,
            points,
            strokeWidthPx,
            pageWidth: pageRect.width,
            pageHeight: pageRect.height,
        });
    });
    return annotations;
}

function addPdfContourAnnotations(pdf, annotations) {
    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();

    for (const annotation of annotations) {
        pdf.setPage(annotation.pageIndex);
        pdf.setDrawColor(255, 59, 92);
        pdf.setLineWidth(annotation.strokeWidthPx * pageWidth / annotation.pageWidth);
        const points = annotation.points.map(point => ({
            x: point.x / annotation.pageWidth * pageWidth,
            y: point.y / annotation.pageHeight * pageHeight,
        }));
        for (let index = 0; index < points.length; index += 1) {
            const start = points[index];
            const end = points[(index + 1) % points.length];
            pdf.line(start.x, start.y, end.x, end.y);
        }
    }
}

function addPdfCircleAnnotations(pdf, annotations) {
    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();

    for (const annotation of annotations) {
        pdf.setPage(annotation.pageIndex);
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(annotation.fontSize * 0.75);
        const x = annotation.x / annotation.pageWidth * pageWidth;
        const y = annotation.y / annotation.pageHeight * pageHeight;
        pdf.setTextColor(255, 255, 255);
        pdf.text(annotation.label, x, y, { align: 'center', baseline: 'middle' });
    }
}

export function exportArchiveCsv({ record, form, metrics, circles, lengthM, reference, diameterCmFor }) {
    if (!record) return;
    const bins = new Map();
    for (const circle of circles) {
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
        record.codice, form.deposito || record.zona, form.data, form.operatore,
        form.specie || record.specie, form.assortimento, form.categoria,
        form['categoria-altro'], form.classificazione, lengthM, reference?.actual_length,
        form.formula, metrics.tronchi_count_senza_carri ?? record.circles?.length,
        metrics.tronchi_count ?? record.tronchi_count,
        metrics.volume_m3_senza_carri ?? record.volume_m3_senza_carri,
        metrics.volume_m3_con_carri ?? record.volume_m3_con_carri,
        metrics.volume_steri_con_carri ?? record.volume_steri_con_carri,
        metrics.diametro_medio_cm ?? record.diametro_medio_cm,
        metrics.pieni_vuoti_ratio ?? record.pieni_vuoti_ratio, form.note,
    ];
    const diameterRows = bins.size
        ? [...bins].sort((a, b) => a[0] - b[0]).map(([diameter, count]) => [...base, diameter, lengthM, count])
        : [[...base, '', '', '']];
    const csv = [header, ...diameterRows].map(row => row.map(archiveCsvValue).join(',')).join('\r\n');
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${String(record.codice || 'catasta').replace(/[^\w-]+/g, '_')}.csv`;
    link.click();
    URL.revokeObjectURL(url);
}

export async function exportArchivePdf(record, scope = document) {
    const pages = scope.querySelector('[data-el="archive-modal-body"] .pdf-preview-pages');
    if (!pages) return;
    const status = scope.querySelector('[data-el="archive-modal-status"]');
    const button = scope.querySelector('[data-action="archive-export-pdf"]');
    const code = String(record?.codice || 'catasta').replace(/[^\w-]+/g, '_');
    const diameterRows = [...pages.querySelectorAll('.pdf-preview-page--diametri [data-field="preview-diametri-body"] .diametri-table-row')]
        .map(row => row.outerHTML);
    const root = document.createElement('div');
    root.id = 'archive-pdf-export-root';
    const pageClone = pages.cloneNode(true);
    // Rispetta lo stato dei flag "Tabella" / "Grafico": rimuovi dalla pipeline PDF le pagine marcate hidden dai toggle
    pageClone.querySelectorAll('.pdf-preview-page[hidden]').forEach(page => page.remove());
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
        record.style.setProperty('flex', '0 0 auto', 'important');
        record.style.setProperty('justify-content', 'flex-start', 'important');
        record.style.setProperty('gap', '12px', 'important');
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
    root.appendChild(pageClone);
    document.body.appendChild(root);
    renderPreviewDiameterPages(diameterRows, root);

    if (button) button.disabled = true;
    if (status) status.textContent = 'Preparazione del PDF…';
    try {
        if (typeof window.html2pdf !== 'function') throw new Error('La libreria di esportazione PDF non è disponibile.');
        await document.fonts?.ready;
        await Promise.allSettled([...root.querySelectorAll('img')].map(image => image.decode?.()));
        const contourAnnotations = preparePdfContourAnnotations(root);
        const circleAnnotations = preparePdfCircleAnnotations(root);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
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
        const pdf = await worker.toPdf().get('pdf');
        addPdfContourAnnotations(pdf, contourAnnotations);
        addPdfCircleAnnotations(pdf, circleAnnotations);
        await pdf.save(`${code}.pdf`);
        if (status) status.textContent = 'PDF scaricato.';
    } catch (error) {
        console.error('Esportazione PDF non riuscita:', error);
        if (status) status.textContent = `Esportazione PDF non riuscita: ${error.message}`;
    } finally {
        root.remove();
        if (button) button.disabled = false;
    }
}

