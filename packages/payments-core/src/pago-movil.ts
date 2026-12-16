/**
 * Pago Móvil (Venezuela) — primera rebanada de #85, SOLO SANDBOX.
 *
 * Dos piezas puras, sin BD ni red y sin mover dinero:
 *
 *  1. {@link parsePagoMovilReport}: valida y normaliza el reporte que hace el
 *     pagador tras pagar desde su banco (teléfono, banco emisor, referencia,
 *     monto y fecha). Devuelve códigos de error estables por campo, para que la
 *     API y la UI los traduzcan sin parsear mensajes.
 *  2. {@link matchPagoMovilReport}: casa ese reporte contra las líneas de crédito
 *     del extracto de la cuenta receptora. Solo devuelve `matched` cuando hay
 *     exactamente un candidato y el monto cuadra al céntimo; cualquier otra
 *     situación (ambigüedad, diferencia de monto, línea ya usada) va a revisión
 *     humana, nunca se acepta en automático.
 *
 * Fuera de alcance a propósito (ver la PR):
 *  - Quién es el titular de la cuenta receptora (no custodia, RIESGOS-VE §3 y
 *    pregunta 10 al abogado): bloqueado por #82 / BNPL-07.
 *  - Cédula/RIF del pagador: el validador de RIF llega con #115; no se duplica.
 *  - `Money` en VES: `VES` aún no existe en `@fluvia/money` en `main` (llega con
 *    #116). Mientras tanto el monto viaja como céntimos de bolívar en `bigint`,
 *    y cuando entre #116 se envuelve en `Money.of(x, 'VES')`.
 *  - Persistencia, API y vínculo con la cuota.
 */

/**
 * Prefijos de operadoras móviles venezolanas aceptados: Digitel (0412),
 * Movistar (0414, 0424) y Movilnet (0416, 0426). Lista cerrada a propósito: un
 * número fijo (02xx) no puede ser origen de un Pago Móvil. Si una operadora
 * abre un prefijo nuevo, se añade aquí con su test.
 */
export const VE_MOBILE_PREFIXES: readonly string[] = Object.freeze([
  '0412',
  '0414',
  '0416',
  '0424',
  '0426',
]);

/** Dígitos mínimos de referencia que se aceptan (el pagador suele dar los últimos). */
export const PAGO_MOVIL_MIN_REFERENCE_DIGITS = 4;
/** Dígitos máximos de referencia (holgado; los bancos usan entre 6 y 12). */
export const PAGO_MOVIL_MAX_REFERENCE_DIGITS = 20;
/**
 * Antigüedad máxima por defecto de un reporte, en días. Sin cota inferior se
 * aceptaría `0001-01-01` y se podría reclamar un crédito viejo que nadie
 * concilió. Configurable con `maxAgeDays`.
 */
export const PAGO_MOVIL_DEFAULT_MAX_AGE_DAYS = 30;
/** Venezuela es UTC-4 todo el año (sin horario de verano desde 2016). */
const VE_UTC_OFFSET_MS = -4 * 60 * 60 * 1000;
/** Tope del monto en céntimos: cabe en BIGINT de PostgreSQL con holgura. */
const MAX_AMOUNT_MINOR = 10n ** 15n;

export type PagoMovilField =
  'payerPhone' | 'payerBankCode' | 'reference' | 'amountMinor' | 'paidOn';

export type PagoMovilErrorCode =
  | 'required'
  | 'invalid_format'
  | 'unknown_mobile_prefix'
  | 'not_positive'
  | 'too_large'
  | 'invalid_date'
  | 'date_in_future'
  | 'date_too_old';

export interface PagoMovilFieldError {
  readonly field: PagoMovilField;
  readonly code: PagoMovilErrorCode;
}

/** Reporte ya normalizado: es la única forma que acepta el casador. */
export interface PagoMovilReport {
  /** 11 dígitos, formato nacional: `04141234567`. */
  readonly payerPhone: string;
  /** Código de 4 dígitos del banco emisor (`01xx`). */
  readonly payerBankCode: string;
  /** Solo dígitos, sin ceros a la izquierda recortados (son parte de la referencia). */
  readonly reference: string;
  /** Céntimos de bolívar (VES, exponente 2). */
  readonly amountMinor: bigint;
  /** Fecha del pago en hora de Venezuela, `YYYY-MM-DD`. */
  readonly paidOn: string;
}

