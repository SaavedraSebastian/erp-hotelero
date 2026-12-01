BEGIN;

ALTER TABLE g4_finanzas.cobro
  ADD COLUMN IF NOT EXISTS id_cuenta_por_cobrar VARCHAR(36),
  ADD COLUMN IF NOT EXISTS clave_idempotencia VARCHAR(80);

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'fk_cobro_cuenta_por_cobrar'
      AND conrelid = 'g4_finanzas.cobro'::regclass
  ) THEN
    ALTER TABLE g4_finanzas.cobro
      ADD CONSTRAINT fk_cobro_cuenta_por_cobrar
      FOREIGN KEY (id_cuenta_por_cobrar)
      REFERENCES g4_finanzas.cuenta_por_cobrar (id_cuenta_por_cobrar);
  END IF;
END
$do$;

ALTER TABLE g4_finanzas.cobro DROP CONSTRAINT IF EXISTS ck_g4_cobro_cuenta_u_consumo;
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ck_g4_cobro_origen'
      AND conrelid = 'g4_finanzas.cobro'::regclass
  ) THEN
    ALTER TABLE g4_finanzas.cobro
      ADD CONSTRAINT ck_g4_cobro_origen
      CHECK (id_cuenta IS NOT NULL OR numero_consumo_origen IS NOT NULL OR id_cuenta_por_cobrar IS NOT NULL) NOT VALID;
  END IF;
END
$do$;

CREATE INDEX IF NOT EXISTS ix_cobro_cuenta_por_cobrar
  ON g4_finanzas.cobro (id_cuenta_por_cobrar)
  WHERE id_cuenta_por_cobrar IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ux_cobro_clave_idempotencia
  ON g4_finanzas.cobro (id_sede, clave_idempotencia)
  WHERE clave_idempotencia IS NOT NULL;

COMMIT;
