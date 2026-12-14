import { createHash } from 'node:crypto';
import { withPlatformOperation } from '@fluvia/audit';
import type { Pool, PoolClient } from '@fluvia/db';
import { z } from 'zod';
import { IdentityError } from './errors.js';

/**
 * #90 — filtrado SDN de OFAC de comercios (migración 0071).
 *
 * PLANO DE PLATAFORMA, igual que {@link MerchantRiskAdmin}: pool admin, razón
 * obligatoria y auditoría `platform.operation` de riesgo alto en la MISMA
 * transacción. Se opera por CLI (`merchant-risk sanctions-*`, runbook
 * `docs/ops/runbooks/merchant-risk.md`). Jamás exponerlo a requests de
 * usuarios finales.
 *
 * El MOTOR decide (no este servicio): un alta o renombrado que coincide con la
 * lista vigente deja el comercio `frozen` y registra la coincidencia; descongelar
 * con una coincidencia abierta o confirmada falla con FV454. Aquí solo se carga
 * la lista, se re-revisa a los comercios existentes y se resuelven coincidencias.
 *
 * Fuente: los CSV «legacy» de OFAC (`SDN.CSV` y `ALT.CSV`), que el operador
 * descarga de la web de OFAC. Este servicio NO descarga nada: el sandbox no
 * tiene salida a internet y la procedencia del archivo la certifica el operador
 * (su SHA-256 queda en la carga).
 */

// ---------------------------------------------------------------------------
// Errores
// ---------------------------------------------------------------------------

/** El CSV no tiene el formato de OFAC esperado. `line` es 1-based. */
export class OfacCsvFormatError extends IdentityError {
  constructor(
    readonly file: 'sdn' | 'alt',
    readonly line: number,
    detail: string
  ) {
    super(`${file.toUpperCase()}.CSV line ${line}: ${detail}`);
  }
}

/**
 * La lista nueva es sospechosamente pequeña: por debajo del mínimo absoluto, o
 * menos de la mitad de la carga anterior. Un archivo truncado vaciaría la lista
 * vigente y dejaría pasar a todos.
 */
export class SanctionsListTooSmallError extends IdentityError {
  constructor(
    readonly parties: number,
    readonly required: number
  ) {
    super(`Sanctions list has ${parties} parties, at least ${required} required`);
  }
}

/**
 * La carga congelaría a más comercios ACTIVOS que el límite. Comparar solo
 * nombres da falsos positivos (una entrada como «TACO LLC» o «THE BASE» queda
 * en una palabra), y congelar corta el dinero de comercios reales: por encima
 * del límite el operador revisa primero con `--dry-run` y repite con
 * `--max-freezes`. La lista vigente no cambia.
 */
export class SanctionsMassFreezeError extends IdentityError {
  constructor(
    readonly merchantIds: string[],
    readonly limit: number
  ) {
    super(
      `Sanctions import would freeze ${merchantIds.length} active merchants (limit ${limit}); ` +
        'review them with --dry-run and repeat with --max-freezes'
    );
  }
}

export class SanctionsHitNotFoundError extends IdentityError {
  constructor() {
    super('Sanctions screening hit not found');
  }
}

export class SanctionsHitAlreadyReviewedError extends IdentityError {
  constructor(
    readonly id: string,
    readonly status: SanctionsHitStatus
  ) {
    super(`Sanctions screening hit ${id} was already reviewed (${status})`);
  }
}

// ---------------------------------------------------------------------------
// CSV de OFAC
// ---------------------------------------------------------------------------

export type SanctionsPartyType = 'individual' | 'entity';
export type SanctionsNameKind = 'primary' | 'aka' | 'fka' | 'nka';

/** Un nombre de la lista: el principal de una parte o uno de sus alias. */
export interface OfacSdnEntry {
  /** `ent_num` de OFAC. */
  sourceRef: string;
  /** `alt_num`; null = nombre principal. */
  aliasRef: string | null;
  name: string;
  nameKind: SanctionsNameKind;
  partyType: SanctionsPartyType;
  programs: string;
}

