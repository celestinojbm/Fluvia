import { insertAuditEvent } from '@fluvia/audit';
import type { PoolClient } from '@fluvia/db';

export interface ProviderConflictInput {
  tenantId: string;
  provider: string;
  providerRef: string | null;
  subjectType: 'payment_attempt' | 'refund' | 'payout' | 'dispute';
  subjectId: string;
  /** Qué contradice qué, p. ej. `failed_then_succeeded`. */
  conflict: string;
  amount: string;
  currency: string;
}

/**
 * El proveedor contradice un resultado que ya se registró. El dinero no se
 * mueve por un aviso tardío, pero tampoco se descarta: queda un caso para que
 * una persona lo concilie. Uno por recurso y contradicción (0086), aunque el
 * proveedor repita el aviso.
 */
export async function recordProviderConflict(
  c: PoolClient,
  input: ProviderConflictInput
): Promise<void> {
  const res = await c.query<{ id: string }>(
    `INSERT INTO operational_cases
       (tenant_id, case_type, severity, provider, provider_ref, discrepancy_status,
        provider_amount, provider_currency, subject_type, subject_id)
     VALUES ($1, 'provider_conflict', 'high', $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (tenant_id, subject_type, subject_id, discrepancy_status)
       WHERE case_type = 'provider_conflict' DO NOTHING
     RETURNING id`,
    [
      input.tenantId,
      input.provider,
      input.providerRef,
      input.conflict,
      input.amount,
      input.currency.trim(),
      input.subjectType,
      input.subjectId,
    ]
  );
  if (!res.rows[0]) return;
  await insertAuditEvent(c, {
    action: 'operational_case.provider_conflict_opened',
    tenantId: input.tenantId,
    context: { actorType: 'system', authMethod: 'none' },
    resourceType: 'operational_case',
    resourceId: res.rows[0].id,
    riskLevel: 'high',
    after: { conflict: input.conflict, subject: `${input.subjectType}:${input.subjectId}` },
  });
}
