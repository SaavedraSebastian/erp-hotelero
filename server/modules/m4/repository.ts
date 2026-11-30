import type { PoolClient } from 'pg';
import type { PaginationParams } from '../../shared/types/context.ts';
import { pushDateRange, pushSearchFilter, pushStatusFilter } from '../../shared/pagination/index.ts';

export async function listCuentas(client: PoolClient, params: PaginationParams) {
  const values: unknown[] = [];
  const where: string[] = [];
  pushStatusFilter(values, where, 'c.estado', params.status);
  pushSearchFilter(values, where, ['h.nombres', 'h.apellidos', "(h.nombres || ' ' || h.apellidos)", 'hab.numero'], params.search);
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const countRes = await client.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total
     FROM g4_finanzas.cuenta c
     JOIN g1_reservas.huesped h ON h.id_huesped = c.id_huesped
     LEFT JOIN g1_reservas.habitacion hab ON hab.id_habitacion = c.id_habitacion
     ${whereClause}`,
    values
  );

  const offset = (params.page - 1) * params.pageSize;
  values.push(params.pageSize, offset);

  const dataRes = await client.query(
    `SELECT
       c.id_cuenta,
       c.id_huesped::text AS id_huesped,
       (h.nombres || ' ' || h.apellidos) AS huesped_nombre,
       h.correo AS huesped_correo,
       c.id_reserva::text AS id_reserva,
       c.id_habitacion::text AS id_habitacion,
       hab.numero AS numero_habitacion,
       c.saldo_pendiente::text AS saldo_pendiente,
       c.estado,
       c.fecha_apertura::text AS fecha_apertura,
       c.fecha_cierre::text AS fecha_cierre,
       c.cerrada_por_codigo, c.motivo_cierre,
       c.fecha_ultima_reapertura::text AS fecha_ultima_reapertura,
       c.reabierta_por_codigo, c.motivo_reapertura,
       ed.estado AS ultimo_envio_estado, ed.correo_destino AS ultimo_envio_correo,
       ed.fecha_envio::text AS ultimo_envio_fecha, ed.ultimo_error AS ultimo_envio_error
     FROM g4_finanzas.cuenta c
     JOIN g1_reservas.huesped h ON h.id_huesped = c.id_huesped
     LEFT JOIN g1_reservas.habitacion hab ON hab.id_habitacion = c.id_habitacion
     LEFT JOIN LATERAL (
       SELECT estado, correo_destino, fecha_envio, ultimo_error
       FROM g4_finanzas.envio_documento
       WHERE id_cuenta = c.id_cuenta AND tipo = 'ESTADO_CUENTA'
       ORDER BY fecha_hora DESC LIMIT 1
     ) ed ON TRUE
     ${whereClause}
     ORDER BY c.fecha_apertura DESC, c.id_cuenta DESC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );

  return { rows: dataRes.rows, total: Number(countRes.rows[0]?.total ?? 0) };
}

export async function getCuentaDetalle(client: PoolClient, idCuenta: string) {
  const cuentaRes = await client.query(
    `SELECT
       c.id_cuenta,
       c.id_huesped::text AS id_huesped,
       (h.nombres || ' ' || h.apellidos) AS huesped_nombre,
       h.correo AS huesped_correo,
       c.id_reserva::text AS id_reserva,
       c.id_habitacion::text AS id_habitacion,
       hab.numero AS numero_habitacion,
       c.saldo_pendiente::text AS saldo_pendiente,
       c.estado,
       c.fecha_apertura::text AS fecha_apertura,
       c.fecha_cierre::text AS fecha_cierre,
       ed.estado AS ultimo_envio_estado, ed.correo_destino AS ultimo_envio_correo,
       ed.fecha_envio::text AS ultimo_envio_fecha, ed.ultimo_error AS ultimo_envio_error
     FROM g4_finanzas.cuenta c
     JOIN g1_reservas.huesped h ON h.id_huesped = c.id_huesped
     LEFT JOIN g1_reservas.habitacion hab ON hab.id_habitacion = c.id_habitacion
     LEFT JOIN LATERAL (
       SELECT estado, correo_destino, fecha_envio, ultimo_error
       FROM g4_finanzas.envio_documento
       WHERE id_cuenta = c.id_cuenta AND tipo = 'ESTADO_CUENTA'
       ORDER BY fecha_hora DESC LIMIT 1
     ) ed ON TRUE
     WHERE c.id_cuenta = $1`,
    [idCuenta]
  );
  if (!cuentaRes.rows[0]) return null;

  const consumosRes = await client.query(
    `SELECT
       id_consumo, id_cuenta, id_usuario, id_centro_costo,
       numero_consumo_origen, concepto, importe::text AS importe,
       fecha::text AS fecha, area, estado
     FROM g4_finanzas.consumo
     WHERE id_cuenta = $1
     ORDER BY fecha DESC`,
    [idCuenta]
  );

  const cobrosRes = await client.query(
    `SELECT
       id_cobro, id_cuenta, id_turno_caja, id_usuario, id_comprobante,
       monto::text AS monto, medio_pago, fecha_hora::text AS fecha_hora, estado
     FROM g4_finanzas.cobro
     WHERE id_cuenta = $1
     ORDER BY fecha_hora DESC`,
    [idCuenta]
  );

  return {
    ...cuentaRes.rows[0],
    consumos: consumosRes.rows,
    cobros: cobrosRes.rows,
  };
}

