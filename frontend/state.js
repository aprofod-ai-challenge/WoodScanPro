// Stato globale dell'editor catasta. Mutabile: lo condividono tutti i moduli dell'editor

export const editor = {
    id: null,
    W: 0,                 // larghezza immagine stitched (px originali)
    H: 0,                 // altezza immagine stitched (px originali)
    circles: [],          // [{cid, x, y, r, selected}]
    confidenceReviewQueue: [],
    confidenceReviewIndex: -1,
    confidenceReviewActive: false,
    confidenceReviewTargetCid: null,
    nextCid: 1,
    addMode: false,       // se true, click + trascinamento disegna un cerchio
    addingCircle: null,   // {startX, startY, startClientX, startClientY, circle}
    editTrunksMode: false, // se true, i cerchi sono interattivi per drag/resize
    refMode: false,       // se true, click su canvas acquisisce i 2 punti riferimento
    contourMode: false,   // se true, mostra pallini bordo e li rende editabili
    refDraft: null,       // {start, end, cursor} durante acquisizione/modifica
    reference: null,      // {start_x, start_y, end_x, end_y, actual_length} salvato
    lengthM: 4,           // lunghezza media tronchi (da form), per volumi
    nCarri: 0,            // n° "carri" (sostegni non visibili): correzione volume
    fullscreen: false,
    zoom: 1,              // fattore di scala corrente
    pan: { x: 0, y: 0 },  // offset in px schermo
    dragging: null,       // {cid, startImgX, startImgY, origX, origY, moved}
    stretching: null,     // {cid, anchorX, anchorY, moved}  resize dal lato opposto
    refDragging: null,    // {end: 'start'|'end', moved: bool}
    contour: [],          // lista [[x, y], ...] in coord immagine
    contourFull: [],      // bordo backend completo ad alta risoluzione
    contourIndices: [],   // indice sul bordo completo per ciascun handle
    contourManual: false, // true dopo prima modifica locale (anche nel DB)
    estimate: null,       // ultimo risultato /estimate: {circles, wood_volume, wood_volume_ratio, mean_log_volume}
    contourDragging: null, // {idx, origPts: Map<i,[x,y]>, startImgX, startImgY, moved}
    contourPatchTimer: null,
    panStart: null,       // {screenX, screenY, origPanX, origPanY, moved}
    history: [],
    historyIdx: -1,
    patchTimer: null,
};
