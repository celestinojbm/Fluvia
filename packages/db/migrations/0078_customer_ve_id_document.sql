-- ============================================================================
-- FLUVIA 0078_customer_ve_id_document.sql
--   (issue #86 — KYC Venezuela, parte del CLIENTE: documento de identidad)
--
-- #115 cubre el RIF del comercio. Esta migración da al customer un documento
-- de identidad tipado y validado en el MOTOR, igual que el RIF:
--
--   * `id_document_type`: hoy solo 've_cedula' (cédula venezolana). Es texto
--     con CHECK y no un ENUM para que Colombia (#88) añada su tipo con un
--     ALTER del CHECK, sin reescribir la tabla.
--   * `id_document_number`: forma canónica sin separadores. Para 've_cedula':
--     letra V/E + 1 a 8 dígitos sin ceros a la izquierda (`V12345678`). Espejo
--     exacto de `parseVeCedula` (@fluvia/identity); un test compara ambos.
--   * Los dos van juntos: ambos NULL (customer sin documento) o ambos
--     presentes. Un número sin tipo no se sabe validar; un tipo sin número no
--     identifica a nadie.
--
-- NO es verificación de identidad: la cédula no tiene dígito verificador y el
-- formato no prueba que exista ni que sea de quien la da. Alcance y retención
-- del dato los decide Legal (#82); mientras tanto TODO es sandbox.
--
-- Sin unicidad (como el email): dos customers del mismo comercio pueden ser la
-- misma persona (p. ej. alta duplicada) y bloquearlo dejaría que un integrador
-- "reserve" la cédula de otro.
--
-- Clase PII (data-classification.md): `CustomerService.erase` (TM-05) los pone
-- a NULL en la misma sentencia que el resto de la PII.
-- ============================================================================

ALTER TABLE customers
  ADD COLUMN id_document_type   TEXT,
  ADD COLUMN id_document_number TEXT;

ALTER TABLE customers
  ADD CONSTRAINT customers_id_document_pair
    CHECK ((id_document_type IS NULL) = (id_document_number IS NULL)),
  ADD CONSTRAINT customers_id_document_type_known
    CHECK (id_document_type IS NULL OR id_document_type IN ('ve_cedula')),
  ADD CONSTRAINT customers_id_document_format
    CHECK (
      id_document_type IS DISTINCT FROM 've_cedula'
      OR id_document_number ~ '^[VE][1-9][0-9]{0,7}$'
    );

-- Búsqueda por documento dentro del tenant (conciliación de Pago Móvil por
-- cédula del pagador, #85; screening de clientes, #90). No único.
CREATE INDEX customers_tenant_id_document_idx
  ON customers (tenant_id, id_document_type, id_document_number)
  WHERE id_document_number IS NOT NULL AND deleted_at IS NULL;
