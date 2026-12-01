-- ============================================================================
-- FLUVIA 0073_payment_intent_settlement_fx.sql  (issue #84 — base multimoneda)
--
-- Un cobro puede pactarse en una moneda (precio: `currency`/`amount`, p. ej.
-- USD) y liquidarse en otra (p. ej. VES a tasa BCV). Este incremento guarda,
-- POR TRANSACCIÓN y en el mismo INSERT que crea el intent:
--   * settlement_currency / settlement_amount — moneda y monto de liquidación
--     (unidades menores, BIGINT, igual que `amount`);
--   * fx_rate        — la tasa aplicada (1 currency = fx_rate settlement_currency),
--                      NUMERIC exacto: jamás float;
--   * fx_rate_source — de dónde salió la tasa (p. ej. `bcv`, `bcv:fallback`);
--   * fx_rate_as_of  — la vigencia que declara la fuente.
-- (docs/product/ROADMAP-VE-CO.md: "la tasa se fija por transacción al momento
-- de la venta"; docs/legal/RIESGOS-VE.md §2: tasa con timestamp y fuente.)
--
-- Reglas que hace cumplir el MOTOR (como las FSM de 0017):
--   * todo o nada: las cinco columnas van juntas o ninguna (un intent en una
--     sola moneda las deja en NULL — es el caso de todo lo existente);
--   * la liquidación es en OTRA moneda; monto y tasa estrictamente positivos;
--   * la vigencia de la tasa no puede estar en el futuro respecto del intent
--     (tolerancia de 5 min por desfase de reloj de la fuente);
--   * INMUTABLE: la tasa se fija al nacer. Ni el servicio ni un caller con
--     acceso directo puede re-tasar un intent después (SQLSTATE raise_exception,
--     prefijo FLUVIA_FX_IMMUTABLE). Re-tasar a escondidas un cobro ya pactado
--     es exactamente el riesgo que BNPL-07 pide evitar.
--
-- Qué NO hace (incrementos siguientes, a propósito):
--   * no consulta ninguna tasa: la ingesta BCV con fallback es #83;
--   * no cambia la contabilidad: el ledger sigue asentando en `currency`
--     (la liquidación en moneda distinta en el ledger llega con #83/#85);
--   * no se expone en la API pública (superficie congelada): solo el plano
--     interno de PaymentIntentService escribe estas columnas;
--   * plan/cuota (moneda del contrato vs. de pago por cuota) es #93/#94.
--
-- Clasificación de datos: financiero-operativo, tenant-scoped. Hereda la RLS
-- FORCE y los grants de payment_intents (0002/0017); no hay tabla nueva.
-- ============================================================================

ALTER TABLE payment_intents
  ADD COLUMN settlement_currency CHAR(3),
  ADD COLUMN settlement_amount   BIGINT,
  ADD COLUMN fx_rate             NUMERIC(24, 12),
  ADD COLUMN fx_rate_source      TEXT,
  ADD COLUMN fx_rate_as_of       TIMESTAMPTZ;

ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_settlement_fx_coherent CHECK (
  (settlement_currency IS NULL AND settlement_amount IS NULL AND fx_rate IS NULL
     AND fx_rate_source IS NULL AND fx_rate_as_of IS NULL)
  OR
  (settlement_currency IS NOT NULL AND settlement_amount IS NOT NULL AND fx_rate IS NOT NULL
     AND fx_rate_source IS NOT NULL AND fx_rate_as_of IS NOT NULL
     AND settlement_currency ~ '^[A-Z]{3}$'
     AND settlement_currency <> currency
     AND settlement_amount > 0
     AND fx_rate > 0
     -- Mismo formato que ExchangeRate (packages/money) y que provider en 0068.
     AND fx_rate_source ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'
     AND fx_rate_as_of <= created_at + interval '5 minutes')
);

CREATE FUNCTION fluvia_payment_intent_fx_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.settlement_currency, NEW.settlement_amount, NEW.fx_rate,
      NEW.fx_rate_source, NEW.fx_rate_as_of)
     IS DISTINCT FROM
     (OLD.settlement_currency, OLD.settlement_amount, OLD.fx_rate,
      OLD.fx_rate_source, OLD.fx_rate_as_of) THEN
    RAISE EXCEPTION 'FLUVIA_FX_IMMUTABLE: settlement currency and exchange rate of payment intent % are fixed at creation', OLD.id
      USING ERRCODE = 'raise_exception';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER payment_intents_fx_immutable
  BEFORE UPDATE OF settlement_currency, settlement_amount, fx_rate, fx_rate_source, fx_rate_as_of
  ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION fluvia_payment_intent_fx_immutable();
