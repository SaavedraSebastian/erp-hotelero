-- Motivo: `POST /api/v1/configuracion/sedes` (y el resto de operaciones sobre
-- `configuracion.sede` / `configuracion.usuario_sede`) respondían 42501 y el
-- backend lo traducia como "La base de datos rechazó la operación por
-- privilegios insuficientes", que en la interfaz se veía como "no tengo permisos".
--
-- Causa: el rol `erp_app_multisede`, que la aplicación activa con
-- `SET LOCAL ROLE` en cada transacción (`server/shared/database/transaction.ts`),
-- no tenía USAGE sobre el esquema `configuracion`; y en los esquemas instalados
-- desde el dump de entrega esas dos tablas tienen RLS habilitado sin ninguna
-- política, por lo que todo INSERT quedaba denegado.
--
-- Ambas tablas son catálogos globales (no datos de una sede concreta), así que
-- la política RLS es permisiva: el control real sigue siendo el GRANT sobre la
-- tabla y `ensureSiteAdmin()` en el backend.

BEGIN;

DO $$
DECLARE
  target record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'erp_app_multisede') THEN
    CREATE ROLE erp_app_multisede
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;

  IF NOT pg_has_role(current_user, 'erp_app_multisede', 'MEMBER') THEN
    EXECUTE format('GRANT erp_app_multisede TO %I', current_user);
  END IF;

  FOR target IN
    SELECT * FROM (VALUES
      ('configuracion', 'sede'),
      ('configuracion', 'usuario_sede')
    ) AS catalogo(schema_name, table_name)
    WHERE to_regclass(format('%I.%I', catalogo.schema_name, catalogo.table_name)) IS NOT NULL
  LOOP
    EXECUTE format(
      'GRANT USAGE ON SCHEMA %I TO erp_app_multisede',
      target.schema_name
    );
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.%I TO erp_app_multisede',
      target.schema_name, target.table_name
    );
    EXECUTE format(
      'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO erp_app_multisede',
      target.schema_name
    );

    EXECUTE format(
      'DROP POLICY IF EXISTS catalogo_configuracion_multisede ON %I.%I',
      target.schema_name, target.table_name
    );
    EXECUTE format(
      'CREATE POLICY catalogo_configuracion_multisede ON %I.%I USING (true) WITH CHECK (true)',
      target.schema_name, target.table_name
    );
  END LOOP;
END $$;

COMMIT;
