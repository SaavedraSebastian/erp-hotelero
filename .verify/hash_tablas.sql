-- Huella de contenido por tabla (orden independiente del orden físico de las filas)
SELECT n.nspname || '.' || c.relname AS tabla,
       (xpath('/row/h/text()', query_to_xml(
         format('SELECT md5(coalesce(string_agg(t::text, ''|'' ORDER BY t::text), '''')) AS h FROM %I.%I t', n.nspname, c.relname),
         false, true, '')))[1]::text AS huella
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog','information_schema','auth')
  AND NOT (n.nspname = 'configuracion' AND c.relname = 'control_poblacion_bd')
ORDER BY 1;
