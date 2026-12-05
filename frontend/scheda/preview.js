// Disegna la miniatura con bordo e cerchi nell’anteprima e nel PDF, senza riferimento metrico
import { editor } from '../state.js?v=a5dd6aa967c0';
import { pointsToLinearPath } from '../utils/svg-path.js?v=a5dd6aa967c0';
import { confidenceColor } from '../editor/confidence.js?v=a5dd6aa967c0';

export function renderSheetPreviewImage(root = document) {
    const preview = root.querySelector('[data-field="preview-thumb"]');
    if (!preview || !editor.W || !editor.H) return;
    preview.style.setProperty('--preview-image-ratio', `${editor.W} / ${editor.H}`);

    const svg = preview.querySelector('[data-el="preview-contour"]');
    const path = preview.querySelector('[data-el="preview-contour-path"]');
    if (svg && path) {
        svg.setAttribute('viewBox', `0 0 ${editor.W} ${editor.H}`);
        const contour = editor.contourFull.length >= 3 ? editor.contourFull : editor.contour;
        path.setAttribute('d', pointsToLinearPath(contour));
    }

    const numbersSvg = preview.querySelector('[data-el="preview-circle-numbers"]');
    if (numbersSvg) {
        numbersSvg.replaceChildren();
        numbersSvg.setAttribute('viewBox', `0 0 ${editor.W} ${editor.H}`);
        const showNumbers = preview.dataset.circleNumbers === 'true' && Number(editor.mpp) > 0;
        if (showNumbers) {
            editor.circles.forEach((circle, index) => {
                const number = document.createElementNS('http://www.w3.org/2000/svg', 'text');
                number.setAttribute('x', String(circle.x));
                number.setAttribute('y', String(circle.y));
                number.setAttribute('font-size', String(circle.r * 2 * 0.25));
                number.setAttribute('text-anchor', 'middle');
                number.setAttribute('dominant-baseline', 'central');
                number.textContent = String(index + 1);
                numbersSvg.appendChild(number);
            });
        }
    }

    const circlesLayer = preview.querySelector('[data-list="preview-circles"]');
    if (circlesLayer) {
        circlesLayer.replaceChildren();
        editor.circles.forEach(circle => {
            const color = confidenceColor(circle);
            const marker = document.createElement('div');
            marker.className = 'scheda-preview-circle';
            marker.style.setProperty('--x', `${(circle.x - circle.r) / editor.W * 100}%`);
            marker.style.setProperty('--y', `${(circle.y - circle.r) / editor.H * 100}%`);
            marker.style.setProperty('--w', `${circle.r * 2 / editor.W * 100}%`);
            marker.style.setProperty('--circle-color', color);
            circlesLayer.appendChild(marker);
        });
    }

}
