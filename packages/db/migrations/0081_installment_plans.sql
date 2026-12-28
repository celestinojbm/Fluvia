-- ============================================================================
-- FLUVIA 0081_installment_plans.sql
--   (issue #93 — moneda del contrato separada de la moneda de pago)
--
-- Un plan de cuotas tiene DOS monedas que no son la misma cosa:
--   * contract_currency — en qué moneda está PACTADA la deuda (p. ej. USD);
--   * payment_currency  — en qué moneda PAGA el cliente las cuotas (p. ej. VES
--                         por Pago Móvil).
-- El borrador de riesgo de Venezuela (§2, bloqueo 4) pide guardarlas por
-- separado en el plan y en cada cuota: «USD pagadero en Bs a tasa BCV» y
-- «cuota en Bs» son contratos distintos, y un esquema con una sola columna
-- `currency` no puede decir cuál de los dos se firmó.
--
-- Tablas (ambas nuevas; el esquema no tenía plan ni cuota):
--   * installment_plans — el contrato: comercio, cliente, moneda y monto del
--     contrato, moneda de pago y número de cuotas;
--   * installments      — cada cuota: secuencia, vencimiento, monto EN LA
--     MONEDA DEL CONTRATO y la moneda en que se paga.
-- Montos en unidades menores (BIGINT), como todo el dinero del esquema.
--
-- Reglas que hace cumplir el MOTOR (como las FSM de 0017 y el balanceo de 0007):
--   * dos columnas, nunca una: plan y cuota llevan contract_currency y
--     payment_currency, ambas NOT NULL y con formato ISO 4217. Pueden
--     coincidir (plan en una sola moneda) pero nunca se infiere una de otra;
--   * la cuota no puede contradecir a su plan: FK compuesta
--     (plan_id, tenant_id, contract_currency, payment_currency). Una cuota en
--     otra moneda de contrato o de pago que la de su plan no entra;
--   * el calendario cuadra al COMMIT (constraint trigger diferido): el plan
--     tiene exactamente installment_count cuotas numeradas 1..N, sus montos
--     suman el monto del contrato sin perder ni crear una unidad menor, y los
--     vencimientos son estrictamente crecientes. Un plan sin cuotas, con una
--     cuota de más o que no suma no se confirma;
--   * los términos son INMUTABLES: sin UPDATE, DELETE ni TRUNCATE en ninguna
--     de las dos tablas (trigger + sin grant de UPDATE). Cambiar la moneda de
--     un contrato ya firmado es exactamente lo que BNPL-07 pide impedir;
--   * un plan nuevo es dinero nuevo: nace sometido al kill switch (0068,
--     SQLSTATE FV451) y al comercio congelado (0069, FV453), igual que un
--     payment_intent.
--
-- Qué NO hace (incrementos siguientes, a propósito):
--   * no registra pagos ni convierte montos: la tasa aplicada con su fecha y
--     su fuente en cada cuota es el issue #94. Hasta entonces una cuota en
--     moneda de pago distinta no tiene cómo marcarse pagada, y eso es lo
--     correcto: sin tasa registrada no hay conversión;
--   * no tiene FSM de cuota (scheduled/due/paid/late), ni mora, ni interés:
--     BNPL-01 y #95. El plan solo reparte el monto del contrato;
--   * no permite que una cuota se pague en otra moneda que la de su plan. Si
--     Legal lo autoriza, se relaja la FK en otra migración (decisión
--     explícita, no efecto colateral);
--   * no fija zona horaria ni "hoy": due_date es una fecha de calendario; qué
--     día vence respecto del reloj del cliente es decisión de BNPL-01;
--   * no toca el ledger, no emite eventos al outbox y no se expone en la API
--     pública (superficie congelada): solo el plano interno de
--     InstallmentPlanService escribe estas tablas;
--   * el acreedor del plan (`creditor_id`, §3 del borrador) depende de #82.
--
-- Clasificación de datos: financiero-operativo (obligación de un cliente con
-- un comercio; sin datos personales propios, referencia a customers por id).
-- Tenant-scoped: RLS ENABLE + FORCE con la política `tenant_isolation`.
-- Retención: registro contable, no se purga (sin DELETE).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Plan
-- ----------------------------------------------------------------------------
CREATE TABLE installment_plans (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL REFERENCES organizations(id),
  merchant_id       UUID NOT NULL,
  customer_id       UUID NOT NULL,
  contract_currency CHAR(3) NOT NULL CHECK (contract_currency ~ '^[A-Z]{3}$'),
  contract_amount   BIGINT NOT NULL CHECK (contract_amount > 0),
  payment_currency  CHAR(3) NOT NULL CHECK (payment_currency ~ '^[A-Z]{3}$'),
  -- Cota TÉCNICA (no es una decisión de producto): acota el tamaño del
  -- calendario. Espejo de MAX_INSTALLMENT_COUNT en @fluvia/payments-core.
  installment_count SMALLINT NOT NULL CHECK (installment_count BETWEEN 1 AND 60),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  -- Destino de la FK de las cuotas: ata la cuota a las DOS monedas de su plan.
  CONSTRAINT installment_plans_terms_key
    UNIQUE (id, tenant_id, contract_currency, payment_currency),
  -- Patrón AUD-P1-001: un plan jamás cruza tenant hacia su comercio o su cliente.
  CONSTRAINT installment_plans_merchant_coherence_fk
    FOREIGN KEY (merchant_id, tenant_id) REFERENCES merchants (id, tenant_id),
  CONSTRAINT installment_plans_customer_coherence_fk
    FOREIGN KEY (customer_id, tenant_id) REFERENCES customers (id, tenant_id)
);

COMMENT ON COLUMN installment_plans.contract_currency IS
  'Moneda en la que está pactada la deuda (ISO 4217). No es la moneda de pago.';
COMMENT ON COLUMN installment_plans.contract_amount IS
  'Monto total del contrato en unidades menores de contract_currency.';
COMMENT ON COLUMN installment_plans.payment_currency IS
  'Moneda en la que el cliente paga las cuotas (ISO 4217). Puede coincidir con contract_currency.';

CREATE INDEX installment_plans_tenant_idx ON installment_plans (tenant_id, created_at);
CREATE INDEX installment_plans_customer_idx ON installment_plans (tenant_id, customer_id);

-- ----------------------------------------------------------------------------
-- 2. Cuota
-- ----------------------------------------------------------------------------
CREATE TABLE installments (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL REFERENCES organizations(id),
  plan_id           UUID NOT NULL,
  sequence          SMALLINT NOT NULL CHECK (sequence >= 1),
  due_date          DATE NOT NULL,
  contract_currency CHAR(3) NOT NULL,
  contract_amount   BIGINT NOT NULL CHECK (contract_amount > 0),
  payment_currency  CHAR(3) NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  CONSTRAINT installments_plan_sequence_key UNIQUE (plan_id, sequence),
  -- La cuota hereda las DOS monedas de su plan y no puede contradecirlas; de
  -- paso impide cruzar tenant (mismo patrón AUD-P1-001).
  CONSTRAINT installments_plan_terms_fk
    FOREIGN KEY (plan_id, tenant_id, contract_currency, payment_currency)
    REFERENCES installment_plans (id, tenant_id, contract_currency, payment_currency)
);

COMMENT ON COLUMN installments.contract_amount IS
  'Monto de la cuota en unidades menores de contract_currency (la obligación).';
COMMENT ON COLUMN installments.payment_currency IS
  'Moneda en la que se paga esta cuota. El monto pagado y su tasa son del issue #94.';

-- ----------------------------------------------------------------------------
-- 3. El calendario cuadra al COMMIT
-- ----------------------------------------------------------------------------
-- Diferido: el plan y sus cuotas se insertan en sentencias distintas de la
-- misma transacción. Se dispara por cada fila de AMBAS tablas, así que también
-- atrapa la cuota añadida después a un plan ya confirmado. Sin SECURITY
-- DEFINER: corre con el rol que inserta, que ve sus propias filas; si la RLS
-- le ocultara el plan (contexto de tenant mal fijado) falla CERRADO.
CREATE FUNCTION fluvia_installment_plan_assert_schedule() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_plan_id UUID;
  v_count   INTEGER;
  v_total   BIGINT;
  v_n       INTEGER;
  v_max     INTEGER;
  v_sum     NUMERIC;
BEGIN
  IF TG_TABLE_NAME = 'installment_plans' THEN
    v_plan_id := NEW.id;
  ELSE
    v_plan_id := NEW.plan_id;
  END IF;

  SELECT p.installment_count, p.contract_amount INTO v_count, v_total
  FROM installment_plans p WHERE p.id = v_plan_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION
      'FLUVIA_INSTALLMENT_SCHEDULE: plan % is not visible at commit', v_plan_id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT count(*), COALESCE(max(i.sequence), 0), COALESCE(sum(i.contract_amount), 0)
  INTO v_n, v_max, v_sum
  FROM installments i WHERE i.plan_id = v_plan_id;

  -- sequence >= 1 y UNIQUE (plan_id, sequence): n = N y max = N ⇒ exactamente 1..N.
  IF v_n <> v_count OR v_max <> v_count THEN
    RAISE EXCEPTION
      'FLUVIA_INSTALLMENT_SCHEDULE: plan % has % installments (highest sequence %), expected exactly 1..%',
      v_plan_id, v_n, v_max, v_count
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_sum <> v_total THEN
    RAISE EXCEPTION
      'FLUVIA_INSTALLMENT_SCHEDULE: installments of plan % add up to % but the contract amount is %',
      v_plan_id, v_sum, v_total
      USING ERRCODE = 'check_violation';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM installments a
    JOIN installments b ON b.plan_id = a.plan_id AND b.sequence = a.sequence + 1
    WHERE a.plan_id = v_plan_id AND b.due_date <= a.due_date
  ) THEN
    RAISE EXCEPTION
      'FLUVIA_INSTALLMENT_SCHEDULE: due dates of plan % are not strictly increasing', v_plan_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER installment_plans_schedule_complete
  AFTER INSERT ON installment_plans
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION fluvia_installment_plan_assert_schedule();

