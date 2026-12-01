BEGIN;

CREATE TABLE IF NOT EXISTS g4_finanzas.seguimiento_cxc (
  id_seguimiento UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  id_cuenta_por_cobrar VARCHAR(36) NOT NULL
    REFERENCES g4_finanzas.cuenta_por_cobrar (id_cuenta_por_cobrar),
  id_usuario INTEGER NOT NULL REFERENCES g4_finanzas.usuario (id_usuario),
  canal VARCHAR(20) NOT NULL
    CHECK (canal IN ('LLAMADA', 'CORREO', 'WHATSAPP', 'PRESENCIAL', 'OTRO')),
  resultado VARCHAR(500) NOT NULL,
  compromiso_pago DATE,
  proxima_gestion DATE,
  fecha_hora TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  id_sede VARCHAR(36) NOT NULL DEFAULT COALESCE(
    NULLIF(current_setting('app.sede_id', true), ''), 'SEDE-PRINCIPAL'
  ) REFERENCES configuracion.sede (id_sede)
);

CREATE INDEX IF NOT EXISTS ix_seguimiento_cxc_fecha
  ON g4_finanzas.seguimiento_cxc (id_sede, id_cuenta_por_cobrar, fecha_hora DESC);

ALTER TABLE g4_finanzas.seguimiento_cxc ENABLE ROW LEVEL SECURITY;
ALTER TABLE g4_finanzas.seguimiento_cxc FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aislamiento_sede ON g4_finanzas.seguimiento_cxc;
CREATE POLICY aislamiento_sede ON g4_finanzas.seguimiento_cxc
  USING (id_sede = NULLIF(current_setting('app.sede_id', true), ''))
  WITH CHECK (id_sede = NULLIF(current_setting('app.sede_id', true), ''));

DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'erp_app_multisede') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON g4_finanzas.seguimiento_cxc TO erp_app_multisede;
  END IF;
END
$do$;

COMMIT;
