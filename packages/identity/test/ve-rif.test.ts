import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '@fluvia/db/testing';
import {
  computeVeRifCheckDigit,
  formatVeRif,
  isValidVeRif,
  parseVeRif,
  VE_RIF_LETTERS,
  type VeRifLetter,
} from '../src/index.js';

/**
 * #86 — RIF venezolano: validador TS y su espejo en el motor
 * (`fluvia_ve_rif_is_valid`, migración 0072).
 *
 * Los RIF de referencia son de entidades públicas conocidas (bancos y el
 * SENIAT), no datos de personas.
 */

const KNOWN_VALID = [
  'J000029610', // J-00002961-0
  'J070133805', // J-07013380-5
  'G200003030', // G-20000303-0
];

describe('validador TS del RIF', () => {
  it('acepta RIF públicos conocidos en forma canónica', () => {
    for (const rif of KNOWN_VALID) expect(isValidVeRif(rif)).toBe(true);
  });

  it('rechaza un dígito verificador distinto (los 9 errores posibles de un RIF conocido)', () => {
    for (let d = 0; d <= 9; d++) {
      expect(isValidVeRif(`J07013380${d}`)).toBe(d === 5);
    }
  });

  it('dv = 11 - (suma mod 11), y 10/11 pasan a 0', () => {
    // J-00002961: 3*4 + 2*5 + 9*4 + 6*3 + 1*2 = 78; 78 mod 11 = 1 → 10 → 0.
    expect(computeVeRifCheckDigit('J', '00002961')).toBe(0);
    // G-20000303: 5*4 + 2*3 + 3*4 + 3*2 = 44; 44 mod 11 = 0 → 11 → 0.
    expect(computeVeRifCheckDigit('G', '20000303')).toBe(0);
    // J-07013380: 12 + 14 + 6 + 15 + 12 + 24 = 83; 83 mod 11 = 6 → 5.
    expect(computeVeRifCheckDigit('J', '07013380')).toBe(5);
  });

  it('cada letra tiene su peso: el mismo cuerpo da dígitos distintos', () => {
    const dvs = VE_RIF_LETTERS.map((l) => computeVeRifCheckDigit(l, '12345678'));
    expect(new Set(dvs).size).toBe(VE_RIF_LETTERS.length);
  });

  it('normaliza lo que escribe la gente', () => {
    expect(parseVeRif('J-07013380-5')).toBe('J070133805');
    expect(parseVeRif(' j-07013380-5 ')).toBe('J070133805');
    expect(parseVeRif('J 07013380 5')).toBe('J070133805');
    expect(parseVeRif('J.07013380.5')).toBe('J070133805');
    expect(parseVeRif('J070133805')).toBe('J070133805');
    // Sin ceros a la izquierda en el cuerpo.
    expect(parseVeRif('J-7013380-5')).toBe('J070133805');
    expect(parseVeRif('J-2961-0')).toBe('J000029610');
  });

  it('rechaza lo que no es un RIF válido', () => {
    for (const bad of [
      '',
      'J',
      'J-07013380', // sin dígito verificador
      'J-07013380-4', // dígito verificador incorrecto
      'J-070133800-5', // cuerpo de 9 dígitos
      'X-07013380-5', // letra desconocida
      'C-07013380-5', // consejo comunal: peso no verificado, no se acepta
      '07013380-5', // sin letra
      'J_07013380_5',
      'J-0701338O-5', // letra O en lugar de cero
      'J-０７０１３３８０-5', // dígitos de ancho completo
      'J-07013380-5; DROP TABLE merchants',
    ]) {
      expect(parseVeRif(bad), bad).toBeNull();
    }
  });

  it('formatVeRif muestra la forma con guiones y rechaza lo no canónico', () => {
    expect(formatVeRif('J000029610')).toBe('J-00002961-0');
    expect(() => formatVeRif('J-00002961-0')).toThrow(RangeError);
    expect(() => formatVeRif('J000029611')).toThrow(RangeError);
  });

  it('computeVeRifCheckDigit exige un cuerpo de 8 dígitos', () => {
    expect(() => computeVeRifCheckDigit('J', '1234567')).toThrow(RangeError);
    expect(() => computeVeRifCheckDigit('J', '1234567a')).toThrow(RangeError);
  });
});

describe('el motor y el TS dan el mismo veredicto (PG real)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestContext();
  }, 30_000);

  afterAll(async () => {
    await ctx.close();
  });

  it('coinciden en RIF conocidos, en los 10 dígitos de cada cuerpo y en formas no canónicas', async () => {
    // Semilla fija: el test es reproducible y cubre las 5 letras.
    let seed = 86;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed;
    };
    const candidates = [
      ...KNOWN_VALID,
      'J-07013380-5',
      'j070133805',
      'C070133805',
      'J07013380',
      'J0701338055',
      '',
    ];
    for (let i = 0; i < 60; i++) {
      const letter = VE_RIF_LETTERS[next() % VE_RIF_LETTERS.length] as VeRifLetter;
      const body = String(next() % 100_000_000).padStart(8, '0');
      for (let d = 0; d <= 9; d++) candidates.push(`${letter}${body}${d}`);
    }

    const res = await ctx.admin.query<{ rif: string; ok: boolean }>(
      'SELECT rif, fluvia_ve_rif_is_valid(rif) AS ok FROM unnest($1::text[]) AS rif',
      [candidates]
    );
    expect(res.rows).toHaveLength(candidates.length);
    let valid = 0;
    for (const { rif, ok } of res.rows) {
      expect(ok, rif).toBe(isValidVeRif(rif));
      if (ok) valid++;
    }
    // Exactamente un dígito verificador es válido por cuerpo (más los 3 conocidos).
    expect(valid).toBe(60 + KNOWN_VALID.length);

    const nul = await ctx.admin.query<{ ok: boolean }>('SELECT fluvia_ve_rif_is_valid(NULL) AS ok');
    expect(nul.rows[0]!.ok).toBe(false);
  });
});
