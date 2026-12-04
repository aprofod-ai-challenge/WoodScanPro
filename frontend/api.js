const API_BASE = 'http://127.0.0.1:8000';

// Helper interno
async function request(path, options = {}) {
    const res = await fetch(`${API_BASE}${path}`, options);
    if (!res.ok) {
        let detail;
        try { detail = (await res.json()).detail; } catch { detail = res.statusText; }
        throw new Error(`[${res.status}] ${detail}`);
    }
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) return res.json();
    if (ct.startsWith('image/')) return res.blob();
    return null;
}

// Richiede lo stitching della scansione su R2 e restituisce il PNG
export async function stitchCatasta(idCatasta) {
    return request('/stitch_catasta', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id_catasta: idCatasta }),
    });
}

// Rileva i tronchi e restituisce maschere e confidence
export async function predictMasks(imageBlob) {
    const fd = new FormData();
    fd.append('file', imageBlob, 'image.png');
    const res = await request('/predict', { method: 'POST', body: fd });
    return { masks: res.masks, scores: res.scores || [] };
}

// Ricava i cerchi dalle maschere di segmentazione
export async function fitCircles(masks, scores = null) {
    const res = await request('/fit-circles', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ masks, scores }),
    });
    return res.circles;
}

// Ricava il contorno della catasta dai cerchi
export async function fitContour(circles, image_shape) {
    const res = await request('/fit-contour', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ circles, image_shape }),
    });
    return res.contour;
}

// Calcolo volume e real_area per cerchio
export async function estimate(circles, contour, measurement, length) {
    return request('/estimate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ circles, contour, measurement, length }),
    });
}


// Cataste

// Lista completa delle cataste
export async function listCataste() {
    return request('/cataste');
}

// Lista cataste + cerchi + contour parsato
export async function listCatasteFull() {
    return request('/cataste/full');
}

// Dettaglio singola catasta
export async function getCatasta(codice) {
    return request(`/cataste/${encodeURIComponent(codice)}`);
}

/**
 * Crea una nuova catasta come bozza.
 * `stitchedBlob`: PNG dell'immagine stitched
 * `metadata`: oggetto con campi scheda + aggregati (zona, operatore, volume_m3_con_carri, ...)
 * `contour`: lista di {x, y} (opzionale)
 * `cerchi`: lista di cerchi (opzionale)
 * `reference_measurement`: estremi del riferimento e lunghezza reale (opzionale)
 */
export async function createCatasta({
    codice,
    stitchedBlob,
    metadata = {},
    contour = null,
    cerchi = [],
    reference_measurement = null,
}) {
    const fd = new FormData();
    fd.append('codice', codice);
    fd.append('stitched', stitchedBlob, `${codice}.png`);
    fd.append('data', JSON.stringify({ metadata, contour, cerchi, reference_measurement }));
    return request('/cataste', { method: 'POST', body: fd });
}

// Crea una bozza con immagine, dati della scheda e geometrie opzionali
export async function patchCatasta(codice, { metadata, contour, cerchi, reference_measurement } = {}) {
    const payload = {};
    if (metadata !== undefined) payload.metadata = metadata;
    if (contour !== undefined) payload.contour = contour;
    if (cerchi !== undefined) payload.cerchi = cerchi;
    if (reference_measurement !== undefined) payload.reference_measurement = reference_measurement;
    return request(`/cataste/${encodeURIComponent(codice)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
    });
}

// Cancella catasta
export async function deleteCatasta(codice) {
    return request(`/cataste/${encodeURIComponent(codice)}`, { method: 'DELETE' });
}

// Scansioni

// Lista scansioni da elaborare
export async function listScansioni() {
    const res = await request('/scansioni');
    return res.scansioni || [];
}

// Rimuove una scansione 
export async function deleteScansione(id) {
    return request(`/scansioni/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// URL del frame di anteprima per una scansione ancora da elaborare
export function scansionePreviewUrl(id) {
    return `${API_BASE}/scansioni/${encodeURIComponent(id)}/preview`;
}

// URL per visualizzazione

// URL del PNG stitched
export function stitchedUrl(codice) {
    return `${API_BASE}/cataste/${encodeURIComponent(codice)}/stitched`;
}
