BEGIN;

ALTER TABLE g4_finanzas.cobro
  ADD COLUMN IF NOT EXISTS motivo_anulacion VARCHAR(500),
  ADD COLUMN IF NOT EXISTS id_usuario_anula INTEGER,
  ADD COLUMN IF NOT EXISTS fecha_hora_anulacion TIMESTAMP;

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'fk_cobro_usuario_anula'
      AND conrelid = 'g4_finanzas.cobro'::regclass
  ) THEN
    ALTER TABLE g4_finanzas.cobro
      ADD CONSTRAINT fk_cobro_usuario_anula
      FOREIGN KEY (id_usuario_anula) REFERENCES g4_finanzas.usuario (id_usuario);
  END IF;
END
$do$;

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ck_cobro_anulacion_auditada'
      AND conrelid = 'g4_finanzas.cobro'::regclass
  ) THEN
    ALTER TABLE g4_finanzas.cobro
      ADD CONSTRAINT ck_cobro_anulacion_auditada
      CHECK (
        estado <> 'ANULADO'
        OR (motivo_anulacion IS NOT NULL AND id_usuario_anula IS NOT NULL AND fecha_hora_anulacion IS NOT NULL)
      ) NOT VALID;
  END IF;
END
$do$;

WITH permiso_nuevo AS (
  INSERT INTO seguridad.permiso (codigo, nombre, modulo, sensible)
  VALUES ('m4.cobro.anular', 'Anular cobros y restaurar el saldo del folio', 'M4', TRUE)
  ON CONFLICT (codigo) DO UPDATE
    SET nombre = EXCLUDED.nombre, modulo = EXCLUDED.modulo, sensible = EXCLUDED.sensible
  RETURNING id_permiso
)
INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT DISTINCT rp.id_rol, pn.id_permiso
FROM seguridad.rol_permiso rp
JOIN seguridad.permiso p_existente ON p_existente.id_permiso = rp.id_permiso
CROSS JOIN permiso_nuevo pn
WHERE p_existente.codigo = 'm4.caja.administrar'
ON CONFLICT (id_rol, id_permiso) DO NOTHING;

INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT r.id_rol, p.id_permiso
FROM seguridad.rol r
JOIN seguridad.permiso p ON p.codigo = 'm4.cobro.anular'
WHERE r.codigo = 'ADMINISTRADOR'
ON CONFLICT (id_rol, id_permiso) DO NOTHING;

COMMIT;
