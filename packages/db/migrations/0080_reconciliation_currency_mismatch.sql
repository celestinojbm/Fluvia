-- ============================================================================
-- FLUVIA 0080_reconciliation_currency_mismatch.sql  (#84 — conciliación por moneda)
--
-- Hasta aquí el motor solo buscaba cobros en la MISMA moneda del reporte. Si el
-- proveedor liquidaba en VES un cobro hecho en USD, la línea salía como
-- `missing_in_ledger` ("Fluvia no ve este dinero"): falso, el cobro existe y el
-- operador abría un SEV-1 buscando un intent perdido.
--
-- Clase nueva `currency_mismatch`: la referencia existe en ambos lados, pero en
-- monedas distintas. Los montos NO son comparables: jamás se restan ni se
-- convierten aquí. Va a revisión humana, con la severidad que ya tenía
-- (`critical`): aclarar la causa no rebaja la alerta.
--
-- Aditiva: las corridas históricas son inmutables y no se reclasifican.
-- ============================================================================

-- 1. Entries: clase nueva + moneda del cobro cuando NO es la del reporte.
ALTER TABLE reconciliation_entries
  DROP CONSTRAINT reconciliation_entries_status_check,
  ADD CONSTRAINT reconciliation_entries_status_check CHECK (status IN (
    'matched', 'amount_mismatch', 'currency_mismatch',
    'missing_in_ledger', 'missing_at_provider'
  )),
  ADD COLUMN ledger_currency CHAR(3),
  -- NULL = ledger_amount está en la moneda del reporte. Con moneda distinta, la
  -- entry es currency_mismatch y lleva la evidencia de los dos lados.
  ADD CONSTRAINT reconciliation_entries_currency_ck CHECK (
    (status = 'currency_mismatch') = (ledger_currency IS NOT NULL)
    AND (status <> 'currency_mismatch' OR (
      ledger_amount IS NOT NULL AND provider_amount IS NOT NULL
      AND payment_intent_id IS NOT NULL
    ))
  );

-- 2. Casos: el snapshot guardaba montos SIN moneda. Los casos anteriores a esta
--    migración quedan en NULL (moneda no registrada).
ALTER TABLE operational_cases
  ADD COLUMN ledger_currency CHAR(3),
  ADD COLUMN provider_currency CHAR(3);

CREATE OR REPLACE FUNCTION materialize_reconciliation_case()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  report_currency CHAR(3);
BEGIN
  IF NEW.status <> 'matched' THEN
    SELECT currency INTO report_currency
    FROM settlement_reports
    WHERE id = NEW.report_id AND tenant_id = NEW.tenant_id;

    INSERT INTO operational_cases
      (tenant_id, case_type, severity, reconciliation_entry_id, report_id,
       provider, provider_ref, discrepancy_status, ledger_amount, provider_amount,
       ledger_currency, provider_currency)
    VALUES (
      NEW.tenant_id,
      'reconciliation_discrepancy',
      CASE NEW.status
        -- Dinero que el proveedor liquidó y Fluvia no ve: lo más peligroso.
        WHEN 'missing_in_ledger' THEN 'critical'
        -- Liquidado en otra moneda: antes caía en missing_in_ledger (critical).
        WHEN 'currency_mismatch' THEN 'critical'
        -- Montos que difieren / cobros que el proveedor no reporta: alto.
        WHEN 'amount_mismatch' THEN 'high'
        WHEN 'missing_at_provider' THEN 'high'
        ELSE 'medium'
      END,
      NEW.id, NEW.report_id, NEW.provider, NEW.provider_ref, NEW.status,
      NEW.ledger_amount, NEW.provider_amount,
      CASE WHEN NEW.ledger_amount IS NOT NULL
        THEN COALESCE(NEW.ledger_currency, report_currency) END,
      CASE WHEN NEW.provider_amount IS NOT NULL THEN report_currency END
    )
    ON CONFLICT (reconciliation_entry_id) DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;

-- 3. Barrido continuo: MISMA clasificación que ReconciliationService.reconcile.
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
  ledger AS (
    -- Lo que Fluvia CREE liquidado: intentos succeeded con provider_ref dentro
    -- del periodo, mismo proveedor/moneda (idéntico al motor per-tenant).
    SELECT d.id AS report_id, pa.provider_ref, pa.amount, pa.intent_id
    FROM due d
    JOIN payment_attempts pa
      ON pa.tenant_id = d.tenant_id
     AND pa.provider = d.provider
     AND pa.currency = d.currency
     AND pa.status = 'succeeded'
     AND pa.provider_ref IS NOT NULL
     AND pa.resolved_at >= d.period_start
     AND pa.resolved_at < d.period_end
  ),
  cross_currency AS (
    -- Líneas sin contraparte en la moneda del reporte cuya referencia SÍ tiene un
    -- cobro `succeeded` en OTRA moneda (mismo tenant/proveedor/periodo).
    -- DISTINCT ON: a lo sumo una fila por referencia, con desempate determinista.
    SELECT DISTINCT ON (d.id, pa.provider_ref)
      d.id AS report_id, pa.provider_ref, pa.amount, pa.currency, pa.intent_id
    FROM due d
    JOIN lines l ON l.report_id = d.id
    JOIN payment_attempts pa
      ON pa.tenant_id = d.tenant_id
     AND pa.provider = d.provider
     AND pa.provider_ref = l.provider_ref
     AND pa.currency <> d.currency
     AND pa.status = 'succeeded'
     AND pa.resolved_at >= d.period_start
     AND pa.resolved_at < d.period_end
    ORDER BY d.id, pa.provider_ref, pa.resolved_at, pa.id
  ),
  classified AS (
    INSERT INTO reconciliation_entries
      (report_id, tenant_id, provider, provider_ref, status,
       ledger_amount, provider_amount, payment_intent_id, ledger_currency)
    SELECT
      d.id, d.tenant_id, d.provider,
      COALESCE(l.provider_ref, g.provider_ref),
      CASE
        WHEN x.provider_ref IS NOT NULL THEN 'currency_mismatch'
        WHEN g.provider_ref IS NULL THEN 'missing_in_ledger'
        WHEN l.provider_ref IS NULL THEN 'missing_at_provider'
        WHEN g.amount = l.amount THEN 'matched'
        ELSE 'amount_mismatch'
      END,
      COALESCE(g.amount, x.amount), l.amount, COALESCE(g.intent_id, x.intent_id), x.currency
    FROM lines l
    FULL OUTER JOIN ledger g
      ON g.report_id = l.report_id AND g.provider_ref = l.provider_ref
    LEFT JOIN cross_currency x
      ON g.provider_ref IS NULL
     AND x.report_id = l.report_id AND x.provider_ref = l.provider_ref
    JOIN due d ON d.id = COALESCE(l.report_id, g.report_id)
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

REVOKE ALL ON FUNCTION sweep_settlement_reports() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sweep_settlement_reports() TO fluvia_worker;
