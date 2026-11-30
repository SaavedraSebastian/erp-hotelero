import { getDatabasePool, isDatabaseConfigured } from '../../config/database.ts';
import { getEnv } from '../../config/env.ts';
import { withReadOnlyClient, withTransaction } from '../../shared/database/transaction.ts';
import type { AuthContext } from '../../shared/types/context.ts';
import { evaluarFinanzasService } from '../ia/service.ts';
import { escapeEmailHtml, sendTransactionalEmail } from './document-delivery.ts';

let running = false;

function systemContext(idSede: string): AuthContext {
  return {
    authUserId: `M4-WORKER-${idSede}`,
    usuarioId: `M4-WORKER-${idSede}`,
    codigoUsuario: 'M4-FINANCIAL-WORKER',
    nombre: 'Automatización financiera M4',
    departamento: 'Facturación y Finanzas',
    roles: ['SISTEMA'], permisos: [], canViewFullPII: false, sedeId: idSede, sedes: [],
  };
}

async function refreshProjections(ctx: AuthContext): Promise<void> {
  if (!getEnv().geminiApiKey) return;
  const existing = await withReadOnlyClient(async (client) => {
    const result = await client.query<{ periodo: number }>(
      `SELECT DISTINCT periodo FROM g4_finanzas.proyeccion_financiera
       WHERE tipo = 'BASE' AND fecha_creacion::date = CURRENT_DATE`
    );
    return new Set(result.rows.map((row) => Number(row.periodo)));
  }, ctx);
  for (const period of [7, 30, 90] as const) {
    if (!existing.has(period)) await evaluarFinanzasService(ctx, { periodo: period, tipo: 'BASE' });
  }
}

async function seedAndClaimEmails(ctx: AuthContext, recipients: string[]) {
  return withTransaction(ctx, async (client) => {
    for (const recipient of recipients) {
      await client.query(
        `INSERT INTO g4_finanzas.envio_alerta_financiera (id_alerta, correo_destino)
         SELECT id_alerta, $1 FROM g4_finanzas.alerta_financiera
         WHERE severidad = 'ALTA' AND clasificacion = 'PENDIENTE'
         ON CONFLICT (id_alerta, correo_destino) DO NOTHING`,
        [recipient]
      );
    }
    const candidate = await client.query<{
      id_envio: string; id_alerta: string; correo_destino: string; tipo_operacion: string;
      monto: string; puntaje_anomalia: string; fecha_hora: string;
    }>(
      `SELECT e.id_envio::text, e.id_alerta, e.correo_destino, a.tipo_operacion,
              a.monto::text, a.puntaje_anomalia::text, a.fecha_hora::text
       FROM g4_finanzas.envio_alerta_financiera e
       JOIN g4_finanzas.alerta_financiera a ON a.id_alerta = e.id_alerta
       WHERE e.numero_intento < 4
         AND (
           e.estado IN ('PENDIENTE', 'ERROR') AND (e.fecha_proximo_intento IS NULL OR e.fecha_proximo_intento <= CURRENT_TIMESTAMP)
           OR e.estado = 'EN_PROCESO' AND e.fecha_ultimo_intento < CURRENT_TIMESTAMP - INTERVAL '15 minutes'
         )
       ORDER BY a.fecha_hora ASC
       FOR UPDATE OF e SKIP LOCKED LIMIT 20`
    );
    for (const row of candidate.rows) {
      await client.query(
        `UPDATE g4_finanzas.envio_alerta_financiera
         SET estado = 'EN_PROCESO', numero_intento = numero_intento + 1,
             fecha_ultimo_intento = CURRENT_TIMESTAMP, ultimo_error = NULL
         WHERE id_envio = $1::uuid`,
        [row.id_envio]
      );
    }
    return candidate.rows;
  });
}

