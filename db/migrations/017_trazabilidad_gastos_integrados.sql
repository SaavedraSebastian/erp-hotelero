BEGIN;

ALTER TABLE g4_finanzas.gasto
  ADD COLUMN IF NOT EXISTS modulo_origen VARCHAR(10),
  ADD COLUMN IF NOT EXISTS id_referencia_origen VARCHAR(100);

UPDATE g4_finanzas.gasto
SET modulo_origen = 'M3',
    id_referencia_origen = comprobante_sustento
WHERE categoria = 'Compra de almacén'
  AND modulo_origen IS NULL
  AND comprobante_sustento IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ux_gasto_origen_sede
  ON g4_finanzas.gasto (id_sede, modulo_origen, id_referencia_origen)
  WHERE id_referencia_origen IS NOT NULL;

COMMIT;
