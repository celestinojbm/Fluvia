import { Money, isCurrencyCode } from '@fluvia/money';

/**
 * F6.5D — serialización CSV de los exports de lectura (RFC 4180: coma, CRLF,
 * comillas dobles duplicadas).
 *
 * El BOM inicial es a propósito: sin él, Excel abre el archivo como ANSI y
 * rompe tildes y eñes.
 */

const BOM = '\uFEFF';
const EOL = '\r\n';

/**
 * Inyección de fórmulas (CWE-1236): una hoja de cálculo EJECUTA la celda que
 * empieza por uno de estos caracteres. `reason`, `failure_code` o
 * `provider_ref` los escribe un tercero, así que se neutralizan con un
 * apóstrofo inicial. También cuentan tras espacios, que algunas hojas recortan.
 */
const FORMULA_START = /^\s*[=+\-@\t\r]/;
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;
const NEEDS_QUOTES = /[",\r\n]/;

export function csvCell(value: string | null): string {
  if (value === null) return '';
  // Un importe negativo es un número, no una fórmula.
  const safe = FORMULA_START.test(value) && !PLAIN_NUMBER.test(value) ? `'${value}` : value;
  return NEEDS_QUOTES.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export interface CsvColumn<T> {
  header: string;
  value: (row: T) => string | null;
}

export function toCsv<T>(columns: readonly CsvColumn<T>[], rows: readonly T[]): string {
  const lines = [
    columns.map((c) => csvCell(c.header)).join(','),
    ...rows.map((row) => columns.map((c) => csvCell(c.value(row))).join(',')),
  ];
  return BOM + lines.join(EOL) + EOL;
}

/**
 * Unidades menores -> unidad mayor (`1025` USD -> `10.25`), sin pasar por
 * `number`. Una moneda fuera del registro de `@fluvia/money` queda vacía: no se
 * adivina su exponente. La columna `*_minor` lleva siempre el valor exacto.
 */
export function majorUnits(minor: string | null, currency: string): string | null {
  if (minor === null || !isCurrencyCode(currency)) return null;
  return Money.of(minor, currency).toDecimalString();
}
