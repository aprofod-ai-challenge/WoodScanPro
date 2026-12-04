// Sidebar: unico file sorgente per tutte le pagine.

const NAV = [
    { page: 'home',         href: './home.html',         icon: 'home',         label: 'Home',        labelCompact: 'Home' },
    { page: 'elaborazione', href: './elaborazione.html', icon: 'fact_check',   label: 'Da elaborare', labelCompact: 'Elabora', badge: true },
    { page: 'archivio',     href: './archivio.html',     icon: 'inventory_2',  label: 'Archivio',    labelCompact: 'Archivio' },
    { page: 'statistiche',  href: './statistiche.html',  icon: 'bar_chart',    label: 'Statistiche', labelCompact: 'Statistiche' },
    { page: 'debug',        href: './debug.html',        icon: 'science',      label: 'Debug foto',  labelCompact: 'Debug' },
];

function fullSidebar(activePage) {
    const items = NAV.map(n => {
        const active = n.page === activePage;
        const cls = active ? 'nav-item nav-item--active' : 'nav-item';
        const iconCls = active ? 'icon icon--filled' : 'icon';
        const badge = n.badge ? '<span class="nav-item-badge" data-field="pending-badge">—</span>' : '';
        return `
            <a href="${n.href}" class="${cls}">
                <span class="${iconCls}">${n.icon}</span>
                ${n.label}
                ${badge}
            </a>`;
    }).join('');

    return `
        <div class="sidebar-header">
            <img class="sidebar-logo-image" src="../assets/aprofod-logo.png" alt="Agenzia provinciale delle foreste demaniali">
        </div>
        <nav class="sidebar-nav">${items}</nav>
        <div class="sidebar-footer">
            <div class="sidebar-user">
                <div class="sidebar-user-avatar">A</div>
                <div class="sidebar-user-info">
                    <span class="sidebar-user-name">APROFOD</span>
                    <span class="sidebar-user-role">Responsabile di zona</span>
                </div>
            </div>
        </div>`;
}

function compactSidebar(activePage) {
    const items = NAV.map(n => {
        const active = n.page === activePage;
        const cls = active ? 'nav-item nav-item--compact nav-item--active' : 'nav-item nav-item--compact';
        const iconCls = active ? 'icon icon--lg icon--filled' : 'icon icon--lg';
        return `
            <a href="${n.href}" class="${cls}">
                <span class="${iconCls}">${n.icon}</span>
                ${n.labelCompact}
            </a>`;
    }).join('');

    return `
        <img class="sidebar-logo-image sidebar-logo-image--compact" src="../assets/aprofod-symbol.png" alt="Agenzia provinciale delle foreste demaniali">
        ${items}
        <div class="sidebar-footer">
            <div class="sidebar-user-compact">FR</div>
        </div>`;
}

export function injectSidebar(pageRoot) {
    const root = pageRoot ?? document;
    const activePage = pageRoot?.dataset?.page ?? document.querySelector('[data-page]')?.dataset.page ?? '';
    for (const aside of root.querySelectorAll('aside[data-sidebar]')) {
        const compact = aside.hasAttribute('data-sidebar-compact');
        aside.classList.add('sidebar');
        if (compact) aside.classList.add('sidebar--compact');
        aside.innerHTML = compact ? compactSidebar(activePage) : fullSidebar(activePage);
    }
}
