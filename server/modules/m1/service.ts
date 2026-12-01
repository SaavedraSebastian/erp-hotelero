import type { PoolClient } from 'pg';
import { withReadOnlyClient, withTransaction } from '../../shared/database/transaction.ts';
import { ConflictError, DomainRuleError, NotFoundError } from '../../shared/errors/app-error.ts';
import { buildPaginatedResponse } from '../../shared/pagination/index.ts';
import { maskDocument, maskEmail, maskPhone } from '../../shared/privacy/masking.ts';
import type { AuthContext, PaginationParams } from '../../shared/types/context.ts';
import { findPendingHighAlert } from '../m4/financial-controls.ts';
import { PERMISSIONS } from '../seguridad/permissions.ts';
import * as repo from './repository.ts';

type AcompananteInput = {
  tipo_documento: string;
  numero_documento: string;
  nombres: string;
  apellidos: string;
};

type ReservaWriteInput = {
  id_huesped: string;
  id_tarifa: string;
  id_canal_reserva: string;
  fecha_ingreso: string;
  fecha_salida: string;
  cantidad_huespedes: number;
  habitaciones: Array<{ id_habitacion: string; cantidad_huespedes: number }>;
  observaciones?: string | null;
  acompanantes?: AcompananteInput[];
};

/** Escribe el catálogo de acompañantes de una reserva (el titular no va aquí). */
async function insertAcompanantesReserva(
  client: PoolClient,
  idReserva: string,
  acompanantes: AcompananteInput[]
) {
  for (const comp of acompanantes) {
    await client.query(
      `INSERT INTO g1_reservas.acompanante_reserva (
         id_reserva, tipo_documento, numero_documento, nombres, apellidos
       ) VALUES ($1::bigint, $2, $3, $4, $5)`,
      [idReserva, comp.tipo_documento, comp.numero_documento, comp.nombres, comp.apellidos]
    );
  }
}

function normalizarAcompanante(comp: AcompananteInput) {
  return {
    tipo_documento: comp.tipo_documento,
    numero_documento: comp.numero_documento,
    nombres: comp.nombres.trim(),
    apellidos: comp.apellidos.trim(),
  };
}

async function enqueuePublishedStayEvent(
  client: PoolClient,
  ctx: AuthContext,
  tipoEvento: 'ReservaConfirmada' | 'CheckIn' | 'CheckOut',
  idEntidad: string,
  payload: Record<string, unknown>
) {
  await client.query(
    `INSERT INTO integracion.evento_outbox (
       id_correlacion, modulo_origen, tipo_evento, entidad, id_entidad, payload,
       estado, numero_intentos, fecha_publicacion
     ) VALUES (
       gen_random_uuid(), 'M1', $1, 'RESERVA', $2, $3::jsonb,
       'PUBLICADO', 1, CURRENT_TIMESTAMP
     )
     ON CONFLICT (tipo_evento, id_entidad)
       WHERE tipo_evento IN ('ReservaConfirmada', 'CheckIn', 'CheckOut')
     DO NOTHING`,
    [
      tipoEvento,
      idEntidad,
      JSON.stringify({
        version: 1,
        moduloOrigen: 'M1',
        sedeId: ctx.sedeId,
        fechaHora: new Date().toISOString(),
        ...payload,
      }),
    ]
  );
}

