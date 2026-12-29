-- ============================================================================
-- FLUVIA 0086_provider_conflicts.sql  (auditoría 2026-12: conciliación y disputas)
--
--  1. `disputes.payment_intent_id`: a qué cobro pertenece la disputa. Lo
--     disputado (abierto, en revisión o perdido) ocupa cupo de devolución: el
--     mismo cobro no se devuelve por las dos vías.
--  2. `operational_cases` admite `provider_conflict`: el proveedor contradice un
--     resultado ya registrado. Uno por recurso y tipo de contradicción, aunque
--     el evento se repita. No mueve dinero.
--  3. `sweep_settlement_reports()` espera a que lleguen las líneas: antes un
--     reporte de un periodo ya cerrado se conciliaba vacío en la siguiente
--     pasada y rechazaba su propio archivo.
--
-- Aditiva: columnas anulables, un NOT NULL que se relaja con un CHECK
-- equivalente por tipo de caso y dos funciones con la misma firma.
-- ============================================================================

-- 1. Disputa ↔ cobro ---------------------------------------------------------
ALTER TABLE disputes ADD COLUMN payment_intent_id UUID;
ALTER TABLE disputes ADD CONSTRAINT disputes_intent_coherence_fk
  FOREIGN KEY (payment_intent_id, tenant_id) REFERENCES payment_intents (id, tenant_id);
CREATE INDEX disputes_payment_intent_idx ON disputes (payment_intent_id)
  WHERE payment_intent_id IS NOT NULL;

CREATE OR REPLACE FUNCTION fluvia_refund_live_reservation_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_captured BIGINT;
  v_refunded BIGINT;
  v_live     BIGINT;
  v_disputed BIGINT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.payment_intent_id IS DISTINCT FROM OLD.payment_intent_id THEN
      RAISE EXCEPTION 'FLUVIA_REFUND_IMMUTABLE: refund % amount/payment_intent_id cannot change',
        OLD.id
        USING ERRCODE = 'raise_exception';
    END IF;
    RETURN NEW;
  END IF;

  -- Lock de la fila del cobro: serializa toda reserva de cupo sobre él.
  SELECT amount_captured, amount_refunded
    INTO v_captured, v_refunded
    FROM public.payment_intents
   WHERE id = NEW.payment_intent_id AND tenant_id = NEW.tenant_id
     FOR UPDATE;
  IF NOT FOUND THEN
    -- Falla cerrado: sin ver el cobro no se reserva nada.
    RAISE EXCEPTION 'FLUVIA_REFUND_EXCEEDS_REMAINING: payment intent % not visible',
      NEW.payment_intent_id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(SUM(r.amount), 0)
    INTO v_live
    FROM public.refunds r
   WHERE r.payment_intent_id = NEW.payment_intent_id
     AND r.tenant_id = NEW.tenant_id
     AND r.status IN ('created', 'processing', 'indeterminate');

  -- Lo que el banco retiene o ya se llevó por disputa tampoco se devuelve: el
  -- comprador lo recibe por esa vía. Una disputa ganada libera su parte.
  SELECT COALESCE(SUM(d.amount), 0)
    INTO v_disputed
    FROM public.disputes d
   WHERE d.payment_intent_id = NEW.payment_intent_id
     AND d.tenant_id = NEW.tenant_id
     AND d.status IN ('open', 'under_review', 'lost');

  IF v_live + v_disputed + NEW.amount > v_captured - v_refunded THEN
    RAISE EXCEPTION 'FLUVIA_REFUND_EXCEEDS_REMAINING: requested % exceeds remaining % (captured %, refunded %, live %, disputed %)',
      NEW.amount, GREATEST(v_captured - v_refunded - v_live - v_disputed, 0),
      v_captured, v_refunded, v_live, v_disputed
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- 2. Casos por contradicción del proveedor -----------------------------------
ALTER TABLE operational_cases ADD COLUMN subject_type TEXT
  CHECK (subject_type IN ('payment_attempt', 'refund', 'payout', 'dispute'));
ALTER TABLE operational_cases ADD COLUMN subject_id UUID;
ALTER TABLE operational_cases ALTER COLUMN reconciliation_entry_id DROP NOT NULL;
ALTER TABLE operational_cases DROP CONSTRAINT operational_cases_case_type_check;
ALTER TABLE operational_cases ADD CONSTRAINT operational_cases_case_type_check
  CHECK (case_type IN ('reconciliation_discrepancy', 'provider_conflict'));
ALTER TABLE operational_cases ADD CONSTRAINT operational_cases_origin_ck CHECK (
  CASE case_type
    WHEN 'reconciliation_discrepancy' THEN reconciliation_entry_id IS NOT NULL
    ELSE subject_type IS NOT NULL AND subject_id IS NOT NULL AND discrepancy_status IS NOT NULL
  END
);
CREATE UNIQUE INDEX operational_cases_conflict_uq
  ON operational_cases (tenant_id, subject_type, subject_id, discrepancy_status)
  WHERE case_type = 'provider_conflict';

-- 3. Barrido de conciliación -------------------------------------------------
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
    -- El archivo del proveedor llega en una o varias entregas DESPUÉS de crear
    -- el reporte: se espera a que pasen 15 minutos sin líneas nuevas, y un día
    -- entero si no ha llegado ninguna (entonces sí: el proveedor no liquidó). Un
    -- reporte abierto antes de terminar su periodo espera desde el cierre.
    SELECT r.id, r.tenant_id, r.provider, r.currency, r.period_start, r.period_end
    FROM settlement_reports r
    CROSS JOIN LATERAL (
      SELECT max(sl.created_at) AS last_line FROM settlement_lines sl WHERE sl.report_id = r.id
    ) act
    WHERE r.status = 'open' AND r.period_end <= now()
      AND CASE WHEN act.last_line IS NULL
            THEN GREATEST(r.created_at, r.period_end) <= now() - interval '24 hours'
            ELSE GREATEST(act.last_line, r.period_end) <= now() - interval '15 minutes' END
    ORDER BY r.period_end
    FOR UPDATE OF r SKIP LOCKED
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
