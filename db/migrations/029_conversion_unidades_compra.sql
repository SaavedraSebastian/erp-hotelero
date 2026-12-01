BEGIN;

ALTER TABLE g3_servicios.unidad_medida
  ADD COLUMN IF NOT EXISTS magnitud VARCHAR(40) NOT NULL DEFAULT 'UNIDAD',
  ADD COLUMN IF NOT EXISTS factor_base NUMERIC(18,6) NOT NULL DEFAULT 1;

UPDATE g3_servicios.unidad_medida
SET magnitud = CASE
      WHEN LOWER(simbolo) IN ('kg', 'g', 'mg') THEN 'MASA'
      WHEN LOWER(simbolo) IN ('l', 'lt', 'ml') THEN 'VOLUMEN'
      ELSE 'UNIDAD'
    END,
    factor_base = CASE
      WHEN LOWER(simbolo) = 'kg' THEN 1000
      WHEN LOWER(simbolo) = 'mg' THEN 0.001
      WHEN LOWER(simbolo) IN ('l', 'lt') THEN 1000
      WHEN LOWER(simbolo) = 'ml' THEN 1
      ELSE 1
    END;

ALTER TABLE g3_servicios.unidad_medida
  DROP CONSTRAINT IF EXISTS ck_unidad_medida_factor_base;
ALTER TABLE g3_servicios.unidad_medida
  ADD CONSTRAINT ck_unidad_medida_factor_base CHECK (factor_base > 0);

ALTER TABLE g3_servicios.detalle_orden_compra
  ADD COLUMN IF NOT EXISTS id_unidad_medida_compra VARCHAR(36),
  ADD COLUMN IF NOT EXISTS factor_conversion_stock NUMERIC(18,6) NOT NULL DEFAULT 1;

UPDATE g3_servicios.detalle_orden_compra d
SET id_unidad_medida_compra = aa.id_unidad_medida
FROM g3_servicios.articulo_almacen aa
WHERE aa.id_articulo = d.id_articulo
  AND d.id_unidad_medida_compra IS NULL;

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'g3_servicios.detalle_orden_compra'::regclass
      AND conname = 'fk_detalle_oc_unidad_compra'
  ) THEN
    ALTER TABLE g3_servicios.detalle_orden_compra
      ADD CONSTRAINT fk_detalle_oc_unidad_compra
      FOREIGN KEY (id_unidad_medida_compra) REFERENCES g3_servicios.unidad_medida (id_unidad_medida);
  END IF;
END
$do$;

ALTER TABLE g3_servicios.detalle_recepcion
  ADD COLUMN IF NOT EXISTS cantidad_aceptada_stock NUMERIC(14,3);

UPDATE g3_servicios.detalle_recepcion
SET cantidad_aceptada_stock = cantidad_aceptada
WHERE cantidad_aceptada_stock IS NULL;

COMMIT;
