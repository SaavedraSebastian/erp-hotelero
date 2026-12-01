import { z } from 'zod';
import {
  bigintIdSchema,
  dateOnlySchema,
  moneyStringSchema,
  motivoSchema,
  positiveMoneyStringSchema,
  rucSchema,
  varcharIdSchema,
} from '../../shared/validation/common.ts';

export const m4IdParamSchema = z.object({
  id: varcharIdSchema,
});

export const abrirCuentaBodySchema = z.object({
  id_huesped: bigintIdSchema,
  id_reserva: bigintIdSchema.optional().nullable(),
  id_habitacion: bigintIdSchema.optional().nullable(),
  motivo: motivoSchema.max(500),
});

export const createCuentaConsumoBodySchema = z.object({
  id_centro_costo: z.coerce.number().int().positive().optional().nullable(),
  numero_consumo_origen: z.string().trim().max(30).optional().nullable(),
  concepto: z.string().trim().min(3).max(150),
  importe: positiveMoneyStringSchema,
  area: z.string().trim().min(2).max(50),
});

export const ajusteCuentaBodySchema = z.object({
  motivo: motivoSchema.max(500),
});

export const createTransferenciaBodySchema = z
  .object({
    id_cuenta_origen: varcharIdSchema,
    id_cuenta_destino: varcharIdSchema,
    motivo: motivoSchema.max(250),
    ids_consumo: z.array(varcharIdSchema).min(1).max(50),
  })
  .refine((d) => d.id_cuenta_origen !== d.id_cuenta_destino, {
    message: 'La cuenta de origen y destino no pueden ser la misma.',
    path: ['id_cuenta_destino'],
  });

export const emitirComprobanteBodySchema = z
  .object({
    id_cuenta: varcharIdSchema.optional().nullable(),
    numero_consumo_origen: varcharIdSchema.optional().nullable(),
    tipo: z.enum(['BOLETA', 'FACTURA', 'NOTA_CREDITO']),
    serie: z.string().trim().min(3).max(4).regex(/^[FB][A-Z0-9]{2,3}$/, 'Serie SUNAT inválida (ej. F001 o B001).'),
    tipo_documento_cliente: z.enum(['DNI', 'RUC', 'CE', 'PAS']),
    numero_documento_cliente: z.string().trim().min(4).max(20),
    razon_social_cliente: z.string().trim().min(2).max(200),
    direccion_cliente: z.string().trim().max(250).optional().nullable(),
    operacion_gravada: moneyStringSchema,
    total_operacion: positiveMoneyStringSchema.optional(),
    id_comprobante_ref: varcharIdSchema.optional().nullable(),
    motivo_nota: z.string().trim().max(250).optional().nullable(),
    id_consulta_identidad: varcharIdSchema.optional().nullable(),
    aceptar_condicion_no_habido: z.boolean().default(false),
  })
  .refine((d) => Boolean(d.id_cuenta) !== Boolean(d.numero_consumo_origen), {
    message: 'Indica un folio o un consumo directo, pero no ambos.',
    path: ['id_cuenta'],
  })
  .refine((d) => d.tipo !== 'FACTURA' || d.tipo_documento_cliente === 'RUC', {
    message: 'Para emitir FACTURA el tipo_documento_cliente debe ser RUC.',
    path: ['tipo_documento_cliente'],
  })
  .refine((d) => d.tipo_documento_cliente !== 'RUC' || rucSchema.safeParse(d.numero_documento_cliente).success, {
    message: 'El número de RUC debe tener exactamente 11 dígitos numéricos.',
    path: ['numero_documento_cliente'],
  })
  .refine((d) => d.tipo_documento_cliente !== 'DNI' || /^\d{8}$/.test(d.numero_documento_cliente), {
    message: 'El número de DNI debe tener exactamente 8 dígitos numéricos.',
    path: ['numero_documento_cliente'],
  })
  .refine((d) => d.tipo !== 'NOTA_CREDITO' || Boolean(d.id_comprobante_ref && d.motivo_nota && d.motivo_nota.trim()), {
    message: 'La NOTA_CREDITO requiere id_comprobante_ref y motivo_nota.',
    path: ['id_comprobante_ref'],
  });

