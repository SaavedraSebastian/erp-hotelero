import crypto from 'crypto';
import { setMotivoCambioPrecio, withReadOnlyClient, withTransaction } from '../../shared/database/transaction.ts';
import { ConflictError, DomainRuleError, ForbiddenError, NotFoundError } from '../../shared/errors/app-error.ts';
import { buildPaginatedResponse } from '../../shared/pagination/index.ts';
import type { AuthContext, PaginationParams } from '../../shared/types/context.ts';
import { aplicarMovimientoStock } from '../gestion/stock.ts';
import { registerPaymentAnomaly } from '../m4/financial-controls.ts';
import { createTextPdf } from '../m4/document-delivery.ts';
import { deliverPurchaseOrderService } from './purchase-delivery.ts';
import * as repo from './repository.ts';

function genCode(prefix: string): string {
  // 104 bits de entropía dentro del límite VARCHAR(30); evita colisiones entre
  // instancias del servidor y solicitudes creadas en el mismo milisegundo.
  const entropy = crypto.randomUUID().replaceAll('-', '').toUpperCase();
  return `${prefix}-${entropy}`.slice(0, 30);
}

type DirectPaymentData = {
  medio_pago_directo?: 'EFECTIVO' | 'TARJETA' | 'TRANSFERENCIA' | 'BILLETERA_DIGITAL' | null;
  id_turno_caja_externo?: string | null;
  referencia_pago?: string | null;
  monto_recibido?: string | null;
};

async function resolveDirectPayment(
  client: import('pg').PoolClient,
  ctx: AuthContext,
  input: DirectPaymentData,
  total: string
) {
  if (!ctx.idUsuarioG4) {
    throw new DomainRuleError(
      'Tu usuario no está vinculado a un operador activo de Finanzas. Solicita a un administrador que lo asigne en Configuración > Usuarios antes de registrar pagos directos.'
    );
  }
  if (!input.medio_pago_directo || !input.id_turno_caja_externo || !input.monto_recibido) {
    throw new DomainRuleError('El pago directo requiere medio de pago, turno de caja e importe recibido.');
  }
  const turno = await client.query<{ estado: string }>(
    `SELECT estado
     FROM g4_finanzas.turno_caja
     WHERE id_turno_caja = $1
       AND id_sede = NULLIF(current_setting('app.sede_id', true), '')
     FOR UPDATE`,
    [input.id_turno_caja_externo]
  );
  if (!turno.rows[0] || turno.rows[0].estado !== 'ABIERTA') {
    throw new DomainRuleError('El pago directo requiere un turno de caja abierto en la sede actual.');
  }
  const recibido = Number(input.monto_recibido);
  const importe = Number(total);
  if (!Number.isFinite(recibido) || recibido + 0.001 < importe) {
    throw new DomainRuleError(`El importe recibido no puede ser menor que el total (S/ ${importe.toFixed(2)}).`);
  }
  if (input.medio_pago_directo !== 'EFECTIVO' && Math.abs(recibido - importe) > 0.001) {
    throw new DomainRuleError('Los pagos distintos de efectivo deben registrarse por el importe exacto.');
  }
  if (input.medio_pago_directo !== 'EFECTIVO' && !input.referencia_pago?.trim()) {
    throw new DomainRuleError('El medio de pago seleccionado requiere una referencia de operación.');
  }
  return {
    medio: input.medio_pago_directo,
    turno: input.id_turno_caja_externo,
    referencia: input.referencia_pago?.trim() || null,
    recibido: recibido.toFixed(2),
    vuelto: input.medio_pago_directo === 'EFECTIVO' ? (recibido - importe).toFixed(2) : '0.00',
  };
}

async function registrarEnvioPendiente(
  client: import('pg').PoolClient,
  destino: string,
  tipoEnvio: string,
  idReferencia: string
) {
  const result = await client.query(
    `INSERT INTO g3_servicios.envio_externo (
       id_envio, destino, tipo_envio, id_referencia, estado, numero_intento, fecha_hora_intento
     ) VALUES ($1, $2, $3, $4, 'pendiente', 0, CURRENT_TIMESTAMP)
     ON CONFLICT (destino, tipo_envio, id_referencia) DO UPDATE
       SET id_referencia = EXCLUDED.id_referencia
     RETURNING id_envio, estado`,
    [crypto.randomUUID(), destino, tipoEnvio, idReferencia]
  );
  return result.rows[0];
}

/**
 * M3 conserva una referencia desacoplada de las estadías de Reservas. La crea
 * bajo demanda para que una estadía real de M1 pueda utilizarse en POS, Room
 * Service y Minibar sin depender de filas puente sembradas manualmente.
 */
async function ensureExternalStay(client: import('pg').PoolClient, idEstadia: string): Promise<string> {
  if (!/^\d+$/.test(idEstadia)) {
    const external = await client.query<{ estado_estadia: string }>(
      `SELECT estado_estadia
       FROM g3_servicios.estadia_externa
       WHERE id_estadia_externa = $1`,
      [idEstadia]
    );
    if (!external.rows[0] || !['EN_CURSO', 'ACTIVA'].includes(String(external.rows[0].estado_estadia).toUpperCase())) {
      throw new DomainRuleError('La estadía indicada no existe o ya no se encuentra activa en la sede actual.');
    }
    return idEstadia;
  }

  const source = await client.query<{
    id_estadia: string;
    id_habitacion: string;
    id_huesped: string;
    estado_estadia: string;
  }>(
    `SELECT
       e.id_estadia::text AS id_estadia,
       e.id_habitacion::text AS id_habitacion,
       r.id_huesped::text AS id_huesped,
       e.estado AS estado_estadia
     FROM g1_reservas.estadia e
     JOIN g1_reservas.reserva r ON r.id_reserva = e.id_reserva
     WHERE e.id_estadia = $1::bigint
       AND e.estado = 'EN_CURSO'`,
    [idEstadia]
  );
  const stay = source.rows[0];
  if (!stay) {
    throw new DomainRuleError('La estadía indicada no existe o ya no se encuentra activa.');
  }

  await client.query(
    `INSERT INTO g3_servicios.estadia_externa (
       id_estadia_externa, id_habitacion_externa, id_huesped_externo,
       estado_estadia, fecha_hora_consulta
     ) VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
     ON CONFLICT (id_estadia_externa) DO UPDATE SET
       id_habitacion_externa = EXCLUDED.id_habitacion_externa,
       id_huesped_externo = EXCLUDED.id_huesped_externo,
       estado_estadia = EXCLUDED.estado_estadia,
       fecha_hora_consulta = CURRENT_TIMESTAMP`,
    [stay.id_estadia, stay.id_habitacion, stay.id_huesped, stay.estado_estadia]
  );
  return stay.id_estadia;
}

/**
 * Comprueba en el servidor que el folio seleccionado sea el folio abierto de
 * la misma reserva y habitación de la estadía. La validación se repite al
 * confirmar el consumo para cubrir cierres de cuenta ocurridos mientras el
 * ticket permanecía como borrador.
 */
async function ensureRoomChargeAccount(
  client: import('pg').PoolClient,
  idEstadia: string | null | undefined,
  idCuenta: string | null | undefined
): Promise<void> {
  if (!idEstadia || !idCuenta) {
    throw new DomainRuleError('El cargo a la habitación exige una estadía activa y su folio abierto.');
  }
  const stayId = await ensureExternalStay(client, idEstadia);
  let accountState: string;
  if (!/^\d+$/.test(stayId)) {
    const account = await client.query<{ estado: string }>(
      `SELECT estado FROM g4_finanzas.cuenta
       WHERE id_cuenta = $1 AND estado IN ('ACTIVA', 'REABIERTA')`,
      [idCuenta]
    );
    if (!account.rows[0]) throw new DomainRuleError('El folio indicado no existe o ya está cerrado.');
    accountState = account.rows[0].estado;
  } else {
    const account = await client.query<{ estado: string }>(
      `SELECT c.estado
       FROM g1_reservas.estadia e
       JOIN g4_finanzas.cuenta c
         ON c.id_reserva = e.id_reserva
        AND c.id_habitacion = e.id_habitacion
       WHERE e.id_estadia = $1::bigint
         AND e.estado = 'EN_CURSO'
         AND c.id_cuenta = $2
         AND c.estado IN ('ACTIVA', 'REABIERTA')
       FOR UPDATE OF c`,
      [stayId, idCuenta]
    );
    if (!account.rows[0]) {
      throw new DomainRuleError('El folio no corresponde a la estadía activa o ya se encuentra cerrado.');
    }
    accountState = account.rows[0].estado;
  }

  // El modelo original de M3 conserva una tabla puente para las cuentas
  // externas y consumo.id_cuenta_cobro_externa mantiene una FK hacia ella.
  // Los folios creados por G4 deben reflejarse aquí antes de insertar el
  // consumo; de lo contrario la entrega de una comanda válida falla con 23503.
  await client.query(
    `INSERT INTO g3_servicios.cuenta_cobro (
       id_cuenta_cobro_externa, estado_cuenta, credito_disponible_consultado
     ) VALUES ($1, $2, 0)
     ON CONFLICT (id_cuenta_cobro_externa) DO UPDATE SET
       estado_cuenta = EXCLUDED.estado_cuenta,
       fecha_modificacion = CURRENT_TIMESTAMP,
       usuario_modificacion = CURRENT_USER`,
    [idCuenta, accountState.toLowerCase()]
  );
}

export async function getCatalogoService(ctx: AuthContext) {
  return { data: await withReadOnlyClient((client) => repo.listCatalogo(client), ctx) };
}

