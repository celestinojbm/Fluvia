-- ============================================================================
-- FLUVIA 0084_credit_plans_interest_guard.sql
--   (issue #95 — ningún cobro al cliente sin dictamen — sobre credit_plans)
--
-- `credit_plans` (0052, programa de crédito sandbox) guarda el interés pactado
-- con el cliente en `interest_bps`. La política de la aplicación ya exige 0,
-- pero la regla de 0077 es que decida el MOTOR: toda tabla con un cargo al
-- cliente pasa por fluvia_assert_customer_charge_allowed(). 0052 tiene un número
-- menor que 0077 y en una base nueva corre antes de que exista el guard, por eso
-- el trigger va aquí.
--
-- Jurisdicción: un programa de crédito no tiene país todavía (el comercio de la
-- compra es texto libre). Se pasa NULL y el guard falla CERRADO: cualquier
-- interés mayor que 0 se rechaza con FV456. Cuando el programa tenga país, este
-- trigger deberá pasarlo; mientras tanto no hay forma de encender un interés.
--
-- La base es 10000 y el importe los puntos básicos: se compara tasa con tasa.
--
-- DOWN (manual): DROP TRIGGER credit_plans_interest_guard ON credit_plans;
--                DROP FUNCTION fluvia_credit_plan_interest_guard();
-- ============================================================================
CREATE FUNCTION fluvia_credit_plan_interest_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM fluvia_assert_customer_charge_allowed(NULL, 'interest', 10000, NEW.interest_bps);
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION fluvia_credit_plan_interest_guard() FROM PUBLIC;

CREATE TRIGGER credit_plans_interest_guard
  BEFORE INSERT OR UPDATE OF interest_bps ON credit_plans
  FOR EACH ROW EXECUTE FUNCTION fluvia_credit_plan_interest_guard();
