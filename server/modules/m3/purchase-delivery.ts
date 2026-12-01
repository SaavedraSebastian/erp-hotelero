import { withTransaction } from '../../shared/database/transaction.ts';
import { ConflictError, DomainRuleError, NotFoundError, ServiceUnavailableError } from '../../shared/errors/app-error.ts';
import type { AuthContext } from '../../shared/types/context.ts';
import { createTextPdf, escapeEmailHtml, sendTransactionalEmail } from '../m4/document-delivery.ts';

type PurchaseLine = {
  articulo: string;
  cantidad: string;
  unidad: string;
  precio: string;
};

type PreparedOrder = {
  numero: string;
  proveedor: string;
  ruc: string;
  correo: string | null;
  entrega: string;
  total: string;
  intento: number;
  items: PurchaseLine[];
};

async function sendToSupplierPortal(order: PreparedOrder) {
  const url = process.env.SUPPLIER_ORDER_API_URL?.trim();
  const token = process.env.SUPPLIER_ORDER_API_TOKEN?.trim();
  if (!url || !token) {
    throw new ServiceUnavailableError(
      'El portal de proveedores no está configurado. Define SUPPLIER_ORDER_API_URL y SUPPLIER_ORDER_API_TOKEN.',
      'SUPPLIER_PORTAL_NOT_CONFIGURED'
    );
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Idempotency-Key': `purchase-order:${order.numero}`,
    },
    body: JSON.stringify({
      purchaseOrderNumber: order.numero,
      supplier: { taxId: order.ruc, businessName: order.proveedor },
      expectedDeliveryDate: order.entrega,
      currency: 'PEN',
      total: Number(order.total),
      items: order.items.map((item) => ({
        description: item.articulo,
        quantity: Number(item.cantidad),
        unit: item.unidad,
        unitPrice: Number(item.precio),
      })),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const raw = await response.json().catch(() => ({ message: `Respuesta HTTP ${response.status}` }));
  if (!response.ok) {
    const detail = raw && typeof raw === 'object' && 'message' in raw
      ? String(raw.message)
      : `El portal del proveedor respondió HTTP ${response.status}.`;
    throw new ServiceUnavailableError(detail, 'SUPPLIER_PORTAL_ERROR');
  }
  const body = raw as Record<string, unknown>;
  return { providerId: body.id == null ? null : String(body.id), raw };
}

export async function deliverPurchaseOrderService(
  ctx: AuthContext,
  numeroOrden: string,
  medioEnvio: 'correo electrónico' | 'portal de proveedor'
) {
  const prepared = await withTransaction(ctx, async (client): Promise<PreparedOrder | { alreadySent: true }> => {
    const result = await client.query<{
      estado: string;
      envio_en_proceso: boolean;
      numero_intento_envio: number;
      proveedor: string;
      ruc: string;
      correo: string | null;
      entrega: string;
      total: string;
    }>(
      `SELECT oc.estado,
              (oc.envio_en_proceso AND oc.fecha_ultimo_intento_envio > CURRENT_TIMESTAMP - INTERVAL '5 minutes') AS envio_en_proceso,
              oc.numero_intento_envio,
              p.razon_social AS proveedor, p.ruc, p.correo,
              oc.fecha_entrega_esperada::text AS entrega,
              oc.total_estimado::text AS total
       FROM g3_servicios.orden_compra oc
       JOIN g3_servicios.proveedor p ON p.id_proveedor = oc.id_proveedor
       WHERE oc.numero_orden = $1
       FOR UPDATE OF oc`,
      [numeroOrden]
    );
    const order = result.rows[0];
    if (!order) throw new NotFoundError('Orden de compra no encontrada.');
    if (order.estado === 'enviada' || order.estado === 'parcialmente recibida' || order.estado === 'completada') {
      return { alreadySent: true };
    }
    if (order.estado !== 'aprobada') {
      throw new ConflictError(
        `Solo puede enviarse una orden aprobada; el estado actual es "${order.estado}".`,
        'M3_INVALID_PURCHASE_ORDER_STATE'
      );
    }
    if (order.envio_en_proceso) {
      throw new ConflictError('La orden ya está siendo enviada por otra operación.', 'M3_PURCHASE_ORDER_SEND_IN_PROGRESS');
    }
    if (medioEnvio === 'correo electrónico' && !order.correo) {
      throw new DomainRuleError('El proveedor no tiene un correo registrado. Actualiza sus datos antes de enviar.');
    }
    const details = await client.query<PurchaseLine>(
      `SELECT aa.nombre AS articulo, d.cantidad_solicitada::text AS cantidad,
              um.simbolo AS unidad,
              d.precio_referencia_capturado::text AS precio
       FROM g3_servicios.detalle_orden_compra d
       JOIN g3_servicios.articulo_almacen aa ON aa.id_articulo = d.id_articulo
       JOIN g3_servicios.unidad_medida um
         ON um.id_unidad_medida = COALESCE(d.id_unidad_medida_compra, aa.id_unidad_medida)
       WHERE d.numero_orden = $1 ORDER BY aa.nombre`,
      [numeroOrden]
    );
    await client.query(
      `UPDATE g3_servicios.orden_compra
       SET envio_en_proceso = TRUE, numero_intento_envio = numero_intento_envio + 1,
           fecha_ultimo_intento_envio = CURRENT_TIMESTAMP, ultimo_error_envio = NULL,
           medio_envio = $2, resultado_envio = 'procesando'
       WHERE numero_orden = $1`,
      [numeroOrden, medioEnvio]
    );
    return {
      numero: numeroOrden,
      proveedor: order.proveedor,
      ruc: order.ruc,
      correo: order.correo,
      entrega: order.entrega,
      total: order.total,
      intento: Number(order.numero_intento_envio) + 1,
      items: details.rows,
    };
  });

  if ('alreadySent' in prepared) return { numero_orden: numeroOrden, estado: 'enviada', ya_enviada: true };

  try {
    const delivery = medioEnvio === 'correo electrónico'
      ? await sendTransactionalEmail({
          to: prepared.correo!,
          subject: `Orden de compra ${prepared.numero} · Hotel Boulevard`,
          html: `<p>Estimado proveedor <strong>${escapeEmailHtml(prepared.proveedor)}</strong>,</p>` +
            `<p>Adjuntamos la orden de compra <strong>${escapeEmailHtml(prepared.numero)}</strong>, ` +
            `con entrega prevista para ${escapeEmailHtml(prepared.entrega)}.</p>` +
            '<p>Por favor confirme su recepción por el canal acordado.</p>',
          idempotencyKey: `purchase-order:${prepared.numero}`,
          attachments: [{
            filename: `${prepared.numero}.pdf`,
            contentType: 'application/pdf',
            content: createTextPdf(`ORDEN DE COMPRA ${prepared.numero}`, [
              `Proveedor: ${prepared.proveedor}`,
              `RUC: ${prepared.ruc}`,
              `Entrega prevista: ${prepared.entrega}`,
              '',
              ...prepared.items.map((item) =>
                `${item.articulo} | ${Number(item.cantidad).toFixed(3)} ${item.unidad} x S/ ${Number(item.precio).toFixed(2)}`
              ),
              '',
              `TOTAL ESTIMADO: S/ ${Number(prepared.total).toFixed(2)}`,
            ]),
          }],
        })
      : await sendToSupplierPortal(prepared);

    return withTransaction(ctx, async (client) => {
      const updated = await client.query(
        `UPDATE g3_servicios.orden_compra
         SET estado = 'enviada', envio_en_proceso = FALSE,
             fecha_hora_envio = CURRENT_TIMESTAMP, resultado_envio = 'enviada',
             id_envio_proveedor = $2, respuesta_envio = $3::jsonb, ultimo_error_envio = NULL
         WHERE numero_orden = $1
         RETURNING numero_orden, estado, medio_envio, fecha_hora_envio::text AS fecha_hora_envio,
                   id_envio_proveedor, numero_intento_envio`,
        [numeroOrden, delivery.providerId, JSON.stringify(delivery.raw)]
      );
      return updated.rows[0];
    });
  } catch (error) {
    await withTransaction(ctx, async (client) => {
      await client.query(
        `UPDATE g3_servicios.orden_compra
         SET envio_en_proceso = FALSE, resultado_envio = 'fallido', ultimo_error_envio = $2
         WHERE numero_orden = $1`,
        [numeroOrden, (error instanceof Error ? error.message : 'Error de envío').slice(0, 500)]
      );
    });
    throw error;
  }
}
