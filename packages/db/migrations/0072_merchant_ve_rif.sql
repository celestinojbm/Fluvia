-- ============================================================================
-- FLUVIA 0072_merchant_ve_rif.sql
--   (issue #86 — KYC/KYB Venezuela, parte comercio: RIF del comercio)
--
-- Hoy un comercio de Venezuela se da de alta solo con nombre y país. Sin un
-- identificador fiscal no hay KYB posible: ni verificación contra el SENIAT,
-- ni forma de distinguir a dos comercios con el mismo nombre (homónimos en el
-- screening de sanciones), ni dato para la factura de la comisión.
--
-- Esta migración añade el RIF (Registro de Información Fiscal) y lo hace
-- cumplir en el MOTOR, igual que 0069:
--
-- (1) `merchants.tax_id`: RIF canónico, sin guiones ni espacios: letra
--     (V, E, J, P, G) + 8 dígitos + dígito verificador. Ej.: `J000029610`
--     (se muestra como J-00002961-0). Solo comercios con `country = 'VE'`.
-- (2) El dígito verificador se comprueba en la base (CHECK): un RIF mal
--     tecleado no entra, venga del API, del seed o de un INSERT a mano.
-- (3) Alta de un comercio VE sin RIF → SQLSTATE FV455. Los comercios VE
--     LEGADOS sin RIF no se tocan (la regla solo mira altas); quitar el RIF a
--     un comercio VE que ya lo tiene también es FV455.
-- (4) El RIF es del plano de plataforma: los roles de runtime no pueden
--     cambiarlo después del alta (FLUVIA_MERCHANT_PROTECTED). Corregirlo o
--     ponérselo a un comercio legado es una operación de plataforma.
-- (5) Cruce con #92: un RIF `G` identifica a un ente gubernamental. Un
--     comercio con RIF `G` no puede estar ACTIVO hasta el dictamen (FV452),
--     declare lo que declare en `state_affiliation`. La autodeclaración se
--     puede mentir; la letra del RIF no.
--
-- Qué NO hace (límites, ver el PR):
--  - No verifica el RIF contra el SENIAT: un RIF bien formado puede no existir
--    o ser de otra persona. Eso es la verificación de KYB, que depende de Legal.
--  - No impone unicidad: varias sucursales comparten RIF, y bloquear el RIF
--    repetido entre organizaciones dejaría a un impostor "reservar" el RIF de
--    un comercio legítimo.
--  - No cubre la cédula del cliente (KYC de personas, #86 sigue abierto).
--  - Las empresas del Estado con RIF `J` (no `G`) no se detectan por el RIF.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Validación del RIF (formato canónico + dígito verificador)
-- ----------------------------------------------------------------------------
-- Algoritmo del SENIAT (módulo 11):
--   valor de la letra: V=1, E=2, J=3, P=4, G=5; se multiplica por 4;
--   los 8 dígitos se multiplican por 3, 2, 7, 6, 5, 4, 3, 2;
--   dv = 11 - (suma mod 11); si da 10 u 11, dv = 0.
-- Comprobado con RIF públicos: J-00002961-0, J-07013380-5, G-20000303-0.
-- Espejo en TS: packages/identity/src/ve-rif.ts (los tests cruzan ambos).
-- La letra C (consejos comunales) no se acepta: su peso no está verificado.
CREATE OR REPLACE FUNCTION fluvia_ve_rif_is_valid(p_rif TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
SET search_path = public
AS $$
DECLARE
  v_weights CONSTANT INT[] := ARRAY[3, 2, 7, 6, 5, 4, 3, 2];
  v_sum INT;
  v_dv INT;
BEGIN
  IF p_rif IS NULL OR p_rif !~ '^[VEJPG][0-9]{9}$' THEN
    RETURN FALSE;
  END IF;
  v_sum := position(substr(p_rif, 1, 1) IN 'VEJPG') * 4;
  FOR i IN 1..8 LOOP
    v_sum := v_sum + substr(p_rif, i + 1, 1)::INT * v_weights[i];
  END LOOP;
  v_dv := 11 - (v_sum % 11);
  IF v_dv >= 10 THEN
    v_dv := 0;
  END IF;
  RETURN v_dv = substr(p_rif, 10, 1)::INT;
END;
$$;

COMMENT ON FUNCTION fluvia_ve_rif_is_valid(TEXT) IS
  '#86: true si el texto es un RIF venezolano canónico (letra VEJPG + 9 dígitos) con dígito verificador correcto.';

-- ----------------------------------------------------------------------------
-- 2. Columna y CHECK
-- ----------------------------------------------------------------------------
ALTER TABLE merchants ADD COLUMN tax_id TEXT;

-- Todas las filas existentes tienen tax_id NULL: el CHECK valida sin reescribir.
ALTER TABLE merchants
  ADD CONSTRAINT merchants_tax_id_ve_rif
  CHECK (tax_id IS NULL OR (country = 'VE' AND fluvia_ve_rif_is_valid(tax_id)));

COMMENT ON COLUMN merchants.tax_id IS
  '#86: RIF canónico (p. ej. J000029610) del comercio VE. Obligatorio en el alta de '
  'un comercio VE; NULL en otros países y en comercios VE legados. Plano de plataforma.';

-- ----------------------------------------------------------------------------
-- 3. Guard: obligatorio en altas VE, protegido para runtime, `G` bloqueado
-- ----------------------------------------------------------------------------
-- INVOKER: solo mira NEW/OLD y `session_user` (el login del pool, como en
-- 0069). Corre junto a `merchants_state_guard`; ninguno modifica NEW, así que
-- el orden entre ambos no cambia el resultado.
CREATE OR REPLACE FUNCTION fluvia_merchant_tax_id_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_runtime BOOLEAN := session_user IN
    ('fluvia_app', 'fluvia_worker', 'fluvia_relay', 'fluvia_inbox', 'fluvia_auth', 'fluvia_webhook');
  v_check_g BOOLEAN;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.country = 'VE' AND NEW.tax_id IS NULL THEN
      RAISE EXCEPTION 'FLUVIA_MERCHANT_TAX_ID_REQUIRED: a VE merchant requires its RIF (#86)'
        USING ERRCODE = 'FV455';
    END IF;
    v_check_g := TRUE;
  ELSE
    IF NEW.tax_id IS DISTINCT FROM OLD.tax_id THEN
      IF v_runtime THEN
        RAISE EXCEPTION 'FLUVIA_MERCHANT_PROTECTED: tax_id of merchant % is platform-managed', OLD.id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF NEW.country = 'VE' AND NEW.tax_id IS NULL THEN
        RAISE EXCEPTION 'FLUVIA_MERCHANT_TAX_ID_REQUIRED: the RIF of VE merchant % cannot be removed (#86)', OLD.id
          USING ERRCODE = 'FV455';
      END IF;
    END IF;
    -- Igual que 0069: solo cuando el comercio queda activo por un cambio
    -- relevante (descongelar o cambiar el RIF). Un UPDATE ajeno no rompe.
    v_check_g := NEW.status IS DISTINCT FROM OLD.status
              OR NEW.tax_id IS DISTINCT FROM OLD.tax_id;
  END IF;

  IF v_check_g AND NEW.status = 'active' AND left(NEW.tax_id, 1) = 'G' THEN
    RAISE EXCEPTION 'FLUVIA_MERCHANT_ONBOARDING_BLOCKED: a government RIF cannot be an active merchant until the sanctions opinion (#86/#92)'
      USING ERRCODE = 'FV452';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION fluvia_merchant_tax_id_guard() FROM PUBLIC;

CREATE TRIGGER merchants_tax_id_guard
  BEFORE INSERT OR UPDATE ON merchants
  FOR EACH ROW EXECUTE FUNCTION fluvia_merchant_tax_id_guard();