export interface ParsedOfacSdn {
  entries: OfacSdnEntry[];
  /** Personas y entidades (nombres principales). */
  parties: number;
  /** Buques y aeronaves descartados (no son comercios), con sus alias. */
  skippedVesselsAndAircraft: number;
}

/**
 * CSV RFC 4180: comas, comillas dobles, `""` como comilla escapada, saltos de
 * línea dentro de comillas, CRLF o LF. Los CSV de OFAC terminan con un carácter
 * SUB (0x1A) de fin de archivo; se ignora. Devuelve cada registro con la línea
 * (1-based) en la que empieza.
 */
export function parseCsv(text: string, file: 'sdn' | 'alt'): { line: number; fields: string[] }[] {
  // Recorta el SUB (0x1A) y el espacio final sin una regex con un carácter de
  // control (no-control-regex).
  let end = text.length;
  while (end > 0 && (text.charCodeAt(end - 1) === 0x1a || /\s/.test(text[end - 1]!))) end--;
  const src = text.slice(0, end);
  const rows: { line: number; fields: string[] }[] = [];
  let fields: string[] = [];
  let field = '';
  let inQuotes = false;
  let quotedField = false;
  let line = 1;
  let rowLine = 1;

  const endField = () => {
    fields.push(field);
    field = '';
    quotedField = false;
  };
  const endRow = () => {
    endField();
    // Línea en blanco: un solo campo vacío sin comillas.
    if (!(fields.length === 1 && fields[0] === '')) rows.push({ line: rowLine, fields });
    fields = [];
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (field.length > 0 || quotedField) {
        throw new OfacCsvFormatError(file, line, 'unexpected quote inside an unquoted field');
      }
      inQuotes = true;
      quotedField = true;
    } else if (ch === ',') {
      endField();
    } else if (ch === '\r' && src[i + 1] === '\n') {
      // CRLF: el \n cierra el registro.
    } else if (ch === '\n') {
      endRow();
      line++;
      rowLine = line;
    } else {
      if (quotedField) {
        throw new OfacCsvFormatError(file, line, 'text after a closing quote');
      }
      field += ch;
    }
  }
  if (inQuotes) throw new OfacCsvFormatError(file, rowLine, 'unterminated quoted field');
  if (field.length > 0 || fields.length > 0 || quotedField) endRow();
  return rows;
}

/** OFAC marca los campos vacíos con `-0-` (a veces con espacios). */
const ofacValue = (raw: string | undefined): string | null => {
  const v = (raw ?? '').trim();
  return v === '' || v === '-0-' ? null : v;
};

const REF_RE = /^[0-9]{1,12}$/;
const MAX_NAME = 400;
const MAX_PROGRAMS = 400;

/**
 * Convierte `SDN.CSV` (y opcionalmente `ALT.CSV`) en nombres comparables.
 * Falla CERRADO ante cualquier fila que no entienda: un archivo que no es el
 * de OFAC no debe convertirse en una lista vacía o a medias.
 *
 * SDN.CSV:  ent_num, SDN_Name, SDN_Type, Program, Title, Call_Sign, Vess_type,
 *           Tonnage, GRT, Vess_flag, Vess_owner, Remarks
 * ALT.CSV:  ent_num, alt_num, alt_type, alt_name, alt_remarks
 */
