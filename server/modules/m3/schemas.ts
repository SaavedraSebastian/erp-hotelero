import { z } from 'zod';
import {
  dateOnlySchema,
  moneyStringSchema,
  motivoSchema,
  varcharIdSchema,
} from '../../shared/validation/common.ts';

export const m3IdParamSchema = z.object({
  id: varcharIdSchema,
});

export const updatePrecioItemBodySchema = z.object({
  precio_nuevo: moneyStringSchema,
  motivo: motivoSchema,
});

const directPaymentFields = {
  medio_pago_directo: z.enum(['EFECTIVO', 'TARJETA', 'TRANSFERENCIA', 'BILLETERA_DIGITAL']).optional().nullable(),
  id_turno_caja_externo: varcharIdSchema.optional().nullable(),
  referencia_pago: z.string().trim().max(100).optional().nullable(),
  monto_recibido: moneyStringSchema.optional().nullable(),
};

function validateDirectPayment(
  data: {
    forma_cobro: string;
    medio_pago_directo?: string | null;
    id_turno_caja_externo?: string | null;
    referencia_pago?: string | null;
    monto_recibido?: string | null;
  },
  ctx: z.RefinementCtx
) {
  if (data.forma_cobro !== 'pago directo') return;
  if (!data.medio_pago_directo) {
    ctx.addIssue({ code: 'custom', path: ['medio_pago_directo'], message: 'Selecciona el medio de pago.' });
  }
  if (!data.id_turno_caja_externo) {
    ctx.addIssue({ code: 'custom', path: ['id_turno_caja_externo'], message: 'El pago directo requiere un turno de caja abierto.' });
  }
  if (!data.monto_recibido) {
    ctx.addIssue({ code: 'custom', path: ['monto_recibido'], message: 'Indica el importe recibido.' });
  }
  if (data.medio_pago_directo && data.medio_pago_directo !== 'EFECTIVO' && !data.referencia_pago) {
    ctx.addIssue({ code: 'custom', path: ['referencia_pago'], message: 'Indica la referencia de la operación.' });
  }
}

export const createComandaBodySchema = z
  .object({
    id_punto_venta: varcharIdSchema,
    modalidad: z.enum(['mesa', 'habitación']),
    id_mesa: varcharIdSchema.optional().nullable(),
    id_estadia_externa: varcharIdSchema.optional().nullable(),
    forma_cobro_programada: z.enum(['pago directo', 'cargo a la habitación', 'incluido en paquete']),
    items: z
      .array(
        z.object({
          id_item_catalogo: varcharIdSchema,
          cantidad: z.coerce.number().positive().max(1000),
          observacion_preparacion: z.string().trim().max(500).optional().nullable(),
        })
      )
      .min(1, 'La comanda debe incluir al menos un ítem.')
      .max(50),
  })
  .refine((d) => d.modalidad !== 'mesa' || Boolean(d.id_mesa), {
    message: 'Las comandas en mesa requieren id_mesa.',
    path: ['id_mesa'],
  })
  .refine((d) => d.modalidad !== 'habitación' || Boolean(d.id_estadia_externa), {
    message: 'Las comandas a habitación requieren id_estadia_externa.',
    path: ['id_estadia_externa'],
  })
  .refine((d) => !['cargo a la habitación', 'incluido en paquete'].includes(d.forma_cobro_programada) || Boolean(d.id_estadia_externa), {
    message: 'El cargo a habitación o a paquete requiere una estadía activa.',
    path: ['id_estadia_externa'],
  });

export const comandaItemBodySchema = z.object({
  id_item_catalogo: varcharIdSchema,
  cantidad: z.coerce.number().positive().max(1000),
  observacion_preparacion: z.string().trim().max(500).optional().nullable(),
});

export const updateComandaItemBodySchema = z.object({
  cantidad: z.coerce.number().positive().max(1000),
  observacion_preparacion: z.string().trim().max(500).optional().nullable(),
});