export async function listCobros(client: PoolClient, params: PaginationParams) {
  const values: unknown[] = [];
  const where: string[] = [];
  pushStatusFilter(values, where, 'c.estado', params.status);
  pushDateRange(values, where, 'c.fecha_hora', params.fromDate, params.toDate);
  pushSearchFilter(values, where, [
    'c.id_cobro',
    'c.numero_consumo_origen',
    'c.referencia_pago',
    'c.medio_pago',
    'h.nombres',
    'h.apellidos',
    "(h.nombres || ' ' || h.apellidos)",
    'hab.numero',
    'con.concepto',
    'con.area',
    'cxc.razon_social_cliente',
  ], params.search);
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const joins = `
    LEFT JOIN g4_finanzas.cuenta cu ON cu.id_cuenta = c.id_cuenta
    LEFT JOIN g1_reservas.huesped h ON h.id_huesped = cu.id_huesped
    LEFT JOIN g1_reservas.habitacion hab ON hab.id_habitacion = cu.id_habitacion
    LEFT JOIN g4_finanzas.consumo con
      ON con.numero_consumo_origen = c.numero_consumo_origen
     AND con.id_sede = c.id_sede
    LEFT JOIN g4_finanzas.comprobante comp ON comp.id_comprobante = c.id_comprobante
    LEFT JOIN g4_finanzas.cuenta_por_cobrar cxc ON cxc.id_cuenta_por_cobrar = c.id_cuenta_por_cobrar`;
  const countRes = await client.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total
     FROM g4_finanzas.cobro c
     ${joins}
     ${whereClause}`,
    values
  );

  const offset = (params.page - 1) * params.pageSize;
  values.push(params.pageSize, offset);
  const dataRes = await client.query(
    `SELECT
       c.id_cobro, c.id_cuenta, c.id_turno_caja, c.id_comprobante,
       c.numero_consumo_origen, c.referencia_pago, c.monto::text AS monto, c.medio_pago,
       c.fecha_hora::text AS fecha_hora, c.estado, c.motivo_anulacion,
       c.id_usuario_anula, c.fecha_hora_anulacion::text AS fecha_hora_anulacion,
       comp.estado AS comprobante_estado,
       c.id_cuenta_por_cobrar, cxc.razon_social_cliente AS cxc_cliente,
       (h.nombres || ' ' || h.apellidos) AS huesped_nombre,
       hab.numero AS numero_habitacion,
       con.concepto, con.area
     FROM g4_finanzas.cobro c
     ${joins}
     ${whereClause}
     ORDER BY c.fecha_hora DESC, c.id_cobro DESC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return { rows: dataRes.rows, total: Number(countRes.rows[0]?.total ?? 0) };
}

