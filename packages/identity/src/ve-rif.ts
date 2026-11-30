/**
 * #86 — RIF venezolano (Registro de Información Fiscal) del comercio.
 *
 * Forma canónica que se guarda en `merchants.tax_id`: letra + 8 dígitos +
 * dígito verificador, sin separadores (`J000029610`). Se muestra como
 * `J-00002961-0`.
 *
 * Espejo exacto de `fluvia_ve_rif_is_valid` (migración 0072): el motor vuelve a
 * comprobar el dígito verificador, así que esta función solo sirve para dar un
 * 400 claro antes de llegar a la base y para normalizar lo que teclea la gente.
 *
 * Algoritmo del SENIAT (módulo 11): la letra vale V=1, E=2, J=3, P=4, G=5 y se
 * multiplica por 4; los 8 dígitos por 3, 2, 7, 6, 5, 4, 3, 2;
 * dv = 11 - (suma mod 11), y si da 10 u 11, dv = 0.
 *
 * La letra C (consejos comunales) no se acepta: su peso no está verificado.
 * Este módulo NO verifica que el RIF exista ni de quién es (eso es KYB).
 */

export const VE_RIF_LETTERS = ['V', 'E', 'J', 'P', 'G'] as const;
export type VeRifLetter = (typeof VE_RIF_LETTERS)[number];

const WEIGHTS = [3, 2, 7, 6, 5, 4, 3, 2] as const;
const CANONICAL_RE = /^[VEJPG][0-9]{9}$/;
// Separadores que la gente usa al escribir un RIF: guion, punto, espacio.
// El cuerpo puede venir sin ceros a la izquierda (V-1234567-8).
const INPUT_RE = /^([VEJPG])([0-9]{1,8})([0-9])$/;

/** Dígito verificador para una letra y un cuerpo de exactamente 8 dígitos. */
export function computeVeRifCheckDigit(letter: VeRifLetter, body: string): number {
  if (!/^[0-9]{8}$/.test(body)) throw new RangeError('RIF body must be exactly 8 digits');
  let sum = (VE_RIF_LETTERS.indexOf(letter) + 1) * 4;
  for (let i = 0; i < 8; i++) sum += Number(body[i]) * WEIGHTS[i]!;
  const dv = 11 - (sum % 11);
  return dv >= 10 ? 0 : dv;
}

/** true si `rif` ya está en forma canónica y su dígito verificador cuadra. */
export function isValidVeRif(rif: string): boolean {
  if (!CANONICAL_RE.test(rif)) return false;
  return computeVeRifCheckDigit(rif[0] as VeRifLetter, rif.slice(1, 9)) === Number(rif[9]);
}

/**
 * Normaliza lo que escribe una persona (`j-7013380-5`, `J 07013380 5`,
 * `J.07013380.5`) a la forma canónica. Devuelve `null` si no es un RIF válido:
 * letra desconocida, otros caracteres, o dígito verificador incorrecto. El
 * dígito verificador es obligatorio: no se calcula por quien lo teclea, porque
 * es justo lo que detecta un número mal copiado.
 */
export function parseVeRif(raw: string): string | null {
  const compact = raw
    .trim()
    .toUpperCase()
    .replace(/[\s.-]/g, '');
  const m = INPUT_RE.exec(compact);
  if (!m) return null;
  const canonical = `${m[1]}${m[2]!.padStart(8, '0')}${m[3]}`;
  return isValidVeRif(canonical) ? canonical : null;
}

/** `J000029610` → `J-00002961-0`. Lanza si no es un RIF canónico válido. */
export function formatVeRif(canonical: string): string {
  if (!isValidVeRif(canonical)) throw new RangeError('not a canonical VE RIF');
  return `${canonical[0]}-${canonical.slice(1, 9)}-${canonical[9]}`;
}
