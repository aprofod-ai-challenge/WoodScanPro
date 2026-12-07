#!/usr/bin/env node
/*
 * Aggiorna i parametri ?v= del frontend usando un hash dei file JS e CSS.
 * Uso: node backend/scripts/build-cache.mjs [--dry-run]
 * Ignora frontend/vendor/.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
// Lo script sta in backend/scripts/: la root del progetto è due livelli sopra.
const PROJECT_ROOT = dirname(dirname(SCRIPT_DIR));
const FRONTEND = join(PROJECT_ROOT, 'frontend');
const DRY_RUN = process.argv.includes('--dry-run');

function walk(dir) {
    const out = [];
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        const s = statSync(full);
        if (s.isDirectory()) out.push(...walk(full));
        else out.push(full);
    }
    return out;
}

const allFiles = walk(FRONTEND);

// Calcola l’hash dai file JavaScript e CSS, esclusa la cartella vendor
const hashable = allFiles
    .filter(f => /\.(js|css)$/.test(f))
    .filter(f => !f.includes(`${FRONTEND}/vendor/`))
    .sort();

// Ignora i tag ?v= nel calcolo per mantenere stabile l’hash tra esecuzioni
const STRIP = /\?v=[A-Za-z0-9_.\-]+/g;
const h = createHash('sha256');
for (const f of hashable) {
    h.update(relative(FRONTEND, f));
    h.update('\0');
    const content = readFileSync(f, 'utf8').replace(STRIP, '');
    h.update(content);
    h.update('\0');
}
const HASH = h.digest('hex').slice(0, 12);
console.log(`[build-cache] hash = ${HASH}  (da ${hashable.length} file)`);

// File in cui riscrivere i ?v=...: .js e .html del frontend
const targets = allFiles.filter(f => /\.(js|html)$/.test(f));

// Aggiorna i riferimenti ?v=, preservando le virgolette e ignorando vendor/
const RE = /(["'`])([^"'`?\s]+)\?v=([A-Za-z0-9_.\-]+)\1/g;

let touched = 0;
let occurrences = 0;

for (const file of targets) {
    const before = readFileSync(file, 'utf8');
    let changed = false;
    const after = before.replace(RE, (m, q, path, oldTag) => {
        if (path.includes('/vendor/')) return m;
        occurrences += 1;
        if (oldTag === HASH) return m;
        changed = true;
        return `${q}${path}?v=${HASH}${q}`;
    });
    if (changed) {
        touched += 1;
        if (DRY_RUN) {
            console.log(`  [would patch] ${relative(PROJECT_ROOT, file)}`);
        } else {
            writeFileSync(file, after);
            console.log(`  [patched]     ${relative(PROJECT_ROOT, file)}`);
        }
    }
}

console.log(`[build-cache] ${occurrences} riferimenti trovati, ${touched} file ${DRY_RUN ? 'da aggiornare' : 'aggiornati'}.`);