export async function listComprobantes(client: PoolClient, params: PaginationParams) {
  const values: unknown[] = [];
  const where: string[] = [];
  pushStatusFilter(values, where, 'c.estado', params.status);
  pushDateRange(values, where, 'c.fecha_emision', params.fromDate, params.toDate);
  pushSearchFilter(values, where, ["(c.serie || '-' || c.correlativo::text)", 'c.razon_social_cliente', 'c.numero_documento_cliente', 'c.tipo'], params.search);
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const countRes = await client.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total FROM g4_finanzas.comprobante c ${whereClause}`,
    values
  );
  const offset = (params.page - 1) * params.pageSize;
  values.push(params.pageSize, offset);

  const res = await client.query(
    `SELECT
       c.id_comprobante, c.id_cuenta, c.numero_consumo_origen, c.id_usuario, c.id_comprobante_ref,
       c.tipo, c.serie, c.correlativo, c.tipo_documento_cliente, c.numero_documento_cliente,
       c.razon_social_cliente, c.direccion_cliente,
       c.operacion_gravada::text AS operacion_gravada,
       c.igv::text AS igv,
       c.total::text AS total,
       c.estado, c.mensaje_rechazo, c.motivo_nota,
       c.fecha_emision::text AS fecha_emision,
       c.xml_ubl, c.hash_cpe, c.cdr_estado, c.cdr_codigo, c.cdr_descripcion,
       c.numero_intento_sunat,
       c.fecha_envio_sunat::text AS fecha_envio_sunat,
       c.fecha_ultimo_intento_sunat::text AS fecha_ultimo_intento_sunat,
       c.proximo_intento_sunat::text AS proximo_intento_sunat,
       c.ultimo_error_sunat, c.motivo_correccion_sunat,
       c.fecha_correccion_sunat::text AS fecha_correccion_sunat,
       c.anulacion_solicitada,
       h.correo AS correo_cliente,
       em.estado AS ultimo_envio_estado, em.correo_destino AS ultimo_envio_correo,
       em.fecha_envio::text AS ultimo_envio_fecha, em.ultimo_error AS ultimo_envio_error,
       COALESCE((
         SELECT jsonb_agg(to_jsonb(h) ORDER BY h.fecha_hora DESC)
         FROM (
           SELECT hs.numero_intento, hs.evento, hs.cdr_estado, hs.cdr_codigo,
                  hs.descripcion, hs.hash_cpe, hs.fecha_hora::text AS fecha_hora
           FROM g4_finanzas.historial_envio_sunat hs
           WHERE hs.id_comprobante = c.id_comprobante
           ORDER BY hs.fecha_hora DESC
           LIMIT 20
         ) h
       ), '[]'::jsonb) AS historial_sunat,
       CASE WHEN ref.id_comprobante IS NOT NULL THEN ref.serie || '-' || ref.correlativo::text END AS documento_referencia,
       CASE WHEN nc.id_comprobante IS NOT NULL THEN nc.serie || '-' || nc.correlativo::text END AS nota_credito_documento,
       nc.motivo_nota AS motivo_anulacion
     FROM g4_finanzas.comprobante c
     LEFT JOIN g4_finanzas.cuenta cu ON cu.id_cuenta = c.id_cuenta
     LEFT JOIN g1_reservas.huesped h ON h.id_huesped = cu.id_huesped
     LEFT JOIN g4_finanzas.comprobante ref ON ref.id_comprobante = c.id_comprobante_ref
     LEFT JOIN g4_finanzas.comprobante nc
       ON nc.id_comprobante_ref = c.id_comprobante AND nc.tipo = 'NOTA_CREDITO'
     LEFT JOIN LATERAL (
       SELECT estado, correo_destino, fecha_envio, ultimo_error
       FROM g4_finanzas.envio_documento
       WHERE id_comprobante = c.id_comprobante AND tipo = 'COMPROBANTE'
       ORDER BY fecha_hora DESC LIMIT 1
     ) em ON TRUE
     ${whereClause}
     ORDER BY c.fecha_emision DESC, c.id_comprobante DESC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );

  return { rows: res.rows, total: Number(countRes.rows[0]?.total ?? 0) };
}