async function validateReservationWrite(
  client: PoolClient,
  input: ReservaWriteInput,
  excludeReservationId?: string
) {
  const uniqueRoomIds = [...new Set(input.habitaciones.map((h) => h.id_habitacion))];
  if (uniqueRoomIds.length !== input.habitaciones.length) {
    throw new DomainRuleError('Una habitación no puede repetirse dentro de la misma reserva.');
  }
  const assignedGuests = input.habitaciones.reduce((total, room) => total + room.cantidad_huespedes, 0);
  if (assignedGuests !== input.cantidad_huespedes) {
    throw new DomainRuleError('La suma de huéspedes asignados a las habitaciones debe coincidir con el total de la reserva.');
  }

  const guest = await client.query(
    `SELECT id_huesped FROM g1_reservas.huesped WHERE id_huesped = $1::bigint`,
    [input.id_huesped]
  );
  if (!guest.rows[0]) throw new DomainRuleError('El huésped titular no existe en la sede activa.');

  const tarifaRes = await client.query<{
    id_tarifa: string;
    id_tipo_habitacion: string;
    id_canal_reserva: string;
    precio_base: string;
    factor_ajuste: string;
  }>(
    `SELECT t.id_tarifa::text AS id_tarifa,
            t.id_tipo_habitacion::text AS id_tipo_habitacion,
            t.id_canal_reserva::text AS id_canal_reserva,
            t.precio_base::text AS precio_base,
            tmp.factor_ajuste::text AS factor_ajuste
     FROM g1_reservas.tarifa t
     JOIN g1_reservas.temporada tmp ON tmp.id_temporada = t.id_temporada
     JOIN g1_reservas.canal_reserva cr ON cr.id_canal_reserva = t.id_canal_reserva
     WHERE t.id_tarifa = $1::bigint
       AND t.estado = 'ACTIVA'
       AND tmp.estado = 'ACTIVA'
       AND cr.estado = 'ACTIVO'
       AND $2::date >= t.fecha_inicio
       AND ($3::date - 1) <= t.fecha_fin`,
    [input.id_tarifa, input.fecha_ingreso, input.fecha_salida]
  );
  const tarifa = tarifaRes.rows[0];
  if (!tarifa) throw new DomainRuleError('La tarifa no está activa o no cubre toda la estadía.');
  if (tarifa.id_canal_reserva !== input.id_canal_reserva) {
    throw new DomainRuleError('El canal seleccionado no corresponde a la tarifa indicada.');
  }

  const rooms = await client.query<{
    id_habitacion: string;
    numero: string;
    id_tipo_habitacion: string;
    capacidad: number;
    estado_registro: string;
    estado_fisico: string | null;
  }>(
    `SELECT h.id_habitacion::text AS id_habitacion, h.numero,
            h.id_tipo_habitacion::text AS id_tipo_habitacion,
            th.capacidad, h.estado_registro, vea.id_estado AS estado_fisico
     FROM g1_reservas.habitacion h
     JOIN g1_reservas.tipo_habitacion th ON th.id_tipo_habitacion = h.id_tipo_habitacion
     LEFT JOIN g2_housekeeping.v_estado_actual vea ON vea.id_habitacion = h.id_habitacion
     WHERE h.id_habitacion = ANY($1::bigint[])
     FOR UPDATE OF h`,
    [uniqueRoomIds]
  );
  if (rooms.rows.length !== uniqueRoomIds.length) {
    throw new DomainRuleError('Una o más habitaciones no existen en la sede activa.');
  }
  const requestedById = new Map(input.habitaciones.map((room) => [room.id_habitacion, room]));
  for (const room of rooms.rows) {
    if (room.estado_registro !== 'ACTIVA') {
      throw new DomainRuleError(`La habitación ${room.numero} está inactiva.`);
    }
    if (room.id_tipo_habitacion !== tarifa.id_tipo_habitacion) {
      throw new DomainRuleError(`La tarifa seleccionada no corresponde al tipo de la habitación ${room.numero}.`);
    }
    if (room.estado_fisico === 'FSV') {
      throw new DomainRuleError(`La habitación ${room.numero} está fuera de servicio.`);
    }
    if ((requestedById.get(room.id_habitacion)?.cantidad_huespedes ?? 0) > room.capacidad) {
      throw new DomainRuleError(`La cantidad de huéspedes supera la capacidad de la habitación ${room.numero}.`);
    }
  }

  const overlapRes = await client.query<{ numero: string }>(
    `SELECT hab.numero
     FROM g1_reservas.detalle_reserva dr
     JOIN g1_reservas.reserva r ON r.id_reserva = dr.id_reserva
     JOIN g1_reservas.habitacion hab ON hab.id_habitacion = dr.id_habitacion
     WHERE dr.id_habitacion = ANY($1::bigint[])
       AND r.estado NOT IN ('CANCELADA', 'NO_SHOW', 'FINALIZADA', 'CHECK_OUT')
       AND r.fecha_ingreso < $3::date
       AND r.fecha_salida > $2::date
       AND ($4::bigint IS NULL OR r.id_reserva <> $4::bigint)
     LIMIT 1`,
    [uniqueRoomIds, input.fecha_ingreso, input.fecha_salida, excludeReservationId ?? null]
  );
  if (overlapRes.rows[0]) {
    throw new ConflictError(`La habitación ${overlapRes.rows[0].numero} ya tiene una reserva activa en ese rango de fechas.`);
  }

  return {
    precioNoche: (Number(tarifa.precio_base) * Number(tarifa.factor_ajuste)).toFixed(2),
  };
}

export async function getHabitacionesService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listHabitaciones(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function getHuespedesService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listHuespedes(client, params), ctx);
  const masked = rows.map((g) => ({
    ...g,
    numero_documento: maskDocument(g.numero_documento, ctx.canViewFullPII),
    correo: maskEmail(g.correo, ctx.canViewFullPII),
    telefono: maskPhone(g.telefono, ctx.canViewFullPII),
  }));
  return buildPaginatedResponse(masked, total, params.page, params.pageSize);
}

export async function createHuespedService(
  ctx: AuthContext,
  input: Parameters<typeof repo.insertHuesped>[1]
) {
  return withTransaction(ctx, (client) => repo.insertHuesped(client, input));
}

export async function updateHuespedService(
  ctx: AuthContext,
  idHuesped: string,
  input: Parameters<typeof repo.updateHuesped>[2]
) {
  const updated = await withTransaction(ctx, (client) => repo.updateHuesped(client, idHuesped, input));
  if (!updated) {
    throw new NotFoundError('Huésped no encontrado.');
  }
  return updated;
}