export type ParsePagoMovilResult =
  | { readonly ok: true; readonly report: PagoMovilReport }
  | { readonly ok: false; readonly errors: readonly PagoMovilFieldError[] };

export interface ParsePagoMovilOptions {
  /** Reloj inyectable para los tests; por defecto `new Date()`. */
  readonly now?: Date;
  /**
   * Días hacia atrás que se aceptan para `paidOn` (hoy cuenta como 0). Por
   * defecto {@link PAGO_MOVIL_DEFAULT_MAX_AGE_DAYS}.
   */
  readonly maxAgeDays?: number;
}

/**
 * Normaliza un teléfono móvil venezolano a 11 dígitos (`04141234567`).
 * Acepta separadores comunes (espacios, guiones, puntos, paréntesis) y el
 * prefijo internacional `+58` / `58` / `0058`. Devuelve `null` si no es un
 * número móvil venezolano reconocible.
 */
export function normalizeVeMobilePhone(raw: string): string | null {
  const cleaned = raw.trim().replace(/[\s.\-()]/g, '');
  if (!/^\+?\d+$/.test(cleaned)) return null;
  let digits = cleaned.replace(/^\+/, '');
  if (digits.startsWith('0058')) digits = digits.slice(4);
  else if (digits.startsWith('58') && (digits.length === 12 || digits.length === 13))
    digits = digits.slice(2);
  // `+58 0414…` es incorrecto en E.164 pero muy común: el 0 nacional sobra.
  if (digits.length === 10 && digits.startsWith('4')) digits = `0${digits}`;
  if (digits.length !== 11) return null;
  return VE_MOBILE_PREFIXES.includes(digits.slice(0, 4)) ? digits : null;
}

/** Código de banco venezolano: 4 dígitos que empiezan por `01`. */
export function isVeBankCode(code: string): boolean {
  return /^01\d{2}$/.test(code);
}

