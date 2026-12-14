-- ============================================================================
-- FLUVIA 0075_merchant_tax_id_protected_by_privilege.sql  (#86 / #92 — el RIF
-- protegido por PRIVILEGIO, no por nombre de login)
--
-- El guard del RIF de #115 (`fluvia_merchant_tax_id_guard`, migración 0072)
-- copia el patrón de 0069 que 0074 retiró:
--
--   v_runtime := session_user IN ('fluvia_app', 'fluvia_worker', …)
--
-- Tiene el mismo hueco y falla ABIERTO: un login con otro nombre que hereda de
-- `fluvia_app` (el patrón normal en cloud), o un `SET ROLE fluvia_app` desde otro
-- login, puede cambiar o quitar el RIF de su comercio. Con el RIF puede, por
-- ejemplo, pasar de un RIF `G` (ente de gobierno, FV452) a uno `J`. Y como el
-- RIF es lo que distingue a dos homónimos en el screening de sanciones (#114),
-- puede ponerse el RIF de otro.
--
-- Cambio: `tax_id` pasa a ser una columna protegida más del guard INVOKER de
-- 0074 (`merchants_protected_columns_guard`). Solo puede cambiarla un rol que
-- tenga AHORA los privilegios del dueño de la tabla. Todos los demás reciben
-- 42501 FLUVIA_MERCHANT_PROTECTED, el mismo SQLSTATE que daba 0072.
--
-- POR QUÉ ASÍ Y NO REDEFINIENDO `fluvia_merchant_tax_id_guard()` AQUÍ:
--   * 0072 está en una PR abierta (#115) y no está en esta rama: aquí no existen
--     ni la función ni la columna `tax_id`. Redefinirla obligaría a fusionar #115
--     antes, o a una redefinición condicional que deja un esquema distinto según
--     el orden de despliegue (si 0075 se aplica antes que 0072, 0072 restaura la
--     versión por nombre). Es justo el riesgo que vigila
--     packages/db/test/migration-order.test.ts.
--   * El guard compara la columna por NOMBRE sobre `to_jsonb(NEW/OLD)`, no
--     como `NEW.tax_id`. Así no depende de que la columna exista. Antes de 0072,
--     la clave falta en los dos lados y no hay cambio. Después de 0072, protege
--     el RIF. El resultado es el mismo en los dos órdenes posibles (0072 → 0075
--     en una BD nueva, 0075 → 0072 si esta PR se despliega antes).
--   * `merchants_protected_columns_guard` es el PRIMER trigger BEFORE UPDATE
--     (orden alfabético: `protected_columns` < `state` < `tax_id` <
--     `z_sanctions`). Corta antes de que llegue a correr el `session_user IN (…)`
--     de 0072. Ese bloque queda redundante: solo podría bloquear de más a un
--     login llamado literalmente `fluvia_*`, y ningún rol de runtime tiene los
--     privilegios del dueño (lo comprueba un meta-test). Nunca deja pasar nada
--     que este guard bloquee. Lo correcto es borrarlo en 0072, dentro de #115,
--     mientras siga sin fusionar.
--
-- Lo que NO cambia: la obligación del RIF en el alta VE (FV455), el CHECK del
-- dígito verificador y el bloqueo de un RIF `G` activo (FV452) siguen en 0072.
-- El INSERT no pasa por este guard: dar de alta con RIF sigue siendo cosa del
-- runtime.
-- ============================================================================

CREATE OR REPLACE FUNCTION fluvia_merchant_protected_columns_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  -- Columnas del plano de plataforma. Se comparan por nombre sobre jsonb: una
  -- columna que aún no existe (tax_id antes de 0072) no cuenta como cambio.
  v_protected CONSTANT TEXT[] := ARRAY['status', 'state_affiliation', 'country', 'tenant_id', 'tax_id'];
  v_new JSONB := to_jsonb(NEW);
  v_old JSONB := to_jsonb(OLD);
  v_col TEXT;
  v_changed BOOLEAN := FALSE;
  v_owner OID;
BEGIN
  FOREACH v_col IN ARRAY v_protected LOOP
    IF v_new -> v_col IS DISTINCT FROM v_old -> v_col THEN
      v_changed := TRUE;
      EXIT;
    END IF;
  END LOOP;
  IF NOT v_changed THEN
    RETURN NEW;
  END IF;

  SELECT c.relowner INTO v_owner FROM pg_class c WHERE c.oid = TG_RELID;

  -- USAGE = los privilegios del dueño están disponibles SIN hacer SET ROLE
  -- (dueño, herencia o superusuario). Una membresía NOINHERIT tiene que hacer
  -- SET ROLE al dueño primero, y entonces current_user ya es el dueño.
  IF v_owner IS NULL OR NOT pg_has_role(current_user, v_owner, 'USAGE') THEN
    RAISE EXCEPTION 'FLUVIA_MERCHANT_PROTECTED: status, state_affiliation, country, tenant and tax_id of merchant % are platform-managed', OLD.id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

-- CREATE OR REPLACE conserva los grants, pero se repite por si acaso: nadie lo
-- invoca a mano.
REVOKE EXECUTE ON FUNCTION fluvia_merchant_protected_columns_guard() FROM PUBLIC;