export async function listTurnosCaja(client: PoolClient, params: PaginationParams) {
  const values: unknown[] = [];
  const where: string[] = [];
  pushStatusFilter(values, where, 't.estado', params.status);
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const countRes = await client.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total FROM g4_finanzas.turno_caja t ${whereClause}`,
    values
  );
  const offset = (params.page - 1) * params.pageSize;
  values.push(params.pageSize, offset);

  // saldo_calculado = saldo vigente del turno con el mismo criterio del cierre:
  // saldo inicial + cobros en efectivo + movimientos manuales (ingresos - egresos).
  const res = await client.query(
    `SELECT
       t.id_turno_caja, t.id_usuario, t.id_usuario_cierre, t.id_usuario_autoriza, t.turno,
       t.saldo_inicial::text AS saldo_inicial,
       t.saldo_esperado::text AS saldo_esperado,
       t.saldo_final::text AS saldo_final,
       t.diferencia::text AS diferencia,
       t.justificacion_diferencia, t.motivo_excepcion,
       t.fecha_apertura::text AS fecha_apertura,
       t.fecha_cierre::text AS fecha_cierre,
       t.estado,
       cf.cobros_efectivo::text AS cobros_efectivo,
       mv.ingresos::text AS ingresos_manuales,
       mv.egresos::text AS egresos_manuales,
       (t.saldo_inicial + cf.cobros_efectivo + mv.ingresos - mv.egresos)::text AS saldo_calculado
     FROM g4_finanzas.turno_caja t
     CROSS JOIN LATERAL (
       SELECT COALESCE(SUM(c.monto), 0) AS cobros_efectivo
       FROM g4_finanzas.cobro c
       WHERE c.id_turno_caja = t.id_turno_caja AND c.estado = 'REGISTRADO' AND c.medio_pago = 'EFECTIVO'
     ) cf
     CROSS JOIN LATERAL (
       SELECT COALESCE(SUM(m.importe) FILTER (WHERE m.tipo = 'INGRESO'), 0) AS ingresos,
              COALESCE(SUM(m.importe) FILTER (WHERE m.tipo = 'EGRESO'), 0) AS egresos
       FROM g4_finanzas.movimiento_caja m WHERE m.id_turno_caja = t.id_turno_caja
     ) mv
     ${whereClause}
     ORDER BY t.fecha_apertura DESC, t.id_turno_caja DESC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );

  return { rows: res.rows, total: Number(countRes.rows[0]?.total ?? 0) };
}

export async function listGastos(client: PoolClient, params: PaginationParams) {
  const values: unknown[] = [];
  const where: string[] = [];
  pushStatusFilter(values, where, 'g.estado', params.status);
  pushDateRange(values, where, 'g.fecha', params.fromDate, params.toDate);
  pushSearchFilter(values, where, ['g.concepto', 'g.proveedor', 'g.categoria', 'cc.nombre'], params.search);
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const countRes = await client.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total
     FROM g4_finanzas.gasto g
     JOIN g4_finanzas.centro_costo cc ON cc.id_centro_costo = g.id_centro_costo
     ${whereClause}`,
    values
  );
  const offset = (params.page - 1) * params.pageSize;
  values.push(params.pageSize, offset);

  const res = await client.query(
    `SELECT
       g.id_gasto, g.id_usuario, g.id_usuario_aprobador, g.id_centro_costo,
       cc.nombre AS centro_costo,
       g.categoria, g.proveedor, g.concepto, g.monto::text AS monto,
       g.fecha::text AS fecha, g.comprobante_sustento, g.estado,
       g.fecha_aprobacion::text AS fecha_aprobacion,
       g.fecha_decision::text AS fecha_decision, g.motivo_decision,
       g.modulo_origen, g.id_referencia_origen
     FROM g4_finanzas.gasto g
     JOIN g4_finanzas.centro_costo cc ON cc.id_centro_costo = g.id_centro_costo
     ${whereClause}
     ORDER BY g.fecha DESC, g.id_gasto DESC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );

  return { rows: res.rows, total: Number(countRes.rows[0]?.total ?? 0) };
}

