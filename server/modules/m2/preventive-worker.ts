import { getDatabasePool, isDatabaseConfigured } from '../../config/database.ts';
import { withTransaction } from '../../shared/database/transaction.ts';
import type { AuthContext } from '../../shared/types/context.ts';

let running = false;

async function processSite(idSede: string): Promise<number> {
  const ctx: AuthContext = {
    authUserId: `M2-WORKER-${idSede}`,
    usuarioId: `M2-WORKER-${idSede}`,
    codigoUsuario: 'M2-PREVENTIVE-WORKER',
    nombre: 'Generador preventivo M2',
    departamento: 'Housekeeping y Mantenimiento',
    roles: ['SISTEMA'], permisos: [], canViewFullPII: false, sedeId: idSede, sedes: [],
  };

  return withTransaction(ctx, async (client) => {
    const center = await client.query<{ id_centro_costo: number }>(
      `SELECT id_centro_costo FROM g4_finanzas.centro_costo WHERE estado = TRUE ORDER BY id_centro_costo LIMIT 1`
    );
    const idCentroCosto = center.rows[0]?.id_centro_costo;
    if (!idCentroCosto) return 0;

    const due = await client.query<{
      id_plan: string; id_activo: string; tarea: string; fecha_proxima: string | null;
      horas_proxima: string | null; horas_actuales: string;
    }>(
      `SELECT pp.id_plan::text, pp.id_activo::text, pm.tarea,
              pp.fecha_proxima_ejecucion::text AS fecha_proxima,
              pp.horas_proxima_ejecucion::text AS horas_proxima,
              a.horas_uso_acumuladas::text AS horas_actuales
       FROM g2_housekeeping.programacion_preventiva pp
       JOIN g2_housekeeping.plan_mantenimiento pm ON pm.id_plan = pp.id_plan AND pm.estado = 'A'
       JOIN g2_housekeeping.activo a ON a.id_activo = pp.id_activo
       WHERE (
              (pp.fecha_proxima_ejecucion IS NOT NULL AND pp.fecha_proxima_ejecucion <= CURRENT_DATE)
           OR (pp.horas_proxima_ejecucion IS NOT NULL AND a.horas_uso_acumuladas >= pp.horas_proxima_ejecucion)
       )
         AND NOT EXISTS (
           SELECT 1
           FROM g2_housekeeping.orden_trabajo ot_abierta
           WHERE ot_abierta.id_activo = pp.id_activo
             AND ot_abierta.tipo_ot = 'Preventiva'
             AND ot_abierta.estado NOT IN ('Cerrada', 'Anulada')
         )
       ORDER BY pp.fecha_proxima_ejecucion ASC NULLS LAST, pp.horas_proxima_ejecucion ASC NULLS LAST
       FOR UPDATE OF pp SKIP LOCKED LIMIT 50`
    );

    let generated = 0;
    for (const item of due.rows) {
      const key = item.fecha_proxima ? `F-${item.fecha_proxima}` : `H-${item.horas_proxima}`;
      const already = await client.query(
        `SELECT 1 FROM g2_housekeeping.generacion_preventiva
         WHERE id_plan = $1::bigint AND id_activo = $2::bigint AND clave_vencimiento = $3`,
        [item.id_plan, item.id_activo, key]
      );
      if (already.rows[0]) continue;

      const overdueDays = item.fecha_proxima
        ? Math.max(0, Math.floor((Date.now() - Date.parse(`${item.fecha_proxima}T00:00:00Z`)) / 86_400_000)) : 0;
      const reason = item.fecha_proxima
        ? `vencimiento ${item.fecha_proxima}` : `umbral ${item.horas_proxima} h (actual: ${item.horas_actuales} h)`;
      const ot = await client.query<{ numero_ot: string }>(
        `INSERT INTO g2_housekeeping.orden_trabajo
           (id_activo, id_centro_costo, tipo_ot, descripcion_tarea, prioridad, estado)
         VALUES ($1::bigint, $2, 'Preventiva', $3, $4, 'Pendiente')
         ON CONFLICT DO NOTHING
         RETURNING numero_ot::text`,
        [item.id_activo, idCentroCosto, `${item.tarea} · Generada automáticamente por ${reason}`.slice(0, 300), overdueDays >= 7 ? 'Alta' : 'Media']
      );
      const numeroOt = ot.rows[0]?.numero_ot;
      if (!numeroOt) continue;
      await client.query(
        `INSERT INTO g2_housekeeping.ot_preventiva (numero_ot, id_plan, id_alerta, fecha_programada)
         VALUES ($1::bigint, $2::bigint, NULL, COALESCE($3::date, CURRENT_DATE))`,
        [numeroOt, item.id_plan, item.fecha_proxima]
      );
      await client.query(
        `INSERT INTO g2_housekeeping.generacion_preventiva (id_plan, id_activo, clave_vencimiento, numero_ot)
         VALUES ($1::bigint, $2::bigint, $3, $4::bigint)`,
        [item.id_plan, item.id_activo, key, numeroOt]
      );
      generated += 1;
    }
    return generated;
  });
}

async function processDueMaintenance(): Promise<void> {
  if (running || !isDatabaseConfigured()) return;
  running = true;
  try {
    const sites = await getDatabasePool().query<{ id_sede: string }>(
      `SELECT id_sede FROM configuracion.sede WHERE estado = 'activa' ORDER BY id_sede`
    );
    let total = 0;
    for (const site of sites.rows) total += await processSite(site.id_sede);
    if (total > 0) console.info(JSON.stringify({ timestamp: new Date().toISOString(), level: 'info', component: 'm2-preventive-worker', message: 'Órdenes preventivas generadas automáticamente', total }));
  } catch (error) {
    console.error(JSON.stringify({ timestamp: new Date().toISOString(), level: 'error', component: 'm2-preventive-worker', message: error instanceof Error ? error.message : 'Error no identificado' }));
  } finally { running = false; }
}

export function startM2PreventiveWorker(): () => void {
  if (process.env.M2_PREVENTIVE_WORKER_ENABLED?.toLowerCase() === 'false') return () => undefined;
  const configured = Number(process.env.M2_PREVENTIVE_WORKER_INTERVAL_MS || 300_000);
  const intervalMs = Number.isFinite(configured) ? Math.max(60_000, configured) : 300_000;
  const timer = setInterval(() => void processDueMaintenance(), intervalMs);
  timer.unref();
  setTimeout(() => void processDueMaintenance(), 10_000).unref();
  return () => clearInterval(timer);
}
