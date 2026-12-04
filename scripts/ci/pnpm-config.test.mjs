/* global process */
/**
 * Configuración de pnpm tras subir a pnpm 11 (seguimiento de celestinojbm/Fluvia#123).
 *
 * pnpm 11 dejó de leer `pnpm.overrides` de package.json y todo `.npmrc` que no
 * sea auth/registry. Los dos cambios fallan EN SILENCIO (solo un warning): un
 * override de seguridad o `engineStrict` podían desaparecer sin romper nada.
 * Estos tests preguntan a pnpm qué lee de verdad (`pnpm config get`), no qué
 * hay escrito en los ficheros.
 *
 * Uso: node --test scripts/ci/pnpm-config.test.mjs   (requiere pnpm en el PATH)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (f) => readFileSync(join(root, f), 'utf8');
const pkg = JSON.parse(read('package.json'));
const pnpmConfig = (key) =>
  JSON.parse(execFileSync('pnpm', ['config', 'get', key, '--json'], { cwd: root, encoding: 'utf8' }));

// 11.13.0 está marcada como rota en el registro («install ≥ 11.13.1»).
const MIN_PNPM = [11, 13, 1];

// Overrides de seguridad que deben seguir vigentes (ver comentarios en pnpm-workspace.yaml).
const EXPECTED_OVERRIDES = {
  'postcss@8.4.31': '^8.5.10',
  'tinypool@<2.1.2': '^2.1.2',
  'source-map-js@<1.2.2': '^1.2.2',
  'vite@>=7 <7.3.7': '>=7.3.7',
  'cross-spawn@>=7.0.0 <7.1.0': '^7.1.2',
};

function pinnedPnpm() {
  const m = /^pnpm@(\d+)\.(\d+)\.(\d+)$/.exec(pkg.packageManager ?? '');
  assert.ok(m, `packageManager debe fijar una versión exacta de pnpm, no «${pkg.packageManager}»`);
  return m.slice(1).map(Number);
}

const gte = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

test('packageManager fija pnpm >= 11.13.1', () => {
  const v = pinnedPnpm();
  assert.ok(gte(v, MIN_PNPM), `pnpm ${v.join('.')} < ${MIN_PNPM.join('.')}`);
});

test('el pnpm que corre es el fijado en packageManager', () => {
  const running = execFileSync('pnpm', ['--version'], { cwd: root, encoding: 'utf8' }).trim();
  assert.equal(running, pinnedPnpm().join('.'));
});

test('el gte de versiones compara por componente, no como texto', () => {
  assert.equal(gte([11, 13, 1], MIN_PNPM), true);
  assert.equal(gte([11, 29, 0], MIN_PNPM), true);
  assert.equal(gte([11, 13, 0], MIN_PNPM), false);
  assert.equal(gte([11, 9, 9], MIN_PNPM), false);
  assert.equal(gte([10, 33, 0], MIN_PNPM), false);
  assert.equal(gte([12, 0, 0], MIN_PNPM), true);
});

test('package.json ya no tiene campo "pnpm" (pnpm 11 lo ignora)', () => {
  assert.equal(pkg.pnpm, undefined);
});

test('pnpm lee todos los overrides de seguridad desde pnpm-workspace.yaml', () => {
  assert.deepEqual(pnpmConfig('overrides'), EXPECTED_OVERRIDES);
});

test('engineStrict y saveExact siguen activos (antes vivían en .npmrc)', () => {
  assert.equal(pnpmConfig('engineStrict'), true);
  assert.equal(pnpmConfig('saveExact'), true);
});

test('.npmrc no contiene ajustes que pnpm 11 ignoraría', () => {
  if (!existsSync(join(root, '.npmrc'))) return;
  const ignored = read('.npmrc')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith(';'))
    .filter((l) => !/^(registry|@[^:=]+:registry|\/\/[^=]+)\s*=/.test(l));
  assert.deepEqual(ignored, [], 'muévelos a pnpm-workspace.yaml');
});

test('el Dockerfile prepara el mismo pnpm que packageManager', () => {
  const m = /corepack prepare pnpm@(\S+)/.exec(read('Dockerfile'));
  assert.ok(m, 'el Dockerfile no fija pnpm con corepack');
  assert.equal(m[1], pinnedPnpm().join('.'));
});

test('CI no fija otro pnpm aparte para el audit', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.doesNotMatch(ci, /--package=pnpm@/);
  assert.match(ci, /run: pnpm audit --audit-level high/);
});

test('el gate de licencias falla cerrado si pnpm devuelve una lista vacía', () => {
  const bin = mkdtempSync(join(tmpdir(), 'fake-pnpm-'));
  try {
    // Simula el `pnpm licenses list --json` de pnpm 11 sin `-r` en la raíz: `{}`.
    const fake = join(bin, 'pnpm');
    writeFileSync(fake, '#!/bin/sh\necho "{}"\n');
    chmodSync(fake, 0o755);
    const r = spawnSync(process.execPath, ['scripts/check-licenses.mjs', '--strict'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /VACÍA/);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});
