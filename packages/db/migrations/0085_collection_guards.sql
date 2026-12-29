-- ============================================================================
-- FLUVIA 0085_collection_guards.sql  (jornada 29-dic-2026 — integridad de cobro)
--
-- Aditiva: un trigger nuevo, un índice y cuatro funciones reemplazadas con la
-- misma firma. No reescribe filas ni toca el ledger.
--
--  1. Un link deshabilitado no empieza cobros. 0060 lo impedía al CREAR el
--     intent, pero un checkout abierto antes de deshabilitarlo (anular una
--     fracción de la cuenta, retirar un link) ya tenía el suyo y podía cobrar.
--     Solo se vigila el ARRANQUE (requires_confirmation -> processing): un
--     cobro ya enviado al proveedor sigue su curso y se registra.
--  2. Cuenta del restaurante: lo devuelto deja de contar como cobrado.
--  3. Sesiones de checkout: no vencen con el cobro en curso, y un cobro ya
--     devuelto completó la sesión (no la venció).
--  4. Cobros asíncronos (`submitted`) cuyo webhook no llegó: entran en la
--     consulta verificable al proveedor y en la salud del plano.
-- ============================================================================

-- El índice va PRIMERO: espera a quien escribe en payment_attempts sin tener aún
-- ningún lock de esta migración (registrar un cobro toca attempts y luego
-- intents; al revés, trigger e índice podrían bloquearse con él). Aplicar en
-- ventana de mantenimiento: bloquea escrituras de attempts mientras se crea.
CREATE INDEX payment_attempts_submitted_idx
  ON payment_attempts (updated_at)
  WHERE status = 'submitted';

-- ----------------------------------------------------------------------------
-- 1. Ningún cobro arranca sobre un link deshabilitado
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fluvia_inactive_link_blocks_charge()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status TEXT;
BEGIN
  -- FOR SHARE: espera a quien esté deshabilitando el link y ve su resultado.
  SELECT status INTO v_status FROM payment_links WHERE id = NEW.payment_link_id FOR SHARE;
  IF v_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'FLUVIA_LINK_INACTIVE: payment link is not active'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- El nombre ordena DESPUÉS de payment_intents_cancelled_order_guard (0051):
-- una venta anulada sigue diciendo FLUVIA_ORDER_CANCELLED, que es más preciso.
CREATE TRIGGER payment_intents_inactive_link_guard
  BEFORE UPDATE OF status ON payment_intents
  FOR EACH ROW
  WHEN (NEW.payment_link_id IS NOT NULL
        AND OLD.status = 'requires_confirmation' AND NEW.status = 'processing')
  EXECUTE FUNCTION fluvia_inactive_link_blocks_charge();

-- ----------------------------------------------------------------------------
-- 2. Cuenta: Σ (fracción viva − devuelto) ≤ total
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fluvia_dining_bill_check()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_bill UUID;
  v_total BIGINT;
  v_currency TEXT;
  v_merchant UUID;
  v_sum BIGINT;
  v_bad INT;
BEGIN
  -- IF y no CASE: plpgsql resuelve NEW.bill_id aunque la rama no se use.
  IF TG_TABLE_NAME = 'dining_bills' THEN
    v_bill := NEW.id;
  ELSE
    v_bill := NEW.bill_id;
  END IF;
  -- FOR UPDATE serializa a dos cajeros que asignan a la vez: el segundo
  -- espera al COMMIT del primero y la suma siguiente (instantánea nueva en
  -- READ COMMITTED) ya ve sus asignaciones. Sin este lock, cada tx vería solo
  -- las suyas y ambas podrían confirmar una sobreasignación.
  SELECT total, currency, merchant_id INTO v_total, v_currency, v_merchant
    FROM dining_bills WHERE id = v_bill FOR UPDATE;
  -- Lo devuelto vuelve a estar por cobrar: cada fracción viva ocupa su importe
  -- MENOS lo devuelto de su cobro (un link de cobro único, un cobro).
  SELECT COALESCE(SUM(a.amount - COALESCE(
           (SELECT SUM(p.amount_refunded) FROM payment_intents p
             WHERE p.payment_link_id = a.payment_link_id), 0)), 0) INTO v_sum
    FROM dining_bill_allocations a WHERE a.bill_id = v_bill AND a.voided_at IS NULL;
  IF v_sum > v_total THEN
    RAISE EXCEPTION 'FLUVIA_BILL_OVERALLOCATED: allocations % exceed bill total %', v_sum, v_total
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO v_bad
    FROM dining_bill_allocations a JOIN payment_links l ON l.id = a.payment_link_id
   WHERE a.bill_id = v_bill
     AND (NOT l.single_charge OR l.amount <> a.amount OR l.currency <> a.currency
          OR a.currency <> v_currency OR l.merchant_id <> v_merchant);
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'FLUVIA_BILL_LINK_MISMATCH: allocation link must be single-charge, same merchant, amount and currency'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

