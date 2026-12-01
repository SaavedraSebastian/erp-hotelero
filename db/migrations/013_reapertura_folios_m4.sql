BEGIN;

ALTER TABLE g4_finanzas.cuenta
  ADD COLUMN IF NOT EXISTS fecha_ultima_reapertura TIMESTAMP,
  ADD COLUMN IF NOT EXISTS reabierta_por_codigo VARCHAR(80),
  ADD COLUMN IF NOT EXISTS motivo_reapertura VARCHAR(500);

ALTER TABLE g4_finanzas.cuenta DROP CONSTRAINT IF EXISTS cuenta_estado_check;
ALTER TABLE g4_finanzas.cuenta
  ADD CONSTRAINT cuenta_estado_check CHECK (estado IN ('ACTIVA', 'CERRADA', 'AJUSTE'));

WITH permiso_nuevo AS (
  INSERT INTO seguridad.permiso (codigo, nombre, modulo, sensible)
  VALUES ('m4.cuenta.reabrir', 'Reabrir y cerrar folios en modo ajuste financiero', 'M4', TRUE)
  ON CONFLICT (codigo) DO UPDATE
    SET nombre = EXCLUDED.nombre, modulo = EXCLUDED.modulo, sensible = EXCLUDED.sensible
  RETURNING id_permiso
)
INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT r.id_rol, pn.id_permiso
FROM seguridad.rol r
CROSS JOIN permiso_nuevo pn
WHERE r.codigo IN ('ADMINISTRADOR', 'JEFE_FINANZAS', 'GERENTE_FINANCIERO')
ON CONFLICT (id_rol, id_permiso) DO NOTHING;

COMMIT;
