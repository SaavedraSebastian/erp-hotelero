BEGIN;

CREATE INDEX IF NOT EXISTS ix_alerta_financiera_cierre_pendiente
  ON g4_finanzas.alerta_financiera (id_sede, clasificacion, severidad, id_cuenta, id_turno_caja)
  WHERE clasificacion = 'PENDIENTE' AND severidad = 'ALTA';

CREATE INDEX IF NOT EXISTS ix_alerta_financiera_turno_tipo
  ON g4_finanzas.alerta_financiera (id_sede, id_turno_caja, tipo_operacion, fecha_hora DESC)
  WHERE id_turno_caja IS NOT NULL;

COMMIT;