-- ----------------------------------------------------------------------------
-- 3. Barrido de sesiones de checkout (0024)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sweep_checkout_sessions()
RETURNS TABLE (metric TEXT, value BIGINT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  n_completed BIGINT;
  n_expired BIGINT;
BEGIN
  WITH completed AS (
    UPDATE checkout_sessions cs
    SET status = 'completed', completed_at = now(), updated_at = now()
    FROM payment_intents i
    WHERE cs.payment_intent_id = i.id
      AND cs.status = 'open'
      AND i.status IN ('succeeded', 'partially_refunded', 'refunded')
    RETURNING cs.id, cs.tenant_id, cs.payment_intent_id
  ),
  expired AS (
    UPDATE checkout_sessions cs
    SET status = 'expired', updated_at = now()
    FROM (
      SELECT s.id
      FROM checkout_sessions s
      JOIN payment_intents i ON i.id = s.payment_intent_id
      WHERE s.status = 'open'
        AND s.expires_at <= now()
        -- Cobrado (aunque luego se devolviera) lo toma la rama `completed`; en
        -- curso no vence: el comercio soltaría un pedido que puede estar pagado.
        AND i.status NOT IN ('succeeded', 'partially_refunded', 'refunded',
                             'processing', 'requires_action', 'authorized', 'partially_captured')
      -- El intent también se bloquea: el estado que decide es el vigente, no el
      -- de antes de esperar. Lo ocupado (alguien confirmando) queda para luego.
      FOR UPDATE OF s SKIP LOCKED
      FOR SHARE OF i SKIP LOCKED
    ) due
    WHERE cs.id = due.id
    RETURNING cs.id, cs.tenant_id, cs.payment_intent_id
  ),
  emitted AS (
    INSERT INTO outbox_events (tenant_id, topic, payload)
    SELECT c.tenant_id, 'checkout_session.completed',
      jsonb_build_object(
        'event_id', 'evt_' || gen_random_uuid()::text,
        'schema_version', 1,
        'occurred_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'producer', 'fluvia.payments',
        'resource', jsonb_build_object('type', 'checkout_session', 'id', c.id::text),
        'data', jsonb_build_object(
          'checkout_session_id', c.id::text,
          'payment_intent_id', c.payment_intent_id::text,
          'status', 'completed'
        )
      )
    FROM completed c
    UNION ALL
    SELECT e.tenant_id, 'checkout_session.expired',
      jsonb_build_object(
        'event_id', 'evt_' || gen_random_uuid()::text,
        'schema_version', 1,
        'occurred_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'producer', 'fluvia.payments',
        'resource', jsonb_build_object('type', 'checkout_session', 'id', e.id::text),
        'data', jsonb_build_object(
          'checkout_session_id', e.id::text,
          'payment_intent_id', e.payment_intent_id::text,
          'status', 'expired'
        )
      )
    FROM expired e
    RETURNING 1
  )
  SELECT
    (SELECT count(*) FROM completed),
    (SELECT count(*) FROM expired)
  INTO n_completed, n_expired;

  RETURN QUERY VALUES
    ('completed', n_completed),
    ('expired', n_expired);
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Asíncronos sin respuesta
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sweep_payment_attempts()
RETURNS TABLE (metric TEXT, value BIGINT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  n_swept BIGINT;
  n_indeterminate BIGINT;
  n_aged BIGINT;
  n_submitted_aged BIGINT;
  swept_ids UUID[];
BEGIN
  WITH swept AS (
    UPDATE payment_attempts
    SET status = 'indeterminate',
        updated_at = now(),
        last_error = 'stuck in submitting past lease: process died mid-submission; outcome unknown (swept, V4 s23)'
    WHERE status = 'submitting'
      AND submitted_at < now() - interval '5 minutes'
    RETURNING id
  )
  SELECT count(*), array_agg(id) INTO n_swept, swept_ids FROM swept;

  SELECT count(*) INTO n_indeterminate FROM payment_attempts WHERE status = 'indeterminate';
  SELECT count(*) INTO n_aged
  FROM payment_attempts
  WHERE status = 'indeterminate' AND updated_at < now() - interval '30 minutes';
  -- Asíncronos aceptados cuyo resultado no llegó en un día: ni webhook ni
  -- consulta los cerraron.
  SELECT count(*) INTO n_submitted_aged
  FROM payment_attempts
  WHERE status = 'submitted' AND updated_at < now() - interval '24 hours';

  -- Auditoria EN la misma transaccion, solo cuando hubo efecto.
  IF n_swept > 0 THEN
    INSERT INTO audit_events
      (actor_type, auth_method, action, resource_type, risk_level, reason, after_summary)
    VALUES
      ('system', 'platform', 'payment_attempt.swept_indeterminate', 'payment_attempt', 'medium',
       'submitting-lease sweep (F3-04): outcome unknown, awaiting verified resolution',
       jsonb_build_object('swept', n_swept, 'attempt_ids', swept_ids));
  END IF;

  RETURN QUERY VALUES
    ('swept_to_indeterminate', n_swept),
    ('indeterminate_total', n_indeterminate),
    ('indeterminate_aged', n_aged),
    ('submitted_aged', n_submitted_aged);
END;
$$;

-- Un `submitted` es normal durante un rato (el webhook es la vía principal):
-- solo entra en la cola pasados 30 minutos y con la última consulta hace más
-- de 15. El mismo criterio aplica `UncertainPaymentResolver.listUncertain`.
CREATE OR REPLACE FUNCTION list_tenants_with_uncertain_payments(p_min_age_seconds INT)
RETURNS TABLE (tenant_id UUID)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT DISTINCT tenant_id FROM payment_attempts
   WHERE status = 'indeterminate'
     AND updated_at < now() - make_interval(secs => p_min_age_seconds)
  UNION
  SELECT DISTINCT a.tenant_id FROM payment_attempts a
   WHERE a.status = 'submitted'
     AND a.updated_at < now() - interval '30 minutes'
     AND NOT EXISTS (
       SELECT 1 FROM uncertain_verifications v
        WHERE v.tenant_id = a.tenant_id AND v.subject_type = 'payment_attempt'
          AND v.subject_id = a.id AND v.checked_at > now() - interval '15 minutes')
  UNION
  SELECT DISTINCT tenant_id FROM refunds
   WHERE status IN ('processing', 'indeterminate')
     AND updated_at < now() - make_interval(secs => p_min_age_seconds);
$$;
