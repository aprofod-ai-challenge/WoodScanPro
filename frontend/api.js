/* ------------------------------------------------------------------
   Client API per il backend WoodVision.

   Hardcoded su http://127.0.0.1:8000 perché per ora giriamo in locale
   (Fase B/C). Quando migreremo al backend deployato (Fase 5), questo
   sarà il punto unico da aggiornare.
   ------------------------------------------------------------------ */

const API_BASE = 'http://127.0.0.1:8000';

/* ============================================================
   Helper interno
   ============================================================ */

async function request(path, options = {}) {
    const res = await fetch(`${API_BASE}${path}`, options);
    if (!res.ok) {
        let detail;
        try {
            const body = await res.json();
            detail = body.detail || JSON.stringify(body);
        } catch {
            detail = res.statusText;
        }
        throw new Error(`[${res.status}] ${detail}`);
    }
    // 204 No Content o 202 senza body JSON
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
        return res.json();
    }
    return null;
}

/* ============================================================
   Cataste
   ============================================================ */

export async function listCataste(filters = {}) {
    const params = new URLSearchParams();
    if (filters.stato) {
        for (const s of filters.stato) params.append('stato', s);
    }
    if (filters.zona) params.set('zona', filters.zona);
    if (filters.categoria) params.set('categoria', filters.categoria);
    if (filters.specie) params.set('specie', filters.specie);
    const qs = params.toString();
    return request(`/cataste${qs ? '?' + qs : ''}`);
}

export async function getCatasta(id) {
    return request(`/cataste/${id}`);
}

export async function deleteCatasta(id) {
    return request(`/cataste/${id}`, { method: 'DELETE' });
}

export async function refreshCatastaConfidence(id) {
    return request(`/cataste/${id}/refresh-confidence`, { method: 'POST' });
}

/**
 * Debug: crea una catasta da immagine (salta stitching). Sincrono: ritorna
 * solo quando predict + fit-circles sono finiti → catasta `ready_to_review`.
 */
export async function uploadDebugImage({ file, codice, zona }) {
    const fd = new FormData();
    fd.append('image', file);
    fd.append('codice', codice);
    if (zona) fd.append('zona', zona);
    return request('/cataste/debug-image', { method: 'POST', body: fd });
}

/** Scarica il tar da R2, estrae i file e crea la Catasta locale. */
export async function importFromCloudflare(codice) {
    return request('/cataste/import-from-cloudflare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ codice }),
    });
}

export async function uploadVideo({ file, codice, zona, calibration, orientation }) {
    const fd = new FormData();
    fd.append('video', file);
    fd.append('codice', codice);
    if (zona) fd.append('zona', zona);
    // Sidecar opzionali per lo Stitcher (calibration lente + orientation IMU).
    // Se presenti il backend li valida (schema + risoluzione) e li salva
    // accanto al video come {id}.calibration.json / {id}.orientation.json.
    if (calibration) fd.append('calibration', calibration);
    if (orientation) fd.append('orientation', orientation);
    return request('/cataste', { method: 'POST', body: fd });
}

export async function patchCatasta(id, payload) {
    return request(`/cataste/${id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
    });
}

export async function startProcessing(id) {
    return request(`/cataste/${id}/process`, { method: 'POST' });
}

/**
 * Apre uno stream SSE sui progressi di elaborazione.
 * Ritorna un `EventSource`: il chiamante registra `onmessage` e `onerror`.
 */
export function openEventStream(id) {
    return new EventSource(`${API_BASE}/cataste/${id}/events`);
}

/**
 * Finalizza la catasta e calcola il volume.
 * `measurement` è { start_x, start_y, end_x, end_y, actual_length } —
 * per oggi usiamo una misura dummy (TODO: UI set-scale).
 */
export async function confirmCatasta(id, { measurement, lunghezza_tronchi }) {
    return request(`/cataste/${id}/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ measurement, lunghezza_tronchi }),
    });
}

/* ============================================================
   URL per file serviti dal backend (<img src=...>)
   ============================================================ */

export function thumbnailUrl(id) {
    return `${API_BASE}/cataste/${id}/thumbnail`;
}

export function stitchedUrl(id) {
    return `${API_BASE}/cataste/${id}/stitched`;
}
