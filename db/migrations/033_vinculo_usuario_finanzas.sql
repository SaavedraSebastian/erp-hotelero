BEGIN;

DO $$
DECLARE
  user_table text;
  constraint_name text;
BEGIN
  FOR user_table IN
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'seguridad'
      AND table_name IN ('usuario_sistema', 'usuario_interno')
      AND table_type = 'BASE TABLE'
  LOOP
    EXECUTE format(
      'ALTER TABLE seguridad.%I ADD COLUMN IF NOT EXISTS id_usuario_g4 integer',
      user_table
    );

    constraint_name := 'fk_' || user_table || '_usuario_g4';
    IF to_regclass('g4_finanzas.usuario') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = constraint_name
          AND conrelid = format('seguridad.%I', user_table)::regclass
      )
    THEN
      EXECUTE format(
        'ALTER TABLE seguridad.%I
         ADD CONSTRAINT %I
         FOREIGN KEY (id_usuario_g4)
         REFERENCES g4_finanzas.usuario (id_usuario)
         ON DELETE SET NULL',
        user_table, constraint_name
      );
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sgh_erp_backend') THEN
      EXECUTE format(
        'GRANT SELECT, UPDATE ON TABLE seguridad.%I TO sgh_erp_backend',
        user_table
      );
    END IF;
  END LOOP;
END $$;

CREATE TABLE IF NOT EXISTS seguridad.historial_vinculo_finanzas (
  id_historial bigserial PRIMARY KEY,
  id_usuario_sistema text NOT NULL,
  id_usuario_g4_anterior integer,
  id_usuario_g4_nuevo integer,
  id_usuario_actor text NOT NULL,
  codigo_usuario_actor text NOT NULL,
  fecha_hora timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS ix_historial_vinculo_finanzas_usuario
  ON seguridad.historial_vinculo_finanzas (id_usuario_sistema, fecha_hora DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sgh_erp_backend') THEN
    GRANT INSERT ON seguridad.historial_vinculo_finanzas TO sgh_erp_backend;
    GRANT USAGE, SELECT ON SEQUENCE seguridad.historial_vinculo_finanzas_id_historial_seq TO sgh_erp_backend;
  END IF;
END $$;

COMMIT;
