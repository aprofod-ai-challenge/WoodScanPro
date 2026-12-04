// Pipeline frontend per l'elaborazione di una scansione caricata
import { stitchCatasta, predictMasks, fitCircles, fitContour, createCatasta } from '../api.js?v=a5dd6aa967c0';

export async function processScan(id, onStage = () => {}) {
    onStage({ phase: 'stitching', state: 'active', percent: 10 });
    const stitchedBlob = await stitchCatasta(id);
    onStage({ phase: 'stitching', state: 'complete', percent: 55, previewBlob: stitchedBlob });

    onStage({ phase: 'analysis', substep: 'recognition', state: 'active', percent: 55 });
    const { masks, scores } = await predictMasks(stitchedBlob);
    onStage({ phase: 'analysis', substep: 'recognition', state: 'complete', percent: 70 });

    onStage({ phase: 'analysis', substep: 'circles', state: 'active', percent: 70 });
    const circles = await fitCircles(masks, scores);
    onStage({ phase: 'analysis', substep: 'circles', state: 'complete', percent: 82 });

    onStage({ phase: 'analysis', substep: 'contour', state: 'active', percent: 82 });
    const bitmap = await createImageBitmap(stitchedBlob);
    const imageShape = [bitmap.height, bitmap.width];
    bitmap.close?.();
    let contour = [];
    if (circles.length >= 3) {
        contour = await fitContour(circles, imageShape);
        onStage({ phase: 'analysis', substep: 'contour', state: 'complete', percent: 90 });
    } else {
        onStage({ phase: 'analysis', substep: 'contour', state: 'skipped', percent: 90 });
    }

    onStage({ phase: 'analysis', state: 'complete', percent: 90 });
    onStage({ phase: 'saving', state: 'active', percent: 90 });
    const catasta = await createCatasta({
        codice: id,
        stitchedBlob,
        metadata: { n_tronchi: circles.length },
        contour,
        cerchi: circles.map(c => ({
            cx: c.cx, cy: c.cy, radius: c.radius,
            confidence: c.confidence ?? null,
            diametro: null,
        })),
    });
    onStage({ phase: 'saving', state: 'complete', percent: 100 });
    return catasta;
}
