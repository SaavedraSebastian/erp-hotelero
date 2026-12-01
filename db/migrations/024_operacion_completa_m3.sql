BEGIN;

ALTER TABLE g3_servicios.orden_compra
  ADD COLUMN IF NOT EXISTS numero_intento_envio INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fecha_ultimo_intento_envio TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ultimo_error_envio VARCHAR(500),
  ADD COLUMN IF NOT EXISTS id_envio_proveedor VARCHAR(150),
  ADD COLUMN IF NOT EXISTS respuesta_envio JSONB,
  ADD COLUMN IF NOT EXISTS envio_en_proceso BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE g3_servicios.envio_externo
  ADD COLUMN IF NOT EXISTS fecha_proximo_intento TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS resuelto_manualmente BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS resolucion VARCHAR(500),
  ADD COLUMN IF NOT EXISTS fecha_resolucion TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS ix_envio_externo_worker
  ON g3_servicios.envio_externo (id_sede, estado, fecha_proximo_intento, fecha_hora_intento)
  WHERE estado IN ('pendiente', 'sin respuesta');

CREATE TABLE IF NOT EXISTS g3_servicios.transferencia_almacen (
  id_transferencia UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  id_articulo VARCHAR(36) NOT NULL REFERENCES g3_servicios.articulo_almacen (id_articulo),
  id_almacen_origen VARCHAR(36) NOT NULL REFERENCES g3_servicios.almacen (id_almacen),
  id_almacen_destino VARCHAR(36) NOT NULL REFERENCES g3_servicios.almacen (id_almacen),
  cantidad NUMERIC(14,3) NOT NULL CHECK (cantidad > 0),
  motivo VARCHAR(500) NOT NULL,
  estado VARCHAR(20) NOT NULL DEFAULT 'completada' CHECK (estado IN ('completada', 'anulada')),
  usuario_registro VARCHAR(100) NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.usuario', true), ''), current_user),
  fecha_hora TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  id_sede VARCHAR(40) NOT NULL DEFAULT COALESCE(
    NULLIF(current_setting('app.sede_id', true), ''), 'SEDE-PRINCIPAL'
  ) REFERENCES configuracion.sede (id_sede),
  CHECK (id_almacen_origen <> id_almacen_destino)
);

CREATE TABLE IF NOT EXISTS g3_servicios.detalle_transferencia_almacen (
  id_detalle UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  id_transferencia UUID NOT NULL REFERENCES g3_servicios.transferencia_almacen (id_transferencia),
  id_lote_origen VARCHAR(36) NOT NULL REFERENCES g3_servicios.lote_articulo (id_lote),
  id_lote_destino VARCHAR(36) NOT NULL REFERENCES g3_servicios.lote_articulo (id_lote),
  cantidad NUMERIC(14,3) NOT NULL CHECK (cantidad > 0),
  costo_unitario NUMERIC(12,4) NOT NULL CHECK (costo_unitario >= 0),
  fecha_vencimiento DATE,
  id_sede VARCHAR(40) NOT NULL DEFAULT COALESCE(
    NULLIF(current_setting('app.sede_id', true), ''), 'SEDE-PRINCIPAL'
  ) REFERENCES configuracion.sede (id_sede)
);

CREATE INDEX IF NOT EXISTS ix_transferencia_almacen_fecha
  ON g3_servicios.transferencia_almacen (id_sede, fecha_hora DESC);

CREATE TABLE IF NOT EXISTS g3_servicios.reporte_generado (
  id_reporte UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tipo VARCHAR(50) NOT NULL,
  formato VARCHAR(10) NOT NULL CHECK (formato IN ('CSV', 'PDF')),
  fecha_desde DATE NOT NULL,
  fecha_hasta DATE NOT NULL,
  nombre_archivo VARCHAR(180) NOT NULL,
  hash_archivo VARCHAR(64) NOT NULL,
  usuario_generacion VARCHAR(100) NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.usuario', true), ''), current_user),
  fecha_hora TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  id_sede VARCHAR(40) NOT NULL DEFAULT COALESCE(
    NULLIF(current_setting('app.sede_id', true), ''), 'SEDE-PRINCIPAL'
  ) REFERENCES configuracion.sede (id_sede)
);

CREATE INDEX IF NOT EXISTS ix_reporte_generado_fecha
  ON g3_servicios.reporte_generado (id_sede, fecha_hora DESC);

ALTER TABLE g3_servicios.transferencia_almacen ENABLE ROW LEVEL SECURITY;
ALTER TABLE g3_servicios.transferencia_almacen FORCE ROW LEVEL SECURITY;
ALTER TABLE g3_servicios.detalle_transferencia_almacen ENABLE ROW LEVEL SECURITY;
ALTER TABLE g3_servicios.detalle_transferencia_almacen FORCE ROW LEVEL SECURITY;
ALTER TABLE g3_servicios.reporte_generado ENABLE ROW LEVEL SECURITY;
ALTER TABLE g3_servicios.reporte_generado FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS aislamiento_sede ON g3_servicios.transferencia_almacen;
CREATE POLICY aislamiento_sede ON g3_servicios.transferencia_almacen
  USING (id_sede = NULLIF(current_setting('app.sede_id', true), ''))
  WITH CHECK (id_sede = NULLIF(current_setting('app.sede_id', true), ''));
DROP POLICY IF EXISTS aislamiento_sede ON g3_servicios.detalle_transferencia_almacen;
CREATE POLICY aislamiento_sede ON g3_servicios.detalle_transferencia_almacen
  USING (id_sede = NULLIF(current_setting('app.sede_id', true), ''))
  WITH CHECK (id_sede = NULLIF(current_setting('app.sede_id', true), ''));
DROP POLICY IF EXISTS aislamiento_sede ON g3_servicios.reporte_generado;
CREATE POLICY aislamiento_sede ON g3_servicios.reporte_generado
  USING (id_sede = NULLIF(current_setting('app.sede_id', true), ''))
  WITH CHECK (id_sede = NULLIF(current_setting('app.sede_id', true), ''));

DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'erp_app_multisede') THEN
    GRANT SELECT, INSERT, UPDATE ON g3_servicios.transferencia_almacen TO erp_app_multisede;
    GRANT SELECT, INSERT ON g3_servicios.detalle_transferencia_almacen TO erp_app_multisede;
    GRANT SELECT, INSERT ON g3_servicios.reporte_generado TO erp_app_multisede;
  END IF;
END
$do$;

COMMIT;
