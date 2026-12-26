import type { Locale } from '../messages';

/**
 * F6.5D — filtros de «ver eventos». Módulo puro: valida la query del navegador
 * ANTES de llamar al API. Un filtro inválido se señala y NO se consulta: en una
 * auditoría, ignorarlo mostraría de más y un listado vacío diría «no pasó nada».
 */

export const AUDIT_RESULTS = ['success', 'failure'] as const;
export const AUDIT_RISK_LEVELS = ['low', 'medium', 'high'] as const;

/**
 * Sugerencias del campo «Acción»: lo que un tenant puede llegar a ver (los
 * `auth.*` no llevan tenant y RLS los oculta). Es una ayuda, no una lista
 * cerrada: se puede escribir cualquier otra acción.
 */
export const AUDIT_ACTION_SUGGESTIONS = [
  'api_key.created',
  'api_key.revoked',
  'customer.pii_erased',
  'ledger.transaction_reversed',
  'membership.created',
  'merchant.created',
  'merchant.updated',
  'operational_case.acknowledged',
  'operational_case.adjustment_applied',
  'operational_case.adjustment_proposed',
  'operational_case.adjustment_rejected',
  'operational_case.resolved',
  'organization.created',
  'payment_link.created',
  'platform.operation',
  'refund.created',
  'webhook_endpoint.created',
  'webhook_endpoint.disabled',
  'webhook_endpoint.rotated',
  'webhook_event.resent',
] as const;

export const AUDIT_FILTER_KEYS = [
  'action',
  'result',
  'risk_level',
  'actor_id',
  'from',
  'to',
] as const;
export type AuditFilterKey = (typeof AUDIT_FILTER_KEYS)[number];

/** Valores tal como viajan en la URL del panel; `from`/`to` son días UTC. */
export type AuditFilters = Partial<Record<AuditFilterKey, string>>;

const ACTION = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;
// Misma exigencia de versión y variante que `z.string().uuid()` en el API.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

/** `YYYY-MM-DD` a medianoche UTC, la zona en que el panel muestra las fechas. */
function dayStart(value: string): number | null {
  if (!DAY.test(value)) return null;
  // Extremos que el API no puede representar (año 0, o el día siguiente a este).
  if (value.startsWith('0000') || value === '9999-12-31') return null;
  const at = Date.parse(`${value}T00:00:00Z`);
  // El round-trip descarta fechas imposibles como 2026-02-31.
  return Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== value ? null : at;
}

const VALID: Record<AuditFilterKey, (value: string) => boolean> = {
  action: (v) => v.length <= 100 && ACTION.test(v),
  result: (v) => (AUDIT_RESULTS as readonly string[]).includes(v),
  risk_level: (v) => (AUDIT_RISK_LEVELS as readonly string[]).includes(v),
  actor_id: isUuid,
  from: (v) => dayStart(v) !== null,
  to: (v) => dayStart(v) !== null,
};

export function parseAuditFilters(query: Record<string, string | string[] | undefined>): {
  filters: AuditFilters;
  invalid: AuditFilterKey[];
} {
  const filters: AuditFilters = {};
  const invalid: AuditFilterKey[] = [];
  for (const key of AUDIT_FILTER_KEYS) {
    const raw = query[key];
    if (Array.isArray(raw)) {
      invalid.push(key);
      continue;
    }
    // Un formulario GET manda los campos vacíos: equivalen a no filtrar.
    const value = raw?.trim();
    if (!value) continue;
    filters[key] = value;
    if (!VALID[key](value)) invalid.push(key);
  }
  const { from, to } = filters;
  if (from && to && !invalid.includes('from') && !invalid.includes('to') && from > to) {
    invalid.push('from', 'to');
  }
  return { filters, invalid };
}

/** Filtros YA validados a la query del API (`to` incluido → fin exclusivo). */
export function auditApiParams(filters: AuditFilters): Record<string, string> {
  const { from, to, ...same } = filters;
  const out: Record<string, string> = { ...same };
  if (from) out.created_from = new Date(dayStart(from)!).toISOString();
  if (to) out.created_to = new Date(dayStart(to)! + DAY_MS).toISOString();
  return out;
}

/** Enlace del panel que conserva idioma y filtros. */
export function auditEventsHref(
  orgId: string,
  locale: Locale,
  filters: AuditFilters = {},
  before?: string
): string {
  const params = new URLSearchParams();
  if (locale === 'en') params.set('lang', 'en');
  for (const key of AUDIT_FILTER_KEYS) {
    const value = filters[key];
    if (value) params.set(key, value);
  }
  if (before) params.set('before', before);
  const query = params.toString();
  return `/o/${orgId}/events${query ? `?${query}` : ''}`;
}