export const abrirTurnoCajaBodySchema = z.object({
  turno: z.enum(['MANANA', 'TARDE', 'NOCHE']),
  saldo_inicial: moneyStringSchema,
});

export const cerrarTurnoCajaBodySchema = z.object({
  saldo_final: moneyStringSchema,
  justificacion_diferencia: z.string().trim().min(5).max(250).optional().nullable(),
  motivo_excepcion: z.string().trim().min(5).max(250).optional().nullable(),
});

export const createCobroBodySchema = z
  .object({
    id_cuenta: varcharIdSchema,
    id_turno_caja: varcharIdSchema,
    id_comprobante: varcharIdSchema.optional().nullable(),
    monto: positiveMoneyStringSchema,
    medio_pago: z.enum(['EFECTIVO', 'TARJETA', 'TRANSFERENCIA', 'BILLETERA_DIGITAL']),
    referencia_pago: z.string().trim().max(100).optional().nullable(),
  })
  .refine((data) => data.medio_pago === 'EFECTIVO' || Boolean(data.referencia_pago?.trim()), {
    message: 'Los pagos distintos de efectivo requieren una referencia de operación.',
    path: ['referencia_pago'],
  });

export const anularCobroBodySchema = z.object({
  motivo: motivoSchema.max(500),
});

export const createGastoBodySchema = z.object({
  id_centro_costo: z.coerce.number().int().positive(),
  categoria: z.string().trim().min(2).max(60),
  proveedor: z.string().trim().min(2).max(120),
  concepto: z.string().trim().min(3).max(250),
  monto: positiveMoneyStringSchema,
  comprobante_sustento: z.string().trim().min(3).max(250),
});

export const decidirGastoBodySchema = z.object({
  motivo: z.string().trim().min(5).max(500).optional().nullable(),
});

export const seguimientoCxcBodySchema = z.object({
  canal: z.enum(['LLAMADA', 'CORREO', 'WHATSAPP', 'PRESENCIAL', 'OTRO']),
  resultado: z.string().trim().min(5).max(500),
  compromiso_pago: dateOnlySchema.optional().nullable(),
  proxima_gestion: dateOnlySchema.optional().nullable(),
});

export const decidirAlertaBodySchema = z.object({
  clasificacion: z.enum(['CONFIRMADA', 'JUSTIFICADA', 'FALSO_POSITIVO']),
  justificacion: motivoSchema.max(250),
});

export const corregirRechazoSunatBodySchema = z.object({
  motivo_correccion: motivoSchema.max(500),
  tipo_documento_cliente: z.enum(['DNI', 'RUC', 'CE', 'PAS']).optional(),
  numero_documento_cliente: z.string().trim().min(4).max(20).optional(),
  razon_social_cliente: z.string().trim().min(2).max(200).optional(),
  direccion_cliente: z.string().trim().max(250).optional().nullable(),
}).superRefine((data, ctx) => {
  if (data.tipo_documento_cliente === 'RUC' && !/^\d{11}$/.test(data.numero_documento_cliente ?? '')) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['numero_documento_cliente'],
      message: 'Para RUC debes indicar exactamente 11 dígitos.',
    });
  }
  if (data.tipo_documento_cliente === 'DNI' && !/^\d{8}$/.test(data.numero_documento_cliente ?? '')) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['numero_documento_cliente'],
      message: 'Para DNI debes indicar exactamente 8 dígitos.',
    });
  }
});

export const enviarDocumentoCorreoBodySchema = z.object({
  correo_destino: z.string().trim().email('Correo de destino inválido.').max(150),
});

export const consultarIdentidadBodySchema = z.object({
  tipo_documento: z.enum(['RUC', 'DNI']),
  numero_documento: z.string().trim().regex(/^\d+$/, 'El documento debe contener solo dígitos.').min(8).max(11),
}).superRefine((data, ctx) => {
  const expected = data.tipo_documento === 'RUC' ? 11 : 8;
  if (data.numero_documento.length !== expected) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['numero_documento'],
      message: `${data.tipo_documento} debe contener exactamente ${expected} dígitos.`,
    });
  }
});