export function parseOfacSdnCsv(sdnCsv: string, altCsv?: string): ParsedOfacSdn {
  const entries: OfacSdnEntry[] = [];
  const parties = new Map<string, { partyType: SanctionsPartyType; programs: string }>();
  const skipped = new Set<string>();
  let skippedNames = 0;

  for (const { line, fields } of parseCsv(sdnCsv, 'sdn')) {
    if (fields.length < 4) {
      throw new OfacCsvFormatError(
        'sdn',
        line,
        `expected at least 4 columns, got ${fields.length}`
      );
    }
    const ref = ofacValue(fields[0]);
    if (!ref || !REF_RE.test(ref)) throw new OfacCsvFormatError('sdn', line, 'invalid ent_num');
    if (parties.has(ref) || skipped.has(ref)) {
      throw new OfacCsvFormatError('sdn', line, `duplicate ent_num ${ref}`);
    }
    const name = ofacValue(fields[1]);
    if (!name) throw new OfacCsvFormatError('sdn', line, 'empty SDN_Name');
    if (name.length > MAX_NAME) throw new OfacCsvFormatError('sdn', line, 'SDN_Name too long');

    const type = ofacValue(fields[2])?.toLowerCase() ?? null;
    if (type === 'vessel' || type === 'aircraft') {
      skipped.add(ref);
      skippedNames++;
      continue;
    }
    if (type !== null && type !== 'individual') {
      throw new OfacCsvFormatError('sdn', line, `unknown SDN_Type ${JSON.stringify(type)}`);
    }
    const partyType: SanctionsPartyType = type === 'individual' ? 'individual' : 'entity';
    const programs = (ofacValue(fields[3]) ?? '').slice(0, MAX_PROGRAMS);
    parties.set(ref, { partyType, programs });
    entries.push({
      sourceRef: ref,
      aliasRef: null,
      name,
      nameKind: 'primary',
      partyType,
      programs,
    });
  }

  if (altCsv !== undefined) {
    const seen = new Set<string>();
    for (const { line, fields } of parseCsv(altCsv, 'alt')) {
      if (fields.length < 4) {
        throw new OfacCsvFormatError(
          'alt',
          line,
          `expected at least 4 columns, got ${fields.length}`
        );
      }
      const ref = ofacValue(fields[0]);
      const altRef = ofacValue(fields[1]);
      if (!ref || !REF_RE.test(ref)) throw new OfacCsvFormatError('alt', line, 'invalid ent_num');
      if (!altRef || !REF_RE.test(altRef)) {
        throw new OfacCsvFormatError('alt', line, 'invalid alt_num');
      }
      if (skipped.has(ref)) {
        skippedNames++;
        continue;
      }
      const party = parties.get(ref);
      if (!party) {
        // Un alias de una parte que no está en SDN.CSV: los dos archivos no son
        // de la misma publicación.
        throw new OfacCsvFormatError('alt', line, `ent_num ${ref} is not in SDN.CSV`);
      }
      const key = `${ref}/${altRef}`;
      if (seen.has(key)) throw new OfacCsvFormatError('alt', line, `duplicate alt_num ${key}`);
      seen.add(key);
      const kind = ofacValue(fields[2])?.toLowerCase() ?? null;
      if (kind !== 'aka' && kind !== 'fka' && kind !== 'nka') {
        throw new OfacCsvFormatError('alt', line, `unknown alt_type ${JSON.stringify(kind)}`);
      }
      const name = ofacValue(fields[3]);
      if (!name) throw new OfacCsvFormatError('alt', line, 'empty alt_name');
      if (name.length > MAX_NAME) throw new OfacCsvFormatError('alt', line, 'alt_name too long');
      entries.push({
        sourceRef: ref,
        aliasRef: altRef,
        name,
        nameKind: kind,
        partyType: party.partyType,
        programs: party.programs,
      });
    }
  }

  return { entries, parties: parties.size, skippedVesselsAndAircraft: skippedNames };
}

// ---------------------------------------------------------------------------
// Servicio de plataforma
// ---------------------------------------------------------------------------

export type SanctionsHitStatus = 'open' | 'cleared' | 'confirmed';

export interface SanctionsImportDto {
  id: string;
  source: 'ofac_sdn';
  publishedOn: string;
  primaryFileSha256: string;
  aliasFileSha256: string | null;
  entryCount: number;
  skippedCount: number;
  importedBy: string;
  importedAt: string;
  reason: string;
}

export interface SanctionsHitDto {
  id: string;
  tenantId: string;
  merchantId: string;
  source: 'ofac_sdn';
  sourceRef: string;
  listedName: string;
  merchantName: string;
  importId: string;
  detectedAt: string;
  status: SanctionsHitStatus;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewReason: string | null;
}

export interface RescreenedMerchant {
  merchantId: string;
  tenantId: string;
  hitsAdded: number;
  /** true si este re-screening lo congeló (estaba activo con una coincidencia abierta). */
  frozen: boolean;
}