CREATE CONSTRAINT TRIGGER installments_schedule_complete
  AFTER INSERT ON installments
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION fluvia_installment_plan_assert_schedule();

-- ----------------------------------------------------------------------------
-- 4. Términos inmutables: ni UPDATE, ni DELETE, ni TRUNCATE
-- ----------------------------------------------------------------------------
CREATE TRIGGER installment_plans_no_update
  BEFORE UPDATE ON installment_plans
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER installment_plans_no_delete
  BEFORE DELETE ON installment_plans
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER installment_plans_no_truncate
  BEFORE TRUNCATE ON installment_plans
  FOR EACH STATEMENT EXECUTE FUNCTION fluvia_forbid_mutation();

CREATE TRIGGER installments_no_update
  BEFORE UPDATE ON installments
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER installments_no_delete
  BEFORE DELETE ON installments
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER installments_no_truncate
  BEFORE TRUNCATE ON installments
  FOR EACH STATEMENT EXECUTE FUNCTION fluvia_forbid_mutation();

-- ----------------------------------------------------------------------------
-- 5. Un plan nuevo respeta el kill switch (#91) y el comercio congelado (#92)
-- ----------------------------------------------------------------------------
-- DEFINER como los guards de 0068/0069: los interruptores y el estado del
-- comercio no dependen de la RLS del llamador. Solo lo invoca el trigger.
CREATE FUNCTION fluvia_installment_plan_flow_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM fluvia_assert_flow_allowed(NEW.merchant_id, NULL);
  PERFORM fluvia_assert_merchant_active(NEW.merchant_id);
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION fluvia_installment_plan_flow_guard() FROM PUBLIC;

CREATE TRIGGER installment_plans_flow_guard
  BEFORE INSERT ON installment_plans
  FOR EACH ROW EXECUTE FUNCTION fluvia_installment_plan_flow_guard();

-- ----------------------------------------------------------------------------
-- 6. RLS y privilegios
-- ----------------------------------------------------------------------------
ALTER TABLE installment_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE installment_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON installment_plans
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE installments ENABLE ROW LEVEL SECURITY;
ALTER TABLE installments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON installments
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- El ALTER DEFAULT PRIVILEGES de 0002 concede SELECT/INSERT/UPDATE a
-- fluvia_app sobre toda tabla nueva: aquí UPDATE sobra (términos inmutables),
-- así que se revoca todo y se concede solo lo que el plano de app necesita.
REVOKE ALL ON installment_plans, installments FROM PUBLIC, fluvia_app;
GRANT SELECT, INSERT ON installment_plans, installments TO fluvia_app;
