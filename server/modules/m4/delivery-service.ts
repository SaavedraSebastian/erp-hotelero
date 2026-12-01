import type { PoolClient } from 'pg';
import { withTransaction } from '../../shared/database/transaction.ts';
import { ConflictError, DomainRuleError, NotFoundError, ServiceUnavailableError } from '../../shared/errors/app-error.ts';
import type { AuthContext } from '../../shared/types/context.ts';
import { createTextPdf, escapeEmailHtml, sendTransactionalEmail, type EmailAttachment } from './document-delivery.ts';

function requireG4UserId(ctx: AuthContext): number {
  if (!ctx.idUsuarioG4) {
    throw new DomainRuleError(
      'Tu usuario no está vinculado a un operador activo de Finanzas. Solicita a un administrador que lo asigne en Configuración > Usuarios.'
    );
  }
  return ctx.idUsuarioG4;
}

type PreparedDelivery = {
  idEnvio: string;
  attempt: number;
  to: string;
  subject: string;
  html: string;
  attachments: EmailAttachment[];
};

async function reserveDelivery(
  client: PoolClient,
  input: {
    idUsuario: number;
    idComprobante?: string | null;
    idCuenta?: string | null;
    type: 'COMPROBANTE' | 'ESTADO_CUENTA';
    to: string;
    subject: string;
    attachmentNames: string[];
  }
): Promise<{ idEnvio: string; attempt: number }> {
  const previous = await client.query<{ id_envio: string; envio_en_proceso: boolean }>(
    `SELECT id_envio,
            (envio_en_proceso = TRUE
             AND COALESCE(fecha_ultimo_intento, CURRENT_TIMESTAMP) > CURRENT_TIMESTAMP - INTERVAL '5 minutes') AS envio_en_proceso
     FROM g4_finanzas.envio_documento
     WHERE tipo = $1 AND correo_destino = $2
       AND (($3::varchar IS NOT NULL AND id_comprobante = $3)
         OR ($4::varchar IS NOT NULL AND id_cuenta = $4))
       AND estado IN ('PENDIENTE', 'FALLIDO')
     ORDER BY fecha_hora DESC
     LIMIT 1
     FOR UPDATE`,
    [input.type, input.to, input.idComprobante ?? null, input.idCuenta ?? null]
  );
  if (previous.rows[0]?.envio_en_proceso) {
    throw new ConflictError('El documento ya está siendo enviado a este correo.', 'EMAIL_SEND_IN_PROGRESS');
  }
  if (previous.rows[0]) {
    const updated = await client.query<{ id_envio: string; numero_intento: number }>(
      `UPDATE g4_finanzas.envio_documento
       SET estado = 'PENDIENTE', envio_en_proceso = TRUE,
           numero_intento = COALESCE(numero_intento, 0) + 1,
           fecha_ultimo_intento = CURRENT_TIMESTAMP,
           ultimo_error = NULL, proximo_intento = NULL,
           asunto = $2, adjuntos = $3::jsonb
       WHERE id_envio = $1
       RETURNING id_envio, numero_intento`,
      [previous.rows[0].id_envio, input.subject, JSON.stringify(input.attachmentNames)]
    );
    return { idEnvio: updated.rows[0].id_envio, attempt: updated.rows[0].numero_intento };
  }

  const inserted = await client.query<{ id_envio: string; numero_intento: number }>(
    `INSERT INTO g4_finanzas.envio_documento (
       id_usuario, id_comprobante, id_cuenta, tipo, correo_destino, estado,
       numero_intento, fecha_ultimo_intento, envio_en_proceso, asunto, adjuntos
     ) VALUES ($1, $2, $3, $4, $5, 'PENDIENTE', 1, CURRENT_TIMESTAMP, TRUE, $6, $7::jsonb)
     RETURNING id_envio, numero_intento`,
    [
      input.idUsuario,
      input.idComprobante ?? null,
      input.idCuenta ?? null,
      input.type,
      input.to,
      input.subject,
      JSON.stringify(input.attachmentNames),
    ]
  );
  return { idEnvio: inserted.rows[0].id_envio, attempt: inserted.rows[0].numero_intento };
}

