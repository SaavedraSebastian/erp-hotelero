BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS ux_comprobante_nota_credito_referencia
  ON g4_finanzas.comprobante (id_sede, id_comprobante_ref)
  WHERE tipo = 'NOTA_CREDITO' AND id_comprobante_ref IS NOT NULL;

WITH permiso_nuevo AS (
  INSERT INTO seguridad.permiso (codigo, nombre, modulo, sensible)
  VALUES ('m4.comprobante.anular', 'Anular comprobantes mediante nota de crédito', 'M4', TRUE)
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
