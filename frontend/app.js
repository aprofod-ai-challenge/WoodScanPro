// Bootstrap delle pagine frontend
import { injectSidebar } from './components/sidebar.js?v=a5dd6aa967c0';
import { loadHomePending, loadPendingBadge, loadHomeZoneStats, wirePendingModal, wireHomeSummaryControls, wireHomeZoneLinks, wireHomeStartFirst, wireHomeZonesToggle, observeHomeZonesLayout, wirePendingDeletion, wireHomeSearch } from './pages/home.js?v=a5dd6aa967c0';
import { initElaborazione } from './pages/elaborazione.js?v=a5dd6aa967c0';
import { loadArchivio } from './pages/archivio.js?v=a5dd6aa967c0';
import { initStatistics } from './pages/statistiche.js?v=a5dd6aa967c0';

document.addEventListener("DOMContentLoaded", () => {
    const pageRoot = document.querySelector("[data-page]");
    const page = pageRoot?.dataset.page;

    injectSidebar(pageRoot);

    wirePendingModal(pageRoot);
    if (page !== "home") loadPendingBadge(pageRoot);

    if (page === "home") {
        loadHomePending(pageRoot);
        loadHomeZoneStats(pageRoot);
        wireHomeSummaryControls(pageRoot);
        wireHomeZoneLinks(pageRoot);
        wireHomeStartFirst(pageRoot);
        wireHomeZonesToggle(pageRoot);
        observeHomeZonesLayout(pageRoot);
        wirePendingDeletion(pageRoot);
        wireHomeSearch(pageRoot);
    } else if (page === "elaborazione") {
        initElaborazione(pageRoot);
    } else if (page === "archivio") {
        loadArchivio(pageRoot);
    } else if (page === "statistiche") {
        initStatistics(pageRoot);
    }
});