export interface SanctionsImportResult {
  import: SanctionsImportDto;
  /** Personas y entidades de la lista. */
  parties: number;
  /** Nombres sin palabras comparables (p. ej. solo siglas cortas), no cargados. */
  skippedNames: number;
  rescreened: RescreenedMerchant[];
  /** true = simulación: nada se guardó (ni lista, ni coincidencias, ni congelados, ni auditoría). */
  dryRun: boolean;
}

/** Máximo de comercios activos que una carga puede congelar sin `--max-freezes`. */
export const DEFAULT_MAX_SANCTIONS_FREEZES = 20;

/** Mínimo de partes por defecto. La SDN real tiene varios miles; un archivo con menos está truncado o no es el de OFAC. */
export const DEFAULT_MIN_SANCTIONS_PARTIES = 1000;

const Reason = z
  .string()
  .trim()
  .min(1, 'reason is required')
  .max(1000, 'reason must be at most 1000 characters');
const Actor = z.string().trim().toLowerCase().uuid('actorId must be the operator user id (uuid)');
const Id = z.string().trim().toLowerCase().uuid('id must be a uuid');
const PublishedOn = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'publishedOn must be YYYY-MM-DD')
  .refine((d) => {
    const t = new Date(`${d}T00:00:00Z`);
    return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(d);
  }, 'publishedOn is not a real date');

const ImportInput = z.object({
  sdnCsv: z.instanceof(Buffer),
  altCsv: z.instanceof(Buffer).optional(),
  publishedOn: PublishedOn,
  actorId: Actor,
  reason: Reason,
  minParties: z.number().int().min(1).default(DEFAULT_MIN_SANCTIONS_PARTIES),
  /** Acepta una lista con menos de la mitad de partes que la carga anterior. */
  allowShrink: z.boolean().default(false),
  /** Máximo de comercios activos que esta carga puede congelar. */
  maxFreezes: z.number().int().min(0).default(DEFAULT_MAX_SANCTIONS_FREEZES),
  /** Simula la carga y el re-screening, y deshace todo. */
  dryRun: z.boolean().default(false),
});

/** Corta la transacción de una simulación (ROLLBACK) llevando su resultado. */
class DryRunRollback extends Error {
  constructor(readonly result: SanctionsImportResult) {
    super('dry run');
  }
}
const RescreenInput = z.object({ actorId: Actor, reason: Reason });
const ReviewInput = z.object({
  hitId: Id,
  decision: z.enum(['cleared', 'confirmed']),
  actorId: Actor,
  reason: Reason,
});

interface ImportRow {
  id: string;
  source: 'ofac_sdn';
  published_on: string;
  primary_file_sha256: string;
  alias_file_sha256: string | null;
  entry_count: number;
  skipped_count: number;
  imported_by: string;
  imported_at: Date;
  reason: string;
}

interface HitRow {
  id: string;
  tenant_id: string;
  merchant_id: string;
  source: 'ofac_sdn';
  source_ref: string;
  listed_name: string;
  merchant_name: string;
  import_id: string;
  detected_at: Date;
  status: SanctionsHitStatus;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  review_reason: string | null;
}

interface RescreenRow {
  merchant_id: string;
  tenant_id: string;
  hits_added: number;
  frozen: boolean;
}

// published_on como texto: un DATE como Date de JS se corre de día según la TZ.
const IMPORT_COLUMNS = `id, source, published_on::text AS published_on, primary_file_sha256,
  alias_file_sha256, entry_count, skipped_count, imported_by, imported_at, reason`;
const HIT_COLUMNS = `id, tenant_id, merchant_id, source, source_ref, listed_name, merchant_name,
  import_id, detected_at, status, reviewed_by, reviewed_at, review_reason`;

/** Serializa cargas concurrentes (dos operadores, o un reintento). */
const IMPORT_LOCK = 'fluvia:sanctions_list_import';

const toImport = (r: ImportRow): SanctionsImportDto => ({
  id: r.id,
  source: r.source,
  publishedOn: r.published_on,
  primaryFileSha256: r.primary_file_sha256,
  aliasFileSha256: r.alias_file_sha256,
  entryCount: r.entry_count,
  skippedCount: r.skipped_count,
  importedBy: r.imported_by,
  importedAt: r.imported_at.toISOString(),
  reason: r.reason,
});

