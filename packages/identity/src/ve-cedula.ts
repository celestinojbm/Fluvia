/**
 * Cédula de identidad venezolana (#86, KYC del cliente — 1ª rebanada).
 *
 * Forma canónica: letra de nacionalidad + número sin ceros a la izquierda ni
 * separadores. `V` = venezolano, `E` = extranjero residente. Ejemplos:
 * `V-12.345.678` → `V12345678`; `e 81234567` → `E81234567`.
 *
 * Límites del formato (por qué 1–8 dígitos): el RIF de una persona natural es
 * la cédula rellenada a 8 dígitos más un dígito verificador (`V-01234567-8`),
 * así que una cédula nunca pasa de 8 dígitos. Un valor de 9 dígitos casi
 * siempre es un RIF pegado sin separadores, y se rechaza en vez de truncarlo.
 * El tope de 8 se mide ANTES de quitar los ceros: el RIF `V-01234567-8` es la
 * cédula V1234567, y quitar el cero primero lo convertiría en V12345678, la
 * cédula de otra persona.
 *
 * La cédula NO tiene dígito verificador: este parser solo detecta errores
 * groseros (letra ausente, letras en el número, longitud imposible). No
 * verifica que la cédula exista ni que sea de quien dice ser.
 *
 * Espejo exacto en el motor: el CHECK `customers_id_document_format` de la
 * migración 0078 acepta `^[VE][1-9][0-9]{0,7}$`; `ve-cedula.test.ts` compara
 * TS contra SQL.
 */

export const VE_CEDULA_CANONICAL_RE = /^[VE][1-9][0-9]{0,7}$/;

/** Separadores que la gente escribe entre la letra y el número o entre miles. */
const SEPARATORS_RE = /[\s.-]/g;

/**
 * Normaliza una cédula escrita a mano a su forma canónica, o `null` si no es
 * una cédula válida. Exige la letra de nacionalidad: sin ella no se sabe si
 * es `V` o `E`, y adivinar mete un dato falso en un expediente KYC.
 */
export function parseVeCedula(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const compact = raw.trim().toUpperCase().replace(SEPARATORS_RE, '');
  // 1 a 8 dígitos tal como vienen, ceros incluidos (ver arriba: RIF con cero).
  const m = /^([VE])([0-9]{1,8})$/.exec(compact);
  if (!m) return null;
  const digits = m[2]!.replace(/^0+/, '');
  const canonical = `${m[1]}${digits}`;
  return VE_CEDULA_CANONICAL_RE.test(canonical) ? canonical : null;
}

export function isValidVeCedula(raw: string): boolean {
  return parseVeCedula(raw) !== null;
}

/** Presentación para humanos: `V12345678` → `V-12.345.678`. */
export function formatVeCedula(canonical: string): string {
  if (!VE_CEDULA_CANONICAL_RE.test(canonical)) {
    throw new Error('formatVeCedula expects a canonical cédula (e.g. V12345678)');
  }
  const letter = canonical[0]!;
  const grouped = canonical.slice(1).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${letter}-${grouped}`;
}
