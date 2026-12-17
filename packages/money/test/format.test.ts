import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  FLUVIA_LOCALES,
  Money,
  UnsupportedLocaleError,
  assertFluviaLocale,
  formatDate,
  formatMoney,
  isFluviaLocale,
} from '../src/index.js';
import { joinParts } from '../src/format.js';

// Intl separa símbolo y cifra con un espacio duro (U+00A0) en los locales es-*.
const NBSP = '\u00A0';

describe('formatMoney', () => {
  it('es-VE: punto de miles, coma decimal y código ISO para USD', () => {
    expect(formatMoney(Money.of(123456750n, 'USD'), 'es-VE')).toBe(`USD${NBSP}1.234.567,50`);
  });

  it('es-CO: el peso colombiano lleva $ y dos decimales (exponente del registro)', () => {
    expect(formatMoney(Money.of(123450n, 'COP'), 'es-CO')).toBe(`$${NBSP}1.234,50`);
  });

  it('es-CO: el dólar se distingue del peso como US$', () => {
    expect(formatMoney(Money.of(1999n, 'USD'), 'es-CO')).toBe(`US$${NBSP}19,99`);
  });

  it('en-US: formato anglosajón', () => {
    expect(formatMoney(Money.of(123456750n, 'USD'), 'en-US')).toBe('$1,234,567.50');
  });

  it('respeta el exponente de la moneda: CLP sin decimales', () => {
    expect(formatMoney(Money.of(15000n, 'CLP'), 'en-US')).toBe(`CLP${NBSP}15,000`);
  });

  it('no redondea ni trunca: ceros a la derecha y céntimos sueltos', () => {
    expect(formatMoney(Money.of(5n, 'USD'), 'en-US')).toBe('$0.05');
    expect(formatMoney(Money.of(100n, 'USD'), 'en-US')).toBe('$1.00');
    expect(formatMoney(Money.zero('COP'), 'es-CO')).toBe(`$${NBSP}0,00`);
  });

  it('es exacto por encima de Number.MAX_SAFE_INTEGER (no pasa por number)', () => {
    // 2^53 + 1 centavos: como number se redondearía a ...992.
    const huge = Money.of(9007199254740993n, 'USD');
    expect(formatMoney(huge, 'en-US')).toBe('$90,071,992,547,409.93');
  });

  it('falla en vez de mostrar «∞» cuando el monto excede el rango de Intl', () => {
    // 308 cifras enteras aún se formatean exactas; 309 se convertirían en ∞.
    const largest = Money.of(10n ** 310n - 1n, 'USD');
    // 308 = 2 + 102 grupos de 3.
    expect(formatMoney(largest, 'en-US')).toBe(`$99${',999'.repeat(102)}.99`);
    expect(() => formatMoney(Money.of(10n ** 311n, 'USD'), 'en-US')).toThrow(RangeError);
    expect(() => formatMoney(Money.of(-(10n ** 311n), 'USD'), 'es-VE')).toThrow(RangeError);
  });

  it('el signo negativo va siempre delante, en todos los locales', () => {
    const refund = Money.of(-123450n, 'USD');
    // CLDR pondría «USD-1.234,50» en es-VE; normalizamos.
    expect(formatMoney(refund, 'es-VE')).toBe(`-USD${NBSP}1.234,50`);
    expect(formatMoney(refund, 'es-CO')).toBe(`-US$${NBSP}1.234,50`);
    expect(formatMoney(refund, 'en-US')).toBe('-$1,234.50');
  });

  it('rechaza un locale fuera de los soportados', () => {
    expect(() => formatMoney(Money.of(1n, 'USD'), 'es-ES')).toThrow(UnsupportedLocaleError);
    expect(() => formatMoney(Money.of(1n, 'USD'), 'es')).toThrow(UnsupportedLocaleError);
  });
});

describe('símbolo del bolívar (VES)', () => {
  const vesParts = (locale: string) =>
    new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: 'VES',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).formatToParts(1234.5);

  it('es-VE escribe «Bs.», no el «Bs.S» de CLDR (bolívar soberano, retirado en 2021)', () => {
    expect(joinParts(vesParts('es-VE'), 'es-VE', 'VES')).toBe(`Bs.${NBSP}1.234,50`);
  });

  it('fuera de es-VE se mantiene lo que da CLDR (código ISO)', () => {
    expect(joinParts(vesParts('es-CO'), 'es-CO', 'VES')).toBe(`VES${NBSP}1.234,50`);
  });

  it('no toca otras monedas en es-VE', () => {
    const usd = new Intl.NumberFormat('es-VE', {
      style: 'currency',
      currency: 'USD',
    }).formatToParts(1);
    expect(joinParts(usd, 'es-VE', 'USD')).toBe(`USD${NBSP}1,00`);
  });
});

describe('formatDate', () => {
  // 03:30 UTC del 16 → aún es el 15 en Caracas (UTC-4) y en Bogotá (UTC-5).
  const lateNight = new Date('2026-12-16T03:30:00Z');

  it('usa la zona del mercado por defecto, no la del servidor', () => {
    expect(formatDate(lateNight, 'es-VE')).toBe('15/12/2026');
    expect(formatDate(lateNight, 'es-CO')).toBe('15/12/2026');
    expect(formatDate(lateNight, 'en-US')).toBe('12/16/2026');
  });

  it('año con cuatro cifras, día y mes con dos', () => {
    expect(formatDate(new Date('2027-03-05T15:00:00Z'), 'es-VE')).toBe('05/03/2027');
  });

  it('precision datetime añade la hora local del mercado', () => {
    const ve = formatDate(lateNight, 'es-VE', { precision: 'datetime' });
    const co = formatDate(lateNight, 'es-CO', { precision: 'datetime' });
    expect(ve).toMatch(/^15\/12\/2026,? 11:30/);
    expect(co).toMatch(/^15\/12\/2026,? 10:30/);
  });

  it('permite fijar otra zona horaria', () => {
    expect(formatDate(lateNight, 'es-VE', { timeZone: 'UTC' })).toBe('16/12/2026');
  });

  it('rechaza una fecha inválida y un locale no soportado', () => {
    expect(() => formatDate(new Date('no es fecha'), 'es-VE')).toThrow(RangeError);
    expect(() => formatDate(lateNight, 'pt-BR')).toThrow(UnsupportedLocaleError);
  });
});

describe('locales soportados', () => {
  it('cada locale tiene zona horaria por defecto', () => {
    for (const locale of FLUVIA_LOCALES) {
      expect(DEFAULT_TIME_ZONE[locale]).toBeTruthy();
    }
    expect(DEFAULT_TIME_ZONE['es-VE']).toBe('America/Caracas');
    expect(DEFAULT_TIME_ZONE['es-CO']).toBe('America/Bogota');
  });

  it('isFluviaLocale / assertFluviaLocale', () => {
    expect(isFluviaLocale('es-VE')).toBe(true);
    expect(isFluviaLocale('es-co')).toBe(false);
    expect(() => assertFluviaLocale('es-CO')).not.toThrow();
    expect(() => assertFluviaLocale('fr-FR')).toThrow(UnsupportedLocaleError);
  });
});
