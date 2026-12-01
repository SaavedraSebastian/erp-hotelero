BEGIN;

CREATE TABLE IF NOT EXISTS g2_housekeeping.incidencia_adjunto (
  id_adjunto UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  numero_incidencia BIGINT NOT NULL REFERENCES g2_housekeeping.incidencia (numero_incidencia) ON DELETE CASCADE,
  nombre_archivo VARCHAR(140) NOT NULL,
  tipo_mime VARCHAR(30) NOT NULL CHECK (tipo_mime IN ('image/jpeg', 'image/png', 'image/webp')),
  contenido BYTEA NOT NULL,
  tamano_bytes INTEGER NOT NULL CHECK (tamano_bytes BETWEEN 1 AND 614400),
  hash_sha256 VARCHAR(64) NOT NULL,
  fecha_hora TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  id_sede VARCHAR(40) NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.sede_id', true), ''), 'SEDE-PRINCIPAL') REFERENCES configuracion.sede (id_sede),
  UNIQUE (numero_incidencia)
);

CREATE TABLE IF NOT EXISTS g2_housekeeping.generacion_preventiva (
  id_plan BIGINT NOT NULL REFERENCES g2_housekeeping.plan_mantenimiento (id_plan),
  id_activo BIGINT NOT NULL REFERENCES g2_housekeeping.activo (id_activo),
  clave_vencimiento VARCHAR(40) NOT NULL,
  numero_ot BIGINT NOT NULL UNIQUE REFERENCES g2_housekeeping.orden_trabajo (numero_ot),
  fecha_hora TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  id_sede VARCHAR(40) NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.sede_id', true), ''), 'SEDE-PRINCIPAL') REFERENCES configuracion.sede (id_sede),
  PRIMARY KEY (id_sede, id_plan, id_activo, clave_vencimiento)
);

CREATE INDEX IF NOT EXISTS ix_incidencia_adjunto_incidencia ON g2_housekeeping.incidencia_adjunto (id_sede, numero_incidencia);
CREATE INDEX IF NOT EXISTS ix_generacion_preventiva_fecha ON g2_housekeeping.generacion_preventiva (id_sede, fecha_hora DESC);

ALTER TABLE g2_housekeeping.incidencia_adjunto ENABLE ROW LEVEL SECURITY;
ALTER TABLE g2_housekeeping.incidencia_adjunto FORCE ROW LEVEL SECURITY;
ALTER TABLE g2_housekeeping.generacion_preventiva ENABLE ROW LEVEL SECURITY;
ALTER TABLE g2_housekeeping.generacion_preventiva FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS aislamiento_sede ON g2_housekeeping.incidencia_adjunto;
CREATE POLICY aislamiento_sede ON g2_housekeeping.incidencia_adjunto
  USING (id_sede = NULLIF(current_setting('app.sede_id', true), ''))
  WITH CHECK (id_sede = NULLIF(current_setting('app.sede_id', true), ''));

DROP POLICY IF EXISTS aislamiento_sede ON g2_housekeeping.generacion_preventiva;
CREATE POLICY aislamiento_sede ON g2_housekeeping.generacion_preventiva
  USING (id_sede = NULLIF(current_setting('app.sede_id', true), ''))
  WITH CHECK (id_sede = NULLIF(current_setting('app.sede_id', true), ''));

DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'erp_app_multisede') THEN
    GRANT SELECT, INSERT ON g2_housekeeping.incidencia_adjunto TO erp_app_multisede;
    GRANT SELECT, INSERT ON g2_housekeeping.generacion_preventiva TO erp_app_multisede;
  END IF;
END
$do$;

COMMIT;
