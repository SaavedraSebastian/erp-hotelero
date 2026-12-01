-- estado de triggers de usuario, FK y secuencias
SELECT 'triggers_usuario_total|' || count(*) FILTER (WHERE NOT tgisinternal) FROM pg_trigger;
SELECT 'triggers_usuario_deshabilitados|' || count(*) FILTER (WHERE NOT tgisinternal AND tgenabled = 'D') FROM pg_trigger;
SELECT 'fk_total|' || count(*) FROM pg_constraint WHERE contype = 'f';
SELECT 'fk_diferibles|' || count(*) FROM pg_constraint WHERE contype = 'f' AND condeferrable;
SELECT 'fk_no_validadas|' || count(*) FROM pg_constraint WHERE contype = 'f' AND NOT convalidated;
-- huérfanos: FK de reserva -> huesped y de cobro -> cuenta
SELECT 'reservas_sin_huesped|' || count(*) FROM g1_reservas.reserva r LEFT JOIN g1_reservas.huesped h USING (id_huesped) WHERE h.id_huesped IS NULL;
SELECT 'perfiles_sin_huesped|' || count(*) FROM g5_crm.perfil_huesped p LEFT JOIN g1_reservas.huesped h USING (id_huesped) WHERE h.id_huesped IS NULL;
-- secuencias vs máximo real
SELECT 'seq_atrasadas|' || count(*) FROM (
  SELECT s.seqrelid, ps.last_value,
         (xpath('/row/m/text()', query_to_xml(format('SELECT coalesce(max(%I),0) AS m FROM %I.%I', a.attname, n.nspname, c.relname), false, true, '')))[1]::text::bigint AS maximo
  FROM pg_sequence s
  JOIN pg_depend d ON d.objid = s.seqrelid AND d.deptype IN ('a','i')
  JOIN pg_class c ON c.oid = d.refobjid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.refobjsubid
  JOIN pg_sequences ps ON ps.schemaname || '.' || ps.sequencename = (SELECT nn.nspname || '.' || cc.relname FROM pg_class cc JOIN pg_namespace nn ON nn.oid = cc.relnamespace WHERE cc.oid = s.seqrelid)
) x WHERE coalesce(last_value, 0) < maximo;
-- funciones y procedimientos propios
SELECT 'rutinas_total|' || count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema');
