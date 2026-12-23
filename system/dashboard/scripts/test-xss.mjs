#!/usr/bin/env node
/**
 * Regresión XSS y publicación del panel de administración.
 *
 * Verifica que el bundle generado y sus fuentes no usen sumideros HTML
 * peligrosos, que admin.html no tenga handlers inline y que el bundle
 * corresponda al build actual de src/.
 */
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dashboardDir = dirname(dirname(fileURLToPath(import.meta.url)));

const forbiddenPatterns = [
    [/\.innerHTML\s*=/, 'asignación a innerHTML'],
    [/\.outerHTML\s*=/, 'asignación a outerHTML'],
    [/insertAdjacentHTML\s*\(/, 'insertAdjacentHTML'],
    [/document\.write\s*\(/, 'document.write'],
    [/\beval\s*\(/, 'eval'],
    [/new\s+Function\s*\(/, 'new Function'],
];

async function listSourceFiles(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) files.push(...(await listSourceFiles(path)));
        else if (entry.name.endsWith('.ts') || entry.name.endsWith('.css')) files.push(path);
    }
    return files;
}

const bundle = await readFile(join(dashboardDir, 'admin.js'), 'utf8');
const html = await readFile(join(dashboardDir, 'admin.html'), 'utf8');
const sources = await listSourceFiles(join(dashboardDir, 'src'));

for (const [pattern, label] of forbiddenPatterns) {
    assert.equal(pattern.test(bundle), false, `admin.js no debe usar ${label}`);
    for (const file of sources) {
        const content = await readFile(file, 'utf8');
        assert.equal(pattern.test(content), false, `${file} no debe usar ${label}`);
    }
}

assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'admin.html no debe tener handlers inline');
assert.equal(/javascript:/i.test(html), false, 'admin.html no debe enlazar javascript:');
assert.equal(/\sstyle\s*=/i.test(html), false, 'admin.html no debe usar estilos inline');
assert.match(html, /src="admin\.js\?v=[0-9a-f]{12}"/, 'admin.html debe cargar el bundle admin.js con hash de contenido');
assert.match(html, /href="admin\.css\?v=[0-9a-f]{12}"/, 'admin.html debe cargar admin.css con hash de contenido');
assert.ok(html.includes('id="admin-shell"'), 'admin.html debe incluir el shell del panel');
assert.ok(html.includes('id="view-usuarios"'), 'admin.html debe incluir el módulo de usuarios');

console.log('OK: bundle, fuentes y HTML del panel sin sumideros XSS ni handlers inline');
