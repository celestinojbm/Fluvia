import { createHash } from 'node:crypto';
import { z } from 'zod';
import { withTenantTransaction, type Pool } from '@fluvia/db';
import { CustomerNotFoundError, IdentityError } from './errors.js';

/**
 * Evidencia del consentimiento (RIESGOS-VE §4 y bloqueo 8; migración 0079).
 *
 * Guarda la PRUEBA de que una persona aceptó un documento concreto: tipo,
 * versión, idioma, SHA-256 del texto exacto mostrado, canal y hora del motor.
 * No decide qué dicen los términos ni la divulgación previa (eso es de Legal,
 * #82); solo deja constancia inmutable de lo aceptado.
 *
 * Reglas (las mismas que hace cumplir el motor):
 *  - términos y privacidad exigen `customerId`; la divulgación previa exige
 *    `paymentIntentId` (el pagador del checkout puede no ser customer);
 *  - un customer dado de baja o seudonimizado (TM-05) no acepta nada nuevo;
 *  - las filas no se modifican ni se borran: aceptar otra versión es otra fila.
 *
 * Rol fluvia_app dentro de withTenantTransaction: RLS hace indistinguible un
 * sujeto de otro tenant de uno inexistente.
 */

export const CONSENT_DOCUMENT_KINDS = [
  'terms_of_service',
  'privacy_policy',
  'pre_contract_disclosure',
] as const;
export type ConsentDocumentKind = (typeof CONSENT_DOCUMENT_KINDS)[number];

export const CONSENT_CHANNELS = ['hosted_checkout', 'dashboard', 'api'] as const;
export type ConsentChannel = (typeof CONSENT_CHANNELS)[number];

/** Documentos que obligan a una PERSONA: exigen customer. */
const PERSON_DOCUMENTS: ReadonlySet<ConsentDocumentKind> = new Set([
  'terms_of_service',
  'privacy_policy',
]);

/** SQLSTATE del guard 0079: customer dado de baja o seudonimizado. */
export const CONSENT_SUBJECT_DELETED_SQLSTATE = 'FV457';

/** Espejo exacto de los CHECK de 0079 (el test los compara con el motor). */
export const CONSENT_DOCUMENT_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const CONSENT_DOCUMENT_LOCALE_RE = /^[a-z]{2}-[A-Z]{2}$/;
export const CONSENT_DOCUMENT_SHA256_RE = /^[0-9a-f]{64}$/;

export const RecordConsentSchema = z
  .object({
    customerId: z.string().uuid().optional(),
    paymentIntentId: z.string().uuid().optional(),
    documentKind: z.enum(CONSENT_DOCUMENT_KINDS),
    documentVersion: z.string().regex(CONSENT_DOCUMENT_VERSION_RE, 'invalid document version'),
    documentLocale: z.string().regex(CONSENT_DOCUMENT_LOCALE_RE, 'locale must look like es-VE'),
    documentSha256: z
      .string()
      .regex(CONSENT_DOCUMENT_SHA256_RE, 'documentSha256 must be 64 lowercase hex chars'),
    channel: z.enum(CONSENT_CHANNELS),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (PERSON_DOCUMENTS.has(v.documentKind) && !v.customerId) {
      ctx.addIssue({
        code: 'custom',
        path: ['customerId'],
        message: `${v.documentKind} requires customerId`,
      });
    }
    if (v.documentKind === 'pre_contract_disclosure' && !v.paymentIntentId) {
      ctx.addIssue({
        code: 'custom',
        path: ['paymentIntentId'],
        message: 'pre_contract_disclosure requires paymentIntentId',
      });
    }
  });
export type RecordConsentInput = z.input<typeof RecordConsentSchema>;

export interface ConsentRecordDto {
  id: string;
  customerId: string | null;
  paymentIntentId: string | null;
  documentKind: ConsentDocumentKind;
  documentVersion: string;
  documentLocale: string;
  documentSha256: string;
  channel: ConsentChannel;
  acceptedAt: string;
}

interface ConsentRow {
  id: string;
  customer_id: string | null;
  payment_intent_id: string | null;
  document_kind: ConsentDocumentKind;
  document_version: string;
  document_locale: string;
  document_sha256: string;
  channel: ConsentChannel;
  accepted_at: Date;
}

function toDto(r: ConsentRow): ConsentRecordDto {
  return {
    id: r.id,
    customerId: r.customer_id,
    paymentIntentId: r.payment_intent_id,
    documentKind: r.document_kind,
    documentVersion: r.document_version,
    documentLocale: r.document_locale,
    documentSha256: r.document_sha256,
    channel: r.channel,
    acceptedAt: r.accepted_at.toISOString(),
  };
}

export class ConsentPaymentIntentNotFoundError extends IdentityError {
  constructor() {
    super('Payment intent not found');
  }
}

