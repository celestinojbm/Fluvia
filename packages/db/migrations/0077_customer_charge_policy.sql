-- ============================================================================
-- FLUVIA 0077_customer_charge_policy.sql
--   (issue #95 — mora apagada por defecto y ningún cobro al cliente sin dictamen)
--
-- Política de CARGOS AL CLIENTE (pagador) por jurisdicción:
--   * late_fee     — mora (recargo por pagar una cuota tarde);
--   * interest     — interés de financiamiento;
--   * customer_fee — cualquier comisión o cargo adicional al cliente.
--
-- Regla (docs de riesgo Venezuela, borrador; BNPL-07): mientras Legal no emita
-- un dictamen, NINGUNO de esos cargos existe. Por eso:
--   1. APAGADO POR DEFECTO: sin fila para (país, tipo) la tasa es 0. No hay
--      "valor por defecto" que alguien pueda olvidar cambiar: la ausencia de
--      decisión es la decisión.
--   2. SIN DICTAMEN NO SE ENCIENDE: el motor rechaza (CHECK) una fila
--      `enabled` sin `legal_opinion_ref`. El servicio no puede saltárselo.
--   3. EL MOTOR DECIDE: `fluvia_assert_customer_charge_allowed()` es el guard
--      que todo cargo al cliente (las cuotas de BNPL-01 cuando existan) debe
--      invocar desde su trigger. Falla con SQLSTATE dedicado FV456.
--
-- Hoy no existe en el esquema ninguna tabla que cobre al cliente algo distinto
-- del precio (payment_intents.amount lo fija el comercio). Esta migración deja
-- el parámetro y el guard ANTES de que exista el primer cargo, para que nazca
-- sometido a ellos y no al revés.
--
-- Gobierno (igual que kill_switches, 0068):
--   * Historial append-only: cada decisión es una fila nueva; la vigente es la
--     última por (país, tipo). Sin UPDATE, DELETE ni TRUNCATE.
--   * NINGÚN rol de runtime lee ni escribe la tabla. Decidir es plano de
--     plataforma (pool admin) con razón obligatoria y auditoría atómica
--     (`withPlatformOperation`). Runtime solo consulta la tasa vigente por la
--     función SECURITY DEFINER `fluvia_customer_charge_rate_bps()`.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Tabla (historial de decisiones)
-- ----------------------------------------------------------------------------
CREATE TABLE customer_charge_policies (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Orden total de decisiones: la vigente es la de mayor seq. El servicio
  -- serializa por (país, tipo) con un advisory lock, así que seq respeta el
  -- orden de commit dentro de cada par.
  seq               BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  country           TEXT NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  kind              TEXT NOT NULL CHECK (kind IN ('late_fee', 'interest', 'customer_fee')),
  enabled           BOOLEAN NOT NULL,
  -- Tope en basis points sobre la base (la cuota vencida, el principal…).
  rate_bps          INTEGER NOT NULL CHECK (rate_bps BETWEEN 0 AND 10000),
  -- Referencia del dictamen de Legal (BNPL-07) que autoriza el cargo.
  legal_opinion_ref TEXT CHECK (
    legal_opinion_ref IS NULL
    OR (length(btrim(legal_opinion_ref)) > 0 AND length(legal_opinion_ref) <= 200)
  ),
  reason            TEXT NOT NULL CHECK (length(btrim(reason)) > 0 AND length(reason) <= 1000),
  -- Operador: id (uuid) del usuario de plataforma, igual que audit_events.actor_id.
  decided_by        UUID NOT NULL,
  decided_at        TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  -- Encendido = tasa positiva + dictamen. Apagado = tasa 0 (el dictamen es
  -- opcional: apagar por revocación puede citar la referencia).
  CONSTRAINT customer_charge_policies_requires_legal_opinion CHECK (
    (enabled AND rate_bps > 0 AND legal_opinion_ref IS NOT NULL)
    OR (NOT enabled AND rate_bps = 0)
  )
);

CREATE INDEX customer_charge_policies_current
  ON customer_charge_policies (country, kind, seq DESC);

-- Append-only: el historial de decisiones es evidencia regulatoria.
CREATE TRIGGER customer_charge_policies_no_update
  BEFORE UPDATE ON customer_charge_policies
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER customer_charge_policies_no_delete
  BEFORE DELETE ON customer_charge_policies
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER customer_charge_policies_no_truncate
  BEFORE TRUNCATE ON customer_charge_policies
  FOR EACH STATEMENT EXECUTE FUNCTION fluvia_forbid_mutation();

-- Ningún rol de runtime lee ni escribe la tabla (0002 concede por defecto
-- SELECT/INSERT/UPDATE a fluvia_app sobre tablas nuevas: se revoca).
REVOKE ALL ON customer_charge_policies FROM PUBLIC;
REVOKE ALL ON customer_charge_policies FROM fluvia_app, fluvia_worker, fluvia_relay,
  fluvia_inbox, fluvia_auth, fluvia_webhook;

-- ----------------------------------------------------------------------------
-- 2. Tasa vigente (lectura para runtime)
-- ----------------------------------------------------------------------------
-- Falla CERRADO: país ausente o mal formado, sin decisión o decisión de
-- apagado => 0. Un tipo desconocido es un error de programación, no un "0".
CREATE OR REPLACE FUNCTION fluvia_customer_charge_rate_bps(p_country TEXT, p_kind TEXT)
RETURNS INTEGER
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_country TEXT := upper(btrim(p_country));
  v_row     RECORD;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('late_fee', 'interest', 'customer_fee') THEN
    RAISE EXCEPTION 'FLUVIA_CUSTOMER_CHARGE: unknown charge kind %', p_kind
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_country IS NULL OR v_country !~ '^[A-Z]{2}$' THEN
    RETURN 0;
  END IF;

  SELECT p.enabled, p.rate_bps INTO v_row
  FROM customer_charge_policies p
  WHERE p.country = v_country AND p.kind = p_kind
  ORDER BY p.seq DESC
  LIMIT 1;

  IF NOT FOUND OR NOT v_row.enabled THEN
    RETURN 0;
  END IF;
  RETURN v_row.rate_bps;
END;
$$;

REVOKE EXECUTE ON FUNCTION fluvia_customer_charge_rate_bps(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fluvia_customer_charge_rate_bps(TEXT, TEXT) TO fluvia_app, fluvia_worker;

-- ----------------------------------------------------------------------------
-- 3. Guard (el MOTOR decide, no el servicio)
-- ----------------------------------------------------------------------------
-- Un cargo de `p_amount` unidades menores sobre una base de `p_base` solo pasa
-- si la política vigente está encendida y el cargo no supera la tasa
-- autorizada. Cargo 0 siempre pasa (no es un cobro). La tasa del dictamen es
-- un TOPE LEGAL (usura, mora máxima): se redondea HACIA ABAJO a la unidad
-- menor, amount <= floor(base * bps / 10000), en numeric para no desbordar.
-- Redondear hacia arriba cobraría por encima del tope (sobre una base de 10 y
-- 500 bps, 1 unidad es un 10 % efectivo, el doble de lo autorizado).
-- Solo lo invocan triggers SECURITY DEFINER de las tablas de cargos futuras.
CREATE OR REPLACE FUNCTION fluvia_assert_customer_charge_allowed(
  p_country TEXT,
  p_kind    TEXT,
  p_base    BIGINT,
  p_amount  BIGINT
)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_bps INTEGER;
BEGIN
  IF p_amount IS NULL OR p_amount < 0 THEN
    RAISE EXCEPTION 'FLUVIA_CUSTOMER_CHARGE: amount must be >= 0, got %', p_amount
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Valida el tipo también para cargos 0: un tipo mal escrito es un bug.
  v_bps := fluvia_customer_charge_rate_bps(p_country, p_kind);

  IF p_amount = 0 THEN
    RETURN;
  END IF;

  IF v_bps = 0 THEN
    RAISE EXCEPTION 'FLUVIA_CUSTOMER_CHARGE_NOT_AUTHORIZED: % in % has no legal opinion on record',
      p_kind, coalesce(upper(btrim(p_country)), '(no country)')
      USING ERRCODE = 'FV456';
  END IF;

  IF p_base IS NULL OR p_base <= 0
     OR p_amount::numeric * 10000 > p_base::numeric * v_bps THEN
    RAISE EXCEPTION 'FLUVIA_CUSTOMER_CHARGE_NOT_AUTHORIZED: % of % on base % exceeds the authorized % bps',
      p_kind, p_amount, p_base, v_bps
      USING ERRCODE = 'FV456';
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION fluvia_assert_customer_charge_allowed(TEXT, TEXT, BIGINT, BIGINT) FROM PUBLIC;