export async function listCuentasPorCobrar(client: PoolClient, params: PaginationParams) {
  const values: unknown[] = [];
  const where: string[] = [];
  pushStatusFilter(values, where, 'cxc.estado', params.status);
  pushSearchFilter(values, where, ['cxc.razon_social_cliente', "(cb.serie || '-' || cb.correlativo::text)", 'cb.numero_documento_cliente'], params.search);
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const countRes = await client.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total
     FROM g4_finanzas.cuenta_por_cobrar cxc
     LEFT JOIN g4_finanzas.comprobante cb ON cb.id_comprobante = cxc.id_comprobante
     ${whereClause}`,
    values
  );
  const offset = (params.page - 1) * params.pageSize;
  values.push(params.pageSize, offset);

  // El comprobante aporta la referencia y el documento del cliente; la cuenta, el huésped.
  const res = await client.query(
    `SELECT
       cxc.id_cuenta_por_cobrar AS id_cxc, cxc.id_cuenta, cxc.id_comprobante,
       cu.id_huesped::text AS id_huesped,
       CASE WHEN cb.id_comprobante IS NOT NULL THEN cb.serie || '-' || cb.correlativo::text END AS referencia_documento,
       cxc.razon_social_cliente, cb.numero_documento_cliente,
       cxc.fecha_emision::text AS fecha_emision, cxc.fecha_vencimiento::text AS fecha_vencimiento,
       cxc.monto_original::text AS monto_original, cxc.monto_pagado::text AS monto_pagado,
       cxc.saldo_pendiente::text AS saldo_pendiente,
       CASE WHEN cxc.estado = 'VIGENTE' AND cxc.fecha_vencimiento < CURRENT_DATE
            THEN 'VENCIDA' ELSE cxc.estado END AS estado,
       cxc.nota_seguimiento,
       COALESCE((
         SELECT jsonb_agg(s.* ORDER BY s.fecha_hora DESC)
         FROM (
           SELECT sc.id_seguimiento, sc.id_usuario, sc.canal, sc.resultado,
                  sc.compromiso_pago::text AS compromiso_pago,
                  sc.proxima_gestion::text AS proxima_gestion,
                  sc.fecha_hora::text AS fecha_hora
           FROM g4_finanzas.seguimiento_cxc sc
           WHERE sc.id_cuenta_por_cobrar = cxc.id_cuenta_por_cobrar
           ORDER BY sc.fecha_hora DESC
           LIMIT 10
         ) s
       ), '[]'::jsonb) AS seguimientos
     FROM g4_finanzas.cuenta_por_cobrar cxc
     LEFT JOIN g4_finanzas.comprobante cb ON cb.id_comprobante = cxc.id_comprobante
     LEFT JOIN g4_finanzas.cuenta cu ON cu.id_cuenta = cxc.id_cuenta
     ${whereClause}
     ORDER BY cxc.fecha_vencimiento ASC, cxc.id_cuenta_por_cobrar ASC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );

  return { rows: res.rows, total: Number(countRes.rows[0]?.total ?? 0) };
}

export async function listAlertasFinancieras(client: PoolClient, params: PaginationParams) {
  const values: unknown[] = [];
  const where: string[] = [];
  if (params.status) {
    values.push(params.status);
    where.push(`clasificacion = $${values.length}`);
  }
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const countRes = await client.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total FROM g4_finanzas.alerta_financiera ${whereClause}`,
    values
  );
  const offset = (params.page - 1) * params.pageSize;
  values.push(params.pageSize, offset);

  const res = await client.query(
    `SELECT
       id_alerta, id_usuario, id_usuario_revisor, id_cuenta, id_cobro, id_turno_caja,
       tipo_operacion, monto::text AS monto, puntaje_anomalia::text AS puntaje_anomalia,
       severidad, clasificacion, justificacion,
       COALESCE((
         SELECT string_agg(DISTINCT e.estado, ', ' ORDER BY e.estado)
         FROM g4_finanzas.envio_alerta_financiera e
         WHERE e.id_alerta = alerta_financiera.id_alerta
       ), 'SIN_ENVIO') AS estado_correo,
       fecha_hora::text AS fecha_hora, fecha_revision::text AS fecha_revision
     FROM g4_finanzas.alerta_financiera
     ${whereClause}
     ORDER BY fecha_hora DESC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );

  return { rows: res.rows, total: Number(countRes.rows[0]?.total ?? 0) };
}

export async function listProyeccionesFinancieras(client: PoolClient, params: PaginationParams) {
  const values: unknown[] = [];
  const where: string[] = [];
  pushStatusFilter(values, where, 'p.tipo', params.status);
  pushDateRange(values, where, 'p.fecha_creacion', params.fromDate, params.toDate);
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const countRes = await client.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total FROM g4_finanzas.proyeccion_financiera p ${whereClause}`,
    values
  );
  const offset = (params.page - 1) * params.pageSize;
  values.push(params.pageSize, offset);
  const result = await client.query(
    `SELECT p.id_proyeccion, p.id_proyeccion_base, p.periodo, p.tipo,
            p.monto_estimado::text, p.flujo_caja_estimado::text,
            p.limite_inferior::text, p.limite_superior::text,
            p.version, p.supuestos, p.fecha_creacion::text
     FROM g4_finanzas.proyeccion_financiera p
     ${whereClause}
     ORDER BY p.fecha_creacion DESC, p.periodo ASC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return { rows: result.rows, total: Number(countRes.rows[0]?.total ?? 0) };
}
