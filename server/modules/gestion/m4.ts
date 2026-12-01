import type { Router } from 'express';
import { z } from 'zod';
import { requirePermission } from '../../middleware/authorize.ts';
import { validateBody, validateParams, validateQuery } from '../../middleware/validate.ts';
import { withReadOnlyClient, withTransaction } from '../../shared/database/transaction.ts';
import { DomainRuleError, NotFoundError } from '../../shared/errors/app-error.ts';
import { dateOnlySchema, motivoSchema, positiveMoneyStringSchema, varcharIdSchema } from '../../shared/validation/common.ts';
import { registerPaymentAnomaly } from '../m4/financial-controls.ts';
import { emitirComprobanteService } from '../m4/service.ts';
import { PERMISSIONS } from '../seguridad/permissions.ts';
import { handle } from './helpers.ts';

const idParam = z.object({ id: varcharIdSchema });

export const pagoCxcSchema = z.object({
  monto: positiveMoneyStringSchema,
  id_turno_caja: varcharIdSchema,
  medio_pago: z.enum(['EFECTIVO', 'TARJETA', 'TRANSFERENCIA', 'BILLETERA_DIGITAL']),
  referencia_pago: z.string().trim().max(100).optional().nullable(),
  clave_idempotencia: z.string().trim().min(8).max(80),
  nota: z.string().trim().max(200).optional().nullable(),
}).refine((data) => data.medio_pago === 'EFECTIVO' || Boolean(data.referencia_pago?.trim()), {
  message: 'Los pagos distintos de efectivo requieren una referencia de operación.',
  path: ['referencia_pago'],
});

export const movimientoCajaSchema = z.object({
  tipo: z.enum(['INGRESO', 'EGRESO']),
  importe: positiveMoneyStringSchema,
  motivo: z.string().trim().min(3).max(250),
});

export const anularComprobanteSchema = z.object({ motivo_nota: motivoSchema.max(250) });

function requireG4User(ctx: { idUsuarioG4?: number | null }): number {
  if (!ctx.idUsuarioG4) {
    throw new DomainRuleError(
      'Tu usuario no está vinculado a un operador activo de Finanzas. Solicita a un administrador que lo asigne en Configuración > Usuarios.'
    );
  }
  return ctx.idUsuarioG4;
}


export const reporteQuerySchema = z
  .object({
    desde: dateOnlySchema.optional(),
    hasta: dateOnlySchema.optional(),
  })
  .refine((d) => !d.desde || !d.hasta || d.hasta >= d.desde, { message: 'La fecha final no puede ser anterior a la inicial.', path: ['hasta'] });

const ESTADOS_INGRESO = ['ACEPTADO', 'ENVIADO', 'FIRMADO'];

