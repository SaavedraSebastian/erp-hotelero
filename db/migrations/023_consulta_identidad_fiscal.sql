BEGIN;

CREATE TABLE IF NOT EXISTS g4_finanzas.consulta_identidad_fiscal (
  id_consulta UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  id_usuario INTEGER NOT NULL REFERENCES g4_finanzas.usuario (id_usuario),
  tipo_documento VARCHAR(3) NOT NULL CHECK (tipo_documento IN ('RUC', 'DNI')),
  numero_documento VARCHAR(11) NOT NULL,
  nombre_razon_social VARCHAR(200) NOT NULL,
  estado VARCHAR(80) NOT NULL,
  condicion VARCHAR(80) NOT NULL,
  direccion VARCHAR(250),
  no_habido BOOLEAN NOT NULL DEFAULT FALSE,
  proveedor VARCHAR(80) NOT NULL,
  respuesta JSONB NOT NULL DEFAULT '{}'::jsonb,
  fecha_hora TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  id_sede VARCHAR(40) NOT NULL DEFAULT COALESCE(
    NULLIF(current_setting('app.sede_id', true), ''), 'SEDE-PRINCIPAL'
  ) REFERENCES configuracion.sede (id_sede)
);

CREATE INDEX IF NOT EXISTS ix_consulta_identidad_documento
  ON g4_finanzas.consulta_identidad_fiscal
    (id_sede, tipo_documento, numero_documento, fecha_hora DESC);

ALTER TABLE g4_finanzas.comprobante
  ADD COLUMN IF NOT EXISTS id_consulta_identidad UUID,
  ADD COLUMN IF NOT EXISTS alerta_condicion_cliente BOOLEAN NOT NULL DEFAULT FALSE;

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'fk_comprobante_consulta_identidad'
      AND conrelid = 'g4_finanzas.comprobante'::regclass
  ) THEN
    ALTER TABLE g4_finanzas.comprobante
      ADD CONSTRAINT fk_comprobante_consulta_identidad
      FOREIGN KEY (id_consulta_identidad)
      REFERENCES g4_finanzas.consulta_identidad_fiscal (id_consulta);
  END IF;
END
$do$;

ALTER TABLE g4_finanzas.consulta_identidad_fiscal ENABLE ROW LEVEL SECURITY;
ALTER TABLE g4_finanzas.consulta_identidad_fiscal FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aislamiento_sede ON g4_finanzas.consulta_identidad_fiscal;
CREATE POLICY aislamiento_sede ON g4_finanzas.consulta_identidad_fiscal
  USING (id_sede = NULLIF(current_setting('app.sede_id', true), ''))
  WITH CHECK (id_sede = NULLIF(current_setting('app.sede_id', true), ''));

DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'erp_app_multisede') THEN
    GRANT SELECT, INSERT ON g4_finanzas.consulta_identidad_fiscal TO erp_app_multisede;
  END IF;
END
$do$;

WITH permiso_nuevo AS (
  INSERT INTO seguridad.permiso (codigo, nombre, modulo, sensible)
  VALUES ('m4.identidad.consultar', 'Consultar identidad tributaria oficial', 'M4', TRUE)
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
