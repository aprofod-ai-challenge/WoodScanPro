// Adatta i dati API all’editor e salva le modifiche della catasta
import { editor } from '../state.js?v=a5dd6aa967c0';
import { patchCatasta, fitContour } from '../api.js?v=a5dd6aa967c0';
import { renderContour, updateMetricsFromCircles } from './render.js?v=a5dd6aa967c0';
import { requestEstimate } from './estimate.js?v=a5dd6aa967c0';
import { showWarning } from '../utils/feedback.js?v=a5dd6aa967c0';

export const SCHEDA_FIELDS = new Set([
    'zona', 'latitudine', 'longitudine',
    'operatore', 'data', 'specie', 'assortimento',
    'categoria', 'categoria_altro', 'classificazione',
    'n_carri', 'note',
    'volume_m3_con_carri', 'volume_m3_senza_carri',
    'volume_mst_con_carri', 'volume_mst_senza_carri',
    'volume_unitario_m3',
    'n_tronchi_con_carri', 'n_tronchi_senza_carri',
    'diametro_medio_cm', 'pieni_vuoti_ratio',
    'stato', 'confirmed_at',
]);

function normalizeCoordinate(field, value) {
    if (value == null || String(value).trim() === '') return null;
    const number = Number(String(value).trim().replace(',', '.'));
    const max = field === 'latitudine' ? 90 : 180;
    if (!Number.isFinite(number) || Math.abs(number) > max) {
        const label = field === 'latitudine' ? 'La latitudine' : 'La longitudine';
        throw new Error(`${label} deve essere un numero compreso tra ${-max} e ${max}.`);
    }
    return number;
}

export function savePatch(codice, payload) {
    const out = {};
    const metadata = {};

    for (const [k, v] of Object.entries(payload || {})) {
        if (k === 'lunghezza_tronchi' || k === 'lunghezza') {
            metadata.lunghezza = v;
        } else if (SCHEDA_FIELDS.has(k)) {
            metadata[k] = k === 'latitudine' || k === 'longitudine'
                ? normalizeCoordinate(k, v)
                : v;
        } else if (k === 'circles') {
            out.cerchi = (v || []).map(c => ({
                cx: c.x, cy: c.y, radius: c.r,
                confidence: c.confidence ?? null,
                confidence_confirmed: !!c.confidence_confirmed,
                diametro: c.diametro ?? null,
            }));
        } else if (k === 'cerchi') {
            out.cerchi = v;
        } else if (k === 'contour') {
            out.contour = (v || []).map(p =>
                Array.isArray(p) ? { x: p[0], y: p[1] } : p
            );
        } else if (k === 'reference_measurement') {
            out.reference_measurement = v;
        } else if (k === 'scheda_dati' && v && typeof v === 'object') {
            for (const [sk, sv] of Object.entries(v)) {
                if (sk === 'lunghezza_tronchi') metadata.lunghezza = sv;
                else if (SCHEDA_FIELDS.has(sk)) {
                    metadata[sk] = sk === 'latitudine' || sk === 'longitudine'
                        ? normalizeCoordinate(sk, sv)
                        : sv;
                }
            }
        }
    }

    if (Object.keys(metadata).length) out.metadata = metadata;
    return patchCatasta(codice, out);
}

export function adaptCatastaFromBackend(c) {
    let referenceMeasurement = c.reference_measurement || null;
    if (typeof referenceMeasurement === 'string') {
        try {
            referenceMeasurement = JSON.parse(referenceMeasurement);
        } catch {
            referenceMeasurement = null;
        }
    }
    const circleRows = Array.isArray(c.cerchi) ? c.cerchi : (c.circles || []);
    const contour = (c.contour || []).map(point => Array.isArray(point)
        ? [Number(point[0]), Number(point[1])]
        : [Number(point.x), Number(point.y)]
    ).filter(point => point.every(Number.isFinite));
    return {
        ...c,
        id: c.codice,
        circles: circleRows.map(k => ({
            x: k.cx ?? k.x,
            y: k.cy ?? k.y,
            r: k.radius ?? k.r,
            confidence: k.confidence ?? null,
            confidence_confirmed: !!(k.confidence_confirmed ?? k.confidenceConfirmed),
            diametro: k.diametro ?? null,
        })),
        contour,
        contour_full: null,
        contour_indices: [],
        contour_manual: false,
        lunghezza_tronchi: c.lunghezza ?? 4,
        n_carri: c.n_carri || 0,
        reference_measurement: referenceMeasurement,
        stitched_width: Number(c.stitched_width) || 0,
        stitched_height: Number(c.stitched_height) || 0,
        has_stitched: c.has_stitched ?? !!c.stitched_key,
        has_thumbnail: c.has_thumbnail ?? !!c.stitched_key,
    };
}

export async function doPatchCircles(root = document) {
    const indicator = root.querySelector('[data-el="contour-updating"]');
    if (indicator) indicator.hidden = false;
    try {
        // Ricalcola il bordo con almeno 3 cerchi e dimensioni valide; altrimenti mantiene quello attuale
        let refittedContour = null;
        if (editor.circles.length >= 3 && editor.W && editor.H) {
            const circlesPayload = editor.circles.map(c => ({
                cx: c.x, cy: c.y, radius: c.r,
            }));
            try {
                const contour = await fitContour(circlesPayload, [editor.H, editor.W]);
                refittedContour = contour.map(p => [p.x, p.y]);
            } catch (err) {
                console.warn('/fit-contour fallita, salvo solo i cerchi:', err);
                showWarning('I cerchi sono stati salvati, ma il contorno non è stato aggiornato. È rimasto quello precedente.');
            }
        } else {
            showWarning('Il contorno non è stato aggiornato: servono almeno tre cerchi e dimensioni immagine disponibili. È rimasto quello precedente.');
        }

        const payload = {
            circles: editor.circles.map(c => ({
                x: c.x, y: c.y, r: c.r,
                confidence: c.confidence ?? null,
                confidence_confirmed: !!c.confidenceConfirmed,
                modified: !!c.modified,
            })),
        };
        if (refittedContour) payload.contour = refittedContour;
        await savePatch(editor.id, payload);

        if (refittedContour) {
            editor.contour = refittedContour;
            editor.contourFull = refittedContour.slice();
            editor.contourIndices = [];
            editor.contourManual = false;
            editor.contourSelectedIdx = -1;
            renderContour(root);
            updateMetricsFromCircles(root);
            requestEstimate({ root });
        }
    } catch (err) {
        console.error('PATCH failed', err);
        showWarning(`Salvataggio dei cerchi non riuscito: ${err.message}`);
    } finally {
        if (indicator) indicator.hidden = true;
    }
}

export function schedulePatch({ immediate = false, root = document } = {}) {
    clearTimeout(editor.patchTimer);
    if (immediate) {
        doPatchCircles(root);
    } else {
        editor.patchTimer = setTimeout(() => doPatchCircles(root), 500);
    }
}
