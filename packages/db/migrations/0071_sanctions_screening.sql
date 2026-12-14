-- ============================================================================
-- FLUVIA 0071_sanctions_screening.sql
--   (issue #90 — filtrado SDN de OFAC de comercios; registro y bloqueo de
--    coincidencias)
--
-- Contexto (docs de riesgo Venezuela, borrador §1): ningún comercio puede cobrar
-- si su nombre coincide con una persona o entidad de la lista SDN de OFAC hasta
-- que Legal revise la coincidencia. #92 (0069) ya bloquea lo evidente con una
-- lista curada de nombres; esta migración añade la lista OFICIAL, que es grande,
-- cambia a menudo y da falsos positivos.
--
-- Por eso el comportamiento es distinto al de #92:
--   * #92 RECHAZA el alta (FV452): la lista es corta, curada y precisa.
--   * #90 CONGELA el comercio y REGISTRA la coincidencia: comparar solo nombres
--     contra miles de entradas da falsos positivos, y rechazar el alta no deja ni
--     rastro ni camino de revisión. Congelado, el motor ya corta su dinero nuevo
--     (FV453, 0069) desde el mismo commit.
--
-- Piezas:
-- (1) `sanctions_list_imports`: cada carga de la lista (fuente, fecha de
--     publicación, SHA-256 de los archivos, conteos, operador, razón).
--     Append-only: es la evidencia de qué lista se aplicó y cuándo.
-- (2) `sanctions_list_entries`: la lista VIGENTE (nombre principal y alias),
--     reemplazada entera en cada carga. Solo personas y entidades: buques y
--     aeronaves no son comercios.
-- (3) `sanctions_screening_hits`: una fila por (comercio, entrada SDN, nombre
--     del comercio) que coincidió. Estado open -> cleared (falso positivo) |
--     confirmed. La clave usa el `ent_num` de OFAC, estable entre cargas: un
--     falso positivo revisado no reaparece al recargar la lista. Y usa las
--     palabras del nombre del comercio: lo que Legal descartó fue ESE nombre;
--     si el comercio se renombra (p. ej. al nombre listado exacto), la
--     coincidencia es nueva y se revisa otra vez.
-- (4) El MOTOR decide, como en 0069:
--     - alta o renombrado con coincidencia no descartada: el comercio queda
--       `frozen` y la coincidencia se registra en la MISMA transacción;
--     - descongelar con una coincidencia open/confirmed (o una nueva sin
--       registrar) falla con SQLSTATE FV454.
-- (5) `fluvia_sanctions_rescreen_merchants()`: tras cargar una lista, revisa
--     todos los comercios, registra las coincidencias nuevas y congela a los
--     activos que tengan alguna abierta o confirmada.
--
-- Ningún rol de runtime lee ni escribe estas tablas: el comercio no ve que
-- tiene una coincidencia (no se le avisa), y cargar/revisar es plano de
-- plataforma (pool admin + auditoría, CLI `merchant-risk sanctions-*`).
--
-- Límites (ver runbook merchant-risk.md): compara nombres por palabras
-- completas, sin coincidencia aproximada ni transliteración; no cubre clientes
-- ni socios, ni la regla del 50 % (no hay datos de beneficiarios finales hasta
-- el KYB de #86).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Tokens de comparación
-- ----------------------------------------------------------------------------
-- Plegado previo: el comercio ELIGE su nombre, y la normalización de #92 solo
-- conoce las tildes del español y borra el resto de letras. Sin esto bastaba
-- escribir «ＣＯＮＶＩＡＳＡ» (ancho completo), «Conviaşa», «Petrołeos» o una
-- «і» cirílica idéntica a la latina para no coincidir con la entrada SDN.
--   * NFKD + quitar marcas combinantes: ancho completo, círculos, ligaduras de
--     compatibilidad y cualquier letra con diacrítico pasan a su base latina;
--   * ł ø đ ħ ı ß æ œ þ ð (sin descomposición Unicode) a mano;
--   * homoglifos cirílicos y griegos en minúscula que son visualmente una letra
--     latina. No es la tabla completa de «confusables» de Unicode: cubre los que
--     sirven para escribir un nombre latino con apariencia idéntica.
-- Efecto colateral aceptado: un nombre íntegramente cirílico deja fragmentos
-- latinos sueltos; como mucho congela para revisión (falso positivo), nunca deja
-- pasar. Solo afecta a la comparación de sanciones, no a #92 (0069).
CREATE OR REPLACE FUNCTION fluvia_sanctions_fold(p_name TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = public
AS $$
  SELECT replace(replace(replace(replace(replace(replace(
    translate(
      regexp_replace(normalize(lower(coalesce(p_name, '')), NFKD), '[\u0300-\u036f]', '', 'g'),
      'łøđħıŀſаеорсухіјѕкмтнвԁһԛԝαεορτνκιυχ',
      'lodhilsaeopcyxijskmtnbdhqwaeoptvkiux'
    ),
    'ß', 'ss'), 'æ', 'ae'), 'œ', 'oe'), 'þ', 'th'), 'ð', 'd'), 'ĳ', 'ij')
$$;

-- Misma normalización que #92 (fluvia_normalize_merchant_name), partida en
-- palabras, sin repetidas y sin artículos ni formas societarias: "BANCO X, S.A."
-- debe coincidir con "Banco X" y "X C.A." con "X". Se ordena para que el
-- resultado sea estable.
CREATE OR REPLACE FUNCTION fluvia_sanctions_tokens(p_name TEXT)
RETURNS TEXT[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = public
AS $$
  SELECT coalesce(array_agg(DISTINCT t ORDER BY t), '{}'::text[])
  FROM unnest(string_to_array(fluvia_normalize_merchant_name(fluvia_sanctions_fold(p_name)), ' ')) AS t
  WHERE t <> ''
    AND t <> ALL (ARRAY[
      -- artículos y conectores (es/en)
      'de', 'del', 'la', 'las', 'el', 'los', 'y', 'e', 'the', 'of', 'and',
      -- formas societarias (las siglas ya llegan juntas: "s.a." -> "sa")
      'sa', 'ca', 'srl', 'sl', 'sas', 'ltd', 'ltda', 'llc', 'inc', 'co', 'cia',
      'corp', 'plc', 'gmbh', 'cv', 'bv', 'nv', 'ag', 'spa', 'jsc', 'ojsc', 'pjsc'
    ])
$$;

-- ----------------------------------------------------------------------------
-- 2. Cargas de la lista (evidencia, append-only)
-- ----------------------------------------------------------------------------
CREATE TABLE sanctions_list_imports (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source              TEXT NOT NULL CHECK (source IN ('ofac_sdn')),
  -- Fecha de publicación de OFAC que declara el operador (el CSV no la trae).
  published_on        DATE NOT NULL,
  primary_file_sha256 TEXT NOT NULL CHECK (primary_file_sha256 ~ '^[0-9a-f]{64}$'),
  alias_file_sha256   TEXT CHECK (alias_file_sha256 ~ '^[0-9a-f]{64}$'),
  entry_count         INTEGER NOT NULL CHECK (entry_count > 0),
  -- Nombres descartados por no tener palabras comparables (p. ej. solo "S.A.").
  skipped_count       INTEGER NOT NULL CHECK (skipped_count >= 0),
  imported_by         UUID NOT NULL,
  imported_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  reason              TEXT NOT NULL CHECK (length(btrim(reason)) > 0 AND length(reason) <= 1000)
);

CREATE INDEX sanctions_list_imports_latest_idx ON sanctions_list_imports (source, imported_at DESC);

CREATE TRIGGER sanctions_list_imports_no_update
  BEFORE UPDATE ON sanctions_list_imports
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER sanctions_list_imports_no_delete
  BEFORE DELETE ON sanctions_list_imports
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER sanctions_list_imports_no_truncate
  BEFORE TRUNCATE ON sanctions_list_imports
  FOR EACH STATEMENT EXECUTE FUNCTION fluvia_forbid_mutation();

-- ----------------------------------------------------------------------------
-- 3. Lista vigente
-- ----------------------------------------------------------------------------
-- Se reemplaza entera en cada carga (DELETE + INSERT en una transacción). No es
-- evidencia: la evidencia es la carga (2) y la coincidencia (4), que copia el
-- nombre listado.
CREATE TABLE sanctions_list_entries (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  import_id   UUID NOT NULL REFERENCES sanctions_list_imports (id),
  source      TEXT NOT NULL CHECK (source IN ('ofac_sdn')),
  -- `ent_num` de OFAC: identifica a la persona o entidad entre cargas.
  source_ref  TEXT NOT NULL CHECK (source_ref ~ '^[0-9]{1,12}$'),
  -- `alt_num` del alias; NULL = nombre principal.
  alias_ref   TEXT CHECK (alias_ref ~ '^[0-9]{1,12}$'),
  name        TEXT NOT NULL CHECK (length(btrim(name)) > 0 AND length(name) <= 400),
  name_kind   TEXT NOT NULL CHECK (name_kind IN ('primary', 'aka', 'fka', 'nka')),
  party_type  TEXT NOT NULL CHECK (party_type IN ('individual', 'entity')),
  programs    TEXT NOT NULL CHECK (length(programs) <= 400),
  tokens      TEXT[] GENERATED ALWAYS AS (fluvia_sanctions_tokens(name)) STORED,
  CONSTRAINT sanctions_list_entries_kind_coherent CHECK (
    (alias_ref IS NULL AND name_kind = 'primary') OR
    (alias_ref IS NOT NULL AND name_kind <> 'primary')
  ),
  -- Un nombre sin al menos 4 letras comparables ("S.A.", "AB") coincidiría con
  -- medio padrón. El importador los descarta y los cuenta en skipped_count.
  CONSTRAINT sanctions_list_entries_tokens_comparable CHECK (
    cardinality(tokens) > 0 AND length(array_to_string(tokens, '')) >= 4
  )
);

CREATE UNIQUE INDEX sanctions_list_entries_ref_key
  ON sanctions_list_entries (source, source_ref, alias_ref) NULLS NOT DISTINCT;
CREATE INDEX sanctions_list_entries_tokens_idx ON sanctions_list_entries USING gin (tokens);

-- ----------------------------------------------------------------------------
-- 4. Coincidencias
-- ----------------------------------------------------------------------------
CREATE TABLE sanctions_screening_hits (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL,
  merchant_id    UUID NOT NULL,
  source         TEXT NOT NULL CHECK (source IN ('ofac_sdn')),
  source_ref     TEXT NOT NULL,
  -- Copias al momento de detectar: la lista vigente se reemplaza y el comercio
  -- puede renombrarse, la coincidencia no debe cambiar con ellos.
  listed_name    TEXT NOT NULL,
  merchant_name  TEXT NOT NULL,
  -- Palabras comparables del nombre revisado: un renombrado cosmético (tildes,
  -- mayúsculas, «C.A.») conserva el descarte; uno que cambia palabras, no.
  merchant_tokens TEXT[] GENERATED ALWAYS AS (fluvia_sanctions_tokens(merchant_name)) STORED,
  import_id      UUID NOT NULL REFERENCES sanctions_list_imports (id),
  detected_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'cleared', 'confirmed')),
  reviewed_by    UUID,
  reviewed_at    TIMESTAMPTZ,
  review_reason  TEXT,
  FOREIGN KEY (merchant_id, tenant_id) REFERENCES merchants (id, tenant_id),
  CONSTRAINT sanctions_screening_hits_one_per_party_name
    UNIQUE (merchant_id, source, source_ref, merchant_tokens),
  CONSTRAINT sanctions_screening_hits_review_coherent CHECK (
    (status = 'open' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL) OR
    (status <> 'open' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL
       AND review_reason IS NOT NULL AND length(btrim(review_reason)) > 0
       AND length(review_reason) <= 1000)
  )
);

-- RLS como toda tabla con tenant_id (gate de tenant-escape), aunque ningún rol
-- de runtime tenga grants: defensa en profundidad. El plano de plataforma y las
-- funciones DEFINER de abajo necesitan un dueño que se salte RLS (superusuario
-- local; BYPASSRLS en cloud, ver multi-tenancy.md §4) y FALLAN CERRADO si no.
ALTER TABLE sanctions_screening_hits ENABLE ROW LEVEL SECURITY;
ALTER TABLE sanctions_screening_hits FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sanctions_screening_hits
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

CREATE INDEX sanctions_screening_hits_open_idx
  ON sanctions_screening_hits (detected_at) WHERE status = 'open';

CREATE TRIGGER sanctions_screening_hits_no_delete
  BEFORE DELETE ON sanctions_screening_hits
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER sanctions_screening_hits_no_truncate
  BEFORE TRUNCATE ON sanctions_screening_hits
  FOR EACH STATEMENT EXECUTE FUNCTION fluvia_forbid_mutation();

-- UPDATE: solo revisar una vez (open -> cleared | confirmed), sin tocar lo
-- detectado. Una decisión confirmada no se revierte con un UPDATE: levantarla
-- (p. ej. OFAC retiró a la parte de la lista) exige una migración nueva.
CREATE OR REPLACE FUNCTION fluvia_sanctions_hit_guard_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status <> 'open' THEN
    RAISE EXCEPTION 'FLUVIA_IMMUTABLE: sanctions hit % was already reviewed (%)', OLD.id, OLD.status
      USING ERRCODE = 'raise_exception';
  END IF;
  IF NEW.status NOT IN ('cleared', 'confirmed')
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.merchant_id IS DISTINCT FROM OLD.merchant_id
     OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.source_ref IS DISTINCT FROM OLD.source_ref
     OR NEW.listed_name IS DISTINCT FROM OLD.listed_name
     OR NEW.merchant_name IS DISTINCT FROM OLD.merchant_name
     OR NEW.import_id IS DISTINCT FROM OLD.import_id
     OR NEW.detected_at IS DISTINCT FROM OLD.detected_at THEN
    RAISE EXCEPTION 'FLUVIA_IMMUTABLE: sanctions hit % can only be reviewed, not edited', OLD.id
      USING ERRCODE = 'raise_exception';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER sanctions_screening_hits_update_guard
  BEFORE UPDATE ON sanctions_screening_hits
  FOR EACH ROW EXECUTE FUNCTION fluvia_sanctions_hit_guard_update();

-- Ningún rol de runtime (0002 concede por defecto SELECT/INSERT/UPDATE a
-- fluvia_app y fluvia_worker sobre tablas nuevas).
REVOKE ALL ON sanctions_list_imports, sanctions_list_entries, sanctions_screening_hits FROM PUBLIC;
REVOKE ALL ON sanctions_list_imports, sanctions_list_entries, sanctions_screening_hits
  FROM fluvia_app, fluvia_worker, fluvia_relay, fluvia_inbox, fluvia_auth, fluvia_webhook;

-- ----------------------------------------------------------------------------
-- 5. Coincidencia de un nombre con la lista vigente
-- ----------------------------------------------------------------------------
-- Coincide si TODAS las palabras de la entrada están en el nombre del comercio,
-- en cualquier orden: "MADURO MOROS, Nicolas" atrapa "Nicolás Maduro Moros
-- Bodegón", y "CONVIASA" atrapa "Conviasa Tours". Una fila por parte (ent_num):
-- si coinciden el nombre principal y un alias, gana el principal.
CREATE OR REPLACE FUNCTION fluvia_sanctions_matches(p_name TEXT)
RETURNS TABLE (source TEXT, source_ref TEXT, listed_name TEXT, import_id UUID)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT DISTINCT ON (e.source, e.source_ref) e.source, e.source_ref, e.name, e.import_id
  FROM sanctions_list_entries e
  WHERE e.tokens <@ fluvia_sanctions_tokens(p_name)
  ORDER BY e.source, e.source_ref, (e.alias_ref IS NOT NULL), e.alias_ref
$$;

REVOKE EXECUTE ON FUNCTION fluvia_sanctions_matches(TEXT) FROM PUBLIC;

-- ¿Tiene el comercio una coincidencia que impide que esté activo? Abierta o
-- confirmada ya registrada (con cualquier nombre), o una entrada vigente que
-- coincide con `p_name` y que Legal no descartó para ESTE comercio con ESTE
-- nombre (mismas palabras comparables).
--
-- Falla CERRADO: si el dueño está sujeto a RLS sobre las coincidencias (cloud
-- sin BYPASSRLS), descongelar desde el plano de plataforma (sin app.tenant_id)
-- no vería ninguna y dejaría pasar a un comercio retenido.
CREATE OR REPLACE FUNCTION fluvia_merchant_sanctions_held(p_merchant_id UUID, p_name TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF row_security_active('sanctions_screening_hits') THEN
    RAISE EXCEPTION 'FLUVIA_SANCTIONS_SCREEN_BLIND: owner of fluvia_merchant_sanctions_held() (%) is subject to RLS on sanctions_screening_hits', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM sanctions_screening_hits h
    WHERE h.merchant_id = p_merchant_id AND h.status IN ('open', 'confirmed')
  ) OR EXISTS (
    SELECT 1 FROM fluvia_sanctions_matches(p_name) m
    WHERE NOT EXISTS (
      SELECT 1 FROM sanctions_screening_hits h
      WHERE h.merchant_id = p_merchant_id
        AND h.source = m.source
        AND h.source_ref = m.source_ref
        AND h.merchant_tokens = fluvia_sanctions_tokens(p_name)
        AND h.status = 'cleared'
    )
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION fluvia_merchant_sanctions_held(UUID, TEXT) FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- 6. Guard del motor sobre merchants
-- ----------------------------------------------------------------------------
-- ORDEN: Postgres dispara los triggers BEFORE de una tabla por orden alfabético
-- de nombre. Este se llama `merchants_z_sanctions_screen` para correr DESPUÉS de
-- `merchants_state_guard` (0069): ese guard rechaza que un rol de runtime cambie
-- `status`, y aquí se congela un comercio que un rol de runtime renombró. Si
-- corriera antes, el renombrado fallaría con FLUVIA_MERCHANT_PROTECTED en lugar
-- de congelar. El test «renombrar a un nombre listado congela» lo cubre.
CREATE OR REPLACE FUNCTION fluvia_merchant_sanctions_screen()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_unfreeze BOOLEAN := TG_OP = 'UPDATE' AND OLD.status = 'frozen' AND NEW.status = 'active';
BEGIN
  IF TG_OP = 'UPDATE' AND NOT v_unfreeze AND NEW.name IS NOT DISTINCT FROM OLD.name THEN
    RETURN NEW;
  END IF;

  IF fluvia_merchant_sanctions_held(NEW.id, NEW.name) THEN
    IF v_unfreeze THEN
      -- El motivo concreto (qué entrada) NO viaja en el error.
      RAISE EXCEPTION 'FLUVIA_MERCHANT_SANCTIONS_HOLD: merchant % has a sanctions match pending or confirmed (#90)', NEW.id
        USING ERRCODE = 'FV454';
    END IF;
    -- Alta o renombrado: se congela en vez de rechazar; el trigger AFTER
    -- registra la coincidencia en la misma transacción.
    NEW.status := 'frozen';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION fluvia_merchant_sanctions_screen() FROM PUBLIC;

CREATE TRIGGER merchants_z_sanctions_screen
  BEFORE INSERT OR UPDATE ON merchants
  FOR EACH ROW EXECUTE FUNCTION fluvia_merchant_sanctions_screen();

-- Registra las coincidencias del nombre actual. ON CONFLICT: una parte ya
-- registrada para este nombre (abierta, descartada o confirmada) no se duplica
-- ni se reabre.
CREATE OR REPLACE FUNCTION fluvia_merchant_sanctions_record()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO sanctions_screening_hits
    (tenant_id, merchant_id, source, source_ref, listed_name, merchant_name, import_id)
  SELECT NEW.tenant_id, NEW.id, m.source, m.source_ref, m.listed_name, NEW.name, m.import_id
  FROM fluvia_sanctions_matches(NEW.name) m
  ON CONFLICT ON CONSTRAINT sanctions_screening_hits_one_per_party_name DO NOTHING;
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION fluvia_merchant_sanctions_record() FROM PUBLIC;

CREATE TRIGGER merchants_sanctions_record_insert
  AFTER INSERT ON merchants
  FOR EACH ROW EXECUTE FUNCTION fluvia_merchant_sanctions_record();

CREATE TRIGGER merchants_sanctions_record_rename
  AFTER UPDATE OF name ON merchants
  FOR EACH ROW
  WHEN (OLD.name IS DISTINCT FROM NEW.name)
  EXECUTE FUNCTION fluvia_merchant_sanctions_record();

-- ----------------------------------------------------------------------------
-- 7. Re-screening tras cargar una lista
-- ----------------------------------------------------------------------------
-- Dos sentencias a propósito: en un solo WITH, el UPDATE no vería las
-- coincidencias que el INSERT acaba de crear (mismo snapshot).
-- Congelar aquí es plano de plataforma: solo lo invoca el pool admin, dentro
-- de una operación auditada (SanctionsScreeningAdmin).
CREATE OR REPLACE FUNCTION fluvia_sanctions_rescreen_merchants()
RETURNS TABLE (merchant_id UUID, tenant_id UUID, hits_added INTEGER, frozen BOOLEAN)
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_added UUID[];
BEGIN
  -- Falla CERRADO (como sweep_merchant_risk, 0070): sin app.tenant_id, un
  -- llamador sujeto a RLS no vería comercios ni coincidencias y el resultado
  -- «nada que congelar» sería falso.
  IF row_security_active('merchants') OR row_security_active('sanctions_screening_hits') THEN
    RAISE EXCEPTION 'FLUVIA_SANCTIONS_SCREEN_BLIND: % is subject to RLS on merchants or sanctions_screening_hits; rescreen would see nothing', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  WITH added AS (
    INSERT INTO sanctions_screening_hits
      (tenant_id, merchant_id, source, source_ref, listed_name, merchant_name, import_id)
    SELECT mr.tenant_id, mr.id, x.source, x.source_ref, x.listed_name, mr.name, x.import_id
    FROM merchants mr
    CROSS JOIN LATERAL fluvia_sanctions_matches(mr.name) x
    WHERE mr.deleted_at IS NULL
    ON CONFLICT ON CONSTRAINT sanctions_screening_hits_one_per_party_name DO NOTHING
    RETURNING sanctions_screening_hits.merchant_id
  )
  SELECT coalesce(array_agg(a.merchant_id), '{}'::uuid[]) INTO v_added FROM added a;

  RETURN QUERY
  WITH froze AS (
    UPDATE merchants mr SET status = 'frozen', updated_at = now()
    WHERE mr.status = 'active'
      AND mr.deleted_at IS NULL
      AND EXISTS (
        SELECT 1 FROM sanctions_screening_hits h
        WHERE h.merchant_id = mr.id AND h.status IN ('open', 'confirmed')
      )
    RETURNING mr.id
  ),
  counts AS (
    SELECT u.id, count(*)::int AS n FROM unnest(v_added) AS u(id) GROUP BY u.id
  ),
  touched AS (
    SELECT c.id FROM counts c UNION SELECT f.id FROM froze f
  )
  SELECT t.id, mr.tenant_id, coalesce(c.n, 0), EXISTS (SELECT 1 FROM froze f WHERE f.id = t.id)
  FROM touched t
  JOIN merchants mr ON mr.id = t.id
  LEFT JOIN counts c ON c.id = t.id
  ORDER BY t.id;
END;
$$;

REVOKE EXECUTE ON FUNCTION fluvia_sanctions_rescreen_merchants() FROM PUBLIC;