/** Fecha `YYYY-MM-DD` de hoy en Venezuela. */
export function veToday(now: Date): string {
  return new Date(now.getTime() + VE_UTC_OFFSET_MS).toISOString().slice(0, 10);
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * `undefined` = el campo falta (→ `required`); `null` = viene con un tipo que
 * no es texto (→ `invalid_format`, no `required`: el cliente sí lo envió).
 */
function asTrimmedString(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function addDays(isoDate: string, days: number): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

function isValidReference(reference: string): boolean {
  return (
    /^\d+$/.test(reference) &&
    reference.length >= PAGO_MOVIL_MIN_REFERENCE_DIGITS &&
    reference.length <= PAGO_MOVIL_MAX_REFERENCE_DIGITS
  );
}

function parseAmountMinor(value: unknown): bigint | PagoMovilErrorCode {
  if (value === undefined || value === null || value === '') return 'required';
  let amount: bigint;
  if (typeof value === 'bigint') {
    amount = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return 'invalid_format';
    amount = BigInt(value);
  } else if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    amount = BigInt(value.trim());
  } else {
    return 'invalid_format';
  }
  if (amount <= 0n) return 'not_positive';
  if (amount > MAX_AMOUNT_MINOR) return 'too_large';
  return amount;
}

/**
 * Valida y normaliza el reporte del pagador. Reúne TODOS los errores (no se
 * detiene en el primero) para que la UI marque cada campo de una vez.
 */
export function parsePagoMovilReport(
  input: unknown,
  options: ParsePagoMovilOptions = {}
): ParsePagoMovilResult {
  const maxAgeDays = options.maxAgeDays ?? PAGO_MOVIL_DEFAULT_MAX_AGE_DAYS;
  if (!Number.isInteger(maxAgeDays) || maxAgeDays < 0) {
    throw new RangeError(`maxAgeDays must be a non-negative integer, got ${maxAgeDays}`);
  }
  const src = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const errors: PagoMovilFieldError[] = [];

  const phoneRaw = asTrimmedString(src.payerPhone);
  let payerPhone: string | null = null;
  if (phoneRaw === undefined) {
    errors.push({ field: 'payerPhone', code: 'required' });
  } else if (phoneRaw === null) {
    errors.push({ field: 'payerPhone', code: 'invalid_format' });
  } else {
    payerPhone = normalizeVeMobilePhone(phoneRaw);
    if (payerPhone === null) {
      const digits = phoneRaw.replace(/\D/g, '');
      const looksLikeNumber = /^[\s.\-()+\d]+$/.test(phoneRaw) && digits.length >= 10;
      errors.push({
        field: 'payerPhone',
        code: looksLikeNumber ? 'unknown_mobile_prefix' : 'invalid_format',
      });
    }
  }

  const bankRaw = asTrimmedString(src.payerBankCode);
  if (bankRaw === undefined) errors.push({ field: 'payerBankCode', code: 'required' });
  else if (bankRaw === null || !isVeBankCode(bankRaw))
    errors.push({ field: 'payerBankCode', code: 'invalid_format' });

  const referenceRaw = asTrimmedString(src.reference);
  const reference =
    typeof referenceRaw === 'string' ? referenceRaw.replace(/[\s-]/g, '') : referenceRaw;
  if (reference === undefined) {
    errors.push({ field: 'reference', code: 'required' });
  } else if (reference === null || !isValidReference(reference)) {
    errors.push({ field: 'reference', code: 'invalid_format' });
  }

  const amount = parseAmountMinor(src.amountMinor);
  if (typeof amount === 'string') errors.push({ field: 'amountMinor', code: amount });

  const paidOn = asTrimmedString(src.paidOn);
  const today = veToday(options.now ?? new Date());
  if (paidOn === undefined) {
    errors.push({ field: 'paidOn', code: 'required' });
  } else if (paidOn === null || !isCalendarDate(paidOn)) {
    errors.push({ field: 'paidOn', code: 'invalid_date' });
  } else if (paidOn > today) {
    errors.push({ field: 'paidOn', code: 'date_in_future' });
  } else if (paidOn < addDays(today, -maxAgeDays)) {
    errors.push({ field: 'paidOn', code: 'date_too_old' });
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    report: {
      payerPhone: payerPhone as string,
      payerBankCode: bankRaw as string,
      reference: reference as string,
      amountMinor: amount as bigint,
      paidOn: paidOn as string,
    },
  };
}

/**
 * Línea de crédito del extracto de la cuenta receptora. Teléfono y banco de
 * origen son opcionales porque no todos los bancos los incluyen; si vienen,
 * tienen que coincidir.
 */
export interface PagoMovilStatementLine {
  readonly id: string;
  /** Referencia completa tal como la da el banco receptor. */
  readonly reference: string;
  readonly amountMinor: bigint;
  /** Fecha valor `YYYY-MM-DD`. */
  readonly valueDate: string;
  readonly payerPhone?: string | null;
  readonly payerBankCode?: string | null;
  /**
   * Id de lo que ya concilió esta línea (p. ej. la cuota). Una línea usada no
   * puede volver a aplicarse: un mismo crédito no paga dos cuotas.
   */
  readonly matchedTo?: string | null;
}

export type PagoMovilMatch =
  | { readonly outcome: 'matched'; readonly line: PagoMovilStatementLine }
  | {
      readonly outcome: 'amount_mismatch';
      readonly line: PagoMovilStatementLine;
      readonly reportedMinor: bigint;
      readonly receivedMinor: bigint;
    }
  | { readonly outcome: 'already_matched'; readonly line: PagoMovilStatementLine }
  | { readonly outcome: 'ambiguous'; readonly lines: readonly PagoMovilStatementLine[] }
  | { readonly outcome: 'not_found' };

export interface MatchPagoMovilOptions {
  /**
   * Días de diferencia tolerados entre la fecha reportada y la fecha valor
   * (pagos cerca de medianoche o abonos diferidos). Por defecto 1.
   */
  readonly maxDayDistance?: number;
}

function dayDistance(a: string, b: string): number {
  const ms = Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`));
  return Math.round(ms / 86_400_000);
}

function lineReference(line: PagoMovilStatementLine): string {
  return line.reference.replace(/\D/g, '');
}

function stripLeadingZeros(digits: string): string {
  return digits.replace(/^0+/, '');
}

/**
 * Casa un reporte normalizado contra el extracto.
 *
 * Candidato = la referencia del banco termina en la referencia reportada, la
 * fecha está dentro de la ventana y, si la línea trae teléfono o banco de
 * origen, coinciden. Si la línea NO trae teléfono de origen, el sufijo no
 * basta: la referencia reportada tiene que ser la referencia completa (sin
 * contar ceros a la izquierda). Si no, cualquiera que adivine 4 dígitos, el
 * monto y la fecha podría reclamar el crédito de otro pagador.
 *
 * Seguridad: `amount_mismatch`, `already_matched` y `ambiguous` llevan datos
 * del extracto (monto recibido, líneas) para la revisión interna. NO se le
 * devuelven al pagador: serían un oráculo para adivinar el monto exacto de un
 * crédito ajeno. Al pagador solo se le dice "en revisión" o "no encontrado".
 *
 * Sobre los candidatos:
 *  - 0 → `not_found`.
 *  - >1 → `ambiguous` (nunca se elige uno por heurística).
 *  - 1 ya usado → `already_matched` (protege contra el doble uso de un crédito).
 *  - 1 con otro monto → `amount_mismatch` (revisión humana; no se acepta un
 *    pago parcial ni de más en automático).
 *  - 1 con el monto exacto → `matched`.
 */
export function matchPagoMovilReport(
  report: PagoMovilReport,
  lines: readonly PagoMovilStatementLine[],
  options: MatchPagoMovilOptions = {}
): PagoMovilMatch {
  const maxDayDistance = options.maxDayDistance ?? 1;
  if (!Number.isInteger(maxDayDistance) || maxDayDistance < 0) {
    throw new RangeError(`maxDayDistance must be a non-negative integer, got ${maxDayDistance}`);
  }

  // Defensa en profundidad: `PagoMovilReport` es un tipo estructural y nada
  // obliga a que venga de `parsePagoMovilReport`. Con `reference: ''`,
  // `endsWith('')` casaría con todas las líneas; con un `paidOn` inválido,
  // `dayDistance` da NaN y `NaN > max` es false: la ventana de fechas se salta.
  if (typeof report.reference !== 'string' || !isValidReference(report.reference)) {
    throw new RangeError('report.reference must be a parsed Pago Móvil reference');
  }
  if (typeof report.paidOn !== 'string' || !isCalendarDate(report.paidOn)) {
    throw new RangeError('report.paidOn must be a YYYY-MM-DD calendar date');
  }

  const candidates = lines.filter((line) => {
    const lineRef = lineReference(line);
    const hasLinePhone = line.payerPhone !== null && line.payerPhone !== undefined;
    if (hasLinePhone) {
      if (!lineRef.endsWith(report.reference)) return false;
    } else if (
      lineRef.length < PAGO_MOVIL_MIN_REFERENCE_DIGITS ||
      stripLeadingZeros(lineRef) !== stripLeadingZeros(report.reference)
    ) {
      return false;
    }
    if (!isCalendarDate(line.valueDate)) return false;
    if (dayDistance(line.valueDate, report.paidOn) > maxDayDistance) return false;
    if (hasLinePhone && normalizeVeMobilePhone(line.payerPhone as string) !== report.payerPhone)
      return false;
    if (
      line.payerBankCode !== null &&
      line.payerBankCode !== undefined &&
      line.payerBankCode !== report.payerBankCode
    )
      return false;
    return true;
  });

  if (candidates.length === 0) return { outcome: 'not_found' };
  if (candidates.length > 1) return { outcome: 'ambiguous', lines: candidates };

  const line = candidates[0] as PagoMovilStatementLine;
  if (line.matchedTo !== null && line.matchedTo !== undefined)
    return { outcome: 'already_matched', line };
  if (line.amountMinor !== report.amountMinor) {
    return {
      outcome: 'amount_mismatch',
      line,
      reportedMinor: report.amountMinor,
      receivedMinor: line.amountMinor,
    };
  }
  return { outcome: 'matched', line };
}
