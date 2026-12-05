// Classificazione della confidence di un cerchio.
export const CONFIDENCE_COLORS = {
    high: '#22a06b',
    medium: '#e69524',
    low: '#d64545',
    none: '#87919b',
};

/**
 * Livello confidence del cerchio: 'high' | 'medium' | 'low' | 'none'.
 * - Cerchi aggiunti a mano o con confidence confermata → 'high'.
 * - Soglia: ≥0.85 'high', ≥0.65 'medium', <0.65 'low'.
 */
export function confidenceLevel(circle) {
    if (circle.confidenceConfirmed) return 'high';
    if (circle.confidence == null) return 'none';
    if (circle.confidence >= 0.85) return 'high';
    if (circle.confidence >= 0.65) return 'medium';
    return 'low';
}

// Suffisso classe CSS per `.tronco--confidence-<level>` (vuoto se 'none')
export function confidenceClass(circle) {
    const level = confidenceLevel(circle);
    return level === 'none' ? '' : ` tronco--confidence-${level}`;
}

// Hex del colore dal livello confidence
export function confidenceColor(circle) {
    return CONFIDENCE_COLORS[confidenceLevel(circle)];
}
