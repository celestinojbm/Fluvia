import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '@fluvia/db/testing';
import {
  formatVeCedula,
  isValidVeCedula,
  parseVeCedula,
  VE_CEDULA_CANONICAL_RE,
} from '../src/index.js';

/**
 * #86 — cédula venezolana del cliente: parser puro y espejo TS ↔ SQL del CHECK
 * `customers_id_document_format` (migración 0078).
 */

describe('parseVeCedula — normalización', () => {
  it.each([
    ['V12345678', 'V12345678'],
    ['V-12.345.678', 'V12345678'],
    ['v 12345678', 'V12345678'],
    ['  E-81.234.567  ', 'E81234567'],
    ['e81234567', 'E81234567'],
    ['V-1', 'V1'],
    ['V 1.234.567', 'V1234567'],
    // Ceros a la izquierda (como en el RIF V-01234567-x): se quitan.
    ['V-01234567', 'V1234567'],
    ['V-00123456', 'V123456'],
  ])('%j → %j', (raw, expected) => {
    expect(parseVeCedula(raw)).toBe(expected);
  });

  it.each([
    '', // vacío
    '12345678', // sin letra: no se adivina V o E
    'J12345678', // J/G/P son RIF de personas jurídicas, no cédulas
    'G20000303',
    'P12345678',
    'V', // sin número
    'V-0', // cero no es una cédula
    'V000', // solo ceros
    'V123456789', // 9 dígitos: casi siempre un RIF pegado
    'V-12345678-9', // RIF de persona natural, no cédula
    // RIF de cédula < 10 millones: lleva un cero de relleno. Quitar el cero antes
    // de medir lo convertiría en la cédula de OTRA persona (V12345678).
    'V-01234567-8',
    'V012345678',
    'E-08123456-1',
    'V000012345678', // más de 8 dígitos aunque sean ceros
    'V00000000012345678',
    'V12345O78', // O por 0
    'V１２３４５６７８', // dígitos de ancho completo
    'V12,345,678', // coma no es separador de miles en VE
    'VE12345678',
    'V 12345678 X',
  ])('rejects %j', (raw) => {
    expect(parseVeCedula(raw)).toBeNull();
    expect(isValidVeCedula(raw)).toBe(false);
  });

  it('is idempotent: parsing the canonical output yields itself', () => {
    for (const raw of ['V-12.345.678', 'e 1', 'V-00999999', 'E 99.999.999']) {
      const once = parseVeCedula(raw)!;
      expect(once).not.toBeNull();
      expect(parseVeCedula(once)).toBe(once);
      expect(VE_CEDULA_CANONICAL_RE.test(once)).toBe(true);
    }
  });

  it('rejects non-string input defensively', () => {
    expect(parseVeCedula(12345678 as unknown as string)).toBeNull();
    expect(parseVeCedula(null as unknown as string)).toBeNull();
  });
});

describe('formatVeCedula', () => {
  it.each([
    ['V12345678', 'V-12.345.678'],
    ['E81234567', 'E-81.234.567'],
    ['V1234567', 'V-1.234.567'],
    ['V123', 'V-123'],
    ['V1', 'V-1'],
  ])('%s → %s', (canonical, shown) => {
    expect(formatVeCedula(canonical)).toBe(shown);
    expect(parseVeCedula(shown)).toBe(canonical);
  });

  it('refuses a non-canonical value', () => {
    expect(() => formatVeCedula('V-12.345.678')).toThrow(/canonical/);
    expect(() => formatVeCedula('V012')).toThrow(/canonical/);
  });
});

describe('espejo TS ↔ SQL del CHECK customers_id_document_format', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestContext();
  }, 30_000);

  afterAll(async () => {
    await ctx.close();
  });

  /** PRNG con semilla fija: la muestra es reproducible entre corridas. */
  function mulberry32(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it('accepts exactly the same canonical candidates as the engine', async () => {
    const rnd = mulberry32(86);
    const letters = ['V', 'E', 'J', 'G', 'v', ''];
    const candidates = new Set<string>([
      'V1',
      'E1',
      'V0',
      'V01',
      'V12345678',
      'V99999999',
      'V123456789',
      'E00000001',
      'V-1',
      'V 1',
    ]);
    while (candidates.size < 600) {
      const letter = letters[Math.floor(rnd() * letters.length)]!;
      const len = Math.floor(rnd() * 11); // 0..10 dígitos
      let digits = '';
      for (let i = 0; i < len; i += 1) digits += String(Math.floor(rnd() * 10));
      candidates.add(`${letter}${digits}`);
    }
    const list = [...candidates];

    const def = await ctx.admin.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conname = 'customers_id_document_format'`
    );
    expect(def.rows).toHaveLength(1);
    const pattern = /'(\^[^']+\$)'/.exec(def.rows[0]!.def)?.[1];
    expect(pattern).toBe(VE_CEDULA_CANONICAL_RE.source);

    const res = await ctx.admin.query<{ c: string; ok: boolean }>(
      `SELECT c, c ~ $2 AS ok FROM unnest($1::text[]) AS c`,
      [list, pattern]
    );
    const sql = new Map(res.rows.map((r) => [r.c, r.ok]));
    let accepted = 0;
    for (const c of list) {
      const ts = VE_CEDULA_CANONICAL_RE.test(c);
      expect({ c, ok: sql.get(c) }).toEqual({ c, ok: ts });
      // Lo canónico para TS es exactamente lo que parseVeCedula deja intacto.
      expect(parseVeCedula(c) === c).toBe(ts);
      if (ts) accepted += 1;
    }
    // La muestra cubre ambos lados de la frontera.
    expect(accepted).toBeGreaterThan(50);
    expect(list.length - accepted).toBeGreaterThan(50);
  });
});
