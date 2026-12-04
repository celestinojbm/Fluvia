-- ============================================================================
-- FLUVIA 0074_merchant_protected_columns_by_privilege.sql  (#92 / #108 — cierre
-- del «riesgo residual» de 0069)
--
-- 0069 protegía `status`, `state_affiliation`, `country` y `tenant_id` de
-- `merchants` con una LISTA DE NOMBRES:
--
--   v_runtime := session_user IN ('fluvia_app', 'fluvia_worker', …)
--
-- Eso falla ABIERTO. Cualquier login que no se llame exactamente así queda fuera
-- de la protección aunque tenga los privilegios de `fluvia_app`. Es el patrón
-- normal en cloud: el pool entra con un login propio (`fluvia_app_prod`, uno
-- por servicio, uno rotado) que hereda de `fluvia_app` (GRANT fluvia_app TO …).
-- Con ese login un comercio podía, con su propio rol y en su propio tenant:
--   * descongelarse (`status = 'active'`), anulando un congelado de riesgo/#92;
--   * cambiar `country` de VE a otro país, esquivando un kill switch por país
--     (#91, 0068), que lee `merchants.country`;
--   * borrar su declaración de afiliación estatal.
-- Lo mismo pasaba con `SET ROLE fluvia_app` desde otro login: `session_user`
-- sigue siendo el login, no el rol con el que se escribe.
--
-- Regla nueva, por PRIVILEGIO y que falla CERRADO: solo puede cambiar esas
-- columnas un rol que tenga AHORA los privilegios del DUEÑO de la tabla (el
-- dueño, quien herede de él o un superusuario). Es el plano de plataforma: el
-- pool admin / de migraciones (docs/architecture/multi-tenancy.md §4). Todo lo
-- demás, se llame como se llame, es runtime y recibe 42501.
--
-- Por qué un trigger INVOKER aparte y no seguir dentro del guard de 0069:
--   * dentro de un SECURITY DEFINER `current_user` es el dueño de la función y
--     no hay forma de ver con qué rol escribe el llamador; por eso 0069 tuvo que
--     usar `session_user`, que ignora SET ROLE y la herencia;
--   * en un trigger INVOKER `current_user` es el rol efectivo de la sentencia
--     (respeta SET ROLE). Solo lee catálogos públicos (`pg_class`,
--     `pg_has_role`), así que no necesita privilegios extra ni filtra nada.
--   * Consecuencia deliberada: un UPDATE hecho DENTRO de una función SECURITY
--     DEFINER del dueño cuenta como plataforma. Es la semántica de DEFINER y es
--     como congela el re-screening de sanciones (#114): código del plano de
--     plataforma, revisado en su migración.
--
-- ORDEN DE TRIGGERS: PostgreSQL dispara los BEFORE por orden alfabético.
-- `merchants_protected_columns_guard` < `merchants_state_guard` <
-- `merchants_z_sanctions_screen` (#114). Este guard tiene que ver el NEW tal como
-- lo mandó el llamador, ANTES de que otro trigger de plataforma lo modifique
-- (#114 pone NEW.status := 'frozen' al renombrar a un nombre listado). Un
-- meta-test exige que sea el PRIMER trigger BEFORE UPDATE de la tabla.
--
-- Compatibilidad: para los seis roles `fluvia_*` con su propio login y para el
-- superusuario el resultado es idéntico al de 0069. Solo cambia para logins que
-- 0069 no reconocía (ahora bloqueados) y para `SET ROLE <runtime>` desde el
-- admin (ahora bloqueado: escribe como runtime). Mismo SQLSTATE (42501) y mismo
-- prefijo de mensaje, así que la API y los tests existentes no cambian.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Guard de columnas protegidas (INVOKER)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fluvia_merchant_protected_columns_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_owner OID;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.state_affiliation IS NOT DISTINCT FROM OLD.state_affiliation
     AND NEW.country IS NOT DISTINCT FROM OLD.country
     AND NEW.tenant_id IS NOT DISTINCT FROM OLD.tenant_id THEN
    RETURN NEW;
  END IF;

  SELECT c.relowner INTO v_owner FROM pg_class c WHERE c.oid = TG_RELID;

  -- USAGE = los privilegios del dueño están disponibles SIN hacer SET ROLE
  -- (dueño, herencia o superusuario). Una membresía NOINHERIT tiene que hacer
  -- SET ROLE al dueño primero, y entonces current_user ya es el dueño.
  IF v_owner IS NULL OR NOT pg_has_role(current_user, v_owner, 'USAGE') THEN
    RAISE EXCEPTION 'FLUVIA_MERCHANT_PROTECTED: status, state_affiliation, country and tenant of merchant % are platform-managed', OLD.id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

-- Un trigger no exige EXECUTE al dispararse (solo a quien lo crea), así que se
-- revoca igual que los demás guards: nadie lo invoca a mano.
REVOKE EXECUTE ON FUNCTION fluvia_merchant_protected_columns_guard() FROM PUBLIC;

CREATE TRIGGER merchants_protected_columns_guard
  BEFORE UPDATE ON merchants
  FOR EACH ROW EXECUTE FUNCTION fluvia_merchant_protected_columns_guard();

-- ----------------------------------------------------------------------------
-- 2. El guard de 0069 deja de decidir por nombre
-- ----------------------------------------------------------------------------
-- Mismo cuerpo que 0069 sin el bloque `v_runtime`: la afiliación estatal y la
-- lista de nombres (#92) siguen aquí, porque necesitan DEFINER para leer
-- `merchant_name_denylist`, que no tiene grants de runtime.
CREATE OR REPLACE FUNCTION fluvia_merchant_state_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_check BOOLEAN;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Solo se evalúa cuando el comercio queda ACTIVO por un cambio relevante
    -- (descongelar, renombrar, re-declarar). Un comercio legado que ya
    -- coincide no se rompe por un UPDATE ajeno: se tría con `merchant-risk screen`.
    v_check := NEW.status = 'active' AND (
         NEW.status IS DISTINCT FROM OLD.status
      OR NEW.name IS DISTINCT FROM OLD.name
      OR NEW.state_affiliation IS DISTINCT FROM OLD.state_affiliation
    );
  ELSE
    v_check := TRUE;
  END IF;

  IF v_check THEN
    IF NEW.state_affiliation IN ('government', 'state_owned') THEN
      RAISE EXCEPTION 'FLUVIA_MERCHANT_ONBOARDING_BLOCKED: state-affiliated merchants cannot be active until the sanctions opinion (#92)'
        USING ERRCODE = 'FV452';
    END IF;
    IF fluvia_merchant_name_denylisted(NEW.name) THEN
      -- El patrón concreto NO viaja en el error (solo a la tabla de plataforma).
      RAISE EXCEPTION 'FLUVIA_MERCHANT_ONBOARDING_BLOCKED: merchant name matches the platform denylist (#92)'
        USING ERRCODE = 'FV452';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION fluvia_merchant_state_guard() FROM PUBLIC;
