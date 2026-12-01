BEGIN;

ALTER TABLE g3_servicios.recepcion_compra
  ADD COLUMN IF NOT EXISTS id_almacen VARCHAR(36);

UPDATE g3_servicios.recepcion_compra rc
SET id_almacen = a.id_almacen
FROM g3_servicios.almacen a
WHERE rc.id_almacen IS NULL
  AND a.id_sede = rc.id_sede
  AND a.es_principal = TRUE
  AND a.estado = 'activo';

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'g3_servicios.recepcion_compra'::regclass
      AND conname = 'fk_recepcion_compra_almacen'
  ) THEN
    ALTER TABLE g3_servicios.recepcion_compra
      ADD CONSTRAINT fk_recepcion_compra_almacen
      FOREIGN KEY (id_almacen) REFERENCES g3_servicios.almacen (id_almacen);
  END IF;
END
$do$;

CREATE INDEX IF NOT EXISTS ix_recepcion_compra_almacen
  ON g3_servicios.recepcion_compra (id_sede, id_almacen, fecha_hora DESC);

COMMIT;
