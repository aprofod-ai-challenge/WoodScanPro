// Formatter numerici e temporali per etichette UI
export function formatNumber(n, decimals = 1) {
    if (n === null || n === undefined) return '—';
    return n.toLocaleString('it-IT', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

export function formatVolumeMeasures(volumeM3, volumeSteri) {
    if (volumeM3 == null && volumeSteri == null) return '—';
    const m3 = volumeM3 == null ? '—' : formatNumber(Number(volumeM3), 2);
    const mst = volumeSteri == null ? '—' : formatNumber(Number(volumeSteri), 2);
    return `${m3} m³ · ${mst} mst`;
}

export function formatCubicMeters(volumeM3) {
    return volumeM3 == null ? '—' : `${formatNumber(Number(volumeM3), 2)} m³`;
}

export function formatSteri(volumeSteri) {
    return volumeSteri == null ? '—' : `${formatNumber(Number(volumeSteri), 2)} mst`;
}

export function timeAgo(iso) {
    try {
        const d = new Date(iso);
        const diffMin = Math.round((Date.now() - d.getTime()) / 60000);
        if (diffMin < 1) return 'adesso';
        if (diffMin < 60) return `${diffMin} min fa`;
        if (diffMin < 1440) return `${Math.round(diffMin / 60)} h fa`;
        return d.toLocaleDateString('it-IT', { day: 'numeric', month: 'short' });
    } catch {
        return '';
    }
}
