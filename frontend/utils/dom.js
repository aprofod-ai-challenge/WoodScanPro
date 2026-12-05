// Helper DOM: seleziona per data-field e aggiorna testo/valore

export function setText(root, name, value) {
    const el = (root || document).querySelector(`[data-field="${name}"]`);
    if (el) el.textContent = value;
}

export function setValue(root, name, value) {
    const el = (root || document).querySelector(`[data-field="${name}"]`);
    if (el) el.value = value;
}
