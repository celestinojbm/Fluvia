import { currencyExponent } from './currency.js';
import { MoneyError } from './errors.js';
import type { Money } from './money.js';

/**
 * Formato de dinero y fechas para los mercados de Fluvia (#87, i18n es-VE / es-CO).
 *
 * Una sola implementación para todas las superficies: los decimales salen del
 * registro de monedas (nunca de una tabla local) y el monto se formatea desde su
 * representación decimal EXACTA, sin pasar por `number` (un monto en unidades
 * menores mayor que 2^53 no pierde dígitos).
 */
export const FLUVIA_LOCALES = ['es-VE', 'es-CO', 'en-US'] as const;

export type FluviaLocale = (typeof FLUVIA_LOCALES)[number];

/**
 * Zona horaria por defecto de cada locale. Una fecha de cobro se muestra en la
 * hora del mercado, no en la del servidor (que corre en UTC): un pago a las 23:30
 * en Caracas es del día 15 aunque en UTC ya sea el 16.
 * `en-US` no tiene mercado propio todavía: UTC hasta que se decida uno.
 */
export const DEFAULT_TIME_ZONE: Readonly<Record<FluviaLocale, string>> = Object.freeze({
  'es-VE': 'America/Caracas',
  'es-CO': 'America/Bogota',
  'en-US': 'UTC',
});

/**
 * Símbolos que sustituyen al de CLDR. CLDR aún muestra el bolívar como «Bs.S»
 * (bolívar soberano, 2018–2021); el bolívar digital (VES desde 2021) se escribe
 * «Bs.», que es como lo publica el BCV. Fuera de es-VE se mantiene el código ISO.
 */
const SYMBOL_OVERRIDES: Readonly<Partial<Record<FluviaLocale, Readonly<Record<string, string>>>>> =
  Object.freeze({
    'es-VE': Object.freeze({ VES: 'Bs.' }),
  });

export class UnsupportedLocaleError extends MoneyError {
  constructor(locale: string) {
    super(`Unsupported locale: "${locale}" (expected one of ${FLUVIA_LOCALES.join(', ')})`);
  }
}

export function isFluviaLocale(locale: string): locale is FluviaLocale {
  return (FLUVIA_LOCALES as readonly string[]).includes(locale);
}

export function assertFluviaLocale(locale: string): asserts locale is FluviaLocale {
  if (!isFluviaLocale(locale)) {
    throw new UnsupportedLocaleError(locale);
  }
}

/**
 * Formatea un `Money` para mostrarlo en `locale`.
 *
 * - Decimales: exactamente el exponente de la moneda (COP 2, CLP 0…).
 * - Negativos: el signo va siempre delante («-Bs. 1.234,50»), en todos los
 *   locales. CLDR lo coloca distinto según el locale (es-VE: «USD-1.234,50»).
 * - Separadores y posición del símbolo: los de CLDR para el locale.
 */
export function formatMoney(money: Money, locale: string): string {
  assertFluviaLocale(locale);
  const exponent = currencyExponent(money.currency);
  const formatter = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: money.currency,
    currencyDisplay: 'symbol',
    minimumFractionDigits: exponent,
    maximumFractionDigits: exponent,
  });
  // Intl.NumberFormat acepta una cadena decimal y la formatea sin pasar por
  // `number` (ES2023). Los tipos de ES2022 solo declaran number | bigint.
  const parts = formatter.formatToParts(money.abs().toDecimalString() as unknown as number);
  // Por encima del rango de `number` (~1,8e308) ECMA-402 convierte la cadena en
  // ±∞ y Intl devolvería «$∞»: mostrar un importe falso es peor que fallar.
  if (parts.some((part) => part.type === 'infinity' || part.type === 'nan')) {
    throw new RangeError('formatMoney: amount exceeds the displayable range');
  }
  const body = joinParts(parts, locale, money.currency);
  return money.isNegative() ? `-${body}` : body;
}

/**
 * Une las partes de Intl aplicando `SYMBOL_OVERRIDES`. Exportada para pruebas:
 * VES aún no está en el registro de monedas (lo añade #116 junto con su guarda de
 * tasa), así que su símbolo no se puede ejercitar todavía a través de `Money`.
 * @internal
 */
export function joinParts(
  parts: readonly Intl.NumberFormatPart[],
  locale: FluviaLocale,
  currency: string
): string {
  const symbol = SYMBOL_OVERRIDES[locale]?.[currency];
  return parts
    .map((part) => (part.type === 'currency' && symbol !== undefined ? symbol : part.value))
    .join('');
}

export interface FormatDateOptions {
  /** Zona horaria IANA. Por defecto, la del locale (`DEFAULT_TIME_ZONE`). */
  timeZone?: string;
  /** `date`: solo el día. `datetime`: día y hora (minutos). Por defecto `date`. */
  precision?: 'date' | 'datetime';
}

/**
 * Formatea una fecha en el locale y la zona del mercado.
 * El año va con cuatro cifras: «15/12/26» es ambiguo en un justificante.
 */
export function formatDate(date: Date, locale: string, options: FormatDateOptions = {}): string {
  assertFluviaLocale(locale);
  if (Number.isNaN(date.getTime())) {
    throw new RangeError('formatDate: invalid Date');
  }
  const precision = options.precision ?? 'date';
  return new Intl.DateTimeFormat(locale, {
    timeZone: options.timeZone ?? DEFAULT_TIME_ZONE[locale],
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    ...(precision === 'datetime' ? { hour: '2-digit', minute: '2-digit' } : {}),
  }).format(date);
}