/** Resumen financiero calculado en la base: totales, series por semana y por mes, y desglose por área. */
export async function resumenFinanciero(client: import('pg').PoolClient, desde?: string, hasta?: string) {
  const range = await client.query<{ d: string; h: string }>(
    `SELECT COALESCE($1::date, CURRENT_DATE - 29)::text AS d, COALESCE($2::date, CURRENT_DATE)::text AS h`,
    [desde ?? null, hasta ?? null]
  );
  const d = range.rows[0].d;
  const h = range.rows[0].h;

  const totales = await client.query(
    `SELECT
       (SELECT COALESCE(SUM(total), 0) FROM g4_finanzas.comprobante
         WHERE tipo <> 'NOTA_CREDITO' AND estado = ANY($3::text[])
           AND fecha_emision::date BETWEEN $1::date AND $2::date)::text AS facturado,
       (SELECT COALESCE(SUM(monto), 0) FROM g4_finanzas.cobro
         WHERE estado = 'REGISTRADO' AND fecha_hora::date BETWEEN $1::date AND $2::date)::text AS cobrado,
       (SELECT COALESCE(SUM(saldo_pendiente), 0) FROM g4_finanzas.cuenta_por_cobrar WHERE estado IN ('VIGENTE', 'VENCIDA'))::text AS por_cobrar,
       (SELECT COALESCE(SUM(monto), 0) FROM g4_finanzas.gasto
         WHERE estado = 'APROBADO' AND fecha BETWEEN $1::date AND $2::date)::text AS gastos,
       (SELECT COALESCE(SUM(monto), 0) FROM g4_finanzas.gasto WHERE estado = 'PENDIENTE')::text AS gastos_pendientes,
       (SELECT COALESCE(SUM(importe), 0) FROM g4_finanzas.consumo
         WHERE area <> 'Recepción' AND fecha BETWEEN $1::date AND $2::date)::text AS ventas_servicios,
       (SELECT COUNT(*) FROM g4_finanzas.consumo
         WHERE area <> 'Recepción' AND fecha BETWEEN $1::date AND $2::date)::text AS cantidad_servicios`,
    [d, h, ESTADOS_INGRESO]
  );

  const semanal = await client.query(
    `WITH w AS (
       SELECT gs AS n, (CURRENT_DATE - (7 * gs + 6))::date AS desde, (CURRENT_DATE - 7 * gs)::date AS hasta
       FROM generate_series(4, 0, -1) gs
     )
     SELECT w.desde::text AS desde, w.hasta::text AS hasta,
            (SELECT COALESCE(SUM(c.total), 0) FROM g4_finanzas.comprobante c
              WHERE c.tipo <> 'NOTA_CREDITO' AND c.estado = ANY($1::text[])
                AND c.fecha_emision::date BETWEEN w.desde AND w.hasta)::float AS ingresos,
            (SELECT COALESCE(SUM(g.monto), 0) FROM g4_finanzas.gasto g
              WHERE g.estado = 'APROBADO' AND g.fecha BETWEEN w.desde AND w.hasta)::float AS egresos
     FROM w ORDER BY w.desde`,
    [ESTADOS_INGRESO]
  );

  const mensual = await client.query(
    `WITH m AS (
       SELECT date_trunc('month', CURRENT_DATE - (gs || ' month')::interval)::date AS inicio
       FROM generate_series(5, 0, -1) gs
     )
     SELECT to_char(m.inicio, 'YYYY-MM') AS mes,
            (SELECT COALESCE(SUM(c.total), 0) FROM g4_finanzas.comprobante c
              WHERE c.tipo <> 'NOTA_CREDITO' AND c.estado = ANY($1::text[])
                AND c.fecha_emision::date >= m.inicio AND c.fecha_emision::date < (m.inicio + interval '1 month'))::float AS ingresos,
            (SELECT COALESCE(SUM(g.monto), 0) FROM g4_finanzas.gasto g
              WHERE g.estado = 'APROBADO' AND g.fecha >= m.inicio AND g.fecha < (m.inicio + interval '1 month'))::float AS egresos
     FROM m ORDER BY m.inicio`,
    [ESTADOS_INGRESO]
  );

  const areas = await client.query(
    `WITH ing AS (
       SELECT area AS nombre, SUM(importe)::float AS ingresos
       FROM g4_finanzas.consumo WHERE fecha BETWEEN $1::date AND $2::date GROUP BY area
     ),
     cos AS (
       SELECT cc.nombre, SUM(g.monto)::float AS costos
       FROM g4_finanzas.gasto g JOIN g4_finanzas.centro_costo cc ON cc.id_centro_costo = g.id_centro_costo
       WHERE g.estado = 'APROBADO' AND g.fecha BETWEEN $1::date AND $2::date GROUP BY cc.nombre
     )
     SELECT COALESCE(ing.nombre, cos.nombre) AS nombre, COALESCE(ing.ingresos, 0) AS ingresos, COALESCE(cos.costos, 0) AS costos
     FROM ing FULL OUTER JOIN cos ON lower(cos.nombre) = lower(ing.nombre)
     ORDER BY COALESCE(ing.ingresos, 0) + COALESCE(cos.costos, 0) DESC`,
    [d, h]
  );

  const t = totales.rows[0];
  return {
    desde: d,
    hasta: h,
    totales: {
      facturado: Number(t.facturado),
      cobrado: Number(t.cobrado),
      por_cobrar: Number(t.por_cobrar),
      gastos: Number(t.gastos),
      gastos_pendientes: Number(t.gastos_pendientes),
      ventas_servicios: Number(t.ventas_servicios),
      cantidad_servicios: Number(t.cantidad_servicios),
    },
    semanal: semanal.rows,
    mensual: mensual.rows,
    areas: areas.rows,
  };
}