const toHit = (r: HitRow): SanctionsHitDto => ({
  id: r.id,
  tenantId: r.tenant_id,
  merchantId: r.merchant_id,
  source: r.source,
  sourceRef: r.source_ref,
  listedName: r.listed_name,
  merchantName: r.merchant_name,
  importId: r.import_id,
  detectedAt: r.detected_at.toISOString(),
  status: r.status,
  reviewedBy: r.reviewed_by,
  reviewedAt: r.reviewed_at?.toISOString() ?? null,
  reviewReason: r.review_reason,
});

const toRescreened = (r: RescreenRow): RescreenedMerchant => ({
  merchantId: r.merchant_id,
  tenantId: r.tenant_id,
  hitsAdded: r.hits_added,
  frozen: r.frozen,
});

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

/**
 * Texto de un CSV de OFAC: UTF-8 estricto si el archivo es UTF-8 válido (sin el
 * BOM), si no latin1. Una secuencia UTF-8 válida con bytes altos es
 * prácticamente imposible en un archivo latin1 real, así que no hay ambigüedad.
 */
export function decodeOfacCsv(b: Buffer): string {
  try {
    return UTF8_STRICT.decode(b);
  } catch {
    return b.toString('latin1');
  }
}

export class SanctionsScreeningAdmin {
  constructor(private readonly adminPool: Pool) {}

