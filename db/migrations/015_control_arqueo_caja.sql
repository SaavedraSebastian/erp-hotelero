BEGIN;

ALTER TABLE g4_finanzas.turno_caja
  ADD COLUMN IF NOT EXISTS id_usuario_cierre INTEGER;

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'fk_turno_caja_usuario_cierre'
      AND conrelid = 'g4_finanzas.turno_caja'::regclass
  ) THEN
    ALTER TABLE g4_finanzas.turno_caja
      ADD CONSTRAINT fk_turno_caja_usuario_cierre
      FOREIGN KEY (id_usuario_cierre) REFERENCES g4_finanzas.usuario (id_usuario);
  END IF;
END
$do$;

CREATE UNIQUE INDEX IF NOT EXISTS ux_turno_caja_abierto_sede
  ON g4_finanzas.turno_caja (id_sede)
  WHERE estado = 'ABIERTA';

COMMIT;