async function deliver(ctx: AuthContext, prepared: PreparedDelivery) {
  let provider: Awaited<ReturnType<typeof sendTransactionalEmail>>;
  try {
    provider = await sendTransactionalEmail({
      to: prepared.to,
      subject: prepared.subject,
      html: prepared.html,
      attachments: prepared.attachments,
      idempotencyKey: prepared.idEnvio,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Error desconocido al enviar el correo.';
    await withTransaction(ctx, (client) => client.query(
      `UPDATE g4_finanzas.envio_documento
       SET estado = 'FALLIDO', envio_en_proceso = FALSE,
           ultimo_error = LEFT($2, 500),
           proximo_intento = CURRENT_TIMESTAMP + INTERVAL '5 minutes'
       WHERE id_envio = $1`,
      [prepared.idEnvio, detail]
    ));
    if (error instanceof ServiceUnavailableError) throw error;
    throw new ServiceUnavailableError('No se pudo enviar el documento por correo.', 'EMAIL_UNAVAILABLE');
  }
  return withTransaction(ctx, async (client) => {
    const result = await client.query(
      `UPDATE g4_finanzas.envio_documento
       SET estado = 'ENVIADO', envio_en_proceso = FALSE,
           fecha_envio = CURRENT_TIMESTAMP, proveedor_id = $2,
           respuesta_proveedor = $3::jsonb, proximo_intento = NULL, ultimo_error = NULL
       WHERE id_envio = $1
       RETURNING id_envio, tipo, correo_destino, estado, numero_intento,
                 fecha_envio::text AS fecha_envio`,
      [prepared.idEnvio, provider.providerId, JSON.stringify(provider.raw)]
    );
    return result.rows[0];
  });
}

export async function sendInvoiceEmailService(ctx: AuthContext, idComprobante: string, to: string) {
  const idUsuario = requireG4UserId(ctx);
  const prepared = await withTransaction(ctx, async (client): Promise<PreparedDelivery> => {
    const result = await client.query<{
      tipo: string; serie: string; correlativo: number; razon_social_cliente: string;
      numero_documento_cliente: string; operacion_gravada: string; igv: string; total: string;
      fecha_emision: string; xml_ubl: string | null; cdr_estado: string | null;
    }>(
      `SELECT tipo, serie, correlativo, razon_social_cliente, numero_documento_cliente,
              operacion_gravada::text AS operacion_gravada, igv::text AS igv,
              total::text AS total, fecha_emision::text AS fecha_emision, xml_ubl, cdr_estado
       FROM g4_finanzas.comprobante
       WHERE id_comprobante = $1
       FOR UPDATE`,
      [idComprobante]
    );
    const invoice = result.rows[0];
    if (!invoice) throw new NotFoundError('Comprobante no encontrado.');
    if (!['ACEPTADO_SUNAT', 'OBSERVADO'].includes(String(invoice.cdr_estado))) {
      throw new DomainRuleError('Solo se pueden enviar comprobantes aceptados por SUNAT/OSE.');
    }
    if (!invoice.xml_ubl) throw new DomainRuleError('El comprobante no contiene el XML tributario.');
    const documentNumber = `${invoice.serie}-${invoice.correlativo}`;
    const pdf = createTextPdf(`${invoice.tipo} ${documentNumber}`, [
      'Hotel Boulevard S.A.C. - RUC 20601234561',
      `Fecha de emision: ${invoice.fecha_emision.slice(0, 10)}`,
      `Cliente: ${invoice.razon_social_cliente}`,
      `Documento: ${invoice.numero_documento_cliente}`,
      '',
      `Operacion gravada: S/ ${Number(invoice.operacion_gravada).toFixed(2)}`,
      `IGV: S/ ${Number(invoice.igv).toFixed(2)}`,
      `TOTAL: S/ ${Number(invoice.total).toFixed(2)}`,
      '',
      `Estado SUNAT/OSE: ${invoice.cdr_estado}`,
    ]);
    const attachments: EmailAttachment[] = [
      { filename: `${documentNumber}.pdf`, contentType: 'application/pdf', content: pdf },
      { filename: `${documentNumber}.xml`, contentType: 'application/xml', content: Buffer.from(invoice.xml_ubl, 'utf8') },
    ];
    const subject = `${invoice.tipo} ${documentNumber} - Hotel Boulevard`;
    const reserved = await reserveDelivery(client, {
      idUsuario, idComprobante, type: 'COMPROBANTE', to, subject,
      attachmentNames: attachments.map((attachment) => attachment.filename),
    });
    return {
      ...reserved, to, subject, attachments,
      html: `<p>Estimado(a) ${escapeEmailHtml(invoice.razon_social_cliente)},</p><p>Adjuntamos su comprobante electrónico ${escapeEmailHtml(documentNumber)} en formatos PDF y XML.</p><p>Hotel Boulevard</p>`,
    };
  });
  return deliver(ctx, prepared);
}

export async function sendAccountStatementEmailService(ctx: AuthContext, idCuenta: string, to: string) {
  const idUsuario = requireG4UserId(ctx);
  const prepared = await withTransaction(ctx, async (client): Promise<PreparedDelivery> => {
    const accountResult = await client.query<{
      huesped: string; habitacion: string | null; saldo_pendiente: string; estado: string;
      fecha_apertura: string; fecha_cierre: string | null;
    }>(
      `SELECT concat_ws(' ', h.nombres, h.apellidos) AS huesped, hab.numero AS habitacion,
              c.saldo_pendiente::text AS saldo_pendiente, c.estado,
              c.fecha_apertura::text AS fecha_apertura, c.fecha_cierre::text AS fecha_cierre
       FROM g4_finanzas.cuenta c
       JOIN g1_reservas.huesped h ON h.id_huesped = c.id_huesped
       LEFT JOIN g1_reservas.habitacion hab ON hab.id_habitacion = c.id_habitacion
       WHERE c.id_cuenta = $1
       FOR UPDATE OF c`,
      [idCuenta]
    );
    const account = accountResult.rows[0];
    if (!account) throw new NotFoundError('Cuenta no encontrada.');
    const movements = await client.query<{ fecha: string; concepto: string; importe: string; clase: string }>(
      `SELECT fecha::text AS fecha, concepto, importe::text AS importe, 'CARGO'::text AS clase
       FROM g4_finanzas.consumo WHERE id_cuenta = $1 AND estado <> 'ANULADO'
       UNION ALL
       SELECT fecha_hora::text AS fecha, 'Pago ' || medio_pago, monto::text AS importe, 'PAGO'::text AS clase
       FROM g4_finanzas.cobro WHERE id_cuenta = $1 AND estado = 'REGISTRADO'
       ORDER BY fecha`,
      [idCuenta]
    );
    const pdf = createTextPdf(`Estado de cuenta ${idCuenta}`, [
      'Hotel Boulevard S.A.C. - RUC 20601234561',
      `Huesped: ${account.huesped}`,
      `Habitacion: ${account.habitacion ?? 'Sin habitacion'}`,
      `Apertura: ${account.fecha_apertura}`,
      `Estado: ${account.estado}`,
      '',
      'FECHA | MOVIMIENTO | IMPORTE',
      ...movements.rows.map((movement) =>
        `${movement.fecha.slice(0, 16)} | ${movement.clase} - ${movement.concepto} | ${movement.clase === 'PAGO' ? '-' : ''}S/ ${Number(movement.importe).toFixed(2)}`
      ),
      '',
      `SALDO PENDIENTE: S/ ${Number(account.saldo_pendiente).toFixed(2)}`,
    ]);
    const attachments: EmailAttachment[] = [
      { filename: `estado-cuenta-${idCuenta}.pdf`, contentType: 'application/pdf', content: pdf },
    ];
    const subject = `Estado de cuenta - Hotel Boulevard`;
    const reserved = await reserveDelivery(client, {
      idUsuario, idCuenta, type: 'ESTADO_CUENTA', to, subject,
      attachmentNames: attachments.map((attachment) => attachment.filename),
    });
    return {
      ...reserved, to, subject, attachments,
      html: `<p>Estimado(a) ${escapeEmailHtml(account.huesped)},</p><p>Adjuntamos el estado de su cuenta en Hotel Boulevard.</p><p>Saldo pendiente: <strong>S/ ${Number(account.saldo_pendiente).toFixed(2)}</strong>.</p>`,
    };
  });
  return deliver(ctx, prepared);
}
