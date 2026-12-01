BEGIN;

-- La comanda conserva la modalidad elegida en el POS; el cobro se completa
-- al entregarla, cuando ya existe el consumo definitivo.
ALTER TABLE g3_servicios.comanda
  ADD COLUMN IF NOT EXISTS forma_cobro_programada varchar(40);

-- Datos necesarios para auditar y conciliar un pago directo.
ALTER TABLE g3_servicios.consumo
  ADD COLUMN IF NOT EXISTS medio_pago_directo varchar(20),
  ADD COLUMN IF NOT EXISTS id_turno_caja_externo varchar(36),
  ADD COLUMN IF NOT EXISTS referencia_pago varchar(100),
  ADD COLUMN IF NOT EXISTS monto_recibido numeric(12,2),
  ADD COLUMN IF NOT EXISTS vuelto numeric(12,2);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'g3_servicios.comanda'::regclass
      AND conname = 'ck_comanda_forma_cobro_programada'
  ) THEN
    ALTER TABLE g3_servicios.comanda
      ADD CONSTRAINT ck_comanda_forma_cobro_programada
      CHECK (
        forma_cobro_programada IS NULL OR
        forma_cobro_programada IN ('pago directo', 'cargo a la habitación', 'incluido en paquete')
      ) NOT VALID;
  END IF;

END $$;

CREATE INDEX IF NOT EXISTS ix_consumo_turno_caja_externo
  ON g3_servicios.consumo (id_turno_caja_externo)
  WHERE id_turno_caja_externo IS NOT NULL;

-- Un pago directo no pertenece a un folio de huésped. Finanzas lo identifica
-- por el consumo de origen y lo concilia contra el turno de caja.
ALTER TABLE g4_finanzas.consumo
  ALTER COLUMN id_cuenta DROP NOT NULL;

ALTER TABLE g4_finanzas.cobro
  ALTER COLUMN id_cuenta DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS numero_consumo_origen varchar(30),
  ADD COLUMN IF NOT EXISTS referencia_pago varchar(100);

-- Los comprobantes de una venta directa se vinculan al consumo de M3, no a
-- una cuenta de huésped. Se conserva la FK al folio para los demás casos.
ALTER TABLE g4_finanzas.comprobante
  ALTER COLUMN id_cuenta DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS numero_consumo_origen varchar(30);

CREATE UNIQUE INDEX IF NOT EXISTS ux_g4_consumo_numero_origen
  ON g4_finanzas.consumo (id_sede, numero_consumo_origen)
  WHERE numero_consumo_origen IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ux_g4_cobro_numero_consumo_origen
  ON g4_finanzas.cobro (id_sede, numero_consumo_origen)
  WHERE numero_consumo_origen IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ux_g4_comprobante_consumo_origen
  ON g4_finanzas.comprobante (id_sede, numero_consumo_origen)
  WHERE numero_consumo_origen IS NOT NULL AND tipo <> 'NOTA_CREDITO' AND estado <> 'ANULADO';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'g4_finanzas.consumo'::regclass
      AND conname = 'ck_g4_consumo_cuenta_u_origen'
  ) THEN
    ALTER TABLE g4_finanzas.consumo
      ADD CONSTRAINT ck_g4_consumo_cuenta_u_origen
      CHECK (id_cuenta IS NOT NULL OR numero_consumo_origen IS NOT NULL) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'g4_finanzas.cobro'::regclass
      AND conname = 'ck_g4_cobro_cuenta_u_consumo'
  ) THEN
    ALTER TABLE g4_finanzas.cobro
      ADD CONSTRAINT ck_g4_cobro_cuenta_u_consumo
      CHECK (id_cuenta IS NOT NULL OR numero_consumo_origen IS NOT NULL) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'g4_finanzas.comprobante'::regclass
      AND conname = 'ck_g4_comprobante_cuenta_u_consumo'
  ) THEN
    ALTER TABLE g4_finanzas.comprobante
      ADD CONSTRAINT ck_g4_comprobante_cuenta_u_consumo
      CHECK (id_cuenta IS NOT NULL OR numero_consumo_origen IS NOT NULL) NOT VALID;
  END IF;
END $$;

COMMIT;