/**
 * SHA-256 (hex en minúsculas) de los bytes UTF-8 EXACTOS del texto mostrado.
 * Sin normalizar nada: un espacio o un salto de línea distinto es otro texto,
 * y la evidencia tiene que distinguirlo.
 */
export function consentDocumentSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const FOREIGN_KEY_VIOLATION = '23503';

/**
 * Traduce los rechazos del motor a errores de dominio. El motor es la única
 * fuente de verdad del sujeto: la FK compuesta rechaza lo inexistente y lo de
 * otro tenant con el MISMO error (sin oráculo), y el guard FV457 rechaza al
 * customer dado de baja, también si se da de baja en mitad de la operación.
 */
function toDomainError(err: unknown): unknown {
  if (typeof err !== 'object' || err === null) return err;
  const { code, constraint } = err as { code?: unknown; constraint?: unknown };
  if (code === CONSENT_SUBJECT_DELETED_SQLSTATE) return new CustomerNotFoundError();
  if (code === FOREIGN_KEY_VIOLATION) {
    if (constraint === 'consent_records_customer_coherence_fk') return new CustomerNotFoundError();
    if (constraint === 'consent_records_intent_coherence_fk') {
      return new ConsentPaymentIntentNotFoundError();
    }
  }
  return err;
}

const MAX_LIST = 100;

export class ConsentService {
  constructor(
    /** Pool con rol fluvia_app (RLS forzado). */
    private readonly appPool: Pool
  ) {}

  /**
   * Registra una aceptación. Cada llamada es un hecho nuevo (dos aceptaciones
   * de la misma versión son dos filas): la evidencia no se deduplica.
   */
  async record(tenantId: string, rawInput: RecordConsentInput): Promise<ConsentRecordDto> {
    const input = RecordConsentSchema.parse(rawInput);
    try {
      return await withTenantTransaction(this.appPool, tenantId, async (c) => {
        const res = await c.query<ConsentRow>(
          `INSERT INTO consent_records
             (tenant_id, customer_id, payment_intent_id, document_kind, document_version,
              document_locale, document_sha256, channel)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING id, customer_id, payment_intent_id, document_kind, document_version,
                     document_locale, document_sha256, channel, accepted_at`,
          [
            tenantId,
            input.customerId ?? null,
            input.paymentIntentId ?? null,
            input.documentKind,
            input.documentVersion,
            input.documentLocale,
            input.documentSha256,
            input.channel,
          ]
        );
        return toDto(res.rows[0]!);
      });
    } catch (err) {
      throw toDomainError(err);
    }
  }

  /**
   * Historial de un customer, del más reciente al más antiguo. Incluye las
   * aceptaciones de un customer ya seudonimizado: la evidencia sobrevive al
   * derecho al olvido.
   */
  async listForCustomer(
    tenantId: string,
    customerId: string,
    limit = 20
  ): Promise<ConsentRecordDto[]> {
    const capped = Math.min(Math.max(Math.floor(limit), 1), MAX_LIST);
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const res = await c.query<ConsentRow>(
        `SELECT id, customer_id, payment_intent_id, document_kind, document_version,
                document_locale, document_sha256, channel, accepted_at
         FROM consent_records
         WHERE customer_id = $1
         ORDER BY accepted_at DESC, id
         LIMIT $2`,
        [customerId, capped]
      );
      return res.rows.map(toDto);
    });
  }

  /** Aceptaciones ligadas a una compra (divulgación previa y las demás). */
  async listForPaymentIntent(
    tenantId: string,
    paymentIntentId: string
  ): Promise<ConsentRecordDto[]> {
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const res = await c.query<ConsentRow>(
        `SELECT id, customer_id, payment_intent_id, document_kind, document_version,
                document_locale, document_sha256, channel, accepted_at
         FROM consent_records
         WHERE payment_intent_id = $1
         ORDER BY accepted_at DESC, id
         LIMIT $2`,
        [paymentIntentId, MAX_LIST]
      );
      return res.rows.map(toDto);
    });
  }

  /**
   * ¿Aceptó este customer esta versión exacta (y, si se da, este texto exacto)?
   * Para decidir si hay que volver a pedir la aceptación tras publicar una
   * versión nueva. Sin hash compara solo la versión.
   */
  async hasAccepted(
    tenantId: string,
    query: {
      customerId: string;
      documentKind: ConsentDocumentKind;
      documentVersion: string;
      documentSha256?: string;
    }
  ): Promise<boolean> {
    return withTenantTransaction(this.appPool, tenantId, async (c) => {
      const res = await c.query<{ found: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM consent_records
           WHERE customer_id = $1 AND document_kind = $2 AND document_version = $3
             AND ($4::text IS NULL OR document_sha256 = $4)
         ) AS found`,
        [query.customerId, query.documentKind, query.documentVersion, query.documentSha256 ?? null]
      );
      return res.rows[0]!.found;
    });
  }
}