  /**
   * Reemplaza la lista vigente por la de estos archivos y re-revisa a TODOS los
   * comercios, en una sola transacción auditada: no hay ventana con la lista
   * nueva cargada y los comercios existentes sin revisar.
   *
   * Si congelaría a más de `maxFreezes` comercios activos, falla sin tocar nada
   * ({@link SanctionsMassFreezeError}). `dryRun` hace todo y lo deshace: sirve
   * para ver qué comercios se congelarían antes de cargar.
   */
  async importOfacSdn(raw: {
    sdnCsv: Buffer;
    altCsv?: Buffer;
    publishedOn: string;
    actorId: string;
    reason: string;
    minParties?: number;
    allowShrink?: boolean;
    maxFreezes?: number;
    dryRun?: boolean;
  }): Promise<SanctionsImportResult> {
    const input = ImportInput.parse(raw);
    // UTF-8 si el archivo lo es (ASCII puro incluido); si no, latin1 (Windows-1252
    // de OFAC): un byte raro no debe tumbar la carga. Decodificar a ciegas como
    // latin1 un archivo UTF-8 convertía «PETRÓLEOS» en «PETRÃ\x93LEOS» y la
    // entrada dejaba de coincidir sin ningún error (fallo ABIERTO).
    const parsed = parseOfacSdnCsv(
      decodeOfacCsv(input.sdnCsv),
      input.altCsv ? decodeOfacCsv(input.altCsv) : undefined
    );
    if (parsed.parties < input.minParties) {
      throw new SanctionsListTooSmallError(parsed.parties, input.minParties);
    }
    const rows = JSON.stringify(
      parsed.entries.map((e) => ({
        source_ref: e.sourceRef,
        alias_ref: e.aliasRef,
        name: e.name,
        name_kind: e.nameKind,
        party_type: e.partyType,
        programs: e.programs,
      }))
    );

    const details: Record<string, unknown> = {
      operation: 'sanctions_list.import',
      source: 'ofac_sdn',
      publishedOn: input.publishedOn,
      primaryFileSha256: sha256(input.sdnCsv),
      aliasFileSha256: input.altCsv ? sha256(input.altCsv) : null,
      parties: parsed.parties,
    };

    try {
      return await withPlatformOperation(
        this.adminPool,
        { actorId: input.actorId, reason: input.reason, resourceType: 'sanctions_list', details },
        async (c) => {
          await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [IMPORT_LOCK]);

          if (!input.allowShrink) {
            const prev = await c.query<{ parties: string }>(
              `SELECT count(DISTINCT source_ref) AS parties FROM sanctions_list_entries
             WHERE source = 'ofac_sdn'`
            );
            const previous = Number(prev.rows[0]!.parties);
            if (parsed.parties * 2 < previous) {
              throw new SanctionsListTooSmallError(parsed.parties, Math.ceil(previous / 2));
            }
          }

          // Misma condición que el CHECK `sanctions_list_entries_tokens_comparable`
          // (0071), evaluada en el motor: los nombres sin palabras comparables se
          // cuentan y no se cargan.
          const counts = await c.query<{ kept: number; skipped: number }>(
            `SELECT count(*) FILTER (WHERE t.comparable)::int AS kept,
                  count(*) FILTER (WHERE NOT t.comparable)::int AS skipped
           FROM jsonb_to_recordset($1::jsonb) AS r(name text)
           CROSS JOIN LATERAL (
             SELECT cardinality(fluvia_sanctions_tokens(r.name)) > 0
                AND length(array_to_string(fluvia_sanctions_tokens(r.name), '')) >= 4 AS comparable
           ) t`,
            [rows]
          );
          const { kept, skipped } = counts.rows[0]!;
          if (kept === 0) throw new SanctionsListTooSmallError(0, input.minParties);

          const imp = await c.query<ImportRow>(
            `INSERT INTO sanctions_list_imports
             (source, published_on, primary_file_sha256, alias_file_sha256,
              entry_count, skipped_count, imported_by, reason)
           VALUES ('ofac_sdn', $1, $2, $3, $4, $5, $6, $7)
           RETURNING ${IMPORT_COLUMNS}`,
            [
              input.publishedOn,
              details.primaryFileSha256,
              details.aliasFileSha256,
              kept,
              skipped,
              input.actorId,
              input.reason,
            ]
          );
          const importRow = imp.rows[0]!;

          await c.query(`DELETE FROM sanctions_list_entries WHERE source = 'ofac_sdn'`);
          await c.query(
            `INSERT INTO sanctions_list_entries
             (import_id, source, source_ref, alias_ref, name, name_kind, party_type, programs)
           SELECT $2, 'ofac_sdn', r.source_ref, r.alias_ref, r.name, r.name_kind, r.party_type,
                  r.programs
           FROM jsonb_to_recordset($1::jsonb) AS r(source_ref text, alias_ref text,
                  name text, name_kind text, party_type text, programs text)
           WHERE cardinality(fluvia_sanctions_tokens(r.name)) > 0
             AND length(array_to_string(fluvia_sanctions_tokens(r.name), '')) >= 4`,
            [rows, importRow.id]
          );

          const rescreened = await this.runRescreen(c);
          const result: SanctionsImportResult = {
            import: toImport(importRow),
            parties: parsed.parties,
            skippedNames: skipped,
            rescreened,
            dryRun: input.dryRun,
          };
          // Las dos salidas sin efecto lanzan: withPlatformOperation hace ROLLBACK.
          if (input.dryRun) throw new DryRunRollback(result);
          const frozen = rescreened.filter((r) => r.frozen).map((r) => r.merchantId);
          if (frozen.length > input.maxFreezes) {
            throw new SanctionsMassFreezeError(frozen, input.maxFreezes);
          }
          Object.assign(details, {
            importId: importRow.id,
            entryCount: kept,
            skippedCount: skipped,
            ...summarize(rescreened),
          });
          return result;
        }
      );
    } catch (err) {
      if (err instanceof DryRunRollback) return err.result;
      throw err;
    }
  }

  /**
   * Re-revisa a todos los comercios contra la lista vigente sin recargarla
   * (p. ej. tras descartar coincidencias, o para verificar el estado).
   */
  async rescreen(raw: { actorId: string; reason: string }): Promise<RescreenedMerchant[]> {
    const input = RescreenInput.parse(raw);
    const details: Record<string, unknown> = { operation: 'sanctions_list.rescreen' };
    return withPlatformOperation(
      this.adminPool,
      { actorId: input.actorId, reason: input.reason, resourceType: 'sanctions_list', details },
      async (c) => {
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [IMPORT_LOCK]);
        const rescreened = await this.runRescreen(c);
        Object.assign(details, summarize(rescreened));
        return rescreened;
      }
    );
  }

  private async runRescreen(c: PoolClient): Promise<RescreenedMerchant[]> {
    const res = await c.query<RescreenRow>(
      'SELECT merchant_id, tenant_id, hits_added, frozen FROM fluvia_sanctions_rescreen_merchants()'
    );
    return res.rows.map(toRescreened);
  }

  async latestImport(): Promise<SanctionsImportDto | null> {
    const res = await this.adminPool.query<ImportRow>(
      `SELECT ${IMPORT_COLUMNS} FROM sanctions_list_imports
       WHERE source = 'ofac_sdn' ORDER BY imported_at DESC, id DESC LIMIT 1`
    );
    return res.rows[0] ? toImport(res.rows[0]) : null;
  }

  async listHits(
    options: { status?: SanctionsHitStatus; merchantId?: string } = {}
  ): Promise<SanctionsHitDto[]> {
    const status = options.status
      ? z.enum(['open', 'cleared', 'confirmed']).parse(options.status)
      : null;
    const merchantId = options.merchantId ? Id.parse(options.merchantId) : null;
    const res = await this.adminPool.query<HitRow>(
      `SELECT ${HIT_COLUMNS} FROM sanctions_screening_hits
       WHERE ($1::text IS NULL OR status = $1) AND ($2::uuid IS NULL OR merchant_id = $2)
       ORDER BY detected_at, id`,
      [status, merchantId]
    );
    return res.rows.map(toHit);
  }

  /**
   * Resuelve una coincidencia abierta. `cleared` = falso positivo: el comercio
   * puede descongelarse después (`merchant-risk unfreeze`) si no le queda otra
   * abierta. `confirmed` = es la parte sancionada: el motor no lo deja activo.
   * Ninguna de las dos descongela por sí sola.
   */
  async reviewHit(raw: {
    hitId: string;
    decision: 'cleared' | 'confirmed';
    actorId: string;
    reason: string;
  }): Promise<SanctionsHitDto> {
    const input = ReviewInput.parse(raw);
    const current = await this.adminPool.query<HitRow>(
      `SELECT ${HIT_COLUMNS} FROM sanctions_screening_hits WHERE id = $1`,
      [input.hitId]
    );
    const row = current.rows[0];
    if (!row) throw new SanctionsHitNotFoundError();
    if (row.status !== 'open') throw new SanctionsHitAlreadyReviewedError(row.id, row.status);

    return withPlatformOperation(
      this.adminPool,
      {
        tenantId: row.tenant_id,
        actorId: input.actorId,
        reason: input.reason,
        resourceType: 'sanctions_screening_hit',
        resourceId: row.id,
        details: {
          operation: `sanctions_hit.${input.decision === 'cleared' ? 'clear' : 'confirm'}`,
          merchantId: row.merchant_id,
          source: row.source,
          sourceRef: row.source_ref,
        },
      },
      async (c) => {
        const res = await c.query<HitRow>(
          `UPDATE sanctions_screening_hits
           SET status = $2, reviewed_by = $3, reviewed_at = now(), review_reason = $4
           WHERE id = $1 AND status = 'open'
           RETURNING ${HIT_COLUMNS}`,
          [input.hitId, input.decision, input.actorId, input.reason]
        );
        if (!res.rows[0]) {
          // Otro operador la resolvió entre la lectura y aquí.
          const now = await c.query<{ status: SanctionsHitStatus }>(
            'SELECT status FROM sanctions_screening_hits WHERE id = $1',
            [input.hitId]
          );
          throw new SanctionsHitAlreadyReviewedError(input.hitId, now.rows[0]!.status);
        }
        return toHit(res.rows[0]);
      }
    );
  }
}

/** Resumen para la auditoría: ids de los comercios congelados, no sus nombres. */
function summarize(rescreened: RescreenedMerchant[]): Record<string, unknown> {
  return {
    hitsAdded: rescreened.reduce((n, r) => n + r.hitsAdded, 0),
    frozenMerchantIds: rescreened.filter((r) => r.frozen).map((r) => r.merchantId),
  };
}
