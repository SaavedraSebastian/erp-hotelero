BEGIN;

ALTER TABLE g4_finanzas.comprobante
  ADD COLUMN IF NOT EXISTS anulacion_solicitada BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS fecha_solicitud_anulacion TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS id_usuario_solicita_anulacion INTEGER,
  ADD COLUMN IF NOT EXISTS motivo_solicitud_anulacion VARCHAR(250),
  ADD COLUMN IF NOT EXISTS motivo_correccion_sunat VARCHAR(500),
  ADD COLUMN IF NOT EXISTS fecha_correccion_sunat TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS id_usuario_corrige_sunat INTEGER,
  ADD COLUMN IF NOT EXISTS version_xml_sunat INTEGER NOT NULL DEFAULT 1;

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'fk_comprobante_usuario_solicita_anulacion'
      AND conrelid = 'g4_finanzas.comprobante'::regclass
  ) THEN
    ALTER TABLE g4_finanzas.comprobante
      ADD CONSTRAINT fk_comprobante_usuario_solicita_anulacion
      FOREIGN KEY (id_usuario_solicita_anulacion) REFERENCES g4_finanzas.usuario (id_usuario);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'fk_comprobante_usuario_corrige_sunat'
      AND conrelid = 'g4_finanzas.comprobante'::regclass
  ) THEN
    ALTER TABLE g4_finanzas.comprobante
      ADD CONSTRAINT fk_comprobante_usuario_corrige_sunat
      FOREIGN KEY (id_usuario_corrige_sunat) REFERENCES g4_finanzas.usuario (id_usuario);
  END IF;
END
$do$;

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ck_comprobante_version_xml_sunat'
      AND conrelid = 'g4_finanzas.comprobante'::regclass
  ) THEN
    ALTER TABLE g4_finanzas.comprobante
      ADD CONSTRAINT ck_comprobante_version_xml_sunat CHECK (version_xml_sunat >= 1);
  END IF;
END
$do$;

CREATE TABLE IF NOT EXISTS g4_finanzas.historial_envio_sunat (
  id_historial UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  id_comprobante VARCHAR(36) NOT NULL
    REFERENCES g4_finanzas.comprobante (id_comprobante),
  id_usuario INTEGER REFERENCES g4_finanzas.usuario (id_usuario),
  numero_intento INTEGER NOT NULL DEFAULT 0 CHECK (numero_intento >= 0),
  evento VARCHAR(20) NOT NULL CHECK (evento IN ('RESPUESTA', 'ERROR', 'CORRECCION')),
  cdr_estado VARCHAR(30),
  cdr_codigo VARCHAR(50),
  descripcion VARCHAR(500) NOT NULL,
  hash_cpe VARCHAR(128),
  detalle JSONB NOT NULL DEFAULT '{}'::jsonb,
  fecha_hora TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  id_sede VARCHAR(40) NOT NULL DEFAULT COALESCE(
    NULLIF(current_setting('app.sede_id', true), ''), 'SEDE-PRINCIPAL'
  ) REFERENCES configuracion.sede (id_sede)
);

CREATE INDEX IF NOT EXISTS ix_historial_envio_sunat_documento
  ON g4_finanzas.historial_envio_sunat (id_sede, id_comprobante, fecha_hora DESC);

INSERT INTO g4_finanzas.historial_envio_sunat (
  id_comprobante, id_usuario, numero_intento, evento, cdr_estado,
  cdr_codigo, descripcion, hash_cpe, detalle, fecha_hora, id_sede
)
SELECT
  c.id_comprobante,
  c.id_usuario,
  COALESCE(c.numero_intento_sunat, 0),
  CASE WHEN c.ultimo_error_sunat IS NOT NULL THEN 'ERROR' ELSE 'RESPUESTA' END,
  c.cdr_estado,
  c.cdr_codigo,
  COALESCE(c.ultimo_error_sunat, c.cdr_descripcion, 'Estado tributario previo a la migración'),
  c.hash_cpe,
  COALESCE(c.cdr_respuesta, '{}'::jsonb),
  COALESCE(c.fecha_envio_sunat, c.fecha_ultimo_intento_sunat, c.fecha_emision),
  c.id_sede
FROM g4_finanzas.comprobante c
WHERE (
    (c.cdr_estado IS NOT NULL AND c.cdr_estado <> 'PENDIENTE')
    OR c.ultimo_error_sunat IS NOT NULL
  )
  AND NOT EXISTS (
    SELECT 1
    FROM g4_finanzas.historial_envio_sunat h
    WHERE h.id_comprobante = c.id_comprobante
      AND h.numero_intento = COALESCE(c.numero_intento_sunat, 0)
      AND h.evento = CASE WHEN c.ultimo_error_sunat IS NOT NULL THEN 'ERROR' ELSE 'RESPUESTA' END
  );

ALTER TABLE g4_finanzas.historial_envio_sunat ENABLE ROW LEVEL SECURITY;
ALTER TABLE g4_finanzas.historial_envio_sunat FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aislamiento_sede ON g4_finanzas.historial_envio_sunat;
CREATE POLICY aislamiento_sede ON g4_finanzas.historial_envio_sunat
  USING (id_sede = NULLIF(current_setting('app.sede_id', true), ''))
  WITH CHECK (id_sede = NULLIF(current_setting('app.sede_id', true), ''));

DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'erp_app_multisede') THEN
    GRANT SELECT, INSERT ON g4_finanzas.historial_envio_sunat TO erp_app_multisede;
  END IF;
END
$do$;

COMMIT;