export const entregarComandaBodySchema = z.object({
  forma_cobro: z.enum(['pago directo', 'cargo a la habitación', 'incluido en paquete']),
  id_cuenta_cobro_externa: varcharIdSchema.optional().nullable(),
  id_paquete_externo: varcharIdSchema.optional().nullable(),
  ...directPaymentFields,
}).superRefine(validateDirectPayment);

export const motivoBodySchema = z.object({
  motivo: motivoSchema,
});

const consumoBodyBaseSchema = z.object({
    id_punto_venta: varcharIdSchema,
    forma_cobro: z.enum(['pago directo', 'cargo a la habitación', 'incluido en paquete']),
    id_estadia_externa: varcharIdSchema.optional().nullable(),
    id_cuenta_cobro_externa: varcharIdSchema.optional().nullable(),
    id_paquete_externo: varcharIdSchema.optional().nullable(),
    ...directPaymentFields,
    items: z
      .array(
        z.object({
          id_item_catalogo: varcharIdSchema,
          cantidad: z.coerce.number().positive().max(1000),
          importe_cobrado: moneyStringSchema.optional(),
        })
      )
      .min(1)
      .max(50),
  });

export const createConsumoBodySchema = consumoBodyBaseSchema
  .refine(
    (d) => d.forma_cobro !== 'cargo a la habitación' || Boolean(d.id_estadia_externa && d.id_cuenta_cobro_externa),
    {
      message: 'El cargo a la habitación exige id_estadia_externa e id_cuenta_cobro_externa.',
      path: ['id_cuenta_cobro_externa'],
    }
  )
  .refine(
    (d) => d.forma_cobro !== 'incluido en paquete' || Boolean(d.id_estadia_externa && d.id_paquete_externo),
    {
      message: 'Incluido en paquete exige id_estadia_externa e id_paquete_externo.',
      path: ['id_paquete_externo'],
    }
  )
  .superRefine(validateDirectPayment);

export const updateConsumoBodySchema = consumoBodyBaseSchema
  .omit({
    id_punto_venta: true,
    id_estadia_externa: true,
  })
  .refine(
    (d) => d.forma_cobro !== 'cargo a la habitación' || Boolean(d.id_cuenta_cobro_externa),
    {
      message: 'El cargo a la habitación exige id_cuenta_cobro_externa.',
      path: ['id_cuenta_cobro_externa'],
    }
  )
  .refine(
    (d) => d.forma_cobro !== 'incluido en paquete' || Boolean(d.id_paquete_externo),
    {
      message: 'Incluido en paquete exige id_paquete_externo.',
      path: ['id_paquete_externo'],
    }
  )
  .superRefine(validateDirectPayment);

export const createSolicitudServicioBodySchema = z.object({
  id_estadia_externa: varcharIdSchema,
  id_item_catalogo: varcharIdSchema,
  cantidad_solicitada: z.coerce.number().positive().max(1000),
  fecha_hora_prevista: z.string().datetime({ offset: true }).optional().nullable(),
});

export const updateSolicitudServicioBodySchema = z.object({
  cantidad_solicitada: z.coerce.number().positive().max(1000).optional(),
  fecha_hora_prevista: z.string().datetime({ offset: true }).optional().nullable(),
}).refine((v) => Object.keys(v).length > 0, { message: 'Indica al menos un campo a modificar.' });

export const completarSolicitudServicioBodySchema = z.object({
  cantidad_prestada: z.coerce.number().positive().max(1000),
  forma_cobro: z.enum(['pago directo', 'cargo a la habitación', 'incluido en paquete']),
  id_cuenta_cobro_externa: varcharIdSchema.optional().nullable(),
  id_paquete_externo: varcharIdSchema.optional().nullable(),
  ...directPaymentFields,
}).superRefine(validateDirectPayment);