async function processAlertEmails(ctx: AuthContext, recipients: string[]): Promise<void> {
  if (recipients.length === 0) return;
  const candidates = await seedAndClaimEmails(ctx, recipients);
  for (const item of candidates) {
    try {
      const sent = await sendTransactionalEmail({
        to: item.correo_destino,
        subject: `Alerta financiera alta ${item.id_alerta}`,
        html: `<h2>Alerta financiera de severidad alta</h2><p><strong>Operación:</strong> ${escapeEmailHtml(item.tipo_operacion)}</p><p><strong>Monto:</strong> S/ ${escapeEmailHtml(item.monto)}</p><p><strong>Puntaje de anomalía:</strong> ${escapeEmailHtml(item.puntaje_anomalia)}</p><p><strong>Fecha:</strong> ${escapeEmailHtml(item.fecha_hora)}</p><p>Ingresa al ERP para revisar y clasificar la alerta. No respondas este correo.</p>`,
        idempotencyKey: `m4-alert-${item.id_envio}`,
        attachments: [],
      });
      await withTransaction(ctx, (client) => client.query(
        `UPDATE g4_finanzas.envio_alerta_financiera
         SET estado = 'ENVIADO', fecha_envio = CURRENT_TIMESTAMP, id_proveedor = $2,
             fecha_proximo_intento = NULL, ultimo_error = NULL
         WHERE id_envio = $1::uuid`,
        [item.id_envio, sent.providerId]
      ).then(() => undefined));
    } catch (error) {
      await withTransaction(ctx, (client) => client.query(
        `UPDATE g4_finanzas.envio_alerta_financiera
         SET estado = 'ERROR', ultimo_error = LEFT($2, 500),
             fecha_proximo_intento = CURRENT_TIMESTAMP +
               CASE numero_intento WHEN 1 THEN INTERVAL '5 minutes' WHEN 2 THEN INTERVAL '30 minutes' ELSE INTERVAL '2 hours' END
         WHERE id_envio = $1::uuid`,
        [item.id_envio, error instanceof Error ? error.message : 'Error no identificado']
      ).then(() => undefined));
    }
  }
}

async function runAutomation(): Promise<void> {
  if (running || !isDatabaseConfigured()) return;
  running = true;
  try {
    const sites = await getDatabasePool().query<{ id_sede: string }>(
      `SELECT id_sede FROM configuracion.sede WHERE estado = 'activa' ORDER BY id_sede`
    );
    const recipients = (process.env.FINANCIAL_ALERT_EMAILS || '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter((item) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item));
    for (const site of sites.rows) {
      const ctx = systemContext(site.id_sede);
      try {
        await refreshProjections(ctx);
      } catch (error) {
        console.error(JSON.stringify({ timestamp: new Date().toISOString(), level: 'error', component: 'm4-projection-worker', site: site.id_sede, message: error instanceof Error ? error.message : 'Error no identificado' }));
      }
      try {
        await processAlertEmails(ctx, recipients);
      } catch (error) {
        console.error(JSON.stringify({ timestamp: new Date().toISOString(), level: 'error', component: 'm4-alert-email-worker', site: site.id_sede, message: error instanceof Error ? error.message : 'Error no identificado' }));
      }
    }
  } catch (error) {
    console.error(JSON.stringify({ timestamp: new Date().toISOString(), level: 'error', component: 'm4-automation-worker', message: error instanceof Error ? error.message : 'Error no identificado' }));
  } finally { running = false; }
}

export function startM4AutomationWorker(): () => void {
  if (process.env.M4_AUTOMATION_WORKER_ENABLED?.toLowerCase() === 'false') return () => undefined;
  const configured = Number(process.env.M4_AUTOMATION_WORKER_INTERVAL_MS || 21_600_000);
  const intervalMs = Number.isFinite(configured) ? Math.max(300_000, configured) : 21_600_000;
  const timer = setInterval(() => void runAutomation(), intervalMs);
  timer.unref();
  setTimeout(() => void runAutomation(), 15_000).unref();
  return () => clearInterval(timer);
}
