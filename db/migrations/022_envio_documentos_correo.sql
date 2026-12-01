BEGIN;

ALTER TABLE g4_finanzas.envio_documento
  ADD COLUMN IF NOT EXISTS numero_intento INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fecha_ultimo_intento TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS fecha_envio TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS proximo_intento TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ultimo_error VARCHAR(500),
  ADD COLUMN IF NOT EXISTS proveedor_id VARCHAR(150),
  ADD COLUMN IF NOT EXISTS respuesta_proveedor JSONB,
  ADD COLUMN IF NOT EXISTS envio_en_proceso BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS asunto VARCHAR(250),
  ADD COLUMN IF NOT EXISTS adjuntos JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ck_envio_documento_numero_intento'
      AND conrelid = 'g4_finanzas.envio_documento'::regclass
  ) THEN
    ALTER TABLE g4_finanzas.envio_documento
      ADD CONSTRAINT ck_envio_documento_numero_intento CHECK (numero_intento >= 0);
  END IF;
END
$do$;

CREATE INDEX IF NOT EXISTS ix_envio_documento_reintento
  ON g4_finanzas.envio_documento (id_sede, estado, proximo_intento)
  WHERE estado IN ('PENDIENTE', 'FALLIDO');

CREATE INDEX IF NOT EXISTS ix_envio_documento_referencia
  ON g4_finanzas.envio_documento (id_sede, id_comprobante, id_cuenta, fecha_hora DESC);

WITH permiso_nuevo AS (
  INSERT INTO seguridad.permiso (codigo, nombre, modulo, sensible)
  VALUES ('m4.documento.enviar', 'Enviar comprobantes y estados de cuenta por correo', 'M4', TRUE)
  ON CONFLICT (codigo) DO UPDATE
    SET nombre = EXCLUDED.nombre, modulo = EXCLUDED.modulo, sensible = EXCLUDED.sensible
  RETURNING id_permiso
)
INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT r.id_rol, pn.id_permiso
FROM seguridad.rol r
CROSS JOIN permiso_nuevo pn
WHERE r.codigo IN ('ADMINISTRADOR', 'CAJERO', 'RECEPCIONISTA', 'JEFE_FINANZAS', 'GERENTE_FINANCIERO')
ON CONFLICT (id_rol, id_permiso) DO NOTHING;

COMMIT;
