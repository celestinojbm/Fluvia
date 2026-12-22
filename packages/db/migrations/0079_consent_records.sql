-- ============================================================================
-- FLUVIA 0079_consent_records.sql  (RIESGOS-VE §4 y bloqueo 8 — evidencia del
-- consentimiento)
--
-- `docs/legal/RIESGOS-VE.md` (borrador, PR #89) pide, entre los cambios de
-- producto de BNPL-07, un «registro de evidencia del consentimiento»: poder
-- probar QUÉ texto vio una persona, en qué versión e idioma, por qué canal y
-- cuándo lo aceptó. Legal decide el CONTENIDO de los términos, la política de
-- privacidad y la divulgación previa; esta tabla solo guarda la prueba de que
-- se aceptaron. Por eso no depende del dictamen (#82).
--
-- Qué se guarda (sin PII nueva):
--   * document_kind     — terms_of_service | privacy_policy |
--                         pre_contract_disclosure;
--   * document_version  — la versión publicada que vio la persona;
--   * document_locale   — es-VE, es-CO, … (BCP 47 lengua-REGIÓN);
--   * document_sha256   — SHA-256 de los bytes UTF-8 EXACTOS mostrados. Con la
--                         versión archivada se puede probar que el texto no
--                         cambió después; sin el hash, «versión 3» no prueba
--                         nada si alguien edita el archivo;
--   * channel           — hosted_checkout | dashboard | api;
--   * accepted_at       — reloj del MOTOR (now()), nunca del cliente: el guard lo
--                         sella en cada INSERT (un DEFAULT solo no basta: quien
--                         inserta podría dar otra fecha y antedatar la prueba).
-- No se guarda IP ni user agent: son PII y su retención depende de Legal
-- (pregunta 12). Si el dictamen los exige, se añaden en otra migración.
--
-- Sujeto (CHECK del motor):
--   * términos y privacidad obligan a una PERSONA → customer_id obligatorio;
--   * la divulgación previa es de una COMPRA      → payment_intent_id obligatorio
--     (customer_id opcional: el pagador del checkout puede no ser customer).
--
-- Inmutable: es evidencia. Sin UPDATE, DELETE ni TRUNCATE para NADIE (también
-- admin), con el mismo `fluvia_forbid_mutation()` del ledger. El derecho al
-- olvido (TM-05, `CustomerService.erase`) seudonimiza el customer y NO toca
-- estas filas: no contienen PII y la prueba del consentimiento sobrevive.
--
-- Un customer dado de baja (deleted_at) o seudonimizado ya no puede aceptar
-- nada nuevo: lo hace cumplir el guard de abajo (SQLSTATE FV457), no solo el
-- servicio.
-- ============================================================================

CREATE TABLE consent_records (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL REFERENCES organizations(id),
  customer_id       UUID,
  payment_intent_id UUID,
  document_kind     TEXT NOT NULL CHECK (
    document_kind IN ('terms_of_service', 'privacy_policy', 'pre_contract_disclosure')
  ),
  document_version  TEXT NOT NULL CHECK (document_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  document_locale   TEXT NOT NULL CHECK (document_locale ~ '^[a-z]{2}-[A-Z]{2}$'),
  document_sha256   TEXT NOT NULL CHECK (document_sha256 ~ '^[0-9a-f]{64}$'),
  channel           TEXT NOT NULL CHECK (channel IN ('hosted_checkout', 'dashboard', 'api')),
  accepted_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  -- Patrón AUD-P1-001: la evidencia jamás cruza tenant.
  CONSTRAINT consent_records_customer_coherence_fk
    FOREIGN KEY (customer_id, tenant_id) REFERENCES customers (id, tenant_id),
  CONSTRAINT consent_records_intent_coherence_fk
    FOREIGN KEY (payment_intent_id, tenant_id) REFERENCES payment_intents (id, tenant_id),
  CONSTRAINT consent_records_subject CHECK (
    (document_kind IN ('terms_of_service', 'privacy_policy') AND customer_id IS NOT NULL) OR
    (document_kind = 'pre_contract_disclosure' AND payment_intent_id IS NOT NULL)
  )
);

CREATE INDEX consent_records_customer_idx
  ON consent_records (tenant_id, customer_id, accepted_at) WHERE customer_id IS NOT NULL;
CREATE INDEX consent_records_intent_idx
  ON consent_records (tenant_id, payment_intent_id) WHERE payment_intent_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- Guard: no se acepta nada en nombre de un customer dado de baja. INVOKER: con
-- fluvia_app lee el customer a través de RLS (mismo tenant que la fila nueva;
-- la FK compuesta ya impide otro tenant).
-- Además sella accepted_at con el reloj del motor, para todo rol. pg_restore no
-- se ve afectado: carga los datos antes de crear los triggers.
-- ----------------------------------------------------------------------------
CREATE FUNCTION fluvia_consent_records_subject_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.customer_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM customers
    WHERE id = NEW.customer_id AND tenant_id = NEW.tenant_id AND deleted_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'consent_records: customer % is deleted or erased', NEW.customer_id
      USING ERRCODE = 'FV457';
  END IF;
  NEW.accepted_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER consent_records_subject_guard
  BEFORE INSERT ON consent_records
  FOR EACH ROW EXECUTE FUNCTION fluvia_consent_records_subject_guard();

-- Evidencia inmutable: ni UPDATE, ni DELETE, ni TRUNCATE, para ningún rol.
CREATE TRIGGER consent_records_no_update
  BEFORE UPDATE ON consent_records
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER consent_records_no_delete
  BEFORE DELETE ON consent_records
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER consent_records_no_truncate
  BEFORE TRUNCATE ON consent_records
  FOR EACH STATEMENT EXECUTE FUNCTION fluvia_forbid_mutation();

ALTER TABLE consent_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE consent_records FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON consent_records
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Solo leer y añadir: sin UPDATE (defensa por grants además del trigger).
-- OJO (mismo aviso que 0042): el ALTER DEFAULT PRIVILEGES de 0002 concede
-- SELECT/INSERT/UPDATE a `fluvia_app` sobre toda tabla NUEVA. Un GRANT de menos
-- no quita lo que ya dio el default: hay que revocar nombrando al rol.
REVOKE ALL ON consent_records FROM PUBLIC, fluvia_app;
GRANT SELECT, INSERT ON consent_records TO fluvia_app;
