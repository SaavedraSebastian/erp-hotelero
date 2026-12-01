BEGIN;

ALTER TABLE g4_finanzas.gasto
  ADD COLUMN IF NOT EXISTS fecha_decision TIMESTAMP,
  ADD COLUMN IF NOT EXISTS motivo_decision VARCHAR(500);

UPDATE g4_finanzas.gasto
SET fecha_decision = fecha_aprobacion
WHERE fecha_decision IS NULL
  AND estado IN ('APROBADO', 'RECHAZADO');

COMMIT;