export async function getHistorialPreciosService(ctx: AuthContext, idItem: string, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listHistorialPrecios(client, idItem, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function actualizarPrecioItemService(
  ctx: AuthContext,
  idItemCatalogo: string,
  precioNuevo: string,
  motivo: string
) {
  return withTransaction(ctx, async (client) => {
    await setMotivoCambioPrecio(client, motivo);
    const current = await client.query<{ precio_vigente: string }>(
      `SELECT precio_vigente::text AS precio_vigente
       FROM g3_servicios.item_catalogo WHERE id_item_catalogo = $1 FOR UPDATE`,
      [idItemCatalogo]
    );
    if (!current.rows[0]) throw new NotFoundError('Ítem de catálogo no encontrado.');
    if (Number(current.rows[0].precio_vigente).toFixed(2) === Number(precioNuevo).toFixed(2)) {
      return { id_item_catalogo: idItemCatalogo, precio_vigente: current.rows[0].precio_vigente };
    }
    const res = await client.query<{ id_item_catalogo: string; precio_vigente: string }>(
      `UPDATE g3_servicios.item_catalogo
       SET precio_vigente = $2::numeric(12,2)
       WHERE id_item_catalogo = $1
       RETURNING id_item_catalogo, precio_vigente::text AS precio_vigente`,
      [idItemCatalogo, precioNuevo]
    );
    return res.rows[0];
  });
}

export async function getComandasService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listComandas(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function createComandaService(
  ctx: AuthContext,
  input: {
    id_punto_venta: string;
    modalidad: 'mesa' | 'habitación';
    id_mesa?: string | null;
    id_estadia_externa?: string | null;
    forma_cobro_programada: 'pago directo' | 'cargo a la habitación' | 'incluido en paquete';
    items: Array<{ id_item_catalogo: string; cantidad: number; observacion_preparacion?: string | null }>;
  }
) {
  return withTransaction(ctx, async (client) => {
    const point = await client.query<{ estado: string }>(
      `SELECT estado FROM g3_servicios.punto_venta WHERE id_punto_venta = $1`,
      [input.id_punto_venta]
    );
    if (!point.rows[0] || point.rows[0].estado !== 'activo') {
      throw new DomainRuleError('El punto de venta seleccionado no existe o está inactivo.');
    }
    const externalStayId = input.id_estadia_externa
      ? await ensureExternalStay(client, input.id_estadia_externa)
      : null;
    let mesaNombre: string | null = null;
    if (input.modalidad === 'mesa') {
      // Bloquear la mesa serializa dos clics/solicitudes concurrentes y garantiza
      // que nunca se creen dos comandas abiertas para la misma mesa.
      const mesaRes = await client.query<{ nombre: string; estado: string; id_punto_venta: string }>(
        `SELECT nombre, estado, id_punto_venta
         FROM g3_servicios.mesa
         WHERE id_mesa = $1
         FOR UPDATE`,
        [input.id_mesa]
      );
      if (!mesaRes.rows[0] || mesaRes.rows[0].estado !== 'activa') {
        throw new DomainRuleError('La mesa seleccionada no existe o está inactiva.');
      }
      if (mesaRes.rows[0].id_punto_venta !== input.id_punto_venta) {
        throw new DomainRuleError('La mesa no pertenece al punto de venta seleccionado.');
      }
      const abierta = await client.query(
        `SELECT 1
         FROM g3_servicios.comanda
         WHERE id_mesa = $1
           AND estado NOT IN ('entregada', 'cancelada')
         LIMIT 1`,
        [input.id_mesa]
      );
      if (abierta.rows[0]) {
        throw new DomainRuleError('La mesa ya tiene una comanda abierta. Ciérrala o cancélala antes de registrar otra.');
      }
      mesaNombre = mesaRes.rows[0].nombre;
    }

    const numeroComanda = genCode('CMD');
    await client.query(
      `INSERT INTO g3_servicios.comanda (
         numero_comanda, id_punto_venta, id_mesa, nombre_mesa_capturado,
         modalidad, estado, fecha_hora_apertura, id_estadia_externa, forma_cobro_programada
       ) VALUES ($1, $2, $3, $4, $5, 'pendiente', CURRENT_TIMESTAMP, $6, $7)`,
      [
        numeroComanda,
        input.id_punto_venta,
        input.id_mesa ?? null,
        mesaNombre,
        input.modalidad,
        externalStayId,
        input.forma_cobro_programada,
      ]
    );

    for (const item of input.items) {
      const itemRes = await client.query<{ precio_vigente: string; estado: string; id_punto_venta: string }>(
        `SELECT precio_vigente::text AS precio_vigente, estado, id_punto_venta
         FROM g3_servicios.item_catalogo
         WHERE id_item_catalogo = $1`,
        [item.id_item_catalogo]
      );
      const cat = itemRes.rows[0];
      if (!cat || cat.estado !== 'activo') {
        throw new DomainRuleError('Uno de los ítems seleccionados no existe o está inactivo.');
      }
      if (cat.id_punto_venta !== input.id_punto_venta) {
        throw new DomainRuleError('El ítem no pertenece al punto de venta seleccionado.');
      }

      await client.query(
        `INSERT INTO g3_servicios.detalle_comanda (
           id_detalle_comanda, numero_comanda, id_item_catalogo,
           cantidad, observacion_preparacion, precio_capturado, fecha_hora_agregado
         ) VALUES ($1, $2, $3, $4, $5, $6::numeric(12,2), CURRENT_TIMESTAMP)`,
        [
          crypto.randomUUID(),
          numeroComanda,
          item.id_item_catalogo,
          item.cantidad,
          item.observacion_preparacion ?? null,
          cat.precio_vigente,
        ]
      );
    }

    return { numero_comanda: numeroComanda, estado: 'pendiente' };
  });
}

async function requireEditableComanda(
  client: import('pg').PoolClient,
  ctx: AuthContext,
  numeroComanda: string
) {
  const result = await client.query<{
    estado: string;
    usuario_responsable: string | null;
    usuario_creacion: string | null;
  }>(
    `SELECT estado, usuario_responsable, usuario_creacion
     FROM g3_servicios.comanda
     WHERE numero_comanda = $1
     FOR UPDATE`,
    [numeroComanda]
  );
  const comanda = result.rows[0];
  if (!comanda) throw new NotFoundError('Comanda no encontrada.');
  if (comanda.estado !== 'pendiente') {
    throw new ConflictError(
      `La comanda está "${comanda.estado}". Los ítems solo pueden modificarse antes de iniciar la preparación.`,
      'M3_COMANDA_ITEMS_LOCKED'
    );
  }
  const autor = comanda.usuario_responsable ?? comanda.usuario_creacion;
  if (autor && autor !== ctx.authUserId && autor !== ctx.codigoUsuario) {
    throw new ForbiddenError('Solo quien abrió la comanda puede modificar sus ítems.', 'M3_COMANDA_OWNER_REQUIRED');
  }
  return comanda;
}

export async function agregarItemComandaService(
  ctx: AuthContext,
  numeroComanda: string,
  input: { id_item_catalogo: string; cantidad: number; observacion_preparacion?: string | null }
) {
  return withTransaction(ctx, async (client) => {
    await requireEditableComanda(client, ctx, numeroComanda);
    const itemRes = await client.query<{ precio_vigente: string; estado: string }>(
      `SELECT precio_vigente::text AS precio_vigente, estado
       FROM g3_servicios.item_catalogo WHERE id_item_catalogo = $1`,
      [input.id_item_catalogo]
    );
    const item = itemRes.rows[0];
    if (!item || item.estado !== 'activo') throw new DomainRuleError('Ítem de catálogo inexistente o inactivo.');
    const idDetalle = crypto.randomUUID();
    const result = await client.query(
      `INSERT INTO g3_servicios.detalle_comanda (
         id_detalle_comanda, numero_comanda, id_item_catalogo,
         cantidad, observacion_preparacion, precio_capturado, fecha_hora_agregado
       ) VALUES ($1, $2, $3, $4::numeric(14,3), $5, $6::numeric(12,2), CURRENT_TIMESTAMP)
       RETURNING id_detalle_comanda, numero_comanda, id_item_catalogo,
                 cantidad::text AS cantidad, observacion_preparacion,
                 precio_capturado::text AS precio_capturado`,
      [idDetalle, numeroComanda, input.id_item_catalogo, input.cantidad, input.observacion_preparacion ?? null, item.precio_vigente]
    );
    return result.rows[0];
  });
}

export async function actualizarItemComandaService(
  ctx: AuthContext,
  numeroComanda: string,
  idDetalle: string,
  input: { cantidad: number; observacion_preparacion?: string | null }
) {
  return withTransaction(ctx, async (client) => {
    await requireEditableComanda(client, ctx, numeroComanda);
    const result = await client.query(
      `UPDATE g3_servicios.detalle_comanda
       SET cantidad = $3::numeric(14,3), observacion_preparacion = $4
       WHERE numero_comanda = $1 AND id_detalle_comanda = $2
       RETURNING id_detalle_comanda, numero_comanda, id_item_catalogo,
                 cantidad::text AS cantidad, observacion_preparacion,
                 precio_capturado::text AS precio_capturado`,
      [numeroComanda, idDetalle, input.cantidad, input.observacion_preparacion ?? null]
    );
    if (!result.rows[0]) throw new NotFoundError('Línea de comanda no encontrada.');
    return result.rows[0];
  });
}

export async function cambiarEstadoComandaService(
  ctx: AuthContext,
  numeroComanda: string,
  nuevoEstado: 'en preparación' | 'lista' | 'cancelada',
  motivoCancelacion?: string
) {
  return withTransaction(ctx, async (client) => {
    const actualRes = await client.query<{
      numero_comanda: string;
      estado: string;
      usuario_responsable: string | null;
      usuario_creacion: string | null;
    }>(
      `SELECT numero_comanda, estado, usuario_responsable, usuario_creacion
       FROM g3_servicios.comanda
       WHERE numero_comanda = $1
       FOR UPDATE`,
      [numeroComanda]
    );
    const actual = actualRes.rows[0];
    if (!actual) throw new NotFoundError('Comanda no encontrada.');

    const transiciones: Record<string, string[]> = {
      'en preparación': ['pendiente'],
      lista: ['en preparación'],
      cancelada: ['pendiente', 'en preparación', 'lista'],
    };
    if (!transiciones[nuevoEstado].includes(actual.estado)) {
      throw new ConflictError(
        `La comanda está "${actual.estado}" y no puede cambiar a "${nuevoEstado}".`,
        'M3_INVALID_COMANDA_STATE'
      );
    }
    if (nuevoEstado === 'cancelada') {
      const autor = actual.usuario_responsable ?? actual.usuario_creacion;
      if (autor && autor !== ctx.authUserId && autor !== ctx.codigoUsuario) {
        throw new ForbiddenError('Solo quien abrió la comanda puede cancelarla.', 'M3_COMANDA_OWNER_REQUIRED');
      }
    }

    const res = await client.query<{ numero_comanda: string; estado: string }>(
      `UPDATE g3_servicios.comanda
       SET
         estado = $2::varchar,
         motivo_cancelacion = CASE WHEN $2::varchar = 'cancelada' THEN $3 ELSE motivo_cancelacion END
       WHERE numero_comanda = $1
       RETURNING numero_comanda, estado`,
      [numeroComanda, nuevoEstado, motivoCancelacion ?? null]
    );
    return res.rows[0];
  });
}

export async function entregarComandaYCrearConsumoService(
  ctx: AuthContext,
  numeroComanda: string,
  input: {
    forma_cobro: 'pago directo' | 'cargo a la habitación' | 'incluido en paquete';
    id_cuenta_cobro_externa?: string | null;
    id_paquete_externo?: string | null;
  } & DirectPaymentData
) {
  return withTransaction(ctx, async (client) => {
    // Los triggers heredados de M3 contienen referencias no calificadas (p. ej. "consumo").
    // Mantener el esquema de negocio en el search_path evita que PostgreSQL las resuelva
    // contra public o contra el usuario de conexión.
    await client.query('SET LOCAL search_path TO pg_catalog, g3_servicios, seguridad, public, pg_temp');

    const cmdRes = await client.query<{
      numero_comanda: string;
      id_punto_venta: string;
      id_estadia_externa: string | null;
      estado: string;
      forma_cobro_programada: string | null;
    }>(
      `SELECT numero_comanda, id_punto_venta, id_estadia_externa, estado, forma_cobro_programada
       FROM g3_servicios.comanda
       WHERE numero_comanda = $1 FOR UPDATE`,
      [numeroComanda]
    );
    const comanda = cmdRes.rows[0];
    if (!comanda) throw new NotFoundError('Comanda no encontrada.');
    if (comanda.estado === 'entregada') {
      throw new ConflictError('La comanda ya fue entregada.', 'M3_COMANDA_ALREADY_DELIVERED');
    }
    if (comanda.estado !== 'lista') {
      throw new ConflictError(
        `La comanda debe estar "lista" para entregarse; actualmente está "${comanda.estado}".`,
        'M3_INVALID_COMANDA_STATE'
      );
    }
    if (comanda.forma_cobro_programada && comanda.forma_cobro_programada !== input.forma_cobro) {
      throw new DomainRuleError(
        `La comanda fue registrada como "${comanda.forma_cobro_programada}" y no puede entregarse como "${input.forma_cobro}".`
      );
    }
    if (input.forma_cobro === 'cargo a la habitación') {
      await ensureRoomChargeAccount(client, comanda.id_estadia_externa, input.id_cuenta_cobro_externa);
    }

    const detRes = await client.query<{
      id_item_catalogo: string;
      cantidad_total: string;
      precio_capturado: string;
    }>(
      `SELECT
         id_item_catalogo,
         SUM(cantidad)::text AS cantidad_total,
         MAX(precio_capturado)::text AS precio_capturado
       FROM g3_servicios.detalle_comanda
       WHERE numero_comanda = $1
       GROUP BY id_item_catalogo`,
      [numeroComanda]
    );
    if (detRes.rows.length === 0) {
      throw new DomainRuleError('La comanda no tiene líneas de detalle.');
    }

    await client.query(
      `UPDATE g3_servicios.comanda
       SET estado = 'entregada', fecha_hora_entrega = CURRENT_TIMESTAMP
       WHERE numero_comanda = $1`,
      [numeroComanda]
    );

    const lineas = detRes.rows.map((d) => {
      const cant = Number(d.cantidad_total);
      const precio = Number(d.precio_capturado);
      const importe = Number((cant * precio).toFixed(2));
      return { ...d, importe };
    });
    const importeTotal = lineas.reduce((acc, l) => acc + l.importe, 0).toFixed(2);
    const payment = input.forma_cobro === 'pago directo'
      ? await resolveDirectPayment(client, ctx, input, importeTotal)
      : null;
    const numeroConsumo = genCode('CON');

    await client.query(
      `INSERT INTO g3_servicios.consumo (
         numero_consumo, id_punto_venta, id_paquete_externo, id_cuenta_cobro_externa,
         importe_total, forma_cobro, estado, fecha_hora_registro, id_estadia_externa,
         medio_pago_directo, id_turno_caja_externo, referencia_pago, monto_recibido, vuelto
       ) VALUES (
         $1, $2, $3, $4, $5::numeric(12,2), $6, 'por confirmar', CURRENT_TIMESTAMP, $7,
         $8, $9, $10, $11::numeric(12,2), $12::numeric(12,2)
       )`,
      [
        numeroConsumo,
        comanda.id_punto_venta,
        input.id_paquete_externo ?? null,
        input.id_cuenta_cobro_externa ?? null,
        importeTotal,
        input.forma_cobro,
        comanda.id_estadia_externa,
        payment?.medio ?? null,
        payment?.turno ?? null,
        payment?.referencia ?? null,
        payment?.recibido ?? null,
        payment?.vuelto ?? null,
      ]
    );

    for (const l of lineas) {
      await client.query(
        `INSERT INTO g3_servicios.detalle_consumo (
           id_detalle_consumo, numero_consumo, id_item_catalogo,
           cantidad, precio_capturado, importe_lista, importe
         ) VALUES ($1, $2, $3, $4::numeric(14,3), $5::numeric(12,2), $6::numeric(12,2), $6::numeric(12,2))`,
        [
          crypto.randomUUID(),
          numeroConsumo,
          l.id_item_catalogo,
          l.cantidad_total,
          l.precio_capturado,
          l.importe.toFixed(2),
        ]
      );
    }

    return {
      numero_comanda: numeroComanda,
      estado_comanda: 'entregada',
      numero_consumo: numeroConsumo,
      estado_consumo: 'por confirmar',
      importe_total: importeTotal,
    };
  });
}

export async function getConsumosService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listConsumos(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function getSolicitudesServicioService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listSolicitudesServicio(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function createSolicitudServicioService(
  ctx: AuthContext,
  input: {
    id_estadia_externa: string;
    id_item_catalogo: string;
    cantidad_solicitada: number;
    fecha_hora_prevista?: string | null;
  }
) {
  return withTransaction(ctx, async (client) => {
    const stayId = await ensureExternalStay(client, input.id_estadia_externa);
    const itemRes = await client.query<{ precio_vigente: string; estado: string; tipo_item: string; cupo_por_atencion: number | null }>(
      `SELECT precio_vigente::text AS precio_vigente, estado, tipo_item, cupo_por_atencion
       FROM g3_servicios.item_catalogo WHERE id_item_catalogo = $1`, [input.id_item_catalogo]
    );
    const item = itemRes.rows[0];
    if (!item || item.estado !== 'activo' || item.tipo_item !== 'servicio') {
      throw new DomainRuleError('El servicio indicado no existe o está inactivo.');
    }
    let cupoDisponible: number | null = null;
    if (item.cupo_por_atencion !== null) {
      const used = await client.query<{ total: string }>(
        `SELECT COALESCE(SUM(cantidad_solicitada), 0)::text AS total
         FROM g3_servicios.solicitud_servicio
         WHERE id_item_catalogo = $1
           AND estado IN ('solicitada', 'en atención')
           AND fecha_hora_prevista::date = COALESCE($2::timestamptz, CURRENT_TIMESTAMP)::date`,
        [input.id_item_catalogo, input.fecha_hora_prevista ?? null]
      );
      cupoDisponible = Math.max(0, Number(item.cupo_por_atencion) - Number(used.rows[0]?.total ?? 0));
    }
    const numero = genCode('SOL');
    const result = await client.query(
      `INSERT INTO g3_servicios.solicitud_servicio (
         numero_solicitud, id_estadia_externa, id_item_catalogo,
         cantidad_solicitada, precio_capturado, fecha_hora_prevista, estado
       ) VALUES ($1, $2, $3, $4::numeric(14,3), $5::numeric(12,2), $6::timestamptz, 'solicitada')
       RETURNING numero_solicitud, estado, cantidad_solicitada::text AS cantidad_solicitada,
                 precio_capturado::text AS precio_capturado, fecha_hora_prevista::text AS fecha_hora_prevista`,
      [numero, stayId, input.id_item_catalogo, input.cantidad_solicitada, item.precio_vigente, input.fecha_hora_prevista ?? null]
    );
    return { ...result.rows[0], cupo_disponible: cupoDisponible };
  });
}

export async function actualizarSolicitudServicioService(
  ctx: AuthContext,
  numero: string,
  input: { cantidad_solicitada?: number; fecha_hora_prevista?: string | null }
) {
  return withTransaction(ctx, async (client) => {
    const hasFecha = Object.prototype.hasOwnProperty.call(input, 'fecha_hora_prevista');
    const result = await client.query(
      `UPDATE g3_servicios.solicitud_servicio
       SET cantidad_solicitada = COALESCE($2::numeric, cantidad_solicitada),
           fecha_hora_prevista = CASE WHEN $3::boolean THEN $4::timestamptz ELSE fecha_hora_prevista END
       WHERE numero_solicitud = $1 AND estado = 'solicitada'
       RETURNING numero_solicitud, estado, cantidad_solicitada::text AS cantidad_solicitada,
                 precio_capturado::text AS precio_capturado, fecha_hora_prevista::text AS fecha_hora_prevista`,
      [numero, input.cantidad_solicitada ?? null, hasFecha, input.fecha_hora_prevista ?? null]
    );
    if (result.rows[0]) return result.rows[0];
    const exists = await client.query<{ estado: string }>(
      `SELECT estado FROM g3_servicios.solicitud_servicio WHERE numero_solicitud = $1`, [numero]
    );
    if (!exists.rows[0]) throw new NotFoundError('Solicitud de servicio no encontrada.');
    throw new ConflictError('Solo puede modificarse una solicitud todavía no atendida.', 'M3_SERVICE_REQUEST_NOT_EDITABLE');
  });
}

export async function iniciarSolicitudServicioService(ctx: AuthContext, numero: string) {
  return withTransaction(ctx, async (client) => {
    const result = await client.query(
      `UPDATE g3_servicios.solicitud_servicio SET estado = 'en atención'
       WHERE numero_solicitud = $1 AND estado = 'solicitada'
       RETURNING numero_solicitud, estado`, [numero]
    );
    if (result.rows[0]) return result.rows[0];
    const exists = await client.query<{ estado: string }>(
      `SELECT estado FROM g3_servicios.solicitud_servicio WHERE numero_solicitud = $1`, [numero]
    );
    if (!exists.rows[0]) throw new NotFoundError('Solicitud de servicio no encontrada.');
    throw new ConflictError(`La solicitud está "${exists.rows[0].estado}" y no puede iniciarse.`, 'M3_INVALID_SERVICE_REQUEST_STATE');
  });
}

export async function completarSolicitudServicioService(
  ctx: AuthContext,
  numero: string,
  input: {
    cantidad_prestada: number;
    forma_cobro: 'pago directo' | 'cargo a la habitación' | 'incluido en paquete';
    id_cuenta_cobro_externa?: string | null;
    id_paquete_externo?: string | null;
  } & DirectPaymentData
) {
  return withTransaction(ctx, async (client) => {
    const requestRes = await client.query<{
      estado: string;
      id_estadia_externa: string;
      id_item_catalogo: string;
      cantidad_solicitada: string;
      precio_capturado: string;
    }>(
      `SELECT estado, id_estadia_externa, id_item_catalogo,
              cantidad_solicitada::text AS cantidad_solicitada,
              precio_capturado::text AS precio_capturado
       FROM g3_servicios.solicitud_servicio WHERE numero_solicitud = $1 FOR UPDATE`, [numero]
    );
    const request = requestRes.rows[0];
    if (!request) throw new NotFoundError('Solicitud de servicio no encontrada.');
    if (request.estado !== 'en atención') {
      throw new ConflictError('Solo puede completarse una solicitud en atención.', 'M3_INVALID_SERVICE_REQUEST_STATE');
    }
    if (input.cantidad_prestada > Number(request.cantidad_solicitada)) {
      throw new DomainRuleError('La cantidad prestada no puede superar la cantidad solicitada.');
    }
    if (input.forma_cobro === 'cargo a la habitación' && !input.id_cuenta_cobro_externa) {
      throw new DomainRuleError('El cargo a la habitación exige una cuenta de cobro.');
    }
    if (input.forma_cobro === 'cargo a la habitación') {
      await ensureRoomChargeAccount(client, request.id_estadia_externa, input.id_cuenta_cobro_externa);
    }
    if (input.forma_cobro === 'incluido en paquete' && !input.id_paquete_externo) {
      throw new DomainRuleError('El servicio incluido exige un paquete vigente.');
    }
    const importe = (input.cantidad_prestada * Number(request.precio_capturado)).toFixed(2);
    const payment = input.forma_cobro === 'pago directo'
      ? await resolveDirectPayment(client, ctx, input, importe)
      : null;
    const numeroConsumo = genCode('CON');
    await client.query(
      `INSERT INTO g3_servicios.consumo (
         numero_consumo, id_punto_venta, id_paquete_externo, id_cuenta_cobro_externa,
         importe_total, forma_cobro, estado, fecha_hora_registro, id_estadia_externa,
         medio_pago_directo, id_turno_caja_externo, referencia_pago, monto_recibido, vuelto
       ) SELECT $1, ic.id_punto_venta, $2, $3, $4::numeric(12,2), $5, 'por confirmar', CURRENT_TIMESTAMP, $6,
                $8, $9, $10, $11::numeric(12,2), $12::numeric(12,2)
         FROM g3_servicios.item_catalogo ic WHERE ic.id_item_catalogo = $7`,
      [numeroConsumo, input.id_paquete_externo ?? null, input.id_cuenta_cobro_externa ?? null,
       importe, input.forma_cobro, request.id_estadia_externa, request.id_item_catalogo,
       payment?.medio ?? null, payment?.turno ?? null, payment?.referencia ?? null,
       payment?.recibido ?? null, payment?.vuelto ?? null]
    );
    await client.query(
      `INSERT INTO g3_servicios.detalle_consumo (
         id_detalle_consumo, numero_consumo, id_item_catalogo, cantidad,
         precio_capturado, importe_lista, importe
       ) VALUES ($1, $2, $3, $4::numeric(14,3), $5::numeric(12,2), $6::numeric(12,2), $6::numeric(12,2))`,
      [crypto.randomUUID(), numeroConsumo, request.id_item_catalogo, input.cantidad_prestada, request.precio_capturado, importe]
    );
    await client.query(
      `UPDATE g3_servicios.solicitud_servicio
       SET estado = 'completada', cantidad_prestada = $2::numeric(14,3)
       WHERE numero_solicitud = $1`, [numero, input.cantidad_prestada]
    );
    return { numero_solicitud: numero, estado: 'completada', numero_consumo: numeroConsumo, estado_consumo: 'por confirmar' };
  });
}

export async function cancelarSolicitudServicioService(ctx: AuthContext, numero: string, motivo: string) {
  return withTransaction(ctx, async (client) => {
    const result = await client.query(
      `UPDATE g3_servicios.solicitud_servicio
       SET estado = 'cancelada', motivo_cancelacion = $2
       WHERE numero_solicitud = $1 AND estado IN ('solicitada', 'en atención')
       RETURNING numero_solicitud, estado, motivo_cancelacion`, [numero, motivo]
    );
    if (result.rows[0]) return result.rows[0];
    const exists = await client.query<{ estado: string }>(
      `SELECT estado FROM g3_servicios.solicitud_servicio WHERE numero_solicitud = $1`, [numero]
    );
    if (!exists.rows[0]) throw new NotFoundError('Solicitud de servicio no encontrada.');
    throw new ConflictError(`La solicitud está "${exists.rows[0].estado}" y no puede cancelarse.`, 'M3_INVALID_SERVICE_REQUEST_STATE');
  });
}

export async function createConsumoService(
  ctx: AuthContext,
  input: {
    id_punto_venta: string;
    forma_cobro: 'pago directo' | 'cargo a la habitación' | 'incluido en paquete';
    id_estadia_externa?: string | null;
    id_cuenta_cobro_externa?: string | null;
    id_paquete_externo?: string | null;
    items: Array<{ id_item_catalogo: string; cantidad: number; importe_cobrado?: string }>;
  } & DirectPaymentData
) {
  return withTransaction(ctx, async (client) => {
    const point = await client.query<{ estado: string }>(
      `SELECT estado FROM g3_servicios.punto_venta WHERE id_punto_venta = $1`,
      [input.id_punto_venta]
    );
    if (!point.rows[0] || point.rows[0].estado !== 'activo') {
      throw new DomainRuleError('El punto de venta seleccionado no existe o está inactivo.');
    }
    const numeroConsumo = genCode('CON');
    const externalStayId = input.id_estadia_externa
      ? await ensureExternalStay(client, input.id_estadia_externa)
      : null;
    if (input.forma_cobro === 'cargo a la habitación') {
      await ensureRoomChargeAccount(client, externalStayId, input.id_cuenta_cobro_externa);
    }
    const resolvedLines: Array<{
      id_item_catalogo: string;
      cantidad: number;
      precio_capturado: string;
      importe_lista: string;
      importe: string;
    }> = [];

    for (const item of input.items) {
      const catRes = await client.query<{ precio_vigente: string; estado: string; id_punto_venta: string }>(
        `SELECT precio_vigente::text AS precio_vigente, estado, id_punto_venta
         FROM g3_servicios.item_catalogo WHERE id_item_catalogo = $1`,
        [item.id_item_catalogo]
      );
      const cat = catRes.rows[0];
      if (!cat || cat.estado !== 'activo') {
        throw new DomainRuleError('Ítem de catálogo inexistente o inactivo.');
      }
      if (cat.id_punto_venta !== input.id_punto_venta) {
        throw new DomainRuleError('El ítem no pertenece al punto de venta seleccionado.');
      }
      const lista = Number((item.cantidad * Number(cat.precio_vigente)).toFixed(2));
      const cobrado = item.importe_cobrado !== undefined ? Number(item.importe_cobrado) : lista;
      if (cobrado > lista) {
        throw new DomainRuleError('El importe cobrado no puede superar el importe de lista.');
      }
      resolvedLines.push({
        id_item_catalogo: item.id_item_catalogo,
        cantidad: item.cantidad,
        precio_capturado: cat.precio_vigente,
        importe_lista: lista.toFixed(2),
        importe: cobrado.toFixed(2),
      });
    }

    const total = resolvedLines.reduce((acc, l) => acc + Number(l.importe), 0).toFixed(2);
    const payment = input.forma_cobro === 'pago directo'
      ? await resolveDirectPayment(client, ctx, input, total)
      : null;
    await client.query(
      `INSERT INTO g3_servicios.consumo (
         numero_consumo, id_punto_venta, id_paquete_externo, id_cuenta_cobro_externa,
         importe_total, forma_cobro, estado, fecha_hora_registro, id_estadia_externa,
         medio_pago_directo, id_turno_caja_externo, referencia_pago, monto_recibido, vuelto
       ) VALUES (
         $1, $2, $3, $4, $5::numeric(12,2), $6, 'por confirmar', CURRENT_TIMESTAMP, $7,
         $8, $9, $10, $11::numeric(12,2), $12::numeric(12,2)
       )`,
      [
        numeroConsumo,
        input.id_punto_venta,
        input.id_paquete_externo ?? null,
        input.id_cuenta_cobro_externa ?? null,
        total,
        input.forma_cobro,
        externalStayId,
        payment?.medio ?? null,
        payment?.turno ?? null,
        payment?.referencia ?? null,
        payment?.recibido ?? null,
        payment?.vuelto ?? null,
      ]
    );

    for (const l of resolvedLines) {
      await client.query(
        `INSERT INTO g3_servicios.detalle_consumo (
           id_detalle_consumo, numero_consumo, id_item_catalogo,
           cantidad, precio_capturado, importe_lista, importe
         ) VALUES ($1, $2, $3, $4, $5::numeric(12,2), $6::numeric(12,2), $7::numeric(12,2))`,
        [
          crypto.randomUUID(),
          numeroConsumo,
          l.id_item_catalogo,
          l.cantidad,
          l.precio_capturado,
          l.importe_lista,
          l.importe,
        ]
      );
    }

    return { numero_consumo: numeroConsumo, estado: 'por confirmar', importe_total: total };
  });
}

export async function actualizarConsumoService(
  ctx: AuthContext,
  numeroConsumo: string,
  input: {
    forma_cobro: 'pago directo' | 'cargo a la habitación' | 'incluido en paquete';
    id_cuenta_cobro_externa?: string | null;
    id_paquete_externo?: string | null;
    items: Array<{ id_item_catalogo: string; cantidad: number; importe_cobrado?: string }>;
  } & DirectPaymentData
) {
  return withTransaction(ctx, async (client) => {
    const consumoRes = await client.query<{ estado: string; id_estadia_externa: string | null }>(
      `SELECT estado, id_estadia_externa
       FROM g3_servicios.consumo
       WHERE numero_consumo = $1
       FOR UPDATE`,
      [numeroConsumo]
    );
    const consumo = consumoRes.rows[0];
    if (!consumo) throw new NotFoundError('Consumo no encontrado.');
    if (consumo.estado !== 'por confirmar') {
      throw new ConflictError('Solo puede actualizarse un consumo por confirmar.', 'M3_CONSUMO_NOT_EDITABLE');
    }
    if (input.forma_cobro === 'cargo a la habitación' && (!consumo.id_estadia_externa || !input.id_cuenta_cobro_externa)) {
      throw new DomainRuleError('El cargo a la habitación exige estadía y cuenta de cobro.');
    }
    if (input.forma_cobro === 'cargo a la habitación') {
      await ensureRoomChargeAccount(client, consumo.id_estadia_externa, input.id_cuenta_cobro_externa);
    }
    if (input.forma_cobro === 'incluido en paquete' && (!consumo.id_estadia_externa || !input.id_paquete_externo)) {
      throw new DomainRuleError('El consumo incluido exige estadía y paquete.');
    }

    const lineas: Array<{
      id_item_catalogo: string;
      cantidad: number;
      precio: string;
      lista: string;
      importe: string;
    }> = [];
    for (const requested of input.items) {
      const itemRes = await client.query<{ precio_vigente: string; estado: string }>(
        `SELECT precio_vigente::text AS precio_vigente, estado
         FROM g3_servicios.item_catalogo WHERE id_item_catalogo = $1`,
        [requested.id_item_catalogo]
      );
      const item = itemRes.rows[0];
      if (!item || item.estado !== 'activo') throw new DomainRuleError('Ítem de catálogo inexistente o inactivo.');
      const lista = Number((requested.cantidad * Number(item.precio_vigente)).toFixed(2));
      const importe = requested.importe_cobrado === undefined ? lista : Number(requested.importe_cobrado);
      if (importe > lista) throw new DomainRuleError('El importe cobrado no puede superar el importe de lista.');
      lineas.push({
        id_item_catalogo: requested.id_item_catalogo,
        cantidad: requested.cantidad,
        precio: item.precio_vigente,
        lista: lista.toFixed(2),
        importe: importe.toFixed(2),
      });
    }
    const total = lineas.reduce((sum, line) => sum + Number(line.importe), 0).toFixed(2);
    const payment = input.forma_cobro === 'pago directo'
      ? await resolveDirectPayment(client, ctx, input, total)
      : null;
    await client.query(`DELETE FROM g3_servicios.detalle_consumo WHERE numero_consumo = $1`, [numeroConsumo]);
    for (const line of lineas) {
      await client.query(
        `INSERT INTO g3_servicios.detalle_consumo (
           id_detalle_consumo, numero_consumo, id_item_catalogo,
           cantidad, precio_capturado, importe_lista, importe
         ) VALUES ($1, $2, $3, $4::numeric(14,3), $5::numeric(12,2), $6::numeric(12,2), $7::numeric(12,2))`,
        [crypto.randomUUID(), numeroConsumo, line.id_item_catalogo, line.cantidad, line.precio, line.lista, line.importe]
      );
    }
    const updated = await client.query(
      `UPDATE g3_servicios.consumo
       SET forma_cobro = $2, id_cuenta_cobro_externa = $3,
           id_paquete_externo = $4, importe_total = $5::numeric(12,2),
           medio_pago_directo = $6, id_turno_caja_externo = $7,
           referencia_pago = $8, monto_recibido = $9::numeric(12,2), vuelto = $10::numeric(12,2)
       WHERE numero_consumo = $1
       RETURNING numero_consumo, estado, forma_cobro, importe_total::text AS importe_total`,
      [
        numeroConsumo, input.forma_cobro, input.id_cuenta_cobro_externa ?? null,
        input.id_paquete_externo ?? null, total, payment?.medio ?? null, payment?.turno ?? null,
        payment?.referencia ?? null, payment?.recibido ?? null, payment?.vuelto ?? null,
      ]
    );
    return updated.rows[0];
  });
}

export async function confirmarConsumoService(ctx: AuthContext, numeroConsumo: string) {
  const confirmed = await withTransaction(ctx, async (client) => {
    const conRes = await client.query<{
      numero_consumo: string;
      estado: string;
      forma_cobro: string;
      id_estadia_externa: string | null;
      id_cuenta_cobro_externa: string | null;
    }>(
      `SELECT numero_consumo, estado, forma_cobro, id_estadia_externa, id_cuenta_cobro_externa
       FROM g3_servicios.consumo WHERE numero_consumo = $1 FOR UPDATE`,
      [numeroConsumo]
    );
    const consumo = conRes.rows[0];
    if (!consumo) throw new NotFoundError('Consumo no encontrado.');
    if (consumo.estado === 'confirmado') return consumo;
    if (consumo.estado !== 'por confirmar') {
      throw new ConflictError(
        `El consumo está "${consumo.estado}" y no puede confirmarse.`,
        'M3_INVALID_CONSUMO_STATE'
      );
    }
    if (consumo.forma_cobro === 'cargo a la habitación') {
      await ensureRoomChargeAccount(client, consumo.id_estadia_externa, consumo.id_cuenta_cobro_externa);
    }

    const detRes = await client.query<{
      id_item_catalogo: string;
      id_articulo_descuento: string | null;
      cantidad: string;
    }>(
      `SELECT dc.id_item_catalogo, ic.id_articulo_descuento, dc.cantidad::text AS cantidad
       FROM g3_servicios.detalle_consumo dc
       JOIN g3_servicios.item_catalogo ic ON ic.id_item_catalogo = dc.id_item_catalogo
       WHERE dc.numero_consumo = $1`,
      [numeroConsumo]
    );

    for (const d of detRes.rows) {
      const componentes: Array<{ id_articulo: string; cantidad: number }> = [];
      if (d.id_articulo_descuento) {
        componentes.push({ id_articulo: d.id_articulo_descuento, cantidad: Number(d.cantidad) });
      } else {
        const receta = await client.query<{ id_articulo: string; cantidad_por_porcion: string }>(
          `WITH receta_vigente AS (
             SELECT id_receta
             FROM g3_servicios.receta
             WHERE id_item_catalogo = $1 AND estado = 'vigente'
             ORDER BY numero_version DESC
             LIMIT 1
           )
           SELECT dr.id_articulo, dr.cantidad_por_porcion::text AS cantidad_por_porcion
           FROM receta_vigente rv
           JOIN g3_servicios.detalle_receta dr ON dr.id_receta = rv.id_receta
           ORDER BY dr.id_detalle_receta`,
          [d.id_item_catalogo]
        );
        for (const ingrediente of receta.rows) {
          componentes.push({
            id_articulo: ingrediente.id_articulo,
            cantidad: Number(ingrediente.cantidad_por_porcion) * Number(d.cantidad),
          });
        }
      }
      // La confirmación es el límite transaccional de la venta: no se confirma un
      // consumo que no pueda descontarse íntegramente. Así evitamos cobrar una
      // operación que dejaría un kardex parcial o inconsistente.
      for (const componente of componentes) {
        await aplicarMovimientoStock(client, {
          id_articulo: componente.id_articulo,
          tipo_movimiento: 'Consumo POS',
          signo: 'salida',
          cantidad: componente.cantidad,
          motivo: `Confirmación consumo ${numeroConsumo}`,
          id_origen: numeroConsumo,
          modulo_origen: 'Almacén',
        });
      }
    }

    const upd = await client.query<{ numero_consumo: string; estado: string }>(
      `UPDATE g3_servicios.consumo
       SET estado = 'confirmado', fecha_hora_confirmacion = CURRENT_TIMESTAMP
       WHERE numero_consumo = $1
       RETURNING numero_consumo, estado`,
      [numeroConsumo]
    );

    await registrarEnvioPendiente(
      client,
      'Facturación y Finanzas',
      'consumo',
      numeroConsumo
    );

    return upd.rows[0];
  });
  try {
    const integration = await procesarEnviosExternosService(ctx, numeroConsumo);
    return { ...confirmed, integracion: integration };
  } catch (error) {
    // El consumo y el stock ya quedaron confirmados. La integración permanece
    // pendiente y puede reintentarse sin duplicar el cobro.
    return {
      ...confirmed,
      integracion: {
        estado: 'pendiente',
        mensaje: error instanceof Error ? error.message : 'La integración financiera quedó pendiente.',
      },
    };
  }
}

export async function descartarOAnularConsumoService(
  ctx: AuthContext,
  numeroConsumo: string,
  accion: 'descartar' | 'anular',
  motivo: string
) {
  const result = await withTransaction(ctx, async (client) => {
    const actualRes = await client.query<{
      estado: string;
      usuario_responsable: string | null;
      usuario_creacion: string | null;
    }>(
      `SELECT estado, usuario_responsable, usuario_creacion
       FROM g3_servicios.consumo
       WHERE numero_consumo = $1
       FOR UPDATE`,
      [numeroConsumo]
    );
    const actual = actualRes.rows[0];
    if (!actual) throw new NotFoundError('Consumo no encontrado.');
    const esperado = accion === 'descartar' ? 'por confirmar' : 'confirmado';
    if (actual.estado !== esperado) {
      throw new ConflictError(
        `Solo puede ${accion === 'descartar' ? 'descartarse un consumo por confirmar' : 'anularse un consumo confirmado'}; el estado actual es "${actual.estado}".`,
        'M3_INVALID_CONSUMO_STATE'
      );
    }
    if (accion === 'descartar') {
      const autor = actual.usuario_responsable ?? actual.usuario_creacion;
      const puedeSupervisar = ctx.roles.some((role) =>
        ['SUPER_ADMIN', 'ADMINISTRADOR', 'ADMIN_SISTEMA', 'ADMIN_SERVICIOS', 'SUPERVISOR_SERVICIOS']
          .includes(role.toUpperCase())
      );
      if (autor && autor !== ctx.authUserId && autor !== ctx.codigoUsuario && !puedeSupervisar) {
        throw new ForbiddenError(
          'Solo quien registró el consumo o un supervisor de servicios puede descartarlo.',
          'M3_CONSUMO_OWNER_OR_SUPERVISOR_REQUIRED'
        );
      }
    }
    if (accion === 'anular') {
      const movimientos = await client.query<{
        id_articulo: string;
        id_lote: string | null;
        cantidad: string;
        costo_unitario: string | null;
      }>(
        `SELECT id_articulo, id_lote, cantidad::text AS cantidad,
                costo_unitario::text AS costo_unitario
         FROM g3_servicios.movimiento_inventario
         WHERE id_origen = $1 AND tipo_movimiento = 'Consumo POS'
         ORDER BY fecha_hora, id_movimiento`,
        [numeroConsumo]
      );
      for (const movimiento of movimientos.rows) {
        await aplicarMovimientoStock(client, {
          id_articulo: movimiento.id_articulo,
          id_lote: movimiento.id_lote,
          tipo_movimiento: 'Anulación consumo',
          signo: 'entrada',
          cantidad: Number(movimiento.cantidad),
          motivo,
          id_origen: numeroConsumo,
          modulo_origen: 'Almacén',
          costo_unitario: movimiento.costo_unitario,
        });
      }
      await registrarEnvioPendiente(client, 'Facturación y Finanzas', 'anulación de consumo', numeroConsumo);
    }
    const query =
      accion === 'descartar'
        ? `UPDATE g3_servicios.consumo SET estado = 'descartado', motivo_descarte = $2 WHERE numero_consumo = $1 RETURNING numero_consumo, estado`
        : `UPDATE g3_servicios.consumo SET estado = 'anulado', motivo_anulacion = $2 WHERE numero_consumo = $1 RETURNING numero_consumo, estado`;
    const res = await client.query<{ numero_consumo: string; estado: string }>(query, [numeroConsumo, motivo]);
    return res.rows[0];
  });
  if (accion === 'anular') {
    try {
      const integration = await procesarEnviosExternosService(ctx, numeroConsumo);
      return { ...result, integracion: integration };
    } catch (error) {
      return {
        ...result,
        integracion: {
          estado: 'pendiente',
          mensaje: error instanceof Error ? error.message : 'La reversión financiera quedó pendiente.',
        },
      };
    }
  }
  return result;
}

export async function getInventarioService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listInventario(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function getKardexService(ctx: AuthContext, idArticulo: string | null, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listKardex(client, idArticulo, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function getLotesService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listLotes(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function getEnviosExternosService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listEnviosExternos(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function procesarEnviosExternosService(ctx: AuthContext, idReferencia?: string) {
  if (!ctx.idUsuarioG4) {
    throw new DomainRuleError('El usuario necesita una identidad operativa en Finanzas para procesar integraciones.');
  }
  return withTransaction(ctx, async (client) => {
    const pending = await client.query<{
      id_envio: string;
      tipo_envio: string;
      id_referencia: string;
      numero_intento: number;
    }>(
      `SELECT id_envio, tipo_envio, id_referencia, numero_intento
       FROM g3_servicios.envio_externo
       WHERE estado IN ('pendiente', 'sin respuesta') AND numero_intento < 4
         AND resuelto_manualmente = FALSE
         AND (fecha_proximo_intento IS NULL OR fecha_proximo_intento <= CURRENT_TIMESTAMP)
         AND ($1::varchar IS NULL OR id_referencia = $1)
       ORDER BY fecha_hora_intento ASC
       LIMIT 20
       FOR UPDATE SKIP LOCKED`,
      [idReferencia ?? null]
    );
    let accepted = 0;
    let failed = 0;
    for (const envio of pending.rows) {
      await client.query('SAVEPOINT procesar_envio');
      try {
        if (envio.tipo_envio === 'consumo') {
          const source = await client.query<{
            numero_consumo: string;
            id_cuenta_cobro_externa: string | null;
            importe_total: string;
            forma_cobro: string;
            punto_venta: string;
            medio_pago_directo: 'EFECTIVO' | 'TARJETA' | 'TRANSFERENCIA' | 'BILLETERA_DIGITAL' | null;
            id_turno_caja_externo: string | null;
            referencia_pago: string | null;
          }>(
            `SELECT c.numero_consumo, c.id_cuenta_cobro_externa,
                    c.importe_total::text AS importe_total, c.forma_cobro,
                    c.medio_pago_directo, c.id_turno_caja_externo, c.referencia_pago,
                    pv.nombre AS punto_venta
             FROM g3_servicios.consumo c
             JOIN g3_servicios.punto_venta pv ON pv.id_punto_venta = c.id_punto_venta
             WHERE c.numero_consumo = $1 AND c.estado = 'confirmado'`,
            [envio.id_referencia]
          );
          const consumption = source.rows[0];
          if (!consumption) throw new DomainRuleError('El consumo confirmado ya no está disponible.');
          if (consumption.forma_cobro === 'cargo a la habitación') {
            if (!consumption.id_cuenta_cobro_externa) throw new DomainRuleError('El consumo no tiene cuenta de cobro externa.');
            const account = await client.query<{ estado: string }>(
              `SELECT estado FROM g4_finanzas.cuenta WHERE id_cuenta = $1 FOR UPDATE`,
              [consumption.id_cuenta_cobro_externa]
            );
            if (!account.rows[0] || !['ACTIVA', 'REABIERTA'].includes(account.rows[0].estado)) {
              throw new DomainRuleError('La cuenta financiera no existe o está cerrada.');
            }
            const inserted = await client.query<{ id_consumo: string }>(
              `INSERT INTO g4_finanzas.consumo
                 (id_cuenta, id_usuario, numero_consumo_origen, concepto, importe, area)
               VALUES ($1, $2, $3, $4, $5::numeric(12,2), $6)
               ON CONFLICT DO NOTHING
               RETURNING id_consumo`,
              [consumption.id_cuenta_cobro_externa, ctx.idUsuarioG4, consumption.numero_consumo,
               `Consumo ${consumption.numero_consumo}`, consumption.importe_total, consumption.punto_venta]
            );
            if (inserted.rows[0]) {
              await client.query(
                `UPDATE g4_finanzas.cuenta SET saldo_pendiente = saldo_pendiente + $2::numeric(12,2) WHERE id_cuenta = $1`,
                [consumption.id_cuenta_cobro_externa, consumption.importe_total]
              );
              await client.query(
                `INSERT INTO g4_finanzas.historial_cuenta
                   (id_cuenta, id_usuario, tipo_movimiento, importe, detalle)
                 VALUES ($1, $2, 'CONSUMO', $3::numeric(12,2), $4::jsonb)`,
                [consumption.id_cuenta_cobro_externa, ctx.idUsuarioG4, consumption.importe_total,
                 JSON.stringify({ numero_consumo: consumption.numero_consumo, area: consumption.punto_venta })]
              );
            }
          } else if (consumption.forma_cobro === 'pago directo') {
            if (!consumption.medio_pago_directo || !consumption.id_turno_caja_externo) {
              throw new DomainRuleError('El pago directo no tiene medio de pago o turno de caja.');
            }
            const idUsuarioG4 = ctx.idUsuarioG4;
            if (!idUsuarioG4) {
              throw new DomainRuleError(
                'El usuario no está vinculado a un operador activo de Finanzas. Asígnalo en Configuración > Usuarios antes de registrar el pago directo.'
              );
            }
            const shift = await client.query<{ id_turno_caja: string }>(
              `SELECT id_turno_caja FROM g4_finanzas.turno_caja
               WHERE id_turno_caja = $1
                 AND id_sede = NULLIF(current_setting('app.sede_id', true), '')`,
              [consumption.id_turno_caja_externo]
            );
            if (!shift.rows[0]) throw new DomainRuleError('El turno de caja del pago directo no existe en la sede actual.');

            await client.query(
              `INSERT INTO g4_finanzas.consumo
                 (id_cuenta, id_usuario, numero_consumo_origen, concepto, importe, area)
               VALUES (NULL, $1, $2, $3, $4::numeric(12,2), $5)
               ON CONFLICT DO NOTHING`,
              [idUsuarioG4, consumption.numero_consumo, `Venta directa ${consumption.numero_consumo}`,
               consumption.importe_total, consumption.punto_venta]
            );
            const directPayment = await client.query<{ id_cobro: string }>(
              `INSERT INTO g4_finanzas.cobro
                 (id_cuenta, id_turno_caja, id_usuario, monto, medio_pago, numero_consumo_origen, referencia_pago)
               VALUES (NULL, $1, $2, $3::numeric(12,2), $4, $5, $6)
               ON CONFLICT DO NOTHING
               RETURNING id_cobro`,
              [consumption.id_turno_caja_externo, idUsuarioG4, consumption.importe_total,
               consumption.medio_pago_directo, consumption.numero_consumo, consumption.referencia_pago]
            );
            if (directPayment.rows[0]) {
              await registerPaymentAnomaly(client, {
                idCobro: directPayment.rows[0].id_cobro,
                idUsuario: idUsuarioG4,
                idCuenta: null,
                idTurnoCaja: consumption.id_turno_caja_externo,
                monto: Number(consumption.importe_total),
              });
            }
          }
        } else if (envio.tipo_envio === 'anulación de consumo') {
          const financial = await client.query<{ id_consumo: string; id_cuenta: string | null; importe: string; estado: string }>(
            `SELECT id_consumo, id_cuenta, importe::text AS importe, estado
             FROM g4_finanzas.consumo WHERE numero_consumo_origen = $1 FOR UPDATE`,
            [envio.id_referencia]
          );
          const row = financial.rows[0];
          if (row && row.estado !== 'ANULADO') {
            await client.query(`UPDATE g4_finanzas.consumo SET estado = 'ANULADO' WHERE id_consumo = $1`, [row.id_consumo]);
            if (row.id_cuenta) {
              await client.query(
                `UPDATE g4_finanzas.cuenta SET saldo_pendiente = GREATEST(0, saldo_pendiente - $2::numeric(12,2)) WHERE id_cuenta = $1`,
                [row.id_cuenta, row.importe]
              );
              await client.query(
                `INSERT INTO g4_finanzas.historial_cuenta
                   (id_cuenta, id_usuario, tipo_movimiento, importe, motivo, detalle)
                 VALUES ($1, $2, 'ACTUALIZACION', $3::numeric(12,2), 'Anulación desde M3', $4::jsonb)`,
                [row.id_cuenta, ctx.idUsuarioG4, row.importe, JSON.stringify({ numero_consumo: envio.id_referencia })]
              );
            } else {
              await client.query(
                `UPDATE g4_finanzas.cobro SET estado = 'ANULADO'
                 WHERE numero_consumo_origen = $1 AND estado <> 'ANULADO'`,
                [envio.id_referencia]
              );
            }
          }
        } else if (envio.tipo_envio === 'costo de compra') {
          const receipt = await client.query<{
            proveedor: string;
            total: string;
            comprobante_sustento: string;
          }>(
            `SELECT p.razon_social AS proveedor,
                    COALESCE(SUM(dr.cantidad_aceptada * dr.costo_unitario), 0)::text AS total,
                    COALESCE(NULLIF(rc.numero_guia_factura, ''), rc.id_recepcion::text) AS comprobante_sustento
             FROM g3_servicios.recepcion_compra rc
             JOIN g3_servicios.orden_compra oc ON oc.numero_orden = rc.numero_orden
             JOIN g3_servicios.proveedor p ON p.id_proveedor = oc.id_proveedor
             JOIN g3_servicios.detalle_recepcion dr ON dr.id_recepcion = rc.id_recepcion
             WHERE rc.id_recepcion = $1 AND rc.estado <> 'anulada'
             GROUP BY p.razon_social, rc.numero_guia_factura, rc.id_recepcion`,
            [envio.id_referencia]
          );
          if (!receipt.rows[0]) throw new DomainRuleError('La recepción de compra no existe o está anulada.');
          const center = await client.query<{ id_centro_costo: number }>(
            `SELECT id_centro_costo FROM g4_finanzas.centro_costo
             WHERE estado = TRUE ORDER BY (LOWER(nombre) LIKE '%almac%') DESC, id_centro_costo LIMIT 1`
          );
          if (!center.rows[0]) throw new DomainRuleError('No existe un centro de costo activo para registrar la compra.');
          const exists = await client.query(
            `SELECT 1 FROM g4_finanzas.gasto
             WHERE modulo_origen = 'M3' AND id_referencia_origen = $1 LIMIT 1`,
            [envio.id_referencia]
          );
          if (!exists.rows[0]) {
            await client.query(
              `INSERT INTO g4_finanzas.gasto
                 (id_usuario, id_centro_costo, categoria, proveedor, concepto, monto,
                  comprobante_sustento, estado, modulo_origen, id_referencia_origen)
               VALUES ($1, $2, 'Compra de almacén', $3, $4, $5::numeric(12,2), $6, 'PENDIENTE', 'M3', $7)`,
              [ctx.idUsuarioG4, center.rows[0].id_centro_costo, receipt.rows[0].proveedor,
               `Recepción de compra ${envio.id_referencia}`, receipt.rows[0].total,
               receipt.rows[0].comprobante_sustento, envio.id_referencia]
            );
          }
        } else if (envio.tipo_envio === 'anulación de compra') {
          await client.query(
            `UPDATE g4_finanzas.gasto
             SET estado = 'RECHAZADO', id_usuario_aprobador = $2,
                 fecha_aprobacion = CURRENT_TIMESTAMP, fecha_decision = CURRENT_TIMESTAMP,
                 motivo_decision = 'Recepción de compra anulada en Almacén'
             WHERE modulo_origen = 'M3' AND id_referencia_origen = $1 AND estado = 'PENDIENTE'`,
            [envio.id_referencia, ctx.idUsuarioG4]
          );
        }
        await client.query(
          `UPDATE g3_servicios.envio_externo
           SET estado = 'aceptado', numero_intento = numero_intento + 1,
               fecha_hora_intento = CURRENT_TIMESTAMP, motivo_rechazo = NULL,
               fecha_proximo_intento = NULL
           WHERE id_envio = $1`,
          [envio.id_envio]
        );
        await client.query('RELEASE SAVEPOINT procesar_envio');
        accepted += 1;
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT procesar_envio');
        const nextAttempt = Number(envio.numero_intento) + 1;
        const final = nextAttempt >= 4;
        const detail = error instanceof Error ? error.message : 'Error de integración sin detalle';
        await client.query(
          `UPDATE g3_servicios.envio_externo
           SET estado = $2::varchar, numero_intento = $3::integer,
               fecha_hora_intento = CURRENT_TIMESTAMP,
               motivo_rechazo = $4::varchar,
               fecha_proximo_intento = CASE WHEN $2::varchar = 'rechazado' THEN NULL
                 ELSE CURRENT_TIMESTAMP + make_interval(
                   mins => LEAST(60, POWER(2::numeric, $3::numeric)::integer)
                 )
               END
           WHERE id_envio = $1`,
          [envio.id_envio, final ? 'rechazado' : 'sin respuesta', nextAttempt, detail.slice(0, 500)]
        );
        await client.query('RELEASE SAVEPOINT procesar_envio');
        failed += 1;
      }
    }
    return { procesados: pending.rows.length, aceptados: accepted, fallidos: failed };
  });
}

export async function reintentarEnvioExternoService(
  ctx: AuthContext,
  idEnvio: string,
  motivo: string
) {
  const reference = await withTransaction(ctx, async (client) => {
    const current = await client.query<{ id_referencia: string; estado: string }>(
      `SELECT id_referencia, estado FROM g3_servicios.envio_externo
       WHERE id_envio = $1 FOR UPDATE`,
      [idEnvio]
    );
    if (!current.rows[0]) throw new NotFoundError('Integración no encontrada.');
    if (current.rows[0].estado === 'aceptado') {
      throw new ConflictError('La integración ya fue aceptada y no requiere reintento.');
    }
    await client.query(
      `UPDATE g3_servicios.envio_externo
       SET estado = 'pendiente', numero_intento = 0, fecha_proximo_intento = CURRENT_TIMESTAMP,
           motivo_rechazo = $2, resuelto_manualmente = FALSE,
           resolucion = NULL, fecha_resolucion = NULL
       WHERE id_envio = $1`,
      [idEnvio, `Reintento autorizado: ${motivo.trim()}`]
    );
    return current.rows[0].id_referencia;
  });
  return procesarEnviosExternosService(ctx, reference);
}

export async function resolverEnvioExternoService(
  ctx: AuthContext,
  idEnvio: string,
  resolucion: string
) {
  return withTransaction(ctx, async (client) => {
    const result = await client.query(
      `UPDATE g3_servicios.envio_externo
       SET estado = 'aceptado', resuelto_manualmente = TRUE, resolucion = $2,
           fecha_resolucion = CURRENT_TIMESTAMP, fecha_proximo_intento = NULL,
           motivo_rechazo = COALESCE(motivo_rechazo, 'Resuelto manualmente')
       WHERE id_envio = $1 AND estado <> 'aceptado'
       RETURNING id_envio, estado, resuelto_manualmente, resolucion, fecha_resolucion::text AS fecha_resolucion`,
      [idEnvio, resolucion.trim()]
    );
    if (!result.rows[0]) throw new ConflictError('La integración no existe o ya fue aceptada.');
    return result.rows[0];
  });
}

export async function getReporteOperacionalService(
  ctx: AuthContext,
  fromDate?: string,
  toDate?: string
) {
  return withReadOnlyClient(async (client) => {
    const dates = await client.query<{ desde: string; hasta: string }>(
      `SELECT COALESCE($1::date, date_trunc('month', CURRENT_DATE)::date)::text AS desde,
              COALESCE($2::date, CURRENT_DATE)::text AS hasta`,
      [fromDate ?? null, toDate ?? null]
    );
    const { desde, hasta } = dates.rows[0];
    const [summary, sales, demand, waste, recommendations, payments, purchases, criticalStock, integrations] = await Promise.all([
      client.query(
        `SELECT COUNT(*)::int AS consumos,
                COALESCE(SUM(importe_total), 0)::text AS ventas,
                COUNT(DISTINCT id_estadia_externa)::int AS estadias_atendidas
         FROM g3_servicios.consumo
         WHERE estado = 'confirmado' AND fecha_hora_confirmacion::date BETWEEN $1::date AND $2::date`,
        [desde, hasta]
      ),
      client.query(
        `SELECT pv.id_punto_venta, pv.nombre,
                COUNT(c.numero_consumo)::int AS operaciones,
                COALESCE(SUM(c.importe_total), 0)::text AS total
         FROM g3_servicios.punto_venta pv
         LEFT JOIN g3_servicios.consumo c ON c.id_punto_venta = pv.id_punto_venta
           AND c.estado = 'confirmado' AND c.fecha_hora_confirmacion::date BETWEEN $1::date AND $2::date
         GROUP BY pv.id_punto_venta, pv.nombre
         ORDER BY SUM(c.importe_total) DESC NULLS LAST, pv.nombre`,
        [desde, hasta]
      ),
      client.query(
        `SELECT ic.id_item_catalogo, ic.nombre,
                SUM(dc.cantidad)::text AS cantidad,
                SUM(dc.importe)::text AS importe
         FROM g3_servicios.detalle_consumo dc
         JOIN g3_servicios.consumo c ON c.numero_consumo = dc.numero_consumo
         JOIN g3_servicios.item_catalogo ic ON ic.id_item_catalogo = dc.id_item_catalogo
         WHERE c.estado = 'confirmado' AND c.fecha_hora_confirmacion::date BETWEEN $1::date AND $2::date
         GROUP BY ic.id_item_catalogo, ic.nombre
         ORDER BY SUM(dc.cantidad) DESC, ic.nombre LIMIT 20`,
        [desde, hasta]
      ),
      client.query(
        `SELECT mi.tipo_movimiento, aa.nombre AS articulo,
                SUM(mi.cantidad)::text AS cantidad,
                SUM(mi.cantidad * COALESCE(mi.costo_unitario, 0))::text AS costo
         FROM g3_servicios.movimiento_inventario mi
         JOIN g3_servicios.articulo_almacen aa ON aa.id_articulo = mi.id_articulo
         WHERE mi.tipo_movimiento IN ('Merma', 'Pérdida de plato')
           AND mi.fecha_hora::date BETWEEN $1::date AND $2::date
           AND mi.estado_anulacion IS DISTINCT FROM 'anulado'
         GROUP BY mi.tipo_movimiento, aa.nombre
         ORDER BY SUM(mi.cantidad * COALESCE(mi.costo_unitario, 0)) DESC`,
        [desde, hasta]
      ),
      client.query(
        `SELECT rg.tipo, rg.estado, COUNT(*)::int AS cantidad
         FROM g3_servicios.recomendacion_gestion rg
         WHERE rg.fecha_hora_generacion::date BETWEEN $1::date AND $2::date
         GROUP BY rg.tipo, rg.estado
         ORDER BY rg.tipo, rg.estado`,
        [desde, hasta]
      ),
      client.query(
        `SELECT c.forma_cobro, COALESCE(c.medio_pago_directo, 'NO_APLICA') AS medio_pago,
                COUNT(*)::int AS operaciones, COALESCE(SUM(c.importe_total), 0)::text AS total
         FROM g3_servicios.consumo c
         WHERE c.estado = 'confirmado'
           AND c.fecha_hora_confirmacion::date BETWEEN $1::date AND $2::date
         GROUP BY c.forma_cobro, COALESCE(c.medio_pago_directo, 'NO_APLICA')
         ORDER BY SUM(c.importe_total) DESC`,
        [desde, hasta]
      ),
      client.query(
        `SELECT p.razon_social AS proveedor, COUNT(DISTINCT rc.id_recepcion)::int AS recepciones,
                COALESCE(SUM(dr.cantidad_aceptada * dr.costo_unitario), 0)::text AS total
         FROM g3_servicios.recepcion_compra rc
         JOIN g3_servicios.orden_compra oc ON oc.numero_orden = rc.numero_orden
         JOIN g3_servicios.proveedor p ON p.id_proveedor = oc.id_proveedor
         JOIN g3_servicios.detalle_recepcion dr ON dr.id_recepcion = rc.id_recepcion
         WHERE rc.estado <> 'anulada' AND rc.fecha_hora::date BETWEEN $1::date AND $2::date
         GROUP BY p.id_proveedor, p.razon_social
         ORDER BY SUM(dr.cantidad_aceptada * dr.costo_unitario) DESC`,
        [desde, hasta]
      ),
      client.query(
        `SELECT aa.id_articulo, aa.nombre, um.simbolo AS unidad,
                aa.stock_minimo::text AS stock_minimo,
                COALESCE(SUM(la.cantidad_disponible), 0)::text AS stock_actual
         FROM g3_servicios.articulo_almacen aa
         JOIN g3_servicios.unidad_medida um ON um.id_unidad_medida = aa.id_unidad_medida
         LEFT JOIN g3_servicios.lote_articulo la ON la.id_articulo = aa.id_articulo
         WHERE aa.estado = 'activo'
         GROUP BY aa.id_articulo, aa.nombre, um.simbolo, aa.stock_minimo
         HAVING COALESCE(SUM(la.cantidad_disponible), 0) <= aa.stock_minimo
         ORDER BY (aa.stock_minimo - COALESCE(SUM(la.cantidad_disponible), 0)) DESC, aa.nombre
         LIMIT 20`
      ),
      client.query(
        `SELECT ee.estado, COUNT(*)::int AS cantidad, COALESCE(SUM(ee.numero_intento), 0)::int AS intentos
         FROM g3_servicios.envio_externo ee
         WHERE ee.fecha_creacion::date BETWEEN $1::date AND $2::date
         GROUP BY ee.estado ORDER BY ee.estado`,
        [desde, hasta]
      ),
    ]);
    const comprasTotal = purchases.rows.reduce((sum, row) => sum + Number(row.total || 0), 0);
    const integracionesPendientes = integrations.rows
      .filter((row) => ['pendiente', 'sin respuesta', 'rechazado'].includes(String(row.estado)))
      .reduce((sum, row) => sum + Number(row.cantidad || 0), 0);
    return {
      periodo: { desde, hasta },
      resumen: summary.rows[0],
      ventas: sales.rows,
      demanda: demand.rows,
      mermas: waste.rows,
      recomendaciones: recommendations.rows,
      cobros: payments.rows,
      compras: purchases.rows,
      inventario_critico: criticalStock.rows,
      integraciones: integrations.rows,
      indicadores: {
        compras: comprasTotal.toFixed(2),
        articulos_criticos: criticalStock.rows.length,
        integraciones_pendientes: integracionesPendientes,
      },
    };
  }, ctx);
}

function csvValue(value: unknown): string {
  const text = String(value ?? '');
  return `"${text.replaceAll('"', '""')}"`;
}

export async function exportarReporteOperacionalService(
  ctx: AuthContext,
  input: { formato: 'CSV' | 'PDF'; fecha_desde: string; fecha_hasta: string }
) {
  const report = await getReporteOperacionalService(ctx, input.fecha_desde, input.fecha_hasta);
  const fileName = `reporte-operacional-${ctx.sedeId}-${input.fecha_desde}-${input.fecha_hasta}.${input.formato.toLowerCase()}`;
  let content: Buffer;
  if (input.formato === 'CSV') {
    const rows: unknown[][] = [
      ['REPORTE OPERACIONAL M3'],
      ['Sede', ctx.sedeId],
      ['Periodo', input.fecha_desde, input.fecha_hasta],
      ['Generado por', ctx.codigoUsuario],
      [],
      ['RESUMEN'],
      ['Ventas', report.resumen?.ventas ?? 0],
      ['Operaciones', report.resumen?.consumos ?? 0],
      ['Estadías atendidas', report.resumen?.estadias_atendidas ?? 0],
      [],
      ['VENTAS POR PUNTO DE VENTA'],
      ['Punto de venta', 'Operaciones', 'Total'],
      ...(report.ventas as Array<Record<string, unknown>>).map((row) => [row.nombre, row.operaciones, row.total]),
      [],
      ['DEMANDA'],
      ['Ítem', 'Cantidad', 'Importe'],
      ...(report.demanda as Array<Record<string, unknown>>).map((row) => [row.nombre, row.cantidad, row.importe]),
      [],
      ['MERMAS Y PÉRDIDAS'],
      ['Artículo', 'Tipo', 'Cantidad', 'Costo'],
      ...(report.mermas as Array<Record<string, unknown>>).map((row) => [row.articulo, row.tipo_movimiento, row.cantidad, row.costo]),
      [],
      ['COMPRAS RECIBIDAS'],
      ['Proveedor', 'Recepciones', 'Total'],
      ...(report.compras as Array<Record<string, unknown>>).map((row) => [row.proveedor, row.recepciones, row.total]),
      [],
      ['INTEGRACIONES'],
      ['Estado', 'Cantidad', 'Intentos'],
      ...(report.integraciones as Array<Record<string, unknown>>).map((row) => [row.estado, row.cantidad, row.intentos]),
    ];
    content = Buffer.from(`\uFEFF${rows.map((row) => row.map(csvValue).join(',')).join('\r\n')}`, 'utf8');
  } else {
    const lines = [
      `Sede: ${ctx.sedeId}`,
      `Periodo: ${input.fecha_desde} al ${input.fecha_hasta}`,
      `Generado por: ${ctx.codigoUsuario}`,
      '',
      `Ventas confirmadas: S/ ${Number(report.resumen?.ventas || 0).toFixed(2)}`,
      `Operaciones: ${Number(report.resumen?.consumos || 0)}`,
      `Estadías atendidas: ${Number(report.resumen?.estadias_atendidas || 0)}`,
      `Compras recibidas: S/ ${Number(report.indicadores?.compras || 0).toFixed(2)}`,
      `Artículos críticos: ${Number(report.indicadores?.articulos_criticos || 0)}`,
      `Integraciones pendientes: ${Number(report.indicadores?.integraciones_pendientes || 0)}`,
      '',
      'VENTAS POR PUNTO DE VENTA',
      ...(report.ventas as Array<Record<string, unknown>>).map((row) =>
        `${row.nombre}: ${row.operaciones} operaciones | S/ ${Number(row.total || 0).toFixed(2)}`
      ),
      '',
      'DEMANDA',
      ...(report.demanda as Array<Record<string, unknown>>).map((row) =>
        `${row.nombre}: ${Number(row.cantidad || 0)} unidades | S/ ${Number(row.importe || 0).toFixed(2)}`
      ),
      '',
      'MERMAS Y PÉRDIDAS',
      ...(report.mermas as Array<Record<string, unknown>>).map((row) =>
        `${row.articulo}: ${row.tipo_movimiento} | ${row.cantidad} | S/ ${Number(row.costo || 0).toFixed(2)}`
      ),
    ];
    content = createTextPdf('REPORTE OPERACIONAL M3', lines);
  }
  const hash = crypto.createHash('sha256').update(content).digest('hex');
  const saved = await withTransaction(ctx, async (client) => {
    const result = await client.query<{ id_reporte: string; fecha_hora: string }>(
      `INSERT INTO g3_servicios.reporte_generado (
         tipo, formato, fecha_desde, fecha_hasta, nombre_archivo, hash_archivo
       ) VALUES ('OPERACIONAL', $1, $2::date, $3::date, $4, $5)
       RETURNING id_reporte, fecha_hora::text AS fecha_hora`,
      [input.formato, input.fecha_desde, input.fecha_hasta, fileName, hash]
    );
    return result.rows[0];
  });
  return {
    ...saved,
    nombre_archivo: fileName,
    formato: input.formato,
    content_type: input.formato === 'PDF' ? 'application/pdf' : 'text/csv;charset=utf-8',
    contenido_base64: content.toString('base64'),
    hash_archivo: hash,
  };
}

export async function getReportesGeneradosService(ctx: AuthContext, params: PaginationParams) {
  return withReadOnlyClient(async (client) => {
    const count = await client.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM g3_servicios.reporte_generado`
    );
    const rows = await client.query(
      `SELECT id_reporte, tipo, formato, fecha_desde::text AS fecha_desde,
              fecha_hasta::text AS fecha_hasta, nombre_archivo, hash_archivo,
              usuario_generacion, fecha_hora::text AS fecha_hora
       FROM g3_servicios.reporte_generado
       ORDER BY fecha_hora DESC
       LIMIT $1 OFFSET $2`,
      [params.pageSize, (params.page - 1) * params.pageSize]
    );
    return buildPaginatedResponse(rows.rows, Number(count.rows[0]?.total ?? 0), params.page, params.pageSize);
  }, ctx);
}

export async function registrarMovimientoInventarioService(
  ctx: AuthContext,
  input: {
    id_articulo: string;
    id_almacen?: string | null;
    id_lote?: string | null;
    tipo_movimiento: string;
    cantidad: number;
    signo: 'entrada' | 'salida';
    motivo: string;
    id_origen: string;
    modulo_origen: 'Almacén' | 'Compras' | 'Housekeeping y Mantenimiento';
    costo_unitario?: string | null;
  }
) {
  // El stock es la suma de los lotes: el movimiento y los lotes se actualizan juntos (ver gestion/stock.ts).
  return withTransaction(ctx, (client) => aplicarMovimientoStock(client, input));
}

export async function transferirInventarioService(
  ctx: AuthContext,
  input: {
    id_articulo: string;
    id_almacen_origen: string;
    id_almacen_destino: string;
    cantidad: number;
    motivo: string;
  }
) {
  return withTransaction(ctx, async (client) => {
    if (input.id_almacen_origen === input.id_almacen_destino) {
      throw new DomainRuleError('Los almacenes de origen y destino deben ser diferentes.');
    }
    const warehouses = await client.query<{ id_almacen: string }>(
      `SELECT id_almacen FROM g3_servicios.almacen
       WHERE id_almacen = ANY($1::varchar[]) AND estado = 'activo' FOR UPDATE`,
      [[input.id_almacen_origen, input.id_almacen_destino]]
    );
    if (warehouses.rows.length !== 2) {
      throw new DomainRuleError('El almacén de origen o destino no existe o está inactivo.');
    }
    const article = await client.query<{ nombre: string }>(
      `SELECT nombre FROM g3_servicios.articulo_almacen
       WHERE id_articulo = $1 AND estado = 'activo' FOR UPDATE`,
      [input.id_articulo]
    );
    if (!article.rows[0]) throw new NotFoundError('Artículo de almacén no encontrado o inactivo.');

    const lots = await client.query<{
      id_lote: string;
      cantidad: string;
      costo: string;
      vencimiento: string | null;
    }>(
      `SELECT id_lote, cantidad_disponible::text AS cantidad,
              costo_unitario::text AS costo, fecha_vencimiento::text AS vencimiento
       FROM g3_servicios.lote_articulo
       WHERE id_articulo = $1 AND id_almacen = $2 AND cantidad_disponible > 0
       ORDER BY fecha_vencimiento ASC NULLS LAST, fecha_creacion ASC, id_lote ASC
       FOR UPDATE`,
      [input.id_articulo, input.id_almacen_origen]
    );
    const available = lots.rows.reduce((sum, lot) => sum + Number(lot.cantidad), 0);
    if (available + 1e-9 < input.cantidad) {
      throw new DomainRuleError(
        `Stock insuficiente en el almacén de origen: se requieren ${input.cantidad} y hay ${available}.`
      );
    }
    const totalStock = await client.query<{ total: string }>(
      `SELECT COALESCE(SUM(cantidad_disponible), 0)::text AS total
       FROM g3_servicios.lote_articulo WHERE id_articulo = $1`,
      [input.id_articulo]
    );
    let globalBalance = Number(totalStock.rows[0].total);
    const transferId = crypto.randomUUID();
    await client.query(
      `INSERT INTO g3_servicios.transferencia_almacen (
         id_transferencia, id_articulo, id_almacen_origen, id_almacen_destino, cantidad, motivo
       ) VALUES ($1, $2, $3, $4, $5::numeric(14,3), $6)`,
      [transferId, input.id_articulo, input.id_almacen_origen, input.id_almacen_destino,
       input.cantidad, input.motivo.trim()]
    );

    let remaining = input.cantidad;
    for (const lot of lots.rows) {
      if (remaining <= 1e-9) break;
      const moved = Math.min(remaining, Number(lot.cantidad));
      const destinationLot = crypto.randomUUID();
      await client.query(
        `UPDATE g3_servicios.lote_articulo
         SET cantidad_disponible = cantidad_disponible - $2::numeric(14,3)
         WHERE id_lote = $1`,
        [lot.id_lote, moved]
      );
      globalBalance -= moved;
      await client.query(
        `INSERT INTO g3_servicios.movimiento_inventario (
           id_movimiento, id_articulo, id_lote, tipo_movimiento, cantidad, signo,
           fecha_hora, saldo_posterior, motivo, id_origen, modulo_origen, costo_unitario
         ) VALUES ($1, $2, $3, 'Transferencia salida', $4, 'salida', CURRENT_TIMESTAMP,
                   $5, $6, $7, 'Almacén', $8::numeric(12,4))`,
        [crypto.randomUUID(), input.id_articulo, lot.id_lote, moved, globalBalance,
         input.motivo.trim(), transferId, lot.costo]
      );
      await client.query(
        `INSERT INTO g3_servicios.lote_articulo (
           id_lote, id_articulo, id_almacen, fecha_vencimiento, cantidad_disponible, costo_unitario
         ) VALUES ($1, $2, $3, $4::date, $5::numeric(14,3), $6::numeric(12,4))`,
        [destinationLot, input.id_articulo, input.id_almacen_destino, lot.vencimiento, moved, lot.costo]
      );
      globalBalance += moved;
      await client.query(
        `INSERT INTO g3_servicios.movimiento_inventario (
           id_movimiento, id_articulo, id_lote, tipo_movimiento, cantidad, signo,
           fecha_hora, saldo_posterior, motivo, id_origen, modulo_origen, costo_unitario
         ) VALUES ($1, $2, $3, 'Transferencia entrada', $4, 'entrada', CURRENT_TIMESTAMP,
                   $5, $6, $7, 'Almacén', $8::numeric(12,4))`,
        [crypto.randomUUID(), input.id_articulo, destinationLot, moved, globalBalance,
         input.motivo.trim(), transferId, lot.costo]
      );
      await client.query(
        `INSERT INTO g3_servicios.detalle_transferencia_almacen (
           id_transferencia, id_lote_origen, id_lote_destino, cantidad, costo_unitario, fecha_vencimiento
         ) VALUES ($1, $2, $3, $4::numeric(14,3), $5::numeric(12,4), $6::date)`,
        [transferId, lot.id_lote, destinationLot, moved, lot.costo, lot.vencimiento]
      );
      remaining -= moved;
    }
    return {
      id_transferencia: transferId,
      id_articulo: input.id_articulo,
      articulo: article.rows[0].nombre,
      cantidad: input.cantidad.toFixed(3),
      id_almacen_origen: input.id_almacen_origen,
      id_almacen_destino: input.id_almacen_destino,
      estado: 'completada',
    };
  });
}

export async function anularMovimientoInventarioService(
  ctx: AuthContext,
  idMovimiento: string,
  motivo: string
) {
  return withTransaction(ctx, async (client) => {
    const result = await client.query<{
      id_movimiento: string;
      id_articulo: string;
      id_lote: string | null;
      tipo_movimiento: string;
      cantidad: string;
      signo: 'entrada' | 'salida';
      costo_unitario: string | null;
      estado_anulacion: string | null;
    }>(
      `SELECT id_movimiento, id_articulo, id_lote, tipo_movimiento,
              cantidad::text AS cantidad, signo, costo_unitario::text AS costo_unitario,
              estado_anulacion
       FROM g3_servicios.movimiento_inventario
       WHERE id_movimiento = $1
       FOR UPDATE`,
      [idMovimiento]
    );
    const movement = result.rows[0];
    if (!movement) throw new NotFoundError('Movimiento de inventario no encontrado.');
    if (movement.estado_anulacion === 'anulado') {
      throw new ConflictError('El movimiento ya fue anulado.', 'M3_MOVEMENT_ALREADY_ANNULLED');
    }
    if (/^Anulación /i.test(movement.tipo_movimiento)) {
      throw new DomainRuleError('No se puede anular un movimiento de reversión.');
    }
    if (/^Transferencia /i.test(movement.tipo_movimiento)) {
      throw new DomainRuleError('Una transferencia no puede anularse por una sola línea; registra una transferencia inversa.');
    }
    const reversal = await aplicarMovimientoStock(client, {
      id_articulo: movement.id_articulo,
      id_lote: movement.id_lote,
      tipo_movimiento: `Anulación ${movement.tipo_movimiento}`.slice(0, 40),
      signo: movement.signo === 'entrada' ? 'salida' : 'entrada',
      cantidad: Number(movement.cantidad),
      motivo,
      id_origen: movement.id_movimiento,
      modulo_origen: 'Almacén',
      costo_unitario: movement.costo_unitario,
    });
    await client.query(
      `UPDATE g3_servicios.movimiento_inventario
       SET estado_anulacion = 'anulado'
       WHERE id_movimiento = $1`,
      [idMovimiento]
    );
    return { id_movimiento: idMovimiento, estado_anulacion: 'anulado', reversion: reversal };
  });
}

export async function getOrdenesCompraService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listOrdenesCompra(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

async function validatePurchaseOrderLines(
  client: import('pg').PoolClient,
  providerId: string,
  items: Array<{ id_articulo: string; cantidad_solicitada: number; precio_referencia_capturado: string }>
): Promise<void> {
  const provider = await client.query<{ estado: string }>(
    `SELECT estado FROM g3_servicios.proveedor
     WHERE id_proveedor = $1 FOR UPDATE`,
    [providerId]
  );
  if (!provider.rows[0] || provider.rows[0].estado !== 'activo') {
    throw new DomainRuleError('El proveedor seleccionado no existe o está inactivo.');
  }
  for (const item of items) {
    const association = await client.query<{ articulo_estado: string; precio_referencia: string }>(
      `SELECT aa.estado AS articulo_estado, pa.precio_referencia::text AS precio_referencia
       FROM g3_servicios.proveedor_articulo pa
       JOIN g3_servicios.articulo_almacen aa ON aa.id_articulo = pa.id_articulo
       WHERE pa.id_proveedor = $1 AND pa.id_articulo = $2`,
      [providerId, item.id_articulo]
    );
    if (!association.rows[0]) {
      throw new DomainRuleError('La orden contiene un artículo que no está asociado al proveedor seleccionado.');
    }
    if (association.rows[0].articulo_estado !== 'activo') {
      throw new DomainRuleError('La orden contiene un artículo de almacén inactivo.');
    }
  }
}

async function resolvePurchaseUnit(
  client: import('pg').PoolClient,
  articleId: string,
  purchaseUnitId?: string | null
): Promise<{ unitId: string; factor: number }> {
  const result = await client.query<{
    stock_unit_id: string;
    stock_magnitude: string;
    stock_factor: string;
    purchase_unit_id: string;
    purchase_magnitude: string;
    purchase_factor: string;
  }>(
    `SELECT aa.id_unidad_medida AS stock_unit_id,
            stock.magnitud AS stock_magnitude, stock.factor_base::text AS stock_factor,
            purchase.id_unidad_medida AS purchase_unit_id,
            purchase.magnitud AS purchase_magnitude, purchase.factor_base::text AS purchase_factor
     FROM g3_servicios.articulo_almacen aa
     JOIN g3_servicios.unidad_medida stock ON stock.id_unidad_medida = aa.id_unidad_medida
     JOIN g3_servicios.unidad_medida purchase
       ON purchase.id_unidad_medida = COALESCE($2, aa.id_unidad_medida)
      AND purchase.estado = 'activo'
     WHERE aa.id_articulo = $1 AND aa.estado = 'activo'`,
    [articleId, purchaseUnitId ?? null]
  );
  const row = result.rows[0];
  if (!row) throw new DomainRuleError('El artículo o la unidad de compra no existen o están inactivos.');
  if (row.stock_magnitude !== row.purchase_magnitude) {
    throw new DomainRuleError('La unidad de compra no es compatible con la unidad de inventario del artículo.');
  }
  return {
    unitId: row.purchase_unit_id,
    factor: Number(row.purchase_factor) / Number(row.stock_factor),
  };
}

export async function createOrdenCompraService(
  ctx: AuthContext,
  input: {
    id_proveedor: string;
    fecha_entrega_esperada: string;
    items: Array<{ id_articulo: string; id_unidad_medida_compra?: string | null; cantidad_solicitada: number; precio_referencia_capturado: string }>;
  }
) {
  return withTransaction(ctx, async (client) => {
    await validatePurchaseOrderLines(client, input.id_proveedor, input.items);
    const numeroOrden = genCode('OC');
    const totalEstimado = input.items
      .reduce((acc, i) => acc + i.cantidad_solicitada * Number(i.precio_referencia_capturado), 0)
      .toFixed(2);

    await client.query(
      `INSERT INTO g3_servicios.orden_compra (
         numero_orden, id_proveedor, fecha_hora_preparacion,
         fecha_entrega_esperada, total_estimado, estado
       ) VALUES ($1, $2, CURRENT_TIMESTAMP, $3::date, $4::numeric(12,2), 'pendiente de aprobación')`,
      [numeroOrden, input.id_proveedor, input.fecha_entrega_esperada, totalEstimado]
    );

    for (const item of input.items) {
      const purchaseUnit = await resolvePurchaseUnit(client, item.id_articulo, item.id_unidad_medida_compra);
      await client.query(
        `INSERT INTO g3_servicios.detalle_orden_compra (
           id_detalle_orden, numero_orden, id_articulo, id_unidad_medida_compra,
           factor_conversion_stock, cantidad_solicitada, precio_referencia_capturado
         ) VALUES ($1, $2, $3, $4, $5::numeric, $6, $7::numeric(12,2))`,
        [
          crypto.randomUUID(),
          numeroOrden,
          item.id_articulo,
          purchaseUnit.unitId,
          purchaseUnit.factor,
          item.cantidad_solicitada,
          item.precio_referencia_capturado,
        ]
      );
    }

    return { numero_orden: numeroOrden, estado: 'pendiente de aprobación', total_estimado: totalEstimado };
  });
}

export async function actualizarOrdenCompraService(
  ctx: AuthContext,
  numeroOrden: string,
  input: {
    id_proveedor: string;
    fecha_entrega_esperada: string;
    items: Array<{ id_articulo: string; id_unidad_medida_compra?: string | null; cantidad_solicitada: number; precio_referencia_capturado: string }>;
  }
) {
  return withTransaction(ctx, async (client) => {
    const actual = await client.query<{ estado: string }>(
      `SELECT estado FROM g3_servicios.orden_compra WHERE numero_orden = $1 FOR UPDATE`,
      [numeroOrden]
    );
    if (!actual.rows[0]) throw new NotFoundError('Orden de compra no encontrada.');
    if (actual.rows[0].estado !== 'pendiente de aprobación') {
      throw new ConflictError('Solo puede editarse una orden pendiente de aprobación.', 'M3_PURCHASE_ORDER_NOT_EDITABLE');
    }
    await validatePurchaseOrderLines(client, input.id_proveedor, input.items);
    const total = input.items.reduce(
      (sum, item) => sum + item.cantidad_solicitada * Number(item.precio_referencia_capturado),
      0
    ).toFixed(2);
    await client.query(
      `UPDATE g3_servicios.orden_compra
       SET id_proveedor = $2, fecha_entrega_esperada = $3::date, total_estimado = $4::numeric(14,2)
       WHERE numero_orden = $1`,
      [numeroOrden, input.id_proveedor, input.fecha_entrega_esperada, total]
    );
    await client.query(`DELETE FROM g3_servicios.detalle_orden_compra WHERE numero_orden = $1`, [numeroOrden]);
    for (const item of input.items) {
      const purchaseUnit = await resolvePurchaseUnit(client, item.id_articulo, item.id_unidad_medida_compra);
      await client.query(
        `INSERT INTO g3_servicios.detalle_orden_compra (
           id_detalle_orden, numero_orden, id_articulo, id_unidad_medida_compra,
           factor_conversion_stock, cantidad_solicitada, precio_referencia_capturado
         ) VALUES ($1, $2, $3, $4, $5::numeric, $6::numeric(14,3), $7::numeric(12,4))`,
        [crypto.randomUUID(), numeroOrden, item.id_articulo, purchaseUnit.unitId,
         purchaseUnit.factor, item.cantidad_solicitada, item.precio_referencia_capturado]
      );
    }
    return { numero_orden: numeroOrden, estado: 'pendiente de aprobación', total_estimado: total };
  });
}

export async function cancelarOrdenCompraService(ctx: AuthContext, numeroOrden: string, motivo: string) {
  return withTransaction(ctx, async (client) => {
    const result = await client.query<{ numero_orden: string; estado: string }>(
      `UPDATE g3_servicios.orden_compra
       SET estado = 'cancelada', motivo_cancelacion = $2
       WHERE numero_orden = $1 AND estado = 'pendiente de aprobación'
       RETURNING numero_orden, estado`,
      [numeroOrden, motivo]
    );
    if (result.rows[0]) return result.rows[0];
    const exists = await client.query<{ estado: string }>(
      `SELECT estado FROM g3_servicios.orden_compra WHERE numero_orden = $1`, [numeroOrden]
    );
    if (!exists.rows[0]) throw new NotFoundError('Orden de compra no encontrada.');
    throw new ConflictError(
      `La orden está "${exists.rows[0].estado}" y ya no puede cancelarse.`,
      'M3_INVALID_PURCHASE_ORDER_STATE'
    );
  });
}

export async function decidirOrdenCompraService(
  ctx: AuthContext,
  numeroOrden: string,
  decision: 'aprobada' | 'rechazada',
  motivoDecision: string
) {
  return withTransaction(ctx, async (client) => {
    const ocRes = await client.query<{ usuario_creacion: string; estado: string }>(
      `SELECT usuario_creacion, estado
       FROM g3_servicios.orden_compra
       WHERE numero_orden = $1 FOR UPDATE`,
      [numeroOrden]
    );
    const oc = ocRes.rows[0];
    if (!oc) throw new NotFoundError('Orden de compra no encontrada.');
    if (oc.estado !== 'pendiente de aprobación') {
      throw new ConflictError(
        `La orden está "${oc.estado}" y ya no admite aprobación o rechazo.`,
        'M3_INVALID_PURCHASE_ORDER_STATE'
      );
    }

    if (decision === 'aprobada' && [ctx.authUserId, ctx.codigoUsuario].includes(oc.usuario_creacion)) {
      throw new ForbiddenError(
        'Segregación de funciones: quien preparó la orden de compra no puede aprobarla.'
      );
    }

    const upd = await client.query<{ numero_orden: string; estado: string }>(
      `UPDATE g3_servicios.orden_compra
       SET
         estado = $2,
         decision_aprobacion = $2,
         motivo_decision = $3,
         fecha_hora_decision = CURRENT_TIMESTAMP
       WHERE numero_orden = $1
       RETURNING numero_orden, estado`,
      [numeroOrden, decision, motivoDecision]
    );
    return upd.rows[0];
  });
}

export async function enviarOrdenCompraService(ctx: AuthContext, numeroOrden: string, medioEnvio: string) {
  return deliverPurchaseOrderService(
    ctx,
    numeroOrden,
    medioEnvio as 'correo electrónico' | 'portal de proveedor'
  );
}

export async function recibirOrdenCompraService(
  ctx: AuthContext,
  numeroOrden: string,
  input: {
    id_almacen: string;
    numero_guia_factura?: string | null;
    items: Array<{
      id_detalle_orden: string;
      cantidad_aceptada: number;
      cantidad_rechazada: number;
      motivo_rechazo?: string | null;
      costo_unitario: string;
      fecha_vencimiento?: string | null;
    }>;
  }
) {
  const result = await withTransaction(ctx, async (client) => {
    const ocRes = await client.query<{ estado: string }>(
      `SELECT estado FROM g3_servicios.orden_compra WHERE numero_orden = $1 FOR UPDATE`,
      [numeroOrden]
    );
    if (!ocRes.rows[0]) throw new NotFoundError('Orden de compra no encontrada.');
    if (!['enviada', 'parcialmente recibida'].includes(ocRes.rows[0].estado)) {
      throw new ConflictError(
        `La orden está "${ocRes.rows[0].estado}" y no admite recepciones.`,
        'M3_INVALID_PURCHASE_ORDER_STATE'
      );
    }

    const warehouse = await client.query(
      `SELECT 1 FROM g3_servicios.almacen
       WHERE id_almacen = $1 AND estado = 'activo'
       FOR UPDATE`,
      [input.id_almacen]
    );
    if (!warehouse.rows[0]) {
      throw new DomainRuleError('El almacén de recepción no existe, está inactivo o pertenece a otra sede.');
    }

    const idRecepcion = crypto.randomUUID();
    await client.query(
      `INSERT INTO g3_servicios.recepcion_compra (
         id_recepcion, numero_orden, id_almacen, fecha_hora, numero_guia_factura, estado
       ) VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, 'registrada')`,
      [idRecepcion, numeroOrden, input.id_almacen, input.numero_guia_factura ?? null]
    );

    for (const item of input.items) {
      const detRes = await client.query<{
        id_articulo: string;
        cantidad_solicitada: string;
        cantidad_aceptada: string;
        vence: boolean;
        factor_conversion_stock: string;
      }>(
        `SELECT d.id_articulo, aa.vence, d.factor_conversion_stock::text AS factor_conversion_stock,
                d.cantidad_solicitada::text AS cantidad_solicitada,
                COALESCE(SUM(dr.cantidad_aceptada) FILTER (WHERE rc.id_recepcion IS NOT NULL), 0)::text AS cantidad_aceptada
         FROM g3_servicios.detalle_orden_compra d
         JOIN g3_servicios.articulo_almacen aa ON aa.id_articulo = d.id_articulo
         LEFT JOIN g3_servicios.detalle_recepcion dr ON dr.id_detalle_orden = d.id_detalle_orden
         LEFT JOIN g3_servicios.recepcion_compra rc ON rc.id_recepcion = dr.id_recepcion AND rc.estado <> 'anulada'
         WHERE d.id_detalle_orden = $1 AND d.numero_orden = $2
         GROUP BY d.id_articulo, d.cantidad_solicitada, aa.vence, d.factor_conversion_stock`,
        [item.id_detalle_orden, numeroOrden]
      );
      const det = detRes.rows[0];
      if (!det) throw new DomainRuleError('Detalle de orden de compra no corresponde a la orden.');
      const pendiente = Number(det.cantidad_solicitada) - Number(det.cantidad_aceptada);
      if (item.cantidad_aceptada > pendiente + 1e-9) {
        throw new DomainRuleError(
          `La cantidad aceptada supera el saldo pendiente (${pendiente}) de la línea.`,
          'M3_PURCHASE_RECEIPT_EXCEEDS_PENDING'
        );
      }
      if (item.cantidad_aceptada + item.cantidad_rechazada > pendiente + 1e-9) {
        throw new DomainRuleError(
          `La cantidad recibida supera el saldo pendiente (${pendiente}) de la línea.`,
          'M3_PURCHASE_RECEIPT_EXCEEDS_PENDING'
        );
      }
      if (det.vence && item.cantidad_aceptada > 0 && !item.fecha_vencimiento) {
        throw new DomainRuleError('Los artículos perecibles requieren fecha de vencimiento en la recepción.');
      }

      let idLote: string | null = null;
      const acceptedStock = Number((item.cantidad_aceptada * Number(det.factor_conversion_stock)).toFixed(3));
      if (item.cantidad_aceptada > 0) {
        idLote = crypto.randomUUID();
        await client.query(
          `INSERT INTO g3_servicios.lote_articulo (
             id_lote, id_articulo, id_almacen, fecha_vencimiento, cantidad_disponible, costo_unitario
           ) VALUES ($1, $2, $3, $4::date, $5, $6::numeric(12,4))`,
          [idLote, det.id_articulo, input.id_almacen, item.fecha_vencimiento ?? null, acceptedStock,
           (Number(item.costo_unitario) / Number(det.factor_conversion_stock)).toFixed(4)]
        );

        const stockRes = await client.query<{ total: string }>(
          `SELECT COALESCE(SUM(cantidad_disponible), 0)::text AS total
           FROM g3_servicios.lote_articulo WHERE id_articulo = $1`,
          [det.id_articulo]
        );
        await client.query(
          `INSERT INTO g3_servicios.movimiento_inventario (
             id_movimiento, id_articulo, id_lote, tipo_movimiento, cantidad, signo,
             fecha_hora, saldo_posterior, motivo, id_origen, modulo_origen, costo_unitario
           ) VALUES ($1, $2, $3, 'Recepción de compra', $4, 'entrada', CURRENT_TIMESTAMP, $5, $6, $7, 'Compras', $8::numeric(12,4))`,
          [
            crypto.randomUUID(),
            det.id_articulo,
            idLote,
            acceptedStock,
            stockRes.rows[0]?.total ?? item.cantidad_aceptada,
            `Recepción OC ${numeroOrden}`,
            idRecepcion,
            (Number(item.costo_unitario) / Number(det.factor_conversion_stock)).toFixed(4),
          ]
        );
      }

      const recibida = item.cantidad_aceptada + item.cantidad_rechazada;
      await client.query(
        `INSERT INTO g3_servicios.detalle_recepcion (
           id_detalle_recepcion, id_recepcion, id_detalle_orden, id_lote,
           cantidad_recibida, cantidad_aceptada, cantidad_aceptada_stock,
           cantidad_rechazada, motivo_rechazo, costo_unitario
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::numeric(12,4))`,
        [
          crypto.randomUUID(),
          idRecepcion,
          item.id_detalle_orden,
          idLote,
          recibida,
          item.cantidad_aceptada,
          acceptedStock,
          item.cantidad_rechazada,
          item.motivo_rechazo ?? null,
          item.costo_unitario,
        ]
      );
    }

    const pendienteRes = await client.query<{ pendientes: string }>(
      `SELECT COUNT(*)::text AS pendientes
       FROM g3_servicios.detalle_orden_compra d
       WHERE d.numero_orden = $1
         AND d.cantidad_solicitada > COALESCE((
           SELECT SUM(dr.cantidad_aceptada)
           FROM g3_servicios.detalle_recepcion dr
           JOIN g3_servicios.recepcion_compra rc ON rc.id_recepcion = dr.id_recepcion
           WHERE dr.id_detalle_orden = d.id_detalle_orden AND rc.estado <> 'anulada'
         ), 0)`,
      [numeroOrden]
    );
    const nextEstado = Number(pendienteRes.rows[0]?.pendientes ?? 0) > 0 ? 'parcialmente recibida' : 'completada';
    await client.query(
      `UPDATE g3_servicios.orden_compra SET estado = $2 WHERE numero_orden = $1`,
      [numeroOrden, nextEstado]
    );

    await registrarEnvioPendiente(
      client,
      'Facturación y Finanzas',
      'costo de compra',
      idRecepcion
    );

    return { id_recepcion: idRecepcion, numero_orden: numeroOrden, estado: nextEstado };
  });
  try {
    return { ...result, integracion: await procesarEnviosExternosService(ctx, result.id_recepcion) };
  } catch (error) {
    return {
      ...result,
      integracion: {
        estado: 'pendiente',
        mensaje: error instanceof Error ? error.message : 'El costo de compra quedó pendiente de integración.',
      },
    };
  }
}

export async function anularRecepcionCompraService(
  ctx: AuthContext,
  numeroOrden: string,
  idRecepcion: string,
  motivo: string
) {
  const result = await withTransaction(ctx, async (client) => {
    const receiptRes = await client.query<{ estado: string }>(
      `SELECT estado FROM g3_servicios.recepcion_compra
       WHERE id_recepcion = $1 AND numero_orden = $2
       FOR UPDATE`,
      [idRecepcion, numeroOrden]
    );
    const receipt = receiptRes.rows[0];
    if (!receipt) throw new NotFoundError('Recepción de compra no encontrada.');
    if (receipt.estado === 'anulada') {
      return { id_recepcion: idRecepcion, numero_orden: numeroOrden, estado: 'anulada' };
    }
    const details = await client.query<{
      id_articulo: string;
      id_lote: string | null;
      cantidad_aceptada: string;
    }>(
      `SELECT d.id_articulo, dr.id_lote,
              COALESCE(dr.cantidad_aceptada_stock, dr.cantidad_aceptada)::text AS cantidad_aceptada
       FROM g3_servicios.detalle_recepcion dr
       JOIN g3_servicios.detalle_orden_compra d ON d.id_detalle_orden = dr.id_detalle_orden
       WHERE dr.id_recepcion = $1 AND dr.cantidad_aceptada > 0`,
      [idRecepcion]
    );
    for (const detail of details.rows) {
      await aplicarMovimientoStock(client, {
        id_articulo: detail.id_articulo,
        id_lote: detail.id_lote,
        tipo_movimiento: 'Anulación recepción',
        signo: 'salida',
        cantidad: Number(detail.cantidad_aceptada),
        motivo,
        id_origen: idRecepcion,
        modulo_origen: 'Compras',
      });
    }
    await client.query(
      `UPDATE g3_servicios.recepcion_compra
       SET estado = 'anulada', motivo_anulacion = $2
       WHERE id_recepcion = $1`,
      [idRecepcion, motivo]
    );
    const accepted = await client.query<{ total: string }>(
      `SELECT COALESCE(SUM(dr.cantidad_aceptada), 0)::text AS total
       FROM g3_servicios.detalle_recepcion dr
       JOIN g3_servicios.recepcion_compra rc ON rc.id_recepcion = dr.id_recepcion
       WHERE rc.numero_orden = $1 AND rc.estado <> 'anulada'`,
      [numeroOrden]
    );
    const nextOrderState = Number(accepted.rows[0]?.total ?? 0) > 0 ? 'parcialmente recibida' : 'enviada';
    await client.query(
      `UPDATE g3_servicios.orden_compra SET estado = $2 WHERE numero_orden = $1`,
      [numeroOrden, nextOrderState]
    );
    await registrarEnvioPendiente(
      client,
      'Facturación y Finanzas',
      'anulación de compra',
      idRecepcion
    );
    return { id_recepcion: idRecepcion, numero_orden: numeroOrden, estado: 'anulada', estado_orden: nextOrderState };
  });
  try {
    return { ...result, integracion: await procesarEnviosExternosService(ctx, idRecepcion) };
  } catch (error) {
    return {
      ...result,
      integracion: {
        estado: 'pendiente',
        mensaje: error instanceof Error ? error.message : 'La anulación de compra quedó pendiente de integración.',
      },
    };
  }
}
