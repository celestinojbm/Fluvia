-- ============================================================================
-- FLUVIA 0083_installment_charges.sql
--   (issue #94 — cada cobro de una cuota con su tasa, fecha y fuente)
--
-- 0081 creó plan y cuota pero nada unía una cuota con el dinero cobrado. Esta
-- tabla une cuota y payment_intent. NO guarda montos: lo pagado se DERIVA del
-- intent (amount_captured, amount_refunded) y la tasa es la que el intent fijó al
-- crearse (0073). Una sola fuente de verdad: un webhook repetido, tardío o un
-- reinicio no pueden contar dos veces un pago, porque no hay un segundo contador.
--
-- Reglas del MOTOR:
--   * un intent pertenece como máximo a una cuota (UNIQUE);
--   * el intent es del comercio del plan, está en la moneda del CONTRATO y, si la
--     moneda de pago es otra, fija su liquidación en ella. Un cobro en VES contra
--     una deuda en USD sin tasa registrada no entra;
--   * nace en `created`: no se adopta después un cobro que ya se movió;
--   * los cobros VIVOS de la cuota (todos menos failed/canceled, descontando lo
--     devuelto) no superan su monto. El cupo se reserva ANTES de cobrar, bajo
--     lock de la cuota: dos intentos simultáneos no pueden cobrarla dos veces
--     (SQLSTATE FV461). Un intento fallido o una devolución liberan su cupo;
--   * el vínculo es inmutable.
--
-- Qué NO hace: no decide estados de mora, ni reparte un pago entre cuotas, ni
-- asienta el lado VES en el ledger (el ledger registra la moneda del cobro).
--
-- Clasificación: financiero-operativo, tenant-scoped, sin purga.
-- Reversión: DROP TABLE installment_charges y DROP FUNCTION de su guard. Los
-- payment_intents no cambian.
-- ============================================================================

CREATE TABLE installment_charges (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL REFERENCES organizations(id),
  installment_id    UUID NOT NULL,
  payment_intent_id UUID NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT installment_charges_intent_key UNIQUE (payment_intent_id),
  CONSTRAINT installment_charges_installment_coherence_fk
    FOREIGN KEY (installment_id, tenant_id) REFERENCES installments (id, tenant_id),
  CONSTRAINT installment_charges_intent_coherence_fk
    FOREIGN KEY (payment_intent_id, tenant_id) REFERENCES payment_intents (id, tenant_id)
);

CREATE INDEX installment_charges_installment_idx ON installment_charges (tenant_id, installment_id);

-- DEFINER como los guards de 0068/0069/0081: el cupo se calcula sobre TODOS los
-- cobros de la cuota, no sobre los que deje ver la RLS del llamador.
CREATE FUNCTION fluvia_installment_charge_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cuota  RECORD;
  v_intent RECORD;
  v_live   NUMERIC;
BEGIN
  -- Serializa los cobros de la MISMA cuota. La consulta del cupo va en otra
  -- sentencia para que vea lo que confirmó quien tenía el lock.
  SELECT i.contract_amount, i.contract_currency, i.payment_currency, p.merchant_id
  INTO v_cuota
  FROM installments i JOIN installment_plans p ON p.id = i.plan_id
  WHERE i.id = NEW.installment_id AND i.tenant_id = NEW.tenant_id
  FOR UPDATE OF i;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FLUVIA_INSTALLMENT_CHARGE: installment % does not exist', NEW.installment_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT status, merchant_id, amount, currency, settlement_currency INTO v_intent
  FROM payment_intents
  WHERE id = NEW.payment_intent_id AND tenant_id = NEW.tenant_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FLUVIA_INSTALLMENT_CHARGE: payment intent % does not exist', NEW.payment_intent_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_intent.status <> 'created' THEN
    RAISE EXCEPTION 'FLUVIA_INSTALLMENT_CHARGE: payment intent % is already %',
      NEW.payment_intent_id, v_intent.status USING ERRCODE = 'check_violation';
  END IF;
  IF v_intent.merchant_id <> v_cuota.merchant_id THEN
    RAISE EXCEPTION 'FLUVIA_INSTALLMENT_CHARGE: payment intent % belongs to another merchant',
      NEW.payment_intent_id USING ERRCODE = 'check_violation';
  END IF;
  IF v_intent.currency <> v_cuota.contract_currency
     OR COALESCE(v_intent.settlement_currency, v_intent.currency) <> v_cuota.payment_currency THEN
    RAISE EXCEPTION
      'FLUVIA_INSTALLMENT_CHARGE: payment intent % is %/% but the installment is %/%',
      NEW.payment_intent_id, v_intent.currency,
      COALESCE(v_intent.settlement_currency, v_intent.currency),
      v_cuota.contract_currency, v_cuota.payment_currency
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(sum(pi.amount - pi.amount_refunded), 0) INTO v_live
  FROM installment_charges ic
  JOIN payment_intents pi ON pi.id = ic.payment_intent_id
  WHERE ic.installment_id = NEW.installment_id
    AND pi.status NOT IN ('failed', 'canceled');

  IF v_live + v_intent.amount > v_cuota.contract_amount THEN
    RAISE EXCEPTION
      'FLUVIA_INSTALLMENT_CHARGE: charging % would exceed installment % (% of % already charged or in flight)',
      v_intent.amount, NEW.installment_id, v_live, v_cuota.contract_amount
      USING ERRCODE = 'FV461';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION fluvia_installment_charge_guard() FROM PUBLIC;

CREATE TRIGGER installment_charges_guard
  BEFORE INSERT ON installment_charges
  FOR EACH ROW EXECUTE FUNCTION fluvia_installment_charge_guard();

CREATE TRIGGER installment_charges_no_update
  BEFORE UPDATE ON installment_charges
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER installment_charges_no_delete
  BEFORE DELETE ON installment_charges
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER installment_charges_no_truncate
  BEFORE TRUNCATE ON installment_charges
  FOR EACH STATEMENT EXECUTE FUNCTION fluvia_forbid_mutation();

ALTER TABLE installment_charges ENABLE ROW LEVEL SECURITY;
ALTER TABLE installment_charges FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON installment_charges
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

REVOKE ALL ON installment_charges FROM PUBLIC, fluvia_app;
GRANT SELECT, INSERT ON installment_charges TO fluvia_app;
