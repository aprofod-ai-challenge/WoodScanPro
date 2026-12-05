export function showError(msg) {
    console.error(msg);
    alert(msg);
}

export function showWarning(msg, { duration = 10000 } = {}) {
    let banner = document.querySelector('[data-global-warning]');
    if (!banner) {
        banner = document.createElement('div');
        banner.dataset.globalWarning = '';
        banner.className = 'global-warning-banner';
        banner.setAttribute('role', 'alert');
        banner.setAttribute('aria-live', 'assertive');
        document.body.appendChild(banner);
    }
    banner.textContent = msg;
    banner.hidden = false;
    clearTimeout(banner.dismissTimer);
    if (duration > 0) {
        banner.dismissTimer = setTimeout(() => banner.remove(), duration);
    }
}
