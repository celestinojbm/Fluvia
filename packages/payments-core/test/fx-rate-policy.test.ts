import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { DEFAULT_BCV_POLICY, classifyFxRateAge, type FxRatePolicy } from '../src/index.js';

/**
 * #83 — política de frescura de la tasa (pura, sin BD): dónde termina la tasa
 * vigente, dónde empieza el respaldo y dónde se bloquea el cobro.
 */

const H = 60 * 60 * 1000;
const NOW = new Date('2026-12-14T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const POLICY: FxRatePolicy = { source: 'bcv', freshForMs: 10 * H, maxAgeMs: 20 * H };

describe('classifyFxRateAge (#83)', () => {
  it('política por defecto: BCV, 36 h vigente y 96 h de respaldo máximo', () => {
    expect(DEFAULT_BCV_POLICY).toEqual({ source: 'bcv', freshForMs: 36 * H, maxAgeMs: 96 * H });
    expect(Object.isFrozen(DEFAULT_BCV_POLICY)).toBe(true);
    expect(classifyFxRateAge(ago(36 * H), NOW).freshness).toBe('fresh');
    expect(classifyFxRateAge(ago(36 * H + 1), NOW).freshness).toBe('fallback');
    expect(classifyFxRateAge(ago(96 * H), NOW).freshness).toBe('fallback');
    expect(classifyFxRateAge(ago(96 * H + 1), NOW).freshness).toBe('stale');
  });

  it('los bordes son inclusivos: justo en freshForMs es vigente, justo en maxAgeMs es respaldo', () => {
    expect(classifyFxRateAge(ago(0), NOW, POLICY)).toEqual({ freshness: 'fresh', ageMs: 0 });
    expect(classifyFxRateAge(ago(10 * H), NOW, POLICY)).toEqual({
      freshness: 'fresh',
      ageMs: 10 * H,
    });
    expect(classifyFxRateAge(ago(10 * H + 1), NOW, POLICY)).toEqual({
      freshness: 'fallback',
      ageMs: 10 * H + 1,
    });
    expect(classifyFxRateAge(ago(20 * H), NOW, POLICY).freshness).toBe('fallback');
    expect(classifyFxRateAge(ago(20 * H + 1), NOW, POLICY).freshness).toBe('stale');
  });

  it('una vigencia apenas futura (desfase de reloj) cuenta como edad 0', () => {
    const future = new Date(NOW.getTime() + 60_000);
    expect(classifyFxRateAge(future, NOW, POLICY)).toEqual({ freshness: 'fresh', ageMs: 0 });
  });

  it('sin margen de respaldo (freshForMs = maxAgeMs) pasa de vigente a bloqueo', () => {
    const strict = { ...POLICY, maxAgeMs: 10 * H };
    expect(classifyFxRateAge(ago(10 * H), NOW, strict).freshness).toBe('fresh');
    expect(classifyFxRateAge(ago(10 * H + 1), NOW, strict).freshness).toBe('stale');
  });

  it('rechaza políticas incoherentes', () => {
    const bad: FxRatePolicy[] = [
      { ...POLICY, freshForMs: 21 * H }, // vigente más largo que el máximo
      { ...POLICY, freshForMs: 0 },
      { ...POLICY, maxAgeMs: -1 },
      { ...POLICY, freshForMs: 1.5 },
      { ...POLICY, source: 'bcv:fallback' }, // el sufijo lo pone el lector
      { ...POLICY, source: 'BCV' },
      { ...POLICY, source: '' },
    ];
    for (const policy of bad) {
      expect(() => classifyFxRateAge(NOW, NOW, policy), JSON.stringify(policy)).toThrow(ZodError);
    }
  });

  it('rechaza fechas inválidas en vez de clasificarlas', () => {
    expect(() => classifyFxRateAge(new Date('nope'), NOW, POLICY)).toThrow(RangeError);
    expect(() => classifyFxRateAge(NOW, new Date('nope'), POLICY)).toThrow(RangeError);
  });
});
