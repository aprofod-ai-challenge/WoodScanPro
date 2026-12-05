// Converte una lista di punti [[x,y]] in un path SVG chiuso
export function pointsToLinearPath(pts) {
    if (pts.length < 3) return '';
    return `M ${pts.map(([x, y]) => `${x} ${y}`).join(' L ')} Z`;
}