export function registerM4Gestion(router: Router): void {
  // ---- Reportes: resumen agregado en la base (no requiere traer los historiales)
  router.get(
    '/reportes/resumen',
    requirePermission(PERMISSIONS.M4_COMPROBANTE_CONSULTAR),
    validateQuery(reporteQuerySchema),
    handle((req) => {
      const q = (req as unknown as { validatedQuery: z.infer<typeof reporteQuerySchema> }).validatedQuery;
      return withReadOnlyClient((client) => resumenFinanciero(client, q.desde, q.hasta), req.authContext!);
    })
  );


  // ---- Cuentas por cobrar: registrar un pago (total o parcial)
  router.post(
    '/cuentas-por-cobrar/:id/pagos',
    requirePermission(PERMISSIONS.M4_CXC_ADMINISTRAR),
    validateParams(idParam),
    validateBody(pagoCxcSchema),
    handle((req) =>
      withTransaction(req.authContext!, async (client) => {
        const b = req.body as z.infer<typeof pagoCxcSchema>;
        const idUsuario = requireG4User(req.authContext!);
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [b.clave_idempotencia]);
        const previo = await client.query(
          `SELECT id_cobro, estado, monto::text AS monto
           FROM g4_finanzas.cobro WHERE clave_idempotencia = $1 LIMIT 1`,
          [b.clave_idempotencia]
        );
        if (previo.rows[0]) return { ...previo.rows[0], idempotente: true };

        const turno = await client.query<{ estado: string }>(
          `SELECT estado FROM g4_finanzas.turno_caja WHERE id_turno_caja = $1 FOR UPDATE`,
          [b.id_turno_caja]
        );
        if (!turno.rows[0] || turno.rows[0].estado !== 'ABIERTA') {
          throw new DomainRuleError('La cobranza requiere un turno de caja abierto.');
        }

        const cur = await client.query<{
          estado: string;
          saldo_pendiente: string;
          id_cuenta: string | null;
          id_comprobante: string | null;
        }>(
          `SELECT estado, saldo_pendiente::text AS saldo_pendiente, id_cuenta, id_comprobante
           FROM g4_finanzas.cuenta_por_cobrar WHERE id_cuenta_por_cobrar = $1 FOR UPDATE`,
          [req.params.id]
        );
        const row = cur.rows[0];
        if (!row) throw new NotFoundError('Cuenta por cobrar no encontrada.');
        if (!['VIGENTE', 'VENCIDA'].includes(row.estado)) {
          throw new DomainRuleError(`No se pueden registrar pagos en una CxC con estado ${row.estado}.`);
        }
        if (Number(b.monto) > Number(row.saldo_pendiente) + 0.001) {
          throw new DomainRuleError(`El pago (S/ ${b.monto}) supera el saldo pendiente (S/ ${row.saldo_pendiente}).`);
        }
        const cobro = await client.query<{ id_cobro: string; estado: string }>(
          `INSERT INTO g4_finanzas.cobro (
             id_cuenta, id_turno_caja, id_usuario, id_comprobante, id_cuenta_por_cobrar,
             monto, medio_pago, referencia_pago, clave_idempotencia
           ) VALUES ($1, $2, $3, $4, $5, $6::numeric(12,2), $7, $8, $9)
           RETURNING id_cobro, estado`,
          [
            row.id_cuenta,
            b.id_turno_caja,
            idUsuario,
            row.id_comprobante,
            req.params.id,
            b.monto,
            b.medio_pago,
            b.referencia_pago?.trim() || null,
            b.clave_idempotencia,
          ]
        );

        // El trigger de la tabla recalcula el estado (VIGENTE / VENCIDA / PAGADA) y el saldo.
        const upd = await client.query(
          `UPDATE g4_finanzas.cuenta_por_cobrar
           SET monto_pagado = monto_pagado + $2::numeric(12,2),
               estado = CASE
                 WHEN monto_pagado + $2::numeric(12,2) >= monto_original THEN 'PAGADA'
                 WHEN fecha_vencimiento < CURRENT_DATE THEN 'VENCIDA'
                 ELSE 'VIGENTE'
               END,
               nota_seguimiento = CASE WHEN $3::text IS NULL THEN nota_seguimiento
                                       ELSE concat_ws(' | ', nota_seguimiento, $3::text) END
           WHERE id_cuenta_por_cobrar = $1
           RETURNING id_cuenta_por_cobrar AS id_cxc, monto_pagado::text AS monto_pagado,
                     saldo_pendiente::text AS saldo_pendiente, estado`,
          [req.params.id, b.monto, b.nota ?? null]
        );
        if (row.id_cuenta) {
          await client.query(
            `INSERT INTO g4_finanzas.historial_cuenta
               (id_cuenta, id_usuario, tipo_movimiento, importe, motivo, detalle)
             VALUES ($1, $2, 'COBRO', $3::numeric(12,2), $4, $5::jsonb)`,
            [
              row.id_cuenta,
              idUsuario,
              b.monto,
              `Cobranza de CxC ${req.params.id}`,
              JSON.stringify({ id_cobro: cobro.rows[0].id_cobro, medio_pago: b.medio_pago, referencia_pago: b.referencia_pago ?? null }),
            ]
          );
        }
        const alerta = await registerPaymentAnomaly(client, {
          idCobro: cobro.rows[0].id_cobro,
          idUsuario,
          idCuenta: row.id_cuenta,
          idTurnoCaja: b.id_turno_caja,
          monto: Number(b.monto),
        });
        return { ...upd.rows[0], ...cobro.rows[0], idempotente: false, alerta_financiera: alerta };
      })
    )
  );

  // ---- Caja: movimientos manuales del turno
  router.get(
    '/turnos-caja/:id/movimientos',
    requirePermission(PERMISSIONS.M4_CUENTA_CONSULTAR),
    validateParams(idParam),
    handle((req) =>
      withReadOnlyClient(async (client) => {
        const res = await client.query(
          `SELECT id_movimiento_caja, id_turno_caja, tipo, importe::text AS importe, motivo, fecha_hora::text AS fecha_hora
           FROM g4_finanzas.movimiento_caja WHERE id_turno_caja = $1 ORDER BY fecha_hora ASC`,
          [req.params.id]
        );
        return res.rows;
      }, req.authContext!)
    )
  );

  router.post(
    '/turnos-caja/:id/movimientos',
    requirePermission(PERMISSIONS.M4_CAJA_OPERAR),
    validateParams(idParam),
    validateBody(movimientoCajaSchema),
    handle(
      (req) =>
        withTransaction(req.authContext!, async (client) => {
          const idUsuario = requireG4User(req.authContext!);
          const b = req.body as z.infer<typeof movimientoCajaSchema>;
          const turno = await client.query<{ estado: string }>(
            `SELECT estado FROM g4_finanzas.turno_caja WHERE id_turno_caja = $1 FOR UPDATE`,
            [req.params.id]
          );
          if (!turno.rows[0]) throw new NotFoundError('Turno de caja no encontrado.');
          if (turno.rows[0].estado !== 'ABIERTA') throw new DomainRuleError('El turno de caja está cerrado.');
          const res = await client.query(
            `INSERT INTO g4_finanzas.movimiento_caja (id_turno_caja, id_usuario, tipo, importe, motivo)
             VALUES ($1, $2, $3, $4::numeric(12,2), $5)
             RETURNING id_movimiento_caja, id_turno_caja, tipo, importe::text AS importe, motivo, fecha_hora::text AS fecha_hora`,
            [req.params.id, idUsuario, b.tipo, b.importe, b.motivo]
          );
          return res.rows[0];
        }),
      201
    )
  );

  // ---- Anular un comprobante emitiendo su nota de crédito (anulación total) en una sola transacción
  router.post(
    '/comprobantes/:id/anular',
    requirePermission(PERMISSIONS.M4_COMPROBANTE_ANULAR),
    validateParams(idParam),
    validateBody(anularComprobanteSchema),
    handle(
      (req) =>
        withTransaction(req.authContext!, async (client) => {
          const b = req.body as z.infer<typeof anularComprobanteSchema>;
          const ref = await client.query(
            `SELECT id_comprobante, id_cuenta, numero_consumo_origen, tipo, serie, estado, cdr_estado,
                    tipo_documento_cliente, numero_documento_cliente,
                    correlativo, razon_social_cliente, direccion_cliente,
                    operacion_gravada::text AS operacion_gravada, total::text AS total
             FROM g4_finanzas.comprobante WHERE id_comprobante = $1 FOR UPDATE`,
            [req.params.id]
          );
          const c = ref.rows[0];
          if (!c) throw new NotFoundError('Comprobante no encontrado.');
          if (c.tipo === 'NOTA_CREDITO') throw new DomainRuleError('Una nota de crédito no se anula.');
          if (c.estado === 'ANULADO') throw new DomainRuleError('El comprobante ya está anulado.');
          if (!['ACEPTADO_SUNAT', 'OBSERVADO'].includes(String(c.cdr_estado))) {
            throw new DomainRuleError('La nota de crédito solo puede emitirse sobre un comprobante aceptado por SUNAT/OSE.');
          }
          const existente = await client.query<{ serie: string; correlativo: number }>(
            `SELECT serie, correlativo
             FROM g4_finanzas.comprobante
             WHERE id_comprobante_ref = $1 AND tipo = 'NOTA_CREDITO'
             LIMIT 1`,
            [c.id_comprobante]
          );
          if (existente.rows[0]) {
            throw new DomainRuleError(
              `El comprobante ya tiene la nota de crédito ${existente.rows[0].serie}-${existente.rows[0].correlativo}.`
            );
          }

          // Serie de la nota: misma letra que el comprobante (F/B) + C01, según la convención SUNAT.
          const nota = await emitirComprobanteService(
            req.authContext!,
            {
              id_cuenta: c.id_cuenta,
              numero_consumo_origen: c.numero_consumo_origen,
              tipo: 'NOTA_CREDITO',
              serie: `${String(c.serie).charAt(0)}C01`,
              tipo_documento_cliente: c.tipo_documento_cliente,
              numero_documento_cliente: c.numero_documento_cliente,
              razon_social_cliente: c.razon_social_cliente,
              direccion_cliente: c.direccion_cliente,
              operacion_gravada: c.operacion_gravada,
              total_operacion: c.total,
              id_comprobante_ref: c.id_comprobante,
              motivo_nota: b.motivo_nota,
            },
            client
          );
          await client.query(
            `UPDATE g4_finanzas.comprobante
             SET anulacion_solicitada = TRUE,
                 fecha_solicitud_anulacion = CURRENT_TIMESTAMP,
                 id_usuario_solicita_anulacion = $2,
                 motivo_solicitud_anulacion = $3
             WHERE id_comprobante = $1`,
            [c.id_comprobante, requireG4User(req.authContext!), b.motivo_nota]
          );
          return {
            comprobante_pendiente_anulacion: c.id_comprobante,
            documento_original: `${c.serie}-${c.correlativo}`,
            nota_credito: nota,
            mensaje: 'La anulación fiscal se completará cuando SUNAT/OSE acepte la nota de crédito.',
          };
        }),
      201
    )
  );
}
