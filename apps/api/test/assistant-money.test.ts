import { describe, expect, it } from 'vitest';
import { fmt } from '../src/assistant-tools.js';

describe('importes que dice el asistente', () => {
  it('usa los decimales de cada moneda: 5.000.000 en COP son 50.000 pesos, no cinco millones', () => {
    expect(fmt(5_000_000, 'COP')).toBe('50.000,00 COP');
    expect(fmt(5_000_000, 'VES')).toBe('Bs 50.000,00');
    expect(fmt(-150, 'USD')).toBe('-1,50 USD');
    expect(fmt(1_500, 'CLP')).toBe('1.500 CLP');
  });
});
