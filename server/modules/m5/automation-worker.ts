import { getDatabasePool, isDatabaseConfigured } from '../../config/database.ts';
import { withTransaction } from '../../shared/database/transaction.ts';
import type { AuthContext } from '../../shared/types/context.ts';
import { procesarSlaService, enviarCampanaService } from './service.ts';

let running = false;

function systemContext(idSede: string): AuthContext {
  return {
    authUserId: `M5-WORKER-${idSede}`,
    usuarioId: `M5-WORKER-${idSede}`,
    codigoUsuario: 'M5-CRM-WORKER',
    nombre: 'Automatización CRM M5',
    departamento: 'CRM',
    roles: ['SISTEMA'],
    permisos: [],
    canViewFullPII: false,
    sedeId: idSede,
    sedes: [],
  };
}

async function processOnce(): Promise<void> {
  if (!isDatabaseConfigured() || running) return;
  running = true;
  try {
    const pool = getDatabasePool();
    const sedes = await pool.query<{ id_sede: string }>(
      `SELECT DISTINCT id_sede FROM configuracion.sede WHERE estado='activa'`
    );
    for (const sede of sedes.rows) {
      const ctx = systemContext(sede.id_sede);
      await procesarSlaService(ctx);
      const campaignIds = await withTransaction(ctx, async (client) => {
        const result = await client.query<{ id_campana: number }>(
          `SELECT id_campana FROM g5_crm.campana
           WHERE estado IN ('ACTIVA','PROGRAMADA')
             AND fecha_inicio <= CURRENT_DATE
             AND fecha_fin >= CURRENT_DATE
           ORDER BY fecha_inicio`
        );
        return result.rows.map((row) => row.id_campana);
      });
      for (const idCampana of campaignIds) {
        await enviarCampanaService(ctx, idCampana);
      }
    }
  } catch (error) {
    console.error(JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'warn',
      component: 'm5-worker',
      message: 'Error en automatización CRM',
      detail: error instanceof Error ? error.message : 'Error desconocido',
    }));
  } finally {
    running = false;
  }
}

export function startM5AutomationWorker(): () => void {
  if (process.env.M5_WORKER_ENABLED !== 'true') return () => undefined;
  const intervalMs = Math.max(30000, Number(process.env.M5_WORKER_INTERVAL_MS || 300000));
  void processOnce();
  const timer = setInterval(() => void processOnce(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
