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
 * apóstrofo inicial. También cuentan tras espacios, que algunas hojas recortan,
 * y en ancho completo (`＝`), que algunas hojas normalizan.
 */
const FORMULA_START = /^\s*[=+\-@＝＋－＠\t\r]/;
/**
 * Lo mismo DENTRO de la celda, tras un separador que no es el nuestro. Excel en
 * español separa por `;`: lee `1,"pago;=1+1"` como `1,"pago` y `=1+1"`, porque
 * unas comillas a mitad de campo no protegen. Igual con tabulador y saltos.
 */
const SEPARATOR = /[;\t\r\n]/;
/**
 * Tramo de espacios, comillas y separadores, con el operador que lo siga. Se
 * consume entero en cada coincidencia: coste lineal. Un lookbehind de longitud
 * variable aquí es cuadrático y bloquearía el event loop con texto hostil.
 */
const GAP_THEN_OPERATOR = /([\s";]+)([=+\-@＝＋－＠]?)/g;
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;
// `;` y tabulador: LibreOffice los toma también como separador, y ahí sí protegen.
const NEEDS_QUOTES = /[",;\t\r\n]/;

export function csvCell(value: string | null): string {
  if (value === null) return '';
  // Un importe negativo es un número, no una fórmula.
  const inner = value.replace(GAP_THEN_OPERATOR, (all, gap: string, operator: string) =>
    operator && SEPARATOR.test(gap) ? `${gap}'${operator}` : all
  );
  const safe = FORMULA_START.test(value) && !PLAIN_NUMBER.test(value) ? `'${inner}` : inner;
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
