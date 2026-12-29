-- ============================================================================
-- FLUVIA 0076_fx_rates.sql  (issue #83 — tasa BCV diaria, 1ª rebanada)
--
-- Registro de tasas de cambio publicadas (p. ej. USD→VES del BCV). Es la
-- fuente de la que el servidor toma la tasa que 0073 fija en cada
-- payment_intent; nunca la manda el cliente.
--
--   * base / quote — 1 base = rate quote (ISO 4217, igual que payment_intents);
--   * rate         — NUMERIC(24,12) exacto, mismo tipo que payment_intents.fx_rate;
--   * source       — ORIGEN de la tasa (`bcv`). Sin ':' a propósito: la marca
--                    `:fallback` la deriva el lector cuando usa una tasa vieja
--                    (docs/product/ROADMAP-VE-CO.md, "Tasa BCV diaria"); jamás
--                    se registra una tasa "de fallback", solo tasas publicadas.
--                    Máximo 55 caracteres para que `<source>:fallback` quepa en
--                    el formato de payment_intents.fx_rate_source (64).
--   * as_of        — vigencia que declara la fuente;
--   * recorded_at  — cuándo la registró Fluvia (lo fija el motor, no el caller);
--   * recorded_by  — operador (uuid), igual que audit_events.actor_id.
--
-- Reglas que hace cumplir el MOTOR:
--   * una sola tasa por (base, quote, source, as_of): una publicación no se
--     reescribe. Corregir una tasa mal cargada es registrar otra con otra
--     vigencia, y queda en el historial;
--   * append-only: sin UPDATE, DELETE ni TRUNCATE (evidencia regulatoria,
--     RIESGOS-VE.md §2: tasa con fuente y timestamp);
--   * la vigencia no puede estar en el futuro (tolerancia de 5 min, la misma
--     que 0073): una tasa "de mañana" haría parecer fresca una tasa que aún
--     no rige.
--
-- Gobierno:
--   * fluvia_app solo LEE (resolver la tasa al crear un cobro). fluvia_worker
--     no recibe nada: es un proceso sin privilegios de tabla (ADR-0011); la
--     ingesta automática decidirá su propio rol en la 2ª rebanada.
--   * Registrar es plano de plataforma (pool admin + auditoría atómica,
--     `FxRateAdmin.record`). La ingesta automática desde el BCV es la 2ª
--     rebanada de #83: la fuente exacta está pendiente de validar con Legal.
--
-- Clasificación de datos: referencia pública de mercado, global (no es de
-- tenant): sin tenant_id y sin RLS, como kill_switches.
-- ============================================================================

CREATE TABLE fx_rates (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  base        CHAR(3) NOT NULL CHECK (base ~ '^[A-Z]{3}$'),
  quote       CHAR(3) NOT NULL CHECK (quote ~ '^[A-Z]{3}$'),
  rate        NUMERIC(24, 12) NOT NULL CHECK (rate > 0),
  source      TEXT NOT NULL CHECK (source ~ '^[a-z0-9][a-z0-9_.-]{0,54}$'),
  as_of       TIMESTAMPTZ NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  recorded_by UUID NOT NULL,
  CONSTRAINT fx_rates_distinct_currencies CHECK (base <> quote),
  CONSTRAINT fx_rates_one_per_publication UNIQUE (base, quote, source, as_of)
);

-- El índice único (base, quote, source, as_of) ya sirve "la última tasa":
-- ORDER BY as_of DESC LIMIT 1 lo recorre hacia atrás.

-- recorded_at lo fija el motor y la vigencia no puede ser futura.
CREATE OR REPLACE FUNCTION fluvia_fx_rates_before_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.recorded_at := now();
  IF NEW.as_of > NEW.recorded_at + interval '5 minutes' THEN
    RAISE EXCEPTION 'FLUVIA_FX_RATE_FUTURE: as_of % is in the future', NEW.as_of
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER fx_rates_before_insert
  BEFORE INSERT ON fx_rates
  FOR EACH ROW EXECUTE FUNCTION fluvia_fx_rates_before_insert();

CREATE TRIGGER fx_rates_no_update
  BEFORE UPDATE ON fx_rates
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER fx_rates_no_delete
  BEFORE DELETE ON fx_rates
  FOR EACH ROW EXECUTE FUNCTION fluvia_forbid_mutation();
CREATE TRIGGER fx_rates_no_truncate
  BEFORE TRUNCATE ON fx_rates
  FOR EACH STATEMENT EXECUTE FUNCTION fluvia_forbid_mutation();

-- Mínimo privilegio: el ALTER DEFAULT PRIVILEGES de 0002 concede
-- SELECT/INSERT/UPDATE a fluvia_app sobre toda tabla nueva; aquí se retira
-- todo y se devuelve solo la lectura, y solo a fluvia_app.
REVOKE ALL ON fx_rates FROM PUBLIC;
REVOKE ALL ON fx_rates FROM fluvia_app, fluvia_worker, fluvia_relay, fluvia_inbox,
  fluvia_auth, fluvia_webhook;
GRANT SELECT ON fx_rates TO fluvia_app;

REVOKE EXECUTE ON FUNCTION fluvia_fx_rates_before_insert() FROM PUBLIC;
