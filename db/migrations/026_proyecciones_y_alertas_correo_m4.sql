BEGIN;

CREATE TABLE IF NOT EXISTS g4_finanzas.envio_alerta_financiera (
  id_envio UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  id_alerta VARCHAR(36) NOT NULL REFERENCES g4_finanzas.alerta_financiera (id_alerta),
  correo_destino VARCHAR(150) NOT NULL,
  estado VARCHAR(15) NOT NULL DEFAULT 'PENDIENTE' CHECK (estado IN ('PENDIENTE', 'EN_PROCESO', 'ENVIADO', 'ERROR')),
  numero_intento INTEGER NOT NULL DEFAULT 0 CHECK (numero_intento BETWEEN 0 AND 4),
  fecha_ultimo_intento TIMESTAMPTZ,
  fecha_proximo_intento TIMESTAMPTZ,
  fecha_envio TIMESTAMPTZ,
  id_proveedor VARCHAR(150),
  ultimo_error VARCHAR(500),
  fecha_creacion TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  id_sede VARCHAR(40) NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.sede_id', true), ''), 'SEDE-PRINCIPAL') REFERENCES configuracion.sede (id_sede),
  UNIQUE (id_alerta, correo_destino)
);

CREATE INDEX IF NOT EXISTS ix_envio_alerta_worker
  ON g4_finanzas.envio_alerta_financiera (id_sede, estado, fecha_proximo_intento)
  WHERE estado IN ('PENDIENTE', 'ERROR', 'EN_PROCESO');

CREATE INDEX IF NOT EXISTS ix_proyeccion_financiera_historial
  ON g4_finanzas.proyeccion_financiera (id_sede, periodo, tipo, fecha_creacion DESC);

ALTER TABLE g4_finanzas.envio_alerta_financiera ENABLE ROW LEVEL SECURITY;
ALTER TABLE g4_finanzas.envio_alerta_financiera FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS aislamiento_sede ON g4_finanzas.envio_alerta_financiera;
CREATE POLICY aislamiento_sede ON g4_finanzas.envio_alerta_financiera
  USING (id_sede = NULLIF(current_setting('app.sede_id', true), ''))
  WITH CHECK (id_sede = NULLIF(current_setting('app.sede_id', true), ''));

DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'erp_app_multisede') THEN
    GRANT SELECT, INSERT, UPDATE ON g4_finanzas.envio_alerta_financiera TO erp_app_multisede;
  END IF;
END
$do$;

COMMIT;
