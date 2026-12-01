BEGIN;

DO $do$
DECLARE
  target record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'erp_app_multisede') THEN
    RAISE EXCEPTION 'El rol erp_app_multisede no existe';
  END IF;

  FOR target IN
    SELECT catalogo.schema_name, catalogo.table_name
    FROM (VALUES
      ('g1_reservas', 'tipo_habitacion'),
      ('g1_reservas', 'canal_reserva'),
      ('g1_reservas', 'temporada'),
      ('g2_housekeeping', 'estado_habitacion'),
      ('g2_housekeeping', 'tipo_activo'),
      ('g2_housekeeping', 'area'),
      ('g2_housekeeping', 'turno'),
      ('g2_housekeeping', 'personal_operativo'),
      ('g2_housekeeping', 'personal_limpieza'),
      ('g2_housekeeping', 'supervisor'),
      ('g2_housekeeping', 'transicion_permitida'),
      ('g3_servicios', 'unidad_medida'),
      ('g4_finanzas', 'usuario'),
      ('g4_finanzas', 'centro_costo'),
      ('g5_crm', 'segmento'),
      ('g5_crm', 'beneficio'),
      ('g5_crm', 'transicion_permitida'),
      ('g5_crm', 'area_responsable')
    ) AS catalogo(schema_name, table_name)
    WHERE to_regclass(format('%I.%I', catalogo.schema_name, catalogo.table_name)) IS NOT NULL
  LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO erp_app_multisede', target.schema_name);
    EXECUTE format('GRANT SELECT ON TABLE %I.%I TO erp_app_multisede', target.schema_name, target.table_name);
    EXECUTE format(
      'DROP POLICY IF EXISTS catalogo_compartido_multisede ON %I.%I',
      target.schema_name,
      target.table_name
    );
    EXECUTE format(
      'CREATE POLICY catalogo_compartido_multisede ON %I.%I FOR SELECT TO erp_app_multisede USING (true)',
      target.schema_name,
      target.table_name
    );
  END LOOP;
END
$do$;

COMMIT;
