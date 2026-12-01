BEGIN;

ALTER TABLE g4_finanzas.cuenta
  ADD COLUMN IF NOT EXISTS cerrada_por_codigo VARCHAR(80),
  ADD COLUMN IF NOT EXISTS motivo_cierre VARCHAR(500);

CREATE UNIQUE INDEX IF NOT EXISTS ux_cxc_vigente_por_cuenta
  ON g4_finanzas.cuenta_por_cobrar (id_sede, id_cuenta)
  WHERE id_cuenta IS NOT NULL AND estado IN ('VIGENTE', 'VENCIDA');

WITH permiso_nuevo AS (
  INSERT INTO seguridad.permiso (codigo, nombre, modulo, sensible)
  VALUES ('m1.checkout.autorizar_saldo', 'Autorizar check-out trasladando saldo a CxC', 'M1', TRUE)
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