export const createMovimientoInventarioBodySchema = z.object({
  id_articulo: varcharIdSchema,
  id_almacen: varcharIdSchema.optional().nullable(),
  id_lote: varcharIdSchema.optional().nullable(),
  tipo_movimiento: z.string().trim().min(2).max(40),
  cantidad: z.coerce.number().positive(),
  signo: z.enum(['entrada', 'salida']),
  motivo: motivoSchema,
  id_origen: varcharIdSchema.default('MANUAL'),
  modulo_origen: z.enum(['Almacén', 'Compras', 'Housekeeping y Mantenimiento']).default('Almacén'),
  costo_unitario: moneyStringSchema.optional().nullable(),
  fecha_vencimiento: dateOnlySchema.optional().nullable(), // entrada con lote nuevo
});

export const transferirInventarioBodySchema = z.object({
  id_articulo: varcharIdSchema,
  id_almacen_origen: varcharIdSchema,
  id_almacen_destino: varcharIdSchema,
  cantidad: z.coerce.number().positive(),
  motivo: motivoSchema,
}).refine((data) => data.id_almacen_origen !== data.id_almacen_destino, {
  message: 'Los almacenes de origen y destino deben ser diferentes.',
  path: ['id_almacen_destino'],
});

export const createOrdenCompraBodySchema = z.object({
  id_proveedor: varcharIdSchema,
  fecha_entrega_esperada: dateOnlySchema,
  items: z
    .array(
      z.object({
        id_articulo: varcharIdSchema,
        id_unidad_medida_compra: varcharIdSchema.optional().nullable(),
        cantidad_solicitada: z.coerce.number().positive(),
        precio_referencia_capturado: moneyStringSchema,
      })
    )
    .min(1)
    .max(50),
}).refine((data) => new Set(data.items.map((item) => item.id_articulo)).size === data.items.length, {
  message: 'No se puede repetir un artículo dentro de la misma orden de compra.',
  path: ['items'],
});

export const updateOrdenCompraBodySchema = createOrdenCompraBodySchema;

export const decisionOrdenCompraBodySchema = z.object({
  motivo_decision: motivoSchema,
});

export const enviarOrdenCompraBodySchema = z.object({
  medio_envio: z.enum(['correo electrónico', 'portal de proveedor']),
});

export const reintentarIntegracionBodySchema = z.object({
  motivo: motivoSchema.max(500),
});

export const resolverIntegracionBodySchema = z.object({
  resolucion: motivoSchema.max(500),
});

export const exportarReporteBodySchema = z.object({
  formato: z.enum(['CSV', 'PDF']),
  fecha_desde: dateOnlySchema,
  fecha_hasta: dateOnlySchema,
}).refine((data) => data.fecha_hasta >= data.fecha_desde, {
  message: 'La fecha final no puede ser anterior a la fecha inicial.',
  path: ['fecha_hasta'],
});

export const recibirOrdenCompraBodySchema = z.object({
  id_almacen: varcharIdSchema,
  numero_guia_factura: z.string().trim().max(30).optional().nullable(),
  items: z
    .array(
      z
        .object({
          id_detalle_orden: varcharIdSchema,
          cantidad_aceptada: z.coerce.number().min(0),
          cantidad_rechazada: z.coerce.number().min(0).default(0),
          motivo_rechazo: z.string().trim().max(500).optional().nullable(),
          costo_unitario: moneyStringSchema,
          fecha_vencimiento: dateOnlySchema.optional().nullable(),
        })
        .refine((i) => i.cantidad_aceptada + i.cantidad_rechazada > 0, {
          message: 'Cada línea recibida debe tener cantidad mayor a 0.',
        })
        .refine((i) => i.cantidad_rechazada === 0 || Boolean(i.motivo_rechazo && i.motivo_rechazo.trim().length > 0), {
          message: 'Las cantidades rechazadas requieren motivo_rechazo.',
          path: ['motivo_rechazo'],
        })
    )
    .min(1),
});