export async function getTarifasService(ctx: AuthContext, opts: { soloVigentes?: boolean } = {}) {
  const rows = await withReadOnlyClient((client) => repo.listTarifas(client, opts), ctx);
  return { data: rows };
}

export async function getTarifasPaginadoService(ctx: AuthContext, params: PaginationParams, soloVigentes = false) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listTarifasPaginado(client, params, soloVigentes), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function getReservasService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listReservas(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function getAcompanantesService(ctx: AuthContext, idReserva: string) {
  const rows = await withReadOnlyClient((client) => repo.listAcompanantes(client, idReserva), ctx);
  return { data: rows };
}

export async function replaceAcompanantesService(
  ctx: AuthContext,
  idReserva: string,
  acompanantes: AcompananteInput[]
) {
  const rows = await withTransaction(
    ctx,
    async (client) => {
      const existe = await client.query<{ id_reserva: string; cantidad_huespedes: number }>(
        `SELECT id_reserva::text AS id_reserva, cantidad_huespedes
           FROM g1_reservas.reserva
          WHERE id_reserva = $1::bigint`,
        [idReserva]
      );
      if (!existe.rows[0]) throw new NotFoundError('Reserva no encontrada.');
      if (acompanantes.length !== existe.rows[0].cantidad_huespedes - 1) {
        throw new DomainRuleError('Registra un acompañante por cada huésped adicional al titular.');
      }

      await client.query(`DELETE FROM g1_reservas.acompanante_reserva WHERE id_reserva = $1::bigint`, [idReserva]);
      await insertAcompanantesReserva(client, idReserva, acompanantes);
      return repo.listAcompanantes(client, idReserva);
    },
    { serializable: true }
  );
  return { data: rows };
}

export async function createReservaService(
  ctx: AuthContext,
  input: ReservaWriteInput
) {
  return withTransaction(
    ctx,
    async (client) => {
      const { precioNoche } = await validateReservationWrite(client, input);

      const reservaInsert = await client.query<{ id_reserva: string; estado: string }>(
        `INSERT INTO g1_reservas.reserva (
           id_huesped, id_tarifa, id_canal_reserva,
           fecha_ingreso, fecha_salida, cantidad_huespedes, estado, observaciones
         ) VALUES ($1::bigint, $2::bigint, $3::bigint, $4::date, $5::date, $6, 'CONFIRMADA', $7)
         RETURNING id_reserva::text AS id_reserva, estado`,
        [
          input.id_huesped,
          input.id_tarifa,
          input.id_canal_reserva,
          input.fecha_ingreso,
          input.fecha_salida,
          input.cantidad_huespedes,
          input.observaciones ?? null,
        ]
      );
      const idReserva = reservaInsert.rows[0].id_reserva;

      await insertAcompanantesReserva(client, idReserva, input.acompanantes ?? []);

      for (const hab of input.habitaciones) {
        await client.query(
          `INSERT INTO g1_reservas.detalle_reserva (
             id_reserva, id_habitacion, precio_noche, cantidad_huespedes
           ) VALUES ($1::bigint, $2::bigint, $3::numeric(12,2), $4)`,
          [idReserva, hab.id_habitacion, precioNoche, hab.cantidad_huespedes]
        );
      }

      await client.query(
        `INSERT INTO g1_reservas.historial_reserva (
           id_reserva, accion, valores_nuevos, usuario, modulo_origen
         ) VALUES ($1::bigint, 'CREACION_RESERVA', $2::jsonb, $3, 'G1')`,
        [
          idReserva,
          JSON.stringify({
            estado: 'CONFIRMADA',
            fecha_ingreso: input.fecha_ingreso,
            fecha_salida: input.fecha_salida,
            precio_noche: precioNoche,
            habitaciones: input.habitaciones,
            acompanantes_registrados: (input.acompanantes ?? []).length,
          }),
          ctx.codigoUsuario,
        ]
      );

      await enqueuePublishedStayEvent(client, ctx, 'ReservaConfirmada', idReserva, {
        idReserva,
        idHuesped: input.id_huesped,
        fechaIngreso: input.fecha_ingreso,
        fechaSalida: input.fecha_salida,
        habitaciones: input.habitaciones.map((room) => room.id_habitacion),
      });

      return {
        id_reserva: idReserva,
        estado: reservaInsert.rows[0].estado,
        precio_noche: precioNoche,
      };
    },
    { serializable: true }
  );
}

export async function updateReservaService(
  ctx: AuthContext,
  idReserva: string,
  input: ReservaWriteInput & { motivo: string }
) {
  return withTransaction(
    ctx,
    async (client) => {
      const current = await client.query<{
        id_huesped: string;
        id_tarifa: string;
        id_canal_reserva: string;
        fecha_ingreso: string;
        fecha_salida: string;
        cantidad_huespedes: number;
        estado: string;
        observaciones: string | null;
      }>(
        `SELECT r.id_huesped::text, r.id_tarifa::text, r.id_canal_reserva::text,
                r.fecha_ingreso::text, r.fecha_salida::text, r.cantidad_huespedes,
                r.estado, r.observaciones
         FROM g1_reservas.reserva r
         WHERE r.id_reserva = $1::bigint
         FOR UPDATE OF r`,
        [idReserva]
      );
      const previous = current.rows[0];
      if (!previous) throw new NotFoundError('Reserva no encontrada.');
      if (!['PENDIENTE', 'CONFIRMADA'].includes(previous.estado)) {
        throw new DomainRuleError(`La reserva en estado ${previous.estado} ya no puede modificarse.`);
      }
      const previousDetails = await client.query(
        `SELECT id_detalle_reserva::text, id_habitacion::text,
                precio_noche::text, cantidad_huespedes
         FROM g1_reservas.detalle_reserva
         WHERE id_reserva = $1::bigint
         ORDER BY id_detalle_reserva`,
        [idReserva]
      );

      const { precioNoche } = await validateReservationWrite(client, input, idReserva);
      await client.query(
        `UPDATE g1_reservas.reserva
         SET id_huesped = $2::bigint,
             id_tarifa = $3::bigint,
             id_canal_reserva = $4::bigint,
             fecha_ingreso = $5::date,
             fecha_salida = $6::date,
             cantidad_huespedes = $7,
             observaciones = $8
         WHERE id_reserva = $1::bigint`,
        [
          idReserva,
          input.id_huesped,
          input.id_tarifa,
          input.id_canal_reserva,
          input.fecha_ingreso,
          input.fecha_salida,
          input.cantidad_huespedes,
          input.observaciones ?? null,
        ]
      );
      await client.query(`DELETE FROM g1_reservas.detalle_reserva WHERE id_reserva = $1::bigint`, [idReserva]);
      for (const room of input.habitaciones) {
        await client.query(
          `INSERT INTO g1_reservas.detalle_reserva (
             id_reserva, id_habitacion, precio_noche, cantidad_huespedes
           ) VALUES ($1::bigint, $2::bigint, $3::numeric(12,2), $4)`,
          [idReserva, room.id_habitacion, precioNoche, room.cantidad_huespedes]
        );
      }

      const nextValues = {
        id_huesped: input.id_huesped,
        id_tarifa: input.id_tarifa,
        id_canal_reserva: input.id_canal_reserva,
        fecha_ingreso: input.fecha_ingreso,
        fecha_salida: input.fecha_salida,
        cantidad_huespedes: input.cantidad_huespedes,
        observaciones: input.observaciones ?? null,
        precio_noche: precioNoche,
        habitaciones: input.habitaciones,
      };
      await client.query(
        `INSERT INTO g1_reservas.historial_reserva (
           id_reserva, accion, valores_anteriores, valores_nuevos, usuario, modulo_origen
         ) VALUES ($1::bigint, 'MODIFICACION_RESERVA', $2::jsonb, $3::jsonb, $4, 'G1')`,
        [
          idReserva,
          JSON.stringify({ ...previous, habitaciones: previousDetails.rows }),
          JSON.stringify({ ...nextValues, motivo: input.motivo }),
          ctx.codigoUsuario,
        ]
      );

      return { id_reserva: idReserva, estado: previous.estado, ...nextValues };
    },
    { serializable: true }
  );
}

export async function updateReservaEstadoService(
  ctx: AuthContext,
  idReserva: string,
  nuevoEstado: 'CANCELADA' | 'NO_SHOW',
  motivo: string
) {
  return withTransaction(ctx, async (client) => {
    const current = await client.query<{ estado: string }>(
      `SELECT estado FROM g1_reservas.reserva WHERE id_reserva = $1::bigint FOR UPDATE`,
      [idReserva]
    );
    const row = current.rows[0];
    if (!row) throw new NotFoundError('Reserva no encontrada.');
    if (['CHECK_IN', 'FINALIZADA', 'CANCELADA'].includes(row.estado)) {
      throw new DomainRuleError(`La reserva en estado ${row.estado} no puede pasar a ${nuevoEstado}.`);
    }

    await client.query(
      `UPDATE g1_reservas.reserva SET estado = $2 WHERE id_reserva = $1::bigint`,
      [idReserva, nuevoEstado]
    );
    await client.query(
      `INSERT INTO g1_reservas.historial_reserva (
         id_reserva, accion, valores_anteriores, valores_nuevos, usuario, modulo_origen
       ) VALUES ($1::bigint, $2, $3::jsonb, $4::jsonb, $5, 'G1')`,
      [
        idReserva,
        `CAMBIO_ESTADO_${nuevoEstado}`,
        JSON.stringify({ estado: row.estado }),
        JSON.stringify({ estado: nuevoEstado, motivo }),
        ctx.codigoUsuario,
      ]
    );
    return { id_reserva: idReserva, estado: nuevoEstado };
  });
}

export async function performCheckInService(
  ctx: AuthContext,
  idReserva: string,
  input: {
    id_detalle_reserva: string;
    id_habitacion?: string;
    observaciones?: string | null;
    acompanantes: Array<{
      tipo_documento: string;
      numero_documento: string;
      nombres: string;
      apellidos: string;
    }>;
  }
) {
  return withTransaction(
    ctx,
    async (client) => {
      const detRes = await client.query<{
        id_detalle_reserva: string;
        id_reserva: string;
        id_habitacion: string;
        id_tipo_habitacion: string;
        precio_noche: string;
        cantidad_huespedes: number;
        id_huesped: string;
        fecha_ingreso: string;
        fecha_salida: string;
        reserva_estado: string;
      }>(
        `SELECT
           dr.id_detalle_reserva::text AS id_detalle_reserva,
           dr.id_reserva::text AS id_reserva,
           dr.id_habitacion::text AS id_habitacion,
           hab.id_tipo_habitacion::text AS id_tipo_habitacion,
           dr.precio_noche::text AS precio_noche,
           dr.cantidad_huespedes,
           r.id_huesped::text AS id_huesped,
           r.fecha_ingreso::text AS fecha_ingreso,
           r.fecha_salida::text AS fecha_salida,
           r.estado AS reserva_estado
         FROM g1_reservas.detalle_reserva dr
         JOIN g1_reservas.reserva r ON r.id_reserva = dr.id_reserva
         JOIN g1_reservas.habitacion hab ON hab.id_habitacion = dr.id_habitacion
         WHERE dr.id_detalle_reserva = $1::bigint AND dr.id_reserva = $2::bigint
         FOR UPDATE OF dr, r`,
        [input.id_detalle_reserva, idReserva]
      );
      const detalle = detRes.rows[0];
      if (!detalle) {
        throw new NotFoundError('No se encontró el detalle de reserva indicado.');
      }
      if (!['CONFIRMADA', 'CHECK_IN'].includes(detalle.reserva_estado)) {
        throw new DomainRuleError(`La reserva en estado ${detalle.reserva_estado} no puede realizar check-in.`);
      }
      const existingStay = await client.query(
        `SELECT 1 FROM g1_reservas.estadia WHERE id_detalle_reserva = $1::bigint LIMIT 1`,
        [detalle.id_detalle_reserva]
      );
      if (existingStay.rows[0]) throw new ConflictError('La habitación seleccionada ya tiene una estadía registrada.');

      const targetHabitacion = input.id_habitacion ?? detalle.id_habitacion;
      const hkStateRes = await client.query<{
        id_estado: string | null;
        id_tipo_habitacion: string;
        capacidad: number;
        estado_registro: string;
      }>(
        `SELECT vea.id_estado, h.id_tipo_habitacion::text AS id_tipo_habitacion,
                th.capacidad, h.estado_registro
         FROM g1_reservas.habitacion h
         JOIN g1_reservas.tipo_habitacion th ON th.id_tipo_habitacion = h.id_tipo_habitacion
         LEFT JOIN g2_housekeeping.v_estado_actual vea ON vea.id_habitacion = h.id_habitacion
         WHERE h.id_habitacion = $1::bigint`,
        [targetHabitacion]
      );
      const targetRoom = hkStateRes.rows[0];
      if (!targetRoom || targetRoom.estado_registro !== 'ACTIVA') {
        throw new DomainRuleError('La habitación seleccionada no existe o está inactiva.');
      }
      if (targetRoom.id_tipo_habitacion !== detalle.id_tipo_habitacion) {
        throw new DomainRuleError('La habitación alternativa debe pertenecer al mismo tipo reservado.');
      }
      if (detalle.cantidad_huespedes > targetRoom.capacidad) {
        throw new DomainRuleError('La habitación alternativa no tiene capacidad suficiente.');
      }
      const hkState = targetRoom.id_estado ?? 'DIS';
      if (hkState !== 'DIS') {
        throw new DomainRuleError(
          `Check-in bloqueado: la habitación está en estado Housekeeping "${hkState}" (debe estar Disponible/Inspeccionada).`
        );
      }

      const targetOverlap = await client.query(
        `SELECT 1
         FROM g1_reservas.detalle_reserva dr
         JOIN g1_reservas.reserva r ON r.id_reserva = dr.id_reserva
         WHERE dr.id_habitacion = $1::bigint
           AND r.id_reserva <> $2::bigint
           AND r.estado NOT IN ('CANCELADA', 'NO_SHOW', 'FINALIZADA', 'CHECK_OUT')
           AND r.fecha_ingreso < $4::date
           AND r.fecha_salida > $3::date
         LIMIT 1`,
        [targetHabitacion, idReserva, detalle.fecha_ingreso, detalle.fecha_salida]
      );
      if (targetOverlap.rows[0]) {
        throw new ConflictError('La habitación alternativa tiene otra reserva activa en ese rango de fechas.');
      }

      if (targetHabitacion !== detalle.id_habitacion) {
        await client.query(
          `UPDATE g1_reservas.detalle_reserva SET id_habitacion = $2::bigint WHERE id_detalle_reserva = $1::bigint`,
          [detalle.id_detalle_reserva, targetHabitacion]
        );
      }

      const estadiaRes = await client.query<{ id_estadia: string }>(
        `INSERT INTO g1_reservas.estadia (
           id_detalle_reserva, id_reserva, id_habitacion, estado, observaciones
         ) VALUES ($1::bigint, $2::bigint, $3::bigint, 'EN_CURSO', $4)
         RETURNING id_estadia::text AS id_estadia`,
        [detalle.id_detalle_reserva, idReserva, targetHabitacion, input.observaciones ?? null]
      );
      const idEstadia = estadiaRes.rows[0].id_estadia;

      // Los acompañantes pueden venir de dos lados: los registrados al crear la
      // reserva y los indicados en este check-in. Se fusionan sin duplicar por
      // tipo y número de documento (la tabla no tiene restricción única).
      const preRegistros = await client.query<AcompananteInput>(
        `SELECT tipo_documento, numero_documento, nombres, apellidos
           FROM g1_reservas.acompanante_reserva
          WHERE id_reserva = $1::bigint`,
        [idReserva]
      );
      const vistos = new Set<string>();
      const acompanantes = [
        ...preRegistros.rows.map(normalizarAcompanante),
        ...input.acompanantes.map(normalizarAcompanante),
      ];
      for (const comp of acompanantes) {
        const clave = `${comp.tipo_documento}|${comp.numero_documento}`;
        if (vistos.has(clave)) continue;
        vistos.add(clave);
        await client.query(
          `INSERT INTO g1_reservas.acompanante (
             id_estadia, tipo_documento, numero_documento, nombres, apellidos
           ) VALUES ($1::bigint, $2, $3, $4, $5)`,
          [idEstadia, comp.tipo_documento, comp.numero_documento, comp.nombres, comp.apellidos]
        );
      }

      await client.query(
        `UPDATE g1_reservas.reserva SET estado = 'CHECK_IN' WHERE id_reserva = $1::bigint`,
        [idReserva]
      );

      // Transición en G2: DIS -> OCU si tiene historial previo o registro inicial
      await client.query(
        `INSERT INTO g2_housekeeping.cambio_estado_habitacion (
           id_habitacion, id_estado_anterior, id_estado_nuevo, origen, motivo
         ) VALUES (
           $1::bigint,
           (SELECT id_estado FROM g2_housekeeping.v_estado_actual WHERE id_habitacion = $1::bigint),
           'OCU',
           'Manual',
           $2
         )`,
        [targetHabitacion, `Check-in estadía #${idEstadia}`]
      );

      // Apertura de cuenta en G4 (respetando ux_cuenta_reserva)
      await client.query(
        `INSERT INTO g4_finanzas.cuenta (id_huesped, id_reserva, id_habitacion, saldo_pendiente, estado)
         VALUES ($1::bigint, $2::bigint, $3::bigint, 0, 'ACTIVA')
         ON CONFLICT (id_reserva) WHERE id_reserva IS NOT NULL DO NOTHING`,
        [detalle.id_huesped, idReserva, targetHabitacion]
      );

      await client.query(
        `INSERT INTO g1_reservas.historial_reserva (
           id_reserva, accion, valores_nuevos, usuario, modulo_origen
         ) VALUES ($1::bigint, 'CHECK_IN', $2::jsonb, $3, 'G1')`,
        [idReserva, JSON.stringify({ id_estadia: idEstadia, id_habitacion: targetHabitacion }), ctx.codigoUsuario]
      );

      await enqueuePublishedStayEvent(client, ctx, 'CheckIn', idReserva, {
        idReserva,
        idEstadia,
        idHabitacion: targetHabitacion,
        idHuesped: detalle.id_huesped,
        fechaIngreso: detalle.fecha_ingreso,
        fechaSalida: detalle.fecha_salida,
      });

      return { id_estadia: idEstadia, id_reserva: idReserva, id_habitacion: targetHabitacion, estado: 'EN_CURSO' };
    },
    { serializable: true }
  );
}

export async function performCheckOutService(
  ctx: AuthContext,
  idEstadia: string,
  input: {
    observaciones?: string | null;
    autorizar_saldo_pendiente: boolean;
    motivo_autorizacion?: string | null;
    fecha_vencimiento_cxc?: string | null;
  }
) {
  return withTransaction(ctx, async (client) => {
    const estRes = await client.query<{
      id_estadia: string;
      id_detalle_reserva: string;
      id_reserva: string;
      id_habitacion: string;
      estado: string;
    }>(
      `SELECT
         id_estadia::text AS id_estadia,
         id_detalle_reserva::text AS id_detalle_reserva,
         id_reserva::text AS id_reserva,
         id_habitacion::text AS id_habitacion,
         estado
       FROM g1_reservas.estadia
       WHERE id_estadia = $1::bigint
       FOR UPDATE`,
      [idEstadia]
    );
    const estadia = estRes.rows[0];
    if (!estadia) throw new NotFoundError('Estadía no encontrada.');
    if (estadia.estado !== 'EN_CURSO') {
      throw new DomainRuleError(`La estadía ya se encuentra en estado ${estadia.estado}.`);
    }

    const pendingRooms = await client.query(
      `SELECT 1
       FROM g1_reservas.detalle_reserva dr
       WHERE dr.id_reserva = $1::bigint
         AND dr.id_detalle_reserva <> $2::bigint
         AND NOT EXISTS (
           SELECT 1 FROM g1_reservas.estadia e
           WHERE e.id_detalle_reserva = dr.id_detalle_reserva
             AND e.estado = 'FINALIZADA'
         )
       LIMIT 1`,
      [estadia.id_reserva, estadia.id_detalle_reserva]
    );
    const finalCheckout = !pendingRooms.rows[0];

    const cuentaRes = finalCheckout ? await client.query<{
      id_cuenta: string;
      saldo_pendiente: string;
      estado: string;
      huesped_nombre: string;
    }>(
      `SELECT c.id_cuenta, c.saldo_pendiente::text AS saldo_pendiente, c.estado,
              concat_ws(' ', h.nombres, h.apellidos) AS huesped_nombre
       FROM g4_finanzas.cuenta c
       JOIN g1_reservas.huesped h ON h.id_huesped = c.id_huesped
       WHERE c.id_reserva = $1::bigint
       FOR UPDATE`,
      [estadia.id_reserva]
    ) : { rows: [] as Array<{ id_cuenta: string; saldo_pendiente: string; estado: string; huesped_nombre: string }> };
    const cuenta = cuentaRes.rows[0];
    const saldo = Number(cuenta?.saldo_pendiente ?? 0);
    if (cuenta) {
      const alertaAlta = await findPendingHighAlert(client, { idCuenta: cuenta.id_cuenta });
      if (alertaAlta) {
        throw new DomainRuleError(
          `El check-out está bloqueado por la alerta financiera alta ${alertaAlta.id_alerta}. Otro responsable debe revisarla en Facturación y Finanzas antes de continuar.`,
          'FINANCIAL_ALERT_BLOCKS_CLOSURE'
        );
      }
    }
    if (saldo > 0.01 && !input.autorizar_saldo_pendiente) {
      throw new DomainRuleError(
        `La cuenta mantiene un saldo pendiente de S/ ${saldo.toFixed(2)}. Liquide el folio o autorice traslado.`
      );
    }
    if (saldo > 0.01 && input.autorizar_saldo_pendiente) {
      const puedeAutorizar = ctx.permisos.includes(PERMISSIONS.M1_CHECKOUT_AUTORIZAR_SALDO)
        || ctx.permisos.includes('*')
        || ctx.roles.some((role) => ['ADMINISTRADOR', 'ADMIN_SISTEMA', 'SUPER_ADMIN', 'JEFE_FINANZAS', 'GERENTE_FINANCIERO'].includes(role.toUpperCase()));
      if (!puedeAutorizar) {
        throw new DomainRuleError('No cuentas con autorización financiera para trasladar el saldo a cuentas por cobrar.');
      }
    }

    let idCxc: string | null = null;
    if (cuenta && saldo > 0.01) {
      if (cuenta.estado !== 'ACTIVA') {
        throw new DomainRuleError('El folio con saldo pendiente no se encuentra activo. Finanzas debe regularizarlo antes del check-out.');
      }
      const cxcExistente = await client.query<{ id: string }>(
        `SELECT id_cuenta_por_cobrar::text AS id
         FROM g4_finanzas.cuenta_por_cobrar
         WHERE id_cuenta = $1 AND estado IN ('VIGENTE', 'VENCIDA')
         LIMIT 1`,
        [cuenta.id_cuenta]
      );
      if (cxcExistente.rows[0]) {
        throw new ConflictError('El folio ya tiene una cuenta por cobrar vigente.');
      }
      const cxc = await client.query<{ id: string }>(
        `INSERT INTO g4_finanzas.cuenta_por_cobrar (
           id_cuenta, razon_social_cliente, fecha_emision, fecha_vencimiento,
           monto_original, monto_pagado, estado, nota_seguimiento
         ) VALUES (
           $1, $2, CURRENT_DATE, COALESCE($3::date, CURRENT_DATE + 30),
           $4::numeric(12,2), 0, 'VIGENTE', $5
         )
         RETURNING id_cuenta_por_cobrar::text AS id`,
        [
          cuenta.id_cuenta,
          cuenta.huesped_nombre,
          input.fecha_vencimiento_cxc ?? null,
          saldo.toFixed(2),
          `Derivada durante check-out. ${input.motivo_autorizacion?.trim()}`,
        ]
      );
      idCxc = cxc.rows[0].id;
    }

    if (cuenta?.estado === 'ACTIVA') {
      await client.query(
        `UPDATE g4_finanzas.cuenta
         SET saldo_pendiente = CASE WHEN $2::boolean THEN 0 ELSE saldo_pendiente END,
             estado = 'CERRADA',
             fecha_cierre = CURRENT_TIMESTAMP,
             cerrada_por_codigo = $3,
             motivo_cierre = $4
         WHERE id_cuenta = $1`,
        [
          cuenta.id_cuenta,
          Boolean(idCxc),
          ctx.codigoUsuario,
          idCxc
            ? `Saldo trasladado a CxC ${idCxc}: ${input.motivo_autorizacion?.trim()}`
            : 'Folio liquidado durante check-out',
        ]
      );
    }

    await client.query(
      `UPDATE g1_reservas.estadia
       SET estado = 'FINALIZADA', fecha_hora_check_out = CURRENT_TIMESTAMP, observaciones = COALESCE($2, observaciones)
       WHERE id_estadia = $1::bigint`,
      [idEstadia, input.observaciones ?? null]
    );

    await client.query(
      `UPDATE g1_reservas.reserva SET estado = $2 WHERE id_reserva = $1::bigint`,
      [estadia.id_reserva, finalCheckout ? 'CHECK_OUT' : 'CHECK_IN']
    );

    await client.query(
      `INSERT INTO g2_housekeeping.cambio_estado_habitacion (
         id_habitacion, id_estado_anterior, id_estado_nuevo, origen, motivo
       ) VALUES (
         $1::bigint,
         (SELECT id_estado FROM g2_housekeeping.v_estado_actual WHERE id_habitacion = $1::bigint),
         'SUC',
         'Check-out',
         $2
       )`,
      [estadia.id_habitacion, `Check-out estadía #${idEstadia}`]
    );

    await client.query(
      `INSERT INTO g2_housekeeping.orden_limpieza (
         id_habitacion, id_estadia, id_turno, fecha_programada,
         tipo_limpieza, origen, prioridad, estado, observaciones
       ) VALUES ($1::bigint, $2::bigint, 'M', CURRENT_DATE, 'Salida', 'Check-out', 'Alta', 'Pendiente', $3)
       ON CONFLICT (id_estadia) DO NOTHING`,
      [estadia.id_habitacion, idEstadia, `Generada automáticamente por Check-out de estadía #${idEstadia}`]
    );

    await client.query(
      `INSERT INTO g1_reservas.historial_reserva (
         id_reserva, accion, valores_nuevos, usuario, modulo_origen
       ) VALUES ($1::bigint, 'CHECK_OUT', $2::jsonb, $3, 'G1')`,
      [
        estadia.id_reserva,
        JSON.stringify({
          id_estadia: idEstadia,
          saldo_al_cierre: saldo.toFixed(2),
          motivo_autorizacion: input.motivo_autorizacion ?? null,
        }),
        ctx.codigoUsuario,
      ]
    );

    if (finalCheckout) {
      await enqueuePublishedStayEvent(client, ctx, 'CheckOut', estadia.id_reserva, {
        idReserva: estadia.id_reserva,
        idEstadia,
        idHabitacion: estadia.id_habitacion,
        cuentaCerrada: cuenta?.id_cuenta ?? null,
        cuentaPorCobrar: idCxc,
        ordenLimpiezaGenerada: true,
      });
    }

    return {
      id_estadia: idEstadia,
      estado: 'FINALIZADA',
      cuenta_cerrada: cuenta?.id_cuenta ?? null,
      cuenta_por_cobrar: idCxc,
      orden_limpieza_generada: true,
      reserva_finalizada: finalCheckout,
    };
  });
}

export async function getListaEsperaService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listListaEspera(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function createListaEsperaService(
  ctx: AuthContext,
  input: {
    id_huesped: string;
    id_tipo_habitacion: string;
    fecha_ingreso: string;
    fecha_salida: string;
    prioridad: number;
  }
) {
  return withTransaction(ctx, async (client) => {
    const res = await client.query<{ id_lista_espera: string; estado: string }>(
      `INSERT INTO g1_reservas.lista_espera (
         id_huesped, id_tipo_habitacion, fecha_ingreso, fecha_salida, prioridad
       ) VALUES ($1::bigint, $2::bigint, $3::date, $4::date, $5)
       RETURNING id_lista_espera::text AS id_lista_espera, estado`,
      [input.id_huesped, input.id_tipo_habitacion, input.fecha_ingreso, input.fecha_salida, input.prioridad]
    );
    return res.rows[0];
  });
}
