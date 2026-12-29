-- ============================================================================
-- FLUVIA 0082_reconciliation_agreed_settlement.sql
--   (issue #84 — la conciliación usa la liquidación PACTADA)
--
-- 0073 permite que un cobro en USD fije al crearse una liquidación en VES. 0080
-- clasifica como `currency_mismatch` (crítico) toda línea cuya moneda no sea la
-- del cobro. Juntas, una liquidación CORRECTA en VES abría un caso crítico en el
-- reporte de VES y otro `missing_at_provider` en el de USD.
--
-- Cambio: lo esperado de un cobro es su liquidación pactada (moneda y monto de
-- 0073) cuando existe. Se compara VES con VES:
--   * monto igual al pactado              -> matched
--   * monto distinto, misma moneda        -> amount_mismatch
--   * llegó en una moneda no pactada      -> currency_mismatch
-- Ningún monto se convierte aquí: el pactado se calculó una sola vez al crear.
-- Los cobros sin liquidación pactada se clasifican igual que antes.
--
-- Espejo de ReconciliationService.reconcile. No reclasifica reportes cerrados.
-- Reversión: reinstalar sweep_settlement_reports() de 0080.
-- ============================================================================

CREATE OR REPLACE FUNCTION sweep_settlement_reports()
RETURNS TABLE (metric TEXT, value BIGINT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  n_reports BIGINT;
  n_matched BIGINT;
  n_amount_mismatch BIGINT;
  n_currency_mismatch BIGINT;
  n_missing_in_ledger BIGINT;
  n_missing_at_provider BIGINT;
BEGIN
  WITH due AS (
    -- Reportes sellados listos para conciliar. El lease evita doble proceso.
    SELECT id, tenant_id, provider, currency, period_start, period_end
    FROM settlement_reports
    WHERE status = 'open' AND period_end <= now()
    ORDER BY period_end
    FOR UPDATE SKIP LOCKED
  ),
  lines AS (
    SELECT sl.report_id, sl.provider_ref, sl.amount
    FROM settlement_lines sl
    JOIN due d ON d.id = sl.report_id
  ),
  agreed AS (
    -- Lo que Fluvia ESPERA que liquide el proveedor por cada cobro exitoso. Si el
    -- cobro fijó una liquidación en otra moneda al crearse (0073), se espera ESE
    -- monto en ESA moneda; si no, el monto y la moneda del propio cobro.
    SELECT d.id AS report_id, d.currency AS report_currency,
      pa.id, pa.provider_ref, pa.intent_id, pa.resolved_at,
      CASE WHEN fx.applies THEN pi.settlement_amount ELSE pa.amount END AS amount,
      CASE WHEN fx.applies THEN pi.settlement_currency ELSE pa.currency END AS currency
    FROM due d
    JOIN payment_attempts pa
      ON pa.tenant_id = d.tenant_id
     AND pa.provider = d.provider
     AND pa.status = 'succeeded'
     AND pa.provider_ref IS NOT NULL
     AND pa.resolved_at >= d.period_start
     AND pa.resolved_at < d.period_end
    JOIN payment_intents pi ON pi.id = pa.intent_id AND pi.tenant_id = pa.tenant_id
    -- El monto pactado corresponde al intent COMPLETO: si el intento cobró otra
    -- cosa no se prorratea ni se convierte, se compara lo cobrado.
    CROSS JOIN LATERAL (
      SELECT pi.settlement_currency IS NOT NULL
         AND pa.currency = pi.currency AND pa.amount = pi.amount AS applies
    ) fx
  ),
  charges AS (
    -- El orden pone primero la moneda del reporte: un cobro esperado en otra
    -- moneda solo queda con rn = 1 si no hay ninguno en ella (desempate
    -- determinista: el más antiguo).
    SELECT a.report_id, a.provider_ref, a.amount, a.currency, a.intent_id,
      a.currency <> a.report_currency AS is_foreign,
      row_number() OVER (
        PARTITION BY a.report_id, a.provider_ref
        ORDER BY a.currency <> a.report_currency, a.resolved_at, a.id
      ) AS rn
    FROM agreed a
  ),
  ledger AS (
    SELECT * FROM charges WHERE NOT is_foreign OR rn = 1
  ),
  classified AS (
    INSERT INTO reconciliation_entries
      (report_id, tenant_id, provider, provider_ref, status,
       ledger_amount, provider_amount, payment_intent_id, ledger_currency)
    SELECT
      d.id, d.tenant_id, d.provider,
      COALESCE(l.provider_ref, g.provider_ref),
      CASE
        WHEN g.provider_ref IS NULL THEN 'missing_in_ledger'
        WHEN g.is_foreign THEN 'currency_mismatch'
        WHEN l.provider_ref IS NULL THEN 'missing_at_provider'
        WHEN g.amount = l.amount THEN 'matched'
        ELSE 'amount_mismatch'
      END,
      g.amount, l.amount, g.intent_id, CASE WHEN g.is_foreign THEN g.currency END
    FROM lines l
    FULL OUTER JOIN ledger g
      ON g.report_id = l.report_id AND g.provider_ref = l.provider_ref
    JOIN due d ON d.id = COALESCE(l.report_id, g.report_id)
    -- Un cobro en otra moneda que este reporte no menciona no es asunto suyo.
    WHERE l.provider_ref IS NOT NULL OR NOT g.is_foreign
    RETURNING status
  ),
  marked AS (
    -- TODOS los reportes vencidos quedan `reconciled`, incluso los vacíos
    -- (sin líneas ni ledger): una corrida sin discrepancias también cierra.
    UPDATE settlement_reports
    SET status = 'reconciled', reconciled_at = now()
    WHERE id IN (SELECT id FROM due)
    RETURNING id
  )
  SELECT
    (SELECT count(*) FROM marked),
    (SELECT count(*) FROM classified WHERE status = 'matched'),
    (SELECT count(*) FROM classified WHERE status = 'amount_mismatch'),
    (SELECT count(*) FROM classified WHERE status = 'currency_mismatch'),
    (SELECT count(*) FROM classified WHERE status = 'missing_in_ledger'),
    (SELECT count(*) FROM classified WHERE status = 'missing_at_provider')
  INTO n_reports, n_matched, n_amount_mismatch, n_currency_mismatch,
       n_missing_in_ledger, n_missing_at_provider;

  RETURN QUERY VALUES
    ('reports_reconciled', n_reports),
    ('matched', n_matched),
    ('amount_mismatch', n_amount_mismatch),
    ('currency_mismatch', n_currency_mismatch),
    ('missing_in_ledger', n_missing_in_ledger),
    ('missing_at_provider', n_missing_at_provider);
END;
$$;
