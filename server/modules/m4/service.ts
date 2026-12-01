import crypto from 'crypto';
import type { PoolClient } from 'pg';
import { withReadOnlyClient, withTransaction } from '../../shared/database/transaction.ts';
import { ConflictError, DomainRuleError, NotFoundError, ServiceUnavailableError } from '../../shared/errors/app-error.ts';
import { buildPaginatedResponse } from '../../shared/pagination/index.ts';
import { maskDocument } from '../../shared/privacy/masking.ts';
import type { AuthContext, PaginationParams } from '../../shared/types/context.ts';
import { findPendingHighAlert, registerCashDifferenceAlert, registerPaymentAnomaly } from './financial-controls.ts';
import * as repo from './repository.ts';

function requireG4UserId(ctx: AuthContext): number {
  if (!ctx.idUsuarioG4) {
    throw new DomainRuleError(
      'Tu usuario no está vinculado a un operador activo de Finanzas. Solicita a un administrador que lo asigne en Configuración > Usuarios.'
    );
  }
  return ctx.idUsuarioG4;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

type TaxProviderResult = {
  status: 'ACEPTADO_SUNAT' | 'OBSERVADO' | 'RECHAZADO_SUNAT';
  code: string | null;
  description: string;
  raw: unknown;
};

async function submitToTaxProvider(document: {
  id: string;
  version: number;
  type: string;
  series: string;
  correlativo: number;
  xml: string;
  hash: string;
}): Promise<TaxProviderResult> {
  const url = process.env.SUNAT_API_URL?.trim();
  const token = process.env.SUNAT_API_TOKEN?.trim();
  if (!url || !token) {
    throw new ServiceUnavailableError(
      'La integración SUNAT/OSE no está configurada. Define SUNAT_API_URL y SUNAT_API_TOKEN en el servidor.',
      'SUNAT_NOT_CONFIGURED'
    );
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Idempotency-Key': `${document.id}:v${document.version}`,
    },
    body: JSON.stringify({
      id: document.id,
      documentType: document.type,
      series: document.series,
      number: document.correlativo,
      xml: document.xml,
      hash: document.hash,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const raw = await response.json().catch(() => ({ description: `Respuesta HTTP ${response.status}` }));
  if (!response.ok) {
    const detail = raw && typeof raw === 'object' && 'description' in raw
      ? String(raw.description)
      : `El proveedor tributario respondió HTTP ${response.status}.`;
    throw new ServiceUnavailableError(detail, 'SUNAT_PROVIDER_ERROR');
  }
  const body = raw as Record<string, unknown>;
  const providerStatus = String(body.status ?? body.estado ?? '').toUpperCase();
  const status = providerStatus === 'ACCEPTED' || providerStatus === 'ACEPTADO' || providerStatus === 'ACEPTADO_SUNAT'
    ? 'ACEPTADO_SUNAT'
    : providerStatus === 'OBSERVED' || providerStatus === 'OBSERVADO'
      ? 'OBSERVADO'
      : providerStatus === 'REJECTED' || providerStatus === 'RECHAZADO' || providerStatus === 'RECHAZADO_SUNAT'
        ? 'RECHAZADO_SUNAT'
        : null;
  if (!status) {
    throw new ServiceUnavailableError('El proveedor tributario devolvió un estado no reconocido.', 'SUNAT_INVALID_RESPONSE');
  }
  return {
    status,
    code: body.code == null && body.codigo == null ? null : String(body.code ?? body.codigo),
    description: String(body.description ?? body.descripcion ?? providerStatus),
    raw,
  };
}

function buildUblXml(params: {
  tipo: string;
  serie: string;
  correlativo: number;
  fechaEmision: string;
  tipoDocCliente: string;
  numDocCliente: string;
  razonSocial: string;
  gravada: string;
  igv: string;
  total: string;
  documentoReferencia?: string | null;
  motivoNota?: string | null;
}): { xml: string; hashCpe: string } {
  const docCode = params.tipo === 'FACTURA' ? '01' : params.tipo === 'BOLETA' ? '03' : '07';
  const idFormatted = `${params.serie}-${String(params.correlativo).padStart(8, '0')}`;
  const isCreditNote = params.tipo === 'NOTA_CREDITO';
  const rootTag = isCreditNote ? 'CreditNote' : 'Invoice';
  const documentTypeTag = isCreditNote ? 'CreditNoteTypeCode' : 'InvoiceTypeCode';
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<${rootTag} xmlns="urn:oasis:names:specification:ubl:schema:xsd:${rootTag}-2"`,
    '  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"',
    '  xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2">',
    `  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>`,
    `  <cbc:ID>${escapeXml(idFormatted)}</cbc:ID>`,
    `  <cbc:IssueDate>${escapeXml(params.fechaEmision.slice(0, 10))}</cbc:IssueDate>`,
    `  <cbc:${documentTypeTag}>${docCode}</cbc:${documentTypeTag}>`,
    `  <cbc:DocumentCurrencyCode>PEN</cbc:DocumentCurrencyCode>`,
    ...(isCreditNote && params.documentoReferencia
      ? [
          `  <cac:DiscrepancyResponse><cbc:ReferenceID>${escapeXml(params.documentoReferencia)}</cbc:ReferenceID><cbc:Description>${escapeXml(params.motivoNota || 'Anulación de la operación')}</cbc:Description></cac:DiscrepancyResponse>`,
          `  <cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${escapeXml(params.documentoReferencia)}</cbc:ID></cac:InvoiceDocumentReference></cac:BillingReference>`,
        ]
      : []),
    `  <cac:AccountingSupplierParty><cbc:RegistrationName>Hotel Boulevard</cbc:RegistrationName></cac:AccountingSupplierParty>`,
    `  <cac:AccountingCustomerParty>`,
    `    <cbc:AdditionalAccountID>${escapeXml(params.tipoDocCliente)}</cbc:AdditionalAccountID>`,
    `    <cbc:ID>${escapeXml(params.numDocCliente)}</cbc:ID>`,
    `    <cbc:RegistrationName>${escapeXml(params.razonSocial)}</cbc:RegistrationName>`,
    `  </cac:AccountingCustomerParty>`,
    `  <cac:TaxTotal><cbc:TaxAmount currencyID="PEN">${params.igv}</cbc:TaxAmount></cac:TaxTotal>`,
    `  <cac:LegalMonetaryTotal>`,
    `    <cbc:TaxExclusiveAmount currencyID="PEN">${params.gravada}</cbc:TaxExclusiveAmount>`,
    `    <cbc:PayableAmount currencyID="PEN">${params.total}</cbc:PayableAmount>`,
    `  </cac:LegalMonetaryTotal>`,
    `</${rootTag}>`,
  ].join('\n');

  const hashCpe = crypto.createHash('sha256').update(xml).digest('hex');
  return { xml, hashCpe };
}

async function recordSunatHistory(
  client: PoolClient,
  input: {
    idComprobante: string;
    idUsuario: number | null;
    attempt: number;
    event: 'RESPUESTA' | 'ERROR' | 'CORRECCION';
    status?: string | null;
    code?: string | null;
    description: string;
    xmlHash?: string | null;
    detail?: unknown;
  }
) {
  await client.query(
    `INSERT INTO g4_finanzas.historial_envio_sunat (
       id_comprobante, id_usuario, numero_intento, evento, cdr_estado,
       cdr_codigo, descripcion, hash_cpe, detalle
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [
      input.idComprobante,
      input.idUsuario,
      input.attempt,
      input.event,
      input.status ?? null,
      input.code ?? null,
      input.description.slice(0, 500),
      input.xmlHash ?? null,
      JSON.stringify(input.detail ?? {}),
    ]
  );
}

export async function getCuentasService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listCuentas(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function abrirCuentaService(
  ctx: AuthContext,
  input: { id_huesped: string; id_reserva?: string | null; id_habitacion?: string | null; motivo: string }
) {
  const idUsuario = requireG4UserId(ctx);
  return withTransaction(ctx, async (client) => {
    const guest = await client.query(`SELECT id_huesped FROM g1_reservas.huesped WHERE id_huesped=$1::bigint`, [input.id_huesped]);
    if (!guest.rows[0]) throw new NotFoundError('Huésped no encontrado.');
    if (input.id_reserva) {
      const reservation = await client.query(
        `SELECT id_reserva FROM g1_reservas.reserva WHERE id_reserva=$1::bigint AND id_huesped=$2::bigint`,
        [input.id_reserva,input.id_huesped]
      );
      if (!reservation.rows[0]) throw new DomainRuleError('La reserva no pertenece al huésped indicado.');
    }
    if (input.id_habitacion) {
      const room = await client.query(`SELECT id_habitacion FROM g1_reservas.habitacion WHERE id_habitacion=$1::bigint`, [input.id_habitacion]);
      if (!room.rows[0]) throw new NotFoundError('Habitación no encontrada.');
    }
    const existing = await client.query<{ id_cuenta: string }>(
      `SELECT id_cuenta FROM g4_finanzas.cuenta
       WHERE id_huesped=$1::bigint AND estado IN ('VIGENTE','AJUSTE') LIMIT 1`,
      [input.id_huesped]
    );
    if (existing.rows[0]) throw new DomainRuleError('El huésped ya tiene una cuenta abierta o en ajuste.');
    const inserted = await client.query(
      `INSERT INTO g4_finanzas.cuenta(id_huesped,id_reserva,id_habitacion,estado,saldo_pendiente,fecha_apertura)
       VALUES($1::bigint,$2::bigint,$3::bigint,'VIGENTE',0,CURRENT_TIMESTAMP)
       RETURNING id_cuenta,estado,saldo_pendiente::text AS saldo_pendiente`,
      [input.id_huesped,input.id_reserva ?? null,input.id_habitacion ?? null]
    );
    const cuenta = inserted.rows[0];
    await client.query(
      `INSERT INTO g4_finanzas.historial_cuenta(id_cuenta,id_usuario,tipo_movimiento,importe,motivo,detalle)
       VALUES($1,$2,'ACTUALIZACION',0,$3,$4::jsonb)`,
      [cuenta.id_cuenta,idUsuario,input.motivo.trim(),JSON.stringify({ operacion:'APERTURA_CUENTA_MANUAL',usuario:ctx.codigoUsuario })]
    );
    return cuenta;
  });
}

export async function getCuentaDetalleService(ctx: AuthContext, idCuenta: string) {
  const detail = await withReadOnlyClient((client) => repo.getCuentaDetalle(client, idCuenta), ctx);
  if (!detail) throw new NotFoundError('Cuenta no encontrada.');
  return { data: detail };
}

export async function reabrirCuentaAjusteService(ctx: AuthContext, idCuenta: string, motivo: string) {
  const idUsuario = requireG4UserId(ctx);
  return withTransaction(ctx, async (client) => {
    const cuentaRes = await client.query<{ estado: string; saldo_pendiente: string }>(
      `SELECT estado, saldo_pendiente::text AS saldo_pendiente
       FROM g4_finanzas.cuenta WHERE id_cuenta = $1 FOR UPDATE`,
      [idCuenta]
    );
    const cuenta = cuentaRes.rows[0];
    if (!cuenta) throw new NotFoundError('Cuenta no encontrada.');
    if (cuenta.estado !== 'CERRADA') {
      throw new DomainRuleError(`Solo se puede reabrir una cuenta CERRADA; actualmente está ${cuenta.estado}.`);
    }
    const cxc = await client.query<{ id: string }>(
      `SELECT id_cuenta_por_cobrar::text AS id
       FROM g4_finanzas.cuenta_por_cobrar
       WHERE id_cuenta = $1 AND estado IN ('VIGENTE', 'VENCIDA')
       LIMIT 1`,
      [idCuenta]
    );
    if (cxc.rows[0]) {
      throw new DomainRuleError('La cuenta mantiene una CxC vigente. Regulariza esa deuda antes de reabrir el folio.');
    }
    await client.query(
      `UPDATE g4_finanzas.cuenta
       SET estado = 'AJUSTE', fecha_cierre = NULL,
           fecha_ultima_reapertura = CURRENT_TIMESTAMP,
           reabierta_por_codigo = $2, motivo_reapertura = $3
       WHERE id_cuenta = $1`,
      [idCuenta, ctx.codigoUsuario, motivo.trim()]
    );
    await client.query(
      `INSERT INTO g4_finanzas.historial_cuenta
         (id_cuenta, id_usuario, tipo_movimiento, importe, motivo, detalle)
       VALUES ($1, $2, 'ACTUALIZACION', $3::numeric(12,2), $4, $5::jsonb)`,
      [
        idCuenta,
        idUsuario,
        cuenta.saldo_pendiente,
        `Reapertura administrativa: ${motivo.trim()}`,
        JSON.stringify({ operacion: 'REAPERTURA_AJUSTE', usuario: ctx.codigoUsuario }),
      ]
    );
    return { id_cuenta: idCuenta, estado: 'AJUSTE', saldo_pendiente: cuenta.saldo_pendiente };
  });
}

export async function cerrarCuentaAjusteService(ctx: AuthContext, idCuenta: string, motivo: string) {
  const idUsuario = requireG4UserId(ctx);
  return withTransaction(ctx, async (client) => {
    const cuentaRes = await client.query<{ estado: string; saldo_pendiente: string }>(
      `SELECT estado, saldo_pendiente::text AS saldo_pendiente
       FROM g4_finanzas.cuenta WHERE id_cuenta = $1 FOR UPDATE`,
      [idCuenta]
    );
    const cuenta = cuentaRes.rows[0];
    if (!cuenta) throw new NotFoundError('Cuenta no encontrada.');
    if (cuenta.estado !== 'AJUSTE') {
      throw new DomainRuleError('Solo las cuentas reabiertas en modo AJUSTE pueden cerrarse mediante esta acción.');
    }
    if (Number(cuenta.saldo_pendiente) > 0.01) {
      throw new DomainRuleError(`El folio mantiene un saldo de S/ ${Number(cuenta.saldo_pendiente).toFixed(2)}. Debe quedar en cero antes de cerrarlo.`);
    }
    const alertaAlta = await findPendingHighAlert(client, { idCuenta });
    if (alertaAlta) {
      throw new DomainRuleError(
        `El folio tiene una alerta financiera alta pendiente (${alertaAlta.id_alerta}). Debe ser revisada por otro responsable antes del cierre.`,
        'FINANCIAL_ALERT_BLOCKS_CLOSURE'
      );
    }
    await client.query(
      `UPDATE g4_finanzas.cuenta
       SET estado = 'CERRADA', fecha_cierre = CURRENT_TIMESTAMP,
           cerrada_por_codigo = $2, motivo_cierre = $3
       WHERE id_cuenta = $1`,
      [idCuenta, ctx.codigoUsuario, `Cierre posterior a ajuste: ${motivo.trim()}`]
    );
    await client.query(
      `INSERT INTO g4_finanzas.historial_cuenta
         (id_cuenta, id_usuario, tipo_movimiento, importe, motivo, detalle)
       VALUES ($1, $2, 'ACTUALIZACION', 0, $3, $4::jsonb)`,
      [
        idCuenta,
        idUsuario,
        `Cierre posterior a ajuste: ${motivo.trim()}`,
        JSON.stringify({ operacion: 'CIERRE_AJUSTE', usuario: ctx.codigoUsuario }),
      ]
    );
    return { id_cuenta: idCuenta, estado: 'CERRADA', saldo_pendiente: '0.00' };
  });
}

export async function agregarConsumoCuentaService(
  ctx: AuthContext,
  idCuenta: string,
  input: {
    id_centro_costo?: number | null;
    numero_consumo_origen?: string | null;
    concepto: string;
    importe: string;
    area: string;
  }
) {
  const idUsuario = requireG4UserId(ctx);
  return withTransaction(ctx, async (client) => {
    const cuentaRes = await client.query<{ estado: string }>(
      `SELECT estado FROM g4_finanzas.cuenta WHERE id_cuenta = $1 FOR UPDATE`,
      [idCuenta]
    );
    const cuenta = cuentaRes.rows[0];
    if (!cuenta) throw new NotFoundError('Cuenta no encontrada.');
    if (!['ACTIVA', 'AJUSTE'].includes(cuenta.estado)) throw new DomainRuleError('La cuenta está cerrada.');

    const consRes = await client.query<{ id_consumo: string }>(
      `INSERT INTO g4_finanzas.consumo (
         id_cuenta, id_usuario, id_centro_costo, numero_consumo_origen, concepto, importe, area
       ) VALUES ($1, $2, $3, $4, $5, $6::numeric(12,2), $7)
       RETURNING id_consumo`,
      [
        idCuenta,
        idUsuario,
        input.id_centro_costo ?? null,
        input.numero_consumo_origen ?? null,
        input.concepto,
        input.importe,
        input.area,
      ]
    );

    await client.query(
      `UPDATE g4_finanzas.cuenta
       SET saldo_pendiente = saldo_pendiente + $2::numeric(12,2)
       WHERE id_cuenta = $1`,
      [idCuenta, input.importe]
    );

    await client.query(
      `INSERT INTO g4_finanzas.historial_cuenta (
         id_cuenta, id_usuario, tipo_movimiento, importe, detalle
       ) VALUES ($1, $2, 'CONSUMO', $3::numeric(12,2), $4::jsonb)`,
      [idCuenta, idUsuario, input.importe, JSON.stringify({ concepto: input.concepto, area: input.area })]
    );

    return { id_consumo: consRes.rows[0].id_consumo, id_cuenta: idCuenta, importe: input.importe };
  });
}

export async function transferirConsumosService(
  ctx: AuthContext,
  input: {
    id_cuenta_origen: string;
    id_cuenta_destino: string;
    motivo: string;
    ids_consumo: string[];
  }
) {
  const idUsuario = requireG4UserId(ctx);
  return withTransaction(ctx, async (client) => {
    const cuentasRes = await client.query<{ id_cuenta: string; estado: string }>(
      `SELECT id_cuenta, estado FROM g4_finanzas.cuenta
       WHERE id_cuenta IN ($1, $2) ORDER BY id_cuenta FOR UPDATE`,
      [input.id_cuenta_origen, input.id_cuenta_destino]
    );
    const origen = cuentasRes.rows.find((c) => c.id_cuenta === input.id_cuenta_origen);
    const destino = cuentasRes.rows.find((c) => c.id_cuenta === input.id_cuenta_destino);
    if (!origen || !destino) throw new NotFoundError('Cuenta origen o destino no encontrada.');
    if (origen.estado !== 'ACTIVA' || destino.estado !== 'ACTIVA') {
      throw new DomainRuleError('Ambas cuentas deben estar ACTIVAS para transferir consumos.');
    }

    const consRes = await client.query<{ id_consumo: string; importe: string; estado: string }>(
      `SELECT id_consumo, importe::text AS importe, estado
       FROM g4_finanzas.consumo
       WHERE id_consumo = ANY($1::varchar[]) AND id_cuenta = $2 AND estado = 'VIGENTE'
       FOR UPDATE`,
      [input.ids_consumo, input.id_cuenta_origen]
    );
    if (consRes.rows.length !== input.ids_consumo.length) {
      throw new DomainRuleError('Uno o más consumos no pertenecen a la cuenta origen o no están vigentes.');
    }

    const transfRes = await client.query<{ id_transferencia: string }>(
      `INSERT INTO g4_finanzas.transferencia_consumo (
         id_cuenta_origen, id_cuenta_destino, id_usuario, motivo
       ) VALUES ($1, $2, $3, $4)
       RETURNING id_transferencia`,
      [input.id_cuenta_origen, input.id_cuenta_destino, idUsuario, input.motivo]
    );
    const idTransferencia = transfRes.rows[0].id_transferencia;

    let montoTotal = 0;
    for (const c of consRes.rows) {
      montoTotal += Number(c.importe);
      await client.query(
        `INSERT INTO g4_finanzas.detalle_transferencia (id_transferencia, id_consumo, importe)
         VALUES ($1, $2, $3::numeric(12,2))`,
        [idTransferencia, c.id_consumo, c.importe]
      );
      await client.query(
        `UPDATE g4_finanzas.consumo SET id_cuenta = $2 WHERE id_consumo = $1`,
        [c.id_consumo, input.id_cuenta_destino]
      );
    }

    const totalStr = montoTotal.toFixed(2);
    await client.query(
      `UPDATE g4_finanzas.cuenta SET saldo_pendiente = GREATEST(0, saldo_pendiente - $2::numeric(12,2)) WHERE id_cuenta = $1`,
      [input.id_cuenta_origen, totalStr]
    );
    await client.query(
      `UPDATE g4_finanzas.cuenta SET saldo_pendiente = saldo_pendiente + $2::numeric(12,2) WHERE id_cuenta = $1`,
      [input.id_cuenta_destino, totalStr]
    );

    await client.query(
      `INSERT INTO g4_finanzas.historial_cuenta (id_cuenta, id_usuario, tipo_movimiento, importe, motivo)
       VALUES ($1, $2, 'TRANSFERENCIA', $3::numeric(12,2), $4), ($5, $2, 'TRANSFERENCIA', $3::numeric(12,2), $4)`,
      [input.id_cuenta_origen, idUsuario, totalStr, input.motivo, input.id_cuenta_destino]
    );

    return { id_transferencia: idTransferencia, total_transferido: totalStr };
  });
}

export async function getComprobantesService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listComprobantes(client, params), ctx);
  const masked = rows.map((row) => ({
    ...row,
    numero_documento_cliente: maskDocument(String(row.numero_documento_cliente ?? ''), ctx.canViewFullPII),
  }));
  return buildPaginatedResponse(masked, total, params.page, params.pageSize);
}

export async function getCobrosService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listCobros(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function emitirComprobanteService(
  ctx: AuthContext,
  input: {
    id_cuenta?: string | null;
    numero_consumo_origen?: string | null;
    tipo: 'BOLETA' | 'FACTURA' | 'NOTA_CREDITO';
    serie: string;
    tipo_documento_cliente: 'DNI' | 'RUC' | 'CE' | 'PAS';
    numero_documento_cliente: string;
    razon_social_cliente: string;
    direccion_cliente?: string | null;
    operacion_gravada: string;
    total_operacion?: string;
    id_comprobante_ref?: string | null;
    motivo_nota?: string | null;
    id_consulta_identidad?: string | null;
    aceptar_condicion_no_habido?: boolean;
  },
  externalClient?: PoolClient
) {
  const idUsuario = requireG4UserId(ctx);
  const run = async (client: PoolClient) => {
    if (input.tipo === 'NOTA_CREDITO' && !externalClient) {
      throw new DomainRuleError('Las notas de crédito deben emitirse desde la acción Anular del comprobante original.');
    }
    let customerName = input.razon_social_cliente;
    let customerAddress = input.direccion_cliente ?? null;
    let alertaCondicionCliente = false;
    if (input.tipo !== 'NOTA_CREDITO' && ['RUC', 'DNI'].includes(input.tipo_documento_cliente)) {
      if (!input.id_consulta_identidad) {
        throw new DomainRuleError(
          `Debes consultar y validar el ${input.tipo_documento_cliente} antes de emitir el comprobante.`,
          'IDENTITY_LOOKUP_REQUIRED'
        );
      }
      const identity = await client.query<{
        tipo_documento: string;
        numero_documento: string;
        nombre_razon_social: string;
        direccion: string | null;
        no_habido: boolean;
      }>(
        `SELECT tipo_documento, numero_documento, nombre_razon_social, direccion, no_habido
         FROM g4_finanzas.consulta_identidad_fiscal
         WHERE id_consulta = $1
           AND id_usuario = $2
           AND fecha_hora >= CURRENT_TIMESTAMP - INTERVAL '24 hours'`,
        [input.id_consulta_identidad, idUsuario]
      );
      const verified = identity.rows[0];
      if (!verified
        || verified.tipo_documento !== input.tipo_documento_cliente
        || verified.numero_documento !== input.numero_documento_cliente) {
        throw new DomainRuleError('La consulta RUC/DNI no coincide con el documento o ya venció. Vuelve a consultarlo.');
      }
      if (verified.no_habido && !input.aceptar_condicion_no_habido) {
        throw new DomainRuleError(
          'El contribuyente figura como NO HABIDO. Debes reconocer expresamente la alerta antes de emitir.',
          'TAXPAYER_NOT_FOUND_AT_ADDRESS'
        );
      }
      customerName = verified.nombre_razon_social;
      customerAddress = verified.direccion || customerAddress;
      alertaCondicionCliente = verified.no_habido;
    }
    let documentoReferencia: string | null = null;
    if (input.tipo === 'NOTA_CREDITO' && input.id_comprobante_ref) {
      const ref = await client.query<{
        serie: string;
        correlativo: number;
        tipo: string;
        cdr_estado: string | null;
        estado: string;
      }>(
        `SELECT serie, correlativo, tipo, cdr_estado, estado
         FROM g4_finanzas.comprobante
         WHERE id_comprobante = $1
         FOR UPDATE`,
        [input.id_comprobante_ref]
      );
      if (!ref.rows[0]) throw new NotFoundError('El comprobante de referencia no existe.');
      if (ref.rows[0].tipo === 'NOTA_CREDITO' || ref.rows[0].estado === 'ANULADO') {
        throw new DomainRuleError('El comprobante de referencia no admite una nueva nota de crédito.');
      }
      if (!['ACEPTADO_SUNAT', 'OBSERVADO'].includes(String(ref.rows[0].cdr_estado))) {
        throw new DomainRuleError('La nota de crédito solo puede referenciar un comprobante aceptado por SUNAT/OSE.');
      }
      documentoReferencia = `${ref.rows[0].serie}-${ref.rows[0].correlativo}`;
    }
    if (input.numero_consumo_origen && input.tipo !== 'NOTA_CREDITO') {
      const source = await client.query<{ importe: string; cobro_estado: string | null }>(
        `SELECT con.importe::text AS importe, cob.estado AS cobro_estado
         FROM g4_finanzas.consumo con
         LEFT JOIN g4_finanzas.cobro cob
           ON cob.numero_consumo_origen = con.numero_consumo_origen
          AND cob.id_sede = con.id_sede
         WHERE con.numero_consumo_origen = $1 AND con.estado <> 'ANULADO'
         FOR UPDATE OF con`,
        [input.numero_consumo_origen]
      );
      const direct = source.rows[0];
      if (!direct) throw new NotFoundError('El consumo directo no existe en Finanzas o todavía no fue integrado.');
      if (direct.cobro_estado !== 'REGISTRADO') {
        throw new DomainRuleError('El pago directo debe estar registrado antes de emitir su comprobante.');
      }
      const expectedTotal = input.total_operacion
        ? Number(input.total_operacion)
        : Number((Number(input.operacion_gravada) * 1.18).toFixed(2));
      if (Math.abs(expectedTotal - Number(direct.importe)) > 0.02) {
        throw new DomainRuleError('El total del comprobante no coincide con el consumo pagado.');
      }
    }
    const corrRes = await client.query<{ next_corr: number }>(
      `SELECT COALESCE(MAX(correlativo), 0) + 1 AS next_corr
       FROM g4_finanzas.comprobante
       WHERE tipo = $1 AND serie = $2`,
      [input.tipo, input.serie]
    );
    const correlativo = corrRes.rows[0].next_corr;
    const requestedTotal = input.total_operacion ? Number(input.total_operacion) : null;
    const gravadaNum = requestedTotal == null
      ? Number(input.operacion_gravada)
      : Number((requestedTotal / 1.18).toFixed(2));
    const igvNum = requestedTotal == null
      ? Number((gravadaNum * 0.18).toFixed(2))
      : Number((requestedTotal - gravadaNum).toFixed(2));
    const totalNum = requestedTotal ?? Number((gravadaNum + igvNum).toFixed(2));
    const gravadaStr = gravadaNum.toFixed(2);
    const igvStr = igvNum.toFixed(2);
    const totalStr = totalNum.toFixed(2);
    const todayIso = new Date().toISOString();

    const { xml, hashCpe } = buildUblXml({
      tipo: input.tipo,
      serie: input.serie,
      correlativo,
      fechaEmision: todayIso,
      tipoDocCliente: input.tipo_documento_cliente,
      numDocCliente: input.numero_documento_cliente,
      razonSocial: customerName,
      gravada: gravadaStr,
      igv: igvStr,
      total: totalStr,
      documentoReferencia,
      motivoNota: input.motivo_nota,
    });

    const insertRes = await client.query<{
      id_comprobante: string;
      tipo: string;
      serie: string;
      correlativo: number;
      estado: string;
      hash_cpe: string;
    }>(
      `INSERT INTO g4_finanzas.comprobante (
         id_cuenta, numero_consumo_origen, id_usuario, id_comprobante_ref, tipo, serie, correlativo,
         tipo_documento_cliente, numero_documento_cliente, razon_social_cliente, direccion_cliente,
         operacion_gravada, igv, total, estado, motivo_nota, xml_ubl, hash_cpe, cdr_estado,
         id_consulta_identidad, alerta_condicion_cliente
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, $10, $11,
         $12::numeric(12,2), $13::numeric(12,2), $14::numeric(12,2), 'FIRMADO', $15, $16, $17, 'PENDIENTE',
         $18, $19
       )
       RETURNING id_comprobante, tipo, serie, correlativo, estado, hash_cpe`,
      [
        input.id_cuenta ?? null,
        input.numero_consumo_origen ?? null,
        idUsuario,
        input.id_comprobante_ref ?? null,
        input.tipo,
        input.serie,
        correlativo,
        input.tipo_documento_cliente,
        input.numero_documento_cliente,
        customerName,
        customerAddress,
        gravadaStr,
        igvStr,
        totalStr,
        input.motivo_nota ?? null,
        xml,
        hashCpe,
        input.id_consulta_identidad ?? null,
        alertaCondicionCliente,
      ]
    );

    if (input.numero_consumo_origen) {
      await client.query(
        `UPDATE g4_finanzas.cobro
         SET id_comprobante = $2
         WHERE numero_consumo_origen = $1 AND estado = 'REGISTRADO'`,
        [input.numero_consumo_origen, insertRes.rows[0].id_comprobante]
      );
    }

    return insertRes.rows[0];
  };
  // Con `externalClient` se ejecuta dentro de la transacción del llamador (p. ej. anulación con nota de crédito).
  return externalClient ? run(externalClient) : withTransaction(ctx, run);
}

export async function enviarComprobanteSunatService(ctx: AuthContext, idComprobante: string) {
  const idUsuario = requireG4UserId(ctx);
  const prepared = await withTransaction(ctx, async (client) => {
    const docRes = await client.query<{
      id_comprobante: string;
      id_comprobante_ref: string | null;
      tipo: string;
      serie: string;
      correlativo: number;
      xml_ubl: string | null;
      hash_cpe: string | null;
      cdr_estado: string | null;
      numero_intento_sunat: number;
      version_xml_sunat: number;
      envio_sunat_en_proceso: boolean;
    }>(
      `SELECT id_comprobante, id_comprobante_ref, tipo, serie, correlativo, xml_ubl, hash_cpe,
              cdr_estado, COALESCE(numero_intento_sunat, 0) AS numero_intento_sunat,
              COALESCE(version_xml_sunat, 1) AS version_xml_sunat,
              (envio_sunat_en_proceso = TRUE
               AND COALESCE(fecha_ultimo_intento_sunat, CURRENT_TIMESTAMP) > CURRENT_TIMESTAMP - INTERVAL '5 minutes')
                AS envio_sunat_en_proceso
       FROM g4_finanzas.comprobante
       WHERE id_comprobante = $1
       FOR UPDATE`,
      [idComprobante]
    );
    const doc = docRes.rows[0];
    if (!doc) throw new NotFoundError('Comprobante no encontrado.');
    if (doc.cdr_estado === 'ACEPTADO_SUNAT' || doc.cdr_estado === 'OBSERVADO') {
      return { terminal: true as const, document: doc };
    }
    if (doc.cdr_estado === 'RECHAZADO_SUNAT') {
      throw new DomainRuleError(
        'El comprobante fue rechazado. Registra la corrección tributaria antes de reenviarlo.',
        'SUNAT_CORRECTION_REQUIRED'
      );
    }
    if (doc.envio_sunat_en_proceso) {
      throw new ConflictError('El comprobante ya está siendo enviado a SUNAT/OSE.', 'SUNAT_SEND_IN_PROGRESS');
    }
    if (!doc.xml_ubl || !doc.hash_cpe) {
      throw new DomainRuleError('El comprobante no contiene XML UBL firmado o hash verificable.');
    }
    const attempt = await client.query<{ numero_intento_sunat: number }>(
      `UPDATE g4_finanzas.comprobante
       SET envio_sunat_en_proceso = TRUE,
           numero_intento_sunat = COALESCE(numero_intento_sunat, 0) + 1,
           fecha_ultimo_intento_sunat = CURRENT_TIMESTAMP,
           ultimo_error_sunat = NULL
       WHERE id_comprobante = $1
       RETURNING numero_intento_sunat`,
      [idComprobante]
    );
    return {
      terminal: false as const,
      document: { ...doc, numero_intento_sunat: attempt.rows[0].numero_intento_sunat },
    };
  });
  if (prepared.terminal) {
    return { id_comprobante: idComprobante, cdr_estado: prepared.document.cdr_estado, idempotente: true };
  }

  let providerResult: TaxProviderResult;
  try {
    providerResult = await submitToTaxProvider({
      id: prepared.document.id_comprobante,
      version: prepared.document.version_xml_sunat,
      type: prepared.document.tipo,
      series: prepared.document.serie,
      correlativo: prepared.document.correlativo,
      xml: prepared.document.xml_ubl!,
      hash: prepared.document.hash_cpe!,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Error desconocido al conectar con SUNAT/OSE.';
    await withTransaction(ctx, async (client) => {
      await client.query(
        `UPDATE g4_finanzas.comprobante
         SET envio_sunat_en_proceso = FALSE,
             cdr_estado = 'PENDIENTE',
             ultimo_error_sunat = LEFT($2, 500),
             proximo_intento_sunat = CURRENT_TIMESTAMP + INTERVAL '5 minutes'
         WHERE id_comprobante = $1`,
        [idComprobante, detail]
      );
      await recordSunatHistory(client, {
        idComprobante,
        idUsuario,
        attempt: prepared.document.numero_intento_sunat,
        event: 'ERROR',
        status: 'PENDIENTE',
        description: detail,
        xmlHash: prepared.document.hash_cpe,
      });
    });
    if (error instanceof ServiceUnavailableError) throw error;
    throw new ServiceUnavailableError('No se pudo conectar con SUNAT/OSE. El comprobante continúa pendiente.', 'SUNAT_UNAVAILABLE');
  }

  return withTransaction(ctx, async (client) => {
    const updated = await client.query(
      `UPDATE g4_finanzas.comprobante
       SET envio_sunat_en_proceso = FALSE,
           cdr_estado = $2,
           estado = CASE
             WHEN $2 IN ('ACEPTADO_SUNAT', 'OBSERVADO') THEN 'ACEPTADO'
             WHEN $2 = 'RECHAZADO_SUNAT' THEN 'RECHAZADO'
             ELSE estado
           END,
           cdr_codigo = $3,
           cdr_descripcion = $4,
           mensaje_rechazo = CASE WHEN $2 = 'RECHAZADO_SUNAT' THEN LEFT($4, 250) ELSE NULL END,
           cdr_respuesta = $5::jsonb,
           fecha_envio_sunat = CURRENT_TIMESTAMP,
           proximo_intento_sunat = NULL,
           ultimo_error_sunat = NULL
       WHERE id_comprobante = $1
       RETURNING id_comprobante, cdr_estado, cdr_codigo, cdr_descripcion,
                 fecha_envio_sunat::text AS fecha_envio_sunat`,
      [idComprobante, providerResult.status, providerResult.code, providerResult.description, JSON.stringify(providerResult.raw)]
    );
    await recordSunatHistory(client, {
      idComprobante,
      idUsuario,
      attempt: prepared.document.numero_intento_sunat,
      event: 'RESPUESTA',
      status: providerResult.status,
      code: providerResult.code,
      description: providerResult.description,
      xmlHash: prepared.document.hash_cpe,
      detail: providerResult.raw,
    });
    if (
      prepared.document.tipo === 'NOTA_CREDITO'
      && prepared.document.id_comprobante_ref
      && ['ACEPTADO_SUNAT', 'OBSERVADO'].includes(providerResult.status)
    ) {
      await client.query(
        `UPDATE g4_finanzas.comprobante
         SET estado = 'ANULADO', anulacion_solicitada = FALSE
         WHERE id_comprobante = $1`,
        [prepared.document.id_comprobante_ref]
      );
    }
    return { ...updated.rows[0], idempotente: false };
  });
}

export async function corregirRechazoSunatService(
  ctx: AuthContext,
  idComprobante: string,
  input: {
    motivo_correccion: string;
    tipo_documento_cliente?: 'DNI' | 'RUC' | 'CE' | 'PAS';
    numero_documento_cliente?: string;
    razon_social_cliente?: string;
    direccion_cliente?: string | null;
  }
) {
  const idUsuario = requireG4UserId(ctx);
  return withTransaction(ctx, async (client) => {
    const result = await client.query<{
      id_comprobante: string;
      id_comprobante_ref: string | null;
      tipo: 'BOLETA' | 'FACTURA' | 'NOTA_CREDITO';
      serie: string;
      correlativo: number;
      tipo_documento_cliente: 'DNI' | 'RUC' | 'CE' | 'PAS';
      numero_documento_cliente: string;
      razon_social_cliente: string;
      direccion_cliente: string | null;
      operacion_gravada: string;
      igv: string;
      total: string;
      fecha_emision: string;
      motivo_nota: string | null;
      documento_referencia: string | null;
      cdr_estado: string | null;
      numero_intento_sunat: number;
      version_xml_sunat: number;
      envio_sunat_en_proceso: boolean;
    }>(
      `SELECT c.id_comprobante, c.id_comprobante_ref, c.tipo, c.serie, c.correlativo,
              c.tipo_documento_cliente, c.numero_documento_cliente, c.razon_social_cliente,
              c.direccion_cliente, c.operacion_gravada::text AS operacion_gravada,
              c.igv::text AS igv, c.total::text AS total, c.fecha_emision::text AS fecha_emision,
              c.motivo_nota, c.cdr_estado, COALESCE(c.numero_intento_sunat, 0) AS numero_intento_sunat,
              COALESCE(c.version_xml_sunat, 1) AS version_xml_sunat,
              c.envio_sunat_en_proceso,
              CASE WHEN ref.id_comprobante IS NOT NULL
                THEN ref.serie || '-' || ref.correlativo::text END AS documento_referencia
       FROM g4_finanzas.comprobante c
       LEFT JOIN g4_finanzas.comprobante ref ON ref.id_comprobante = c.id_comprobante_ref
       WHERE c.id_comprobante = $1
       FOR UPDATE OF c`,
      [idComprobante]
    );
    const doc = result.rows[0];
    if (!doc) throw new NotFoundError('Comprobante no encontrado.');
    if (doc.cdr_estado !== 'RECHAZADO_SUNAT') {
      throw new DomainRuleError('Solo pueden corregirse comprobantes rechazados por SUNAT/OSE.');
    }
    if (doc.envio_sunat_en_proceso) {
      throw new ConflictError('El comprobante todavía figura en proceso de envío.', 'SUNAT_SEND_IN_PROGRESS');
    }

    const tipoDocumento = input.tipo_documento_cliente ?? doc.tipo_documento_cliente;
    const numeroDocumento = input.numero_documento_cliente ?? doc.numero_documento_cliente;
    const razonSocial = input.razon_social_cliente ?? doc.razon_social_cliente;
    const direccion = input.direccion_cliente === undefined ? doc.direccion_cliente : input.direccion_cliente;
    if (doc.tipo === 'FACTURA' && tipoDocumento !== 'RUC') {
      throw new DomainRuleError('Una factura debe mantener un cliente identificado con RUC.');
    }
    if (tipoDocumento === 'RUC' && !/^\d{11}$/.test(numeroDocumento)) {
      throw new DomainRuleError('El RUC corregido debe contener exactamente 11 dígitos.');
    }
    if (tipoDocumento === 'DNI' && !/^\d{8}$/.test(numeroDocumento)) {
      throw new DomainRuleError('El DNI corregido debe contener exactamente 8 dígitos.');
    }

    const { xml, hashCpe } = buildUblXml({
      tipo: doc.tipo,
      serie: doc.serie,
      correlativo: doc.correlativo,
      fechaEmision: doc.fecha_emision,
      tipoDocCliente: tipoDocumento,
      numDocCliente: numeroDocumento,
      razonSocial,
      gravada: Number(doc.operacion_gravada).toFixed(2),
      igv: Number(doc.igv).toFixed(2),
      total: Number(doc.total).toFixed(2),
      documentoReferencia: doc.documento_referencia,
      motivoNota: doc.motivo_nota,
    });

    await client.query(
      `UPDATE g4_finanzas.comprobante
       SET tipo_documento_cliente = $2,
           numero_documento_cliente = $3,
           razon_social_cliente = $4,
           direccion_cliente = $5,
           xml_ubl = $6,
           hash_cpe = $7,
           version_xml_sunat = COALESCE(version_xml_sunat, 1) + 1,
           cdr_estado = 'PENDIENTE',
           estado = 'FIRMADO',
           cdr_codigo = NULL,
           cdr_descripcion = NULL,
           cdr_respuesta = NULL,
           mensaje_rechazo = NULL,
           ultimo_error_sunat = NULL,
           proximo_intento_sunat = NULL,
           motivo_correccion_sunat = $8,
           fecha_correccion_sunat = CURRENT_TIMESTAMP,
           id_usuario_corrige_sunat = $9
       WHERE id_comprobante = $1`,
      [
        idComprobante,
        tipoDocumento,
        numeroDocumento,
        razonSocial,
        direccion,
        xml,
        hashCpe,
        input.motivo_correccion.trim(),
        idUsuario,
      ]
    );
    await recordSunatHistory(client, {
      idComprobante,
      idUsuario,
      attempt: doc.numero_intento_sunat,
      event: 'CORRECCION',
      status: 'PENDIENTE',
      description: input.motivo_correccion.trim(),
      xmlHash: hashCpe,
      detail: {
        campos_corregidos: {
          tipo_documento_cliente: tipoDocumento !== doc.tipo_documento_cliente,
          numero_documento_cliente: numeroDocumento !== doc.numero_documento_cliente,
          razon_social_cliente: razonSocial !== doc.razon_social_cliente,
          direccion_cliente: direccion !== doc.direccion_cliente,
        },
        serie_preservada: doc.serie,
        correlativo_preservado: doc.correlativo,
        total_preservado: doc.total,
        version_xml_anterior: doc.version_xml_sunat,
      },
    });
    return {
      id_comprobante: idComprobante,
      cdr_estado: 'PENDIENTE',
      serie: doc.serie,
      correlativo: doc.correlativo,
      total: doc.total,
      preparado_para_reenvio: true,
    };
  });
}

export async function getTurnosCajaService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listTurnosCaja(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function abrirTurnoCajaService(
  ctx: AuthContext,
  input: { turno: 'MANANA' | 'TARDE' | 'NOCHE'; saldo_inicial: string }
) {
  const idUsuario = requireG4UserId(ctx);
  return withTransaction(ctx, async (client) => {
    const turnoAbierto = await client.query<{ id_turno_caja: string }>(
      `SELECT id_turno_caja
       FROM g4_finanzas.turno_caja
       WHERE estado = 'ABIERTA'
       LIMIT 1
       FOR UPDATE`,
    );
    if (turnoAbierto.rows[0]) {
      throw new DomainRuleError('Ya existe un turno de caja abierto en esta sede. Debe cerrarlo antes de abrir otro.');
    }

    const res = await client.query<{ id_turno_caja: string; estado: string }>(
      `INSERT INTO g4_finanzas.turno_caja (id_usuario, turno, saldo_inicial, estado)
       VALUES ($1, $2, $3::numeric(12,2), 'ABIERTA')
       RETURNING id_turno_caja, estado`,
      [idUsuario, input.turno, input.saldo_inicial]
    );
    return res.rows[0];
  });
}

export async function cerrarTurnoCajaService(
  ctx: AuthContext,
  idTurnoCaja: string,
  input: {
    saldo_final: string;
    justificacion_diferencia?: string | null;
    motivo_excepcion?: string | null;
  }
) {
  const idUsuarioCierre = requireG4UserId(ctx);
  const outcome = await withTransaction(ctx, async (client) => {
    const turnoRes = await client.query<{ saldo_inicial: string; estado: string; id_usuario: number }>(
      `SELECT saldo_inicial::text AS saldo_inicial, estado, id_usuario
       FROM g4_finanzas.turno_caja
       WHERE id_turno_caja = $1 FOR UPDATE`,
      [idTurnoCaja]
    );
    const turno = turnoRes.rows[0];
    if (!turno) throw new NotFoundError('Turno de caja no encontrado.');
    if (turno.estado !== 'ABIERTA') throw new DomainRuleError('El turno de caja ya está cerrado.');

    const cobrosEfectivoRes = await client.query<{ total: string }>(
      `SELECT COALESCE(SUM(monto), 0)::text AS total
       FROM g4_finanzas.cobro
       WHERE id_turno_caja = $1 AND estado = 'REGISTRADO' AND medio_pago = 'EFECTIVO'`,
      [idTurnoCaja]
    );
    const movsRes = await client.query<{ neto: string }>(
      `SELECT COALESCE(SUM(CASE WHEN tipo = 'INGRESO' THEN importe ELSE -importe END), 0)::text AS neto
       FROM g4_finanzas.movimiento_caja WHERE id_turno_caja = $1`,
      [idTurnoCaja]
    );

    const esperado = (
      Number(turno.saldo_inicial) +
      Number(cobrosEfectivoRes.rows[0]?.total ?? 0) +
      Number(movsRes.rows[0]?.neto ?? 0)
    ).toFixed(2);

    const diff = Number((Number(input.saldo_final) - Number(esperado)).toFixed(2));
    const tieneDiferencia = Math.abs(diff) >= 0.01;
    const alertaDescuadre = await registerCashDifferenceAlert(client, {
      idTurnoCaja,
      idUsuario: turno.id_usuario,
      diferencia: diff,
      saldoEsperado: Number(esperado),
    });
    const alertaAlta = await findPendingHighAlert(client, { idTurnoCaja });
    if (alertaAlta) {
      return {
        bloqueado_por_alerta: true as const,
        id_alerta: alertaAlta.id_alerta,
        tipo_operacion: alertaAlta.tipo_operacion,
        alerta_generada: alertaDescuadre,
      };
    }
    let idUsuarioAutoriza: number | null = null;
    if (tieneDiferencia) {
      if (!input.justificacion_diferencia?.trim() || !input.motivo_excepcion?.trim()) {
        throw new DomainRuleError(
          `Existe una diferencia de S/ ${diff.toFixed(2)} respecto al esperado (S/ ${esperado}). Debe justificarla y solicitar autorización.`
        );
      }
      const autorizado = ctx.roles.some((role) =>
        ['ADMINISTRADOR', 'ADMIN_SISTEMA', 'SUPER_ADMIN', 'JEFE_FINANZAS', 'GERENTE_FINANCIERO'].includes(role.toUpperCase())
      );
      if (!autorizado) {
        throw new DomainRuleError('El descuadre debe ser cerrado por Administrador, Jefe de Finanzas o Gerente Financiero.');
      }
      if (turno.id_usuario === idUsuarioCierre) {
        throw new DomainRuleError('Quien abrió el turno no puede autorizar su propio descuadre. Otro responsable financiero debe cerrar la caja.');
      }
      idUsuarioAutoriza = idUsuarioCierre;
    }

    const res = await client.query<{
      id_turno_caja: string;
      saldo_esperado: string;
      saldo_final: string;
      diferencia: string;
      estado: string;
    }>(
      `UPDATE g4_finanzas.turno_caja
       SET
         saldo_esperado = $2::numeric(12,2),
         saldo_final = $3::numeric(12,2),
         justificacion_diferencia = $4,
         id_usuario_autoriza = $5,
         motivo_excepcion = $6,
         id_usuario_cierre = $7,
         fecha_cierre = CURRENT_TIMESTAMP,
         estado = 'CERRADA'
       WHERE id_turno_caja = $1
       RETURNING id_turno_caja, saldo_esperado::text AS saldo_esperado, saldo_final::text AS saldo_final, diferencia::text AS diferencia, estado`,
      [
        idTurnoCaja,
        esperado,
        input.saldo_final,
        input.justificacion_diferencia ?? null,
        idUsuarioAutoriza,
        tieneDiferencia ? input.motivo_excepcion?.trim() ?? null : null,
        idUsuarioCierre,
      ]
    );

    return { ...res.rows[0], bloqueado_por_alerta: false as const, alerta_generada: alertaDescuadre };
  });
  if (outcome.bloqueado_por_alerta) {
    throw new DomainRuleError(
      `El cierre quedó bloqueado por la alerta financiera alta ${outcome.id_alerta}. Otro responsable debe revisarla en IA Financiera y luego reintentar el cierre.`,
      'FINANCIAL_ALERT_BLOCKS_CLOSURE'
    );
  }
  return outcome;
}

export async function registrarCobroService(
  ctx: AuthContext,
  input: {
    id_cuenta: string;
    id_turno_caja: string;
    id_comprobante?: string | null;
    monto: string;
    medio_pago: 'EFECTIVO' | 'TARJETA' | 'TRANSFERENCIA' | 'BILLETERA_DIGITAL';
    referencia_pago?: string | null;
  }
) {
  const idUsuario = requireG4UserId(ctx);
  return withTransaction(ctx, async (client) => {
    const turnoRes = await client.query<{ estado: string }>(
      `SELECT estado FROM g4_finanzas.turno_caja WHERE id_turno_caja = $1 FOR UPDATE`,
      [input.id_turno_caja]
    );
    if (!turnoRes.rows[0] || turnoRes.rows[0].estado !== 'ABIERTA') {
      throw new DomainRuleError('El cobro requiere un turno de caja en estado ABIERTA.');
    }

    const cuentaRes = await client.query<{ saldo_pendiente: string; estado: string }>(
      `SELECT saldo_pendiente::text AS saldo_pendiente, estado
       FROM g4_finanzas.cuenta WHERE id_cuenta = $1 FOR UPDATE`,
      [input.id_cuenta]
    );
    const cuenta = cuentaRes.rows[0];
    if (!cuenta) throw new NotFoundError('Cuenta no encontrada.');
    if (!['ACTIVA', 'AJUSTE'].includes(cuenta.estado)) throw new DomainRuleError('No se pueden registrar cobros en una cuenta cerrada.');

    const saldoActual = Number(cuenta.saldo_pendiente);
    const montoCobro = Number(input.monto);
    if (montoCobro > saldoActual + 0.001) {
      throw new DomainRuleError(`El monto (S/ ${montoCobro.toFixed(2)}) supera el saldo pendiente (S/ ${saldoActual.toFixed(2)}).`);
    }

    const cobroRes = await client.query<{ id_cobro: string; estado: string }>(
      `INSERT INTO g4_finanzas.cobro (
         id_cuenta, id_turno_caja, id_usuario, id_comprobante, monto, medio_pago, referencia_pago
       ) VALUES ($1, $2, $3, $4, $5::numeric(12,2), $6, $7)
       RETURNING id_cobro, estado`,
      [input.id_cuenta, input.id_turno_caja, idUsuario, input.id_comprobante ?? null, input.monto, input.medio_pago,
       input.referencia_pago?.trim() || null]
    );

    const nuevoSaldo = Math.max(0, saldoActual - montoCobro).toFixed(2);
    await client.query(
      `UPDATE g4_finanzas.cuenta SET saldo_pendiente = $2::numeric(12,2) WHERE id_cuenta = $1`,
      [input.id_cuenta, nuevoSaldo]
    );

    await client.query(
      `INSERT INTO g4_finanzas.historial_cuenta (
         id_cuenta, id_usuario, tipo_movimiento, importe, detalle
       ) VALUES ($1, $2, 'COBRO', $3::numeric(12,2), $4::jsonb)`,
      [input.id_cuenta, idUsuario, input.monto, JSON.stringify({ medio_pago: input.medio_pago, referencia_pago: input.referencia_pago ?? null })]
    );

    const alerta = await registerPaymentAnomaly(client, {
      idCobro: cobroRes.rows[0].id_cobro,
      idUsuario,
      idCuenta: input.id_cuenta,
      idTurnoCaja: input.id_turno_caja,
      monto: montoCobro,
    });

    return { ...cobroRes.rows[0], saldo_restante: nuevoSaldo, alerta_financiera: alerta };
  });
}

export async function anularCobroService(ctx: AuthContext, idCobro: string, motivo: string) {
  const idUsuario = requireG4UserId(ctx);
  return withTransaction(ctx, async (client) => {
    const cobroRes = await client.query<{
      id_cobro: string;
      id_cuenta: string | null;
      id_turno_caja: string;
      id_comprobante: string | null;
      monto: string;
      estado: string;
      estado_turno: string;
      estado_comprobante: string | null;
      id_cuenta_por_cobrar: string | null;
    }>(
      `SELECT c.id_cobro, c.id_cuenta, c.id_turno_caja, c.id_comprobante, c.id_cuenta_por_cobrar,
              c.monto::text AS monto, c.estado, t.estado AS estado_turno,
              comp.estado AS estado_comprobante
       FROM g4_finanzas.cobro c
       JOIN g4_finanzas.turno_caja t ON t.id_turno_caja = c.id_turno_caja
       LEFT JOIN g4_finanzas.comprobante comp ON comp.id_comprobante = c.id_comprobante
       WHERE c.id_cobro = $1
       FOR UPDATE OF c, t`,
      [idCobro]
    );
    const cobro = cobroRes.rows[0];
    if (!cobro) throw new NotFoundError('Cobro no encontrado.');
    if (cobro.estado === 'ANULADO') {
      throw new DomainRuleError('El cobro ya se encuentra anulado.');
    }
    if (!cobro.id_cuenta && !cobro.id_cuenta_por_cobrar) {
      throw new DomainRuleError(
        'Los pagos directos de Servicios deben anularse desde su consumo de origen para revertir también inventario e integración.'
      );
    }
    if (!cobro.id_cuenta_por_cobrar && cobro.id_comprobante && cobro.estado_comprobante !== 'ANULADO') {
      throw new DomainRuleError(
        'El cobro tiene un comprobante asociado. Emite la nota de crédito o anula primero el comprobante fiscal.'
      );
    }
    if (cobro.estado_turno !== 'ABIERTA') {
      throw new DomainRuleError(
        'No se puede modificar un turno de caja cerrado. Registra el ajuste mediante el procedimiento financiero autorizado.'
      );
    }

    if (cobro.id_cuenta_por_cobrar) {
      const cxcRes = await client.query<{ monto_pagado: string }>(
        `SELECT monto_pagado::text AS monto_pagado
         FROM g4_finanzas.cuenta_por_cobrar
         WHERE id_cuenta_por_cobrar = $1 FOR UPDATE`,
        [cobro.id_cuenta_por_cobrar]
      );
      const cxc = cxcRes.rows[0];
      if (!cxc) throw new NotFoundError('La cuenta por cobrar vinculada ya no existe.');
      if (Number(cxc.monto_pagado) + 0.001 < Number(cobro.monto)) {
        throw new DomainRuleError('La CxC no conserva un importe cobrado suficiente para revertir este pago.');
      }
      const cxcActualizada = await client.query<{ saldo_pendiente: string; estado: string }>(
        `UPDATE g4_finanzas.cuenta_por_cobrar
         SET monto_pagado = monto_pagado - $2::numeric(12,2),
             estado = CASE
               WHEN fecha_vencimiento < CURRENT_DATE THEN 'VENCIDA'
               ELSE 'VIGENTE'
             END,
             nota_seguimiento = concat_ws(' | ', nota_seguimiento, $3)
         WHERE id_cuenta_por_cobrar = $1
         RETURNING saldo_pendiente::text AS saldo_pendiente, estado`,
        [cobro.id_cuenta_por_cobrar, cobro.monto, `Pago anulado: ${motivo.trim()}`]
      );
      await client.query(
        `UPDATE g4_finanzas.cobro
         SET estado = 'ANULADO', motivo_anulacion = $2,
             id_usuario_anula = $3, fecha_hora_anulacion = CURRENT_TIMESTAMP
         WHERE id_cobro = $1`,
        [idCobro, motivo.trim(), idUsuario]
      );
      if (cobro.id_cuenta) {
        await client.query(
          `INSERT INTO g4_finanzas.historial_cuenta
             (id_cuenta, id_usuario, tipo_movimiento, importe, motivo, detalle)
           VALUES ($1, $2, 'ACTUALIZACION', $3::numeric(12,2), $4, $5::jsonb)`,
          [
            cobro.id_cuenta,
            idUsuario,
            cobro.monto,
            `Anulación de cobranza CxC: ${motivo.trim()}`,
            JSON.stringify({ id_cobro: idCobro, id_cxc: cobro.id_cuenta_por_cobrar }),
          ]
        );
      }
      return {
        id_cobro: idCobro,
        estado: 'ANULADO',
        id_cuenta_por_cobrar: cobro.id_cuenta_por_cobrar,
        saldo_restaurado: cxcActualizada.rows[0].saldo_pendiente,
        estado_cxc: cxcActualizada.rows[0].estado,
        motivo_anulacion: motivo.trim(),
      };
    }

    const cuentaRes = await client.query<{ saldo_pendiente: string; estado: string }>(
      `SELECT saldo_pendiente::text AS saldo_pendiente, estado
       FROM g4_finanzas.cuenta
       WHERE id_cuenta = $1
       FOR UPDATE`,
      [cobro.id_cuenta]
    );
    const cuenta = cuentaRes.rows[0];
    if (!cuenta) throw new NotFoundError('La cuenta vinculada al cobro ya no existe.');
    if (!['ACTIVA', 'AJUSTE'].includes(cuenta.estado)) {
      throw new DomainRuleError('La cuenta está cerrada. Debe reabrirse mediante el flujo financiero autorizado antes de anular el cobro.');
    }

    const nuevoSaldo = (Number(cuenta.saldo_pendiente) + Number(cobro.monto)).toFixed(2);
    await client.query(
      `UPDATE g4_finanzas.cuenta
       SET saldo_pendiente = $2::numeric(12,2)
       WHERE id_cuenta = $1`,
      [cobro.id_cuenta, nuevoSaldo]
    );
    await client.query(
      `UPDATE g4_finanzas.cobro
       SET estado = 'ANULADO',
           motivo_anulacion = $2,
           id_usuario_anula = $3,
           fecha_hora_anulacion = CURRENT_TIMESTAMP
       WHERE id_cobro = $1`,
      [idCobro, motivo.trim(), idUsuario]
    );
    await client.query(
      `INSERT INTO g4_finanzas.historial_cuenta (
         id_cuenta, id_usuario, tipo_movimiento, importe, motivo, detalle
       ) VALUES ($1, $2, 'ACTUALIZACION', $3::numeric(12,2), $4, $5::jsonb)`,
      [
        cobro.id_cuenta,
        idUsuario,
        cobro.monto,
        `Anulación de cobro: ${motivo.trim()}`,
        JSON.stringify({ id_cobro: idCobro, operacion: 'ANULACION_COBRO', saldo_restaurado: nuevoSaldo }),
      ]
    );

    return {
      id_cobro: idCobro,
      estado: 'ANULADO',
      saldo_restaurado: nuevoSaldo,
      motivo_anulacion: motivo.trim(),
    };
  });
}

export async function getGastosService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listGastos(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function createGastoService(
  ctx: AuthContext,
  input: {
    id_centro_costo: number;
    categoria: string;
    proveedor: string;
    concepto: string;
    monto: string;
    comprobante_sustento: string;
  }
) {
  const idUsuario = requireG4UserId(ctx);
  return withTransaction(ctx, async (client) => {
    const res = await client.query<{ id_gasto: string; estado: string }>(
      `INSERT INTO g4_finanzas.gasto (
         id_usuario, id_centro_costo, categoria, proveedor, concepto, monto, comprobante_sustento, estado
       ) VALUES ($1, $2, $3, $4, $5, $6::numeric(12,2), $7, 'PENDIENTE')
       RETURNING id_gasto, estado`,
      [idUsuario, input.id_centro_costo, input.categoria, input.proveedor, input.concepto, input.monto, input.comprobante_sustento]
    );
    return res.rows[0];
  });
}

export async function decidirGastoService(
  ctx: AuthContext,
  idGasto: string,
  decision: 'APROBADO' | 'RECHAZADO',
  motivo?: string | null
) {
  const idAprobador = requireG4UserId(ctx);
  return withTransaction(ctx, async (client) => {
    const gastoRes = await client.query<{ id_usuario: number; estado: string }>(
      `SELECT id_usuario, estado
       FROM g4_finanzas.gasto
       WHERE id_gasto = $1
       FOR UPDATE`,
      [idGasto]
    );
    const gasto = gastoRes.rows[0];
    if (!gasto) throw new NotFoundError('Gasto no encontrado.');
    if (gasto.estado !== 'PENDIENTE') {
      throw new DomainRuleError(`El gasto ya fue decidido con estado ${gasto.estado}.`);
    }
    if (gasto.id_usuario === idAprobador) {
      throw new DomainRuleError('Quien registró el gasto no puede aprobarlo ni rechazarlo. Debe decidirlo otro responsable financiero.');
    }
    const motivoNormalizado = motivo?.trim() || null;
    if (decision === 'RECHAZADO' && !motivoNormalizado) {
      throw new DomainRuleError('El rechazo del gasto requiere un motivo.');
    }

    const res = await client.query<{
      id_gasto: string;
      estado: string;
      fecha_decision: string;
    }>(
      `UPDATE g4_finanzas.gasto
       SET estado = $2,
           id_usuario_aprobador = $3,
           fecha_aprobacion = CURRENT_TIMESTAMP,
           fecha_decision = CURRENT_TIMESTAMP,
           motivo_decision = $4
       WHERE id_gasto = $1
       RETURNING id_gasto, estado, fecha_decision::text AS fecha_decision`,
      [idGasto, decision, idAprobador, motivoNormalizado]
    );
    return res.rows[0];
  });
}

export async function getCuentasPorCobrarService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listCuentasPorCobrar(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function registrarSeguimientoCxcService(
  ctx: AuthContext,
  idCxc: string,
  input: {
    canal: 'LLAMADA' | 'CORREO' | 'WHATSAPP' | 'PRESENCIAL' | 'OTRO';
    resultado: string;
    compromiso_pago?: string | null;
    proxima_gestion?: string | null;
  }
) {
  const idUsuario = requireG4UserId(ctx);
  return withTransaction(ctx, async (client) => {
    const cxcRes = await client.query<{ estado: string }>(
      `SELECT estado
       FROM g4_finanzas.cuenta_por_cobrar
       WHERE id_cuenta_por_cobrar = $1
       FOR UPDATE`,
      [idCxc]
    );
    const cxc = cxcRes.rows[0];
    if (!cxc) throw new NotFoundError('Cuenta por cobrar no encontrada.');
    if (!['VIGENTE', 'VENCIDA'].includes(cxc.estado)) {
      throw new DomainRuleError(`No se puede registrar seguimiento en una CxC con estado ${cxc.estado}.`);
    }
    const currentDateRes = await client.query<{ today: string }>(`SELECT CURRENT_DATE::text AS today`);
    const today = currentDateRes.rows[0].today;
    const dates = [input.compromiso_pago, input.proxima_gestion].filter(Boolean) as string[];
    if (dates.some((date) => date < today)) {
      throw new DomainRuleError('Las fechas de compromiso y próxima gestión no pueden estar en el pasado.');
    }

    const inserted = await client.query<{
      id_seguimiento: string;
      fecha_hora: string;
    }>(
      `INSERT INTO g4_finanzas.seguimiento_cxc (
         id_cuenta_por_cobrar, id_usuario, canal, resultado,
         compromiso_pago, proxima_gestion
       ) VALUES ($1, $2, $3, $4, $5::date, $6::date)
       RETURNING id_seguimiento::text AS id_seguimiento, fecha_hora::text AS fecha_hora`,
      [
        idCxc,
        idUsuario,
        input.canal,
        input.resultado.trim(),
        input.compromiso_pago ?? null,
        input.proxima_gestion ?? null,
      ]
    );
    await client.query(
      `UPDATE g4_finanzas.cuenta_por_cobrar
       SET nota_seguimiento = LEFT($2, 500),
           estado = CASE WHEN fecha_vencimiento < CURRENT_DATE THEN 'VENCIDA' ELSE estado END,
           fecha_actualizacion = CURRENT_TIMESTAMP
       WHERE id_cuenta_por_cobrar = $1`,
      [idCxc, `${input.canal}: ${input.resultado.trim()}`]
    );
    return {
      ...inserted.rows[0],
      id_cuenta_por_cobrar: idCxc,
      canal: input.canal,
      resultado: input.resultado.trim(),
      compromiso_pago: input.compromiso_pago ?? null,
      proxima_gestion: input.proxima_gestion ?? null,
    };
  });
}

export async function getAlertasFinancierasService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listAlertasFinancieras(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function getProyeccionesFinancierasService(ctx: AuthContext, params: PaginationParams) {
  const { rows, total } = await withReadOnlyClient((client) => repo.listProyeccionesFinancieras(client, params), ctx);
  return buildPaginatedResponse(rows, total, params.page, params.pageSize);
}

export async function decidirAlertaFinancieraService(
  ctx: AuthContext,
  idAlerta: string,
  input: { clasificacion: 'CONFIRMADA' | 'JUSTIFICADA' | 'FALSO_POSITIVO'; justificacion: string }
) {
  const idRevisor = requireG4UserId(ctx);
  return withTransaction(ctx, async (client) => {
    const alertaRes = await client.query<{
      id_usuario: number | null;
      id_usuario_revisor: number | null;
      clasificacion: string;
    }>(
      `SELECT id_usuario, id_usuario_revisor, clasificacion
       FROM g4_finanzas.alerta_financiera
       WHERE id_alerta = $1
       FOR UPDATE`,
      [idAlerta]
    );
    const alerta = alertaRes.rows[0];
    if (!alerta) throw new NotFoundError('Alerta financiera no encontrada.');
    if (alerta.id_usuario_revisor || alerta.clasificacion !== 'PENDIENTE') {
      throw new DomainRuleError('La alerta financiera ya fue revisada y no puede reclasificarse.');
    }
    if (alerta.id_usuario != null && alerta.id_usuario === idRevisor) {
      throw new DomainRuleError('El usuario relacionado con la operación no puede revisar su propia alerta financiera.');
    }

    const res = await client.query<{ id_alerta: string; clasificacion: string }>(
      `UPDATE g4_finanzas.alerta_financiera
       SET
         clasificacion = $2,
         justificacion = $3,
         id_usuario_revisor = $4,
         fecha_revision = CURRENT_TIMESTAMP
       WHERE id_alerta = $1
       RETURNING id_alerta, clasificacion`,
      [idAlerta, input.clasificacion, input.justificacion, idRevisor]
    );
    return res.rows[0];
  });
}
