BEGIN;

ALTER TABLE g4_finanzas.comprobante
  ADD COLUMN IF NOT EXISTS xml_ubl TEXT,
  ADD COLUMN IF NOT EXISTS hash_cpe VARCHAR(128),
  ADD COLUMN IF NOT EXISTS cdr_estado VARCHAR(30),
  ADD COLUMN IF NOT EXISTS fecha_envio_sunat TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS numero_intento_sunat INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fecha_ultimo_intento_sunat TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS proximo_intento_sunat TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ultimo_error_sunat VARCHAR(500),
  ADD COLUMN IF NOT EXISTS cdr_codigo VARCHAR(50),
  ADD COLUMN IF NOT EXISTS cdr_descripcion VARCHAR(500),
  ADD COLUMN IF NOT EXISTS cdr_respuesta JSONB,
  ADD COLUMN IF NOT EXISTS envio_sunat_en_proceso BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE g4_finanzas.comprobante
SET cdr_estado = 'PENDIENTE'
WHERE cdr_estado IS NULL;

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'ck_comprobante_cdr_estado'
      AND conrelid = 'g4_finanzas.comprobante'::regclass
  ) THEN
    ALTER TABLE g4_finanzas.comprobante
      ADD CONSTRAINT ck_comprobante_cdr_estado
      CHECK (cdr_estado IN ('PENDIENTE', 'ACEPTADO_SUNAT', 'OBSERVADO', 'RECHAZADO_SUNAT'));
  END IF;
END
$do$;

WITH permiso_nuevo AS (
  INSERT INTO seguridad.permiso (codigo, nombre, modulo, sensible)
  VALUES ('m4.comprobante.enviar', 'Enviar comprobantes a SUNAT u OSE', 'M4', TRUE)
  ON CONFLICT (codigo) DO UPDATE
    SET nombre = EXCLUDED.nombre, modulo = EXCLUDED.modulo, sensible = EXCLUDED.sensible
  RETURNING id_permiso
)
INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT r.id_rol, pn.id_permiso
FROM seguridad.rol r
CROSS JOIN permiso_nuevo pn
WHERE r.codigo IN ('ADMINISTRADOR', 'CAJERO', 'JEFE_FINANZAS', 'GERENTE_FINANCIERO')
ON CONFLICT (id_rol, id_permiso) DO NOTHING;

COMMIT;
