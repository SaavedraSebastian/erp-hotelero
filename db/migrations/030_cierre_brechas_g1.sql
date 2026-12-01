BEGIN;

CREATE TABLE IF NOT EXISTS g1_reservas.historial_catalogo (
  id_historial bigserial PRIMARY KEY,
  entidad varchar(30) NOT NULL,
  id_entidad varchar(120) NOT NULL,
  accion varchar(50) NOT NULL,
  valores_anteriores jsonb,
  valores_nuevos jsonb,
  motivo varchar(500),
  usuario varchar(100) NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.usuario_codigo', true), ''), current_user),
  fecha_hora timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  id_sede varchar(40) NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.sede_id', true), ''), 'SEDE-PRINCIPAL'),
  CONSTRAINT ck_historial_catalogo_entidad
    CHECK (entidad IN ('HABITACION', 'TIPO_HABITACION', 'TARIFA')),
  CONSTRAINT ck_historial_catalogo_payload
    CHECK (valores_anteriores IS NOT NULL OR valores_nuevos IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS ix_historial_catalogo_entidad
  ON g1_reservas.historial_catalogo (id_sede, entidad, id_entidad, fecha_hora DESC);

ALTER TABLE g1_reservas.historial_catalogo ENABLE ROW LEVEL SECURITY;
ALTER TABLE g1_reservas.historial_catalogo FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS historial_catalogo_sede ON g1_reservas.historial_catalogo;
CREATE POLICY historial_catalogo_sede ON g1_reservas.historial_catalogo
  USING (id_sede = COALESCE(NULLIF(current_setting('app.sede_id', true), ''), 'SEDE-PRINCIPAL'))
  WITH CHECK (id_sede = COALESCE(NULLIF(current_setting('app.sede_id', true), ''), 'SEDE-PRINCIPAL'));

ALTER TABLE g1_reservas.sugerencia_tarifa
  ADD COLUMN IF NOT EXISTS justificacion varchar(300),
  ADD COLUMN IF NOT EXISTS decision varchar(15),
  ADD COLUMN IF NOT EXISTS motivo_decision varchar(500),
  ADD COLUMN IF NOT EXISTS usuario_decision varchar(100),
  ADD COLUMN IF NOT EXISTS fecha_decision timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ck_sugerencia_tarifa_decision'
      AND conrelid = 'g1_reservas.sugerencia_tarifa'::regclass
  ) THEN
    ALTER TABLE g1_reservas.sugerencia_tarifa
      ADD CONSTRAINT ck_sugerencia_tarifa_decision
      CHECK (
        (decision IS NULL AND usuario_decision IS NULL AND fecha_decision IS NULL)
        OR
        (decision IN ('ACEPTADA', 'RECHAZADA') AND usuario_decision IS NOT NULL AND fecha_decision IS NOT NULL)
      );
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS ux_outbox_evento_estadia_unico
  ON integracion.evento_outbox (tipo_evento, id_entidad)
  WHERE tipo_evento IN ('ReservaConfirmada', 'CheckIn', 'CheckOut');

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sgh_erp_backend') THEN
    GRANT SELECT, INSERT ON g1_reservas.historial_catalogo TO sgh_erp_backend;
    GRANT USAGE, SELECT ON SEQUENCE g1_reservas.historial_catalogo_id_historial_seq TO sgh_erp_backend;
    GRANT SELECT, INSERT, UPDATE ON g1_reservas.sugerencia_tarifa TO sgh_erp_backend;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'erp_app_multisede') THEN
    GRANT SELECT, INSERT ON g1_reservas.historial_catalogo TO erp_app_multisede;
    GRANT USAGE, SELECT ON SEQUENCE g1_reservas.historial_catalogo_id_historial_seq TO erp_app_multisede;
    GRANT SELECT, INSERT, UPDATE ON g1_reservas.sugerencia_tarifa TO erp_app_multisede;
    GRANT USAGE ON SCHEMA integracion TO erp_app_multisede;
    GRANT SELECT, INSERT ON integracion.evento_outbox TO erp_app_multisede;
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'integracion'
        AND tablename = 'evento_outbox'
        AND policyname = 'outbox_erp_app_multisede'
    ) THEN
      EXECUTE 'CREATE POLICY outbox_erp_app_multisede ON integracion.evento_outbox TO erp_app_multisede USING (true) WITH CHECK (true)';
    END IF;
  END IF;
END $$;

COMMIT;
