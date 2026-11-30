import { getDatabasePool, isDatabaseConfigured } from '../../config/database.ts';
import type { AuthContext } from '../../shared/types/context.ts';
import { procesarEnviosExternosService } from './service.ts';

let running = false;

async function processPendingIntegrations() {
  if (running || !isDatabaseConfigured()) return;
  running = true;
  try {
    const pool = getDatabasePool();
    const candidates = await pool.query<{ id_sede: string; id_usuario: number }>(
      `SELECT pending.id_sede,
              (SELECT MIN(u.id_usuario)::int FROM g4_finanzas.usuario u WHERE u.estado = TRUE) AS id_usuario
       FROM (
         SELECT DISTINCT id_sede
         FROM g3_servicios.envio_externo
         WHERE estado IN ('pendiente', 'sin respuesta')
           AND numero_intento < 4
           AND resuelto_manualmente = FALSE
           AND (fecha_proximo_intento IS NULL OR fecha_proximo_intento <= CURRENT_TIMESTAMP)
       ) pending
       WHERE EXISTS (SELECT 1 FROM g4_finanzas.usuario u WHERE u.estado = TRUE)`
    );
    for (const candidate of candidates.rows) {
      const ctx: AuthContext = {
        authUserId: `M3-WORKER-${candidate.id_sede}`,
        usuarioId: `M3-WORKER-${candidate.id_sede}`,
        codigoUsuario: 'M3-INTEGRATION-WORKER',
        nombre: 'Procesador automático M3',
        departamento: 'Integración',
        idUsuarioG4: candidate.id_usuario,
        roles: ['SISTEMA'],
        permisos: [],
        canViewFullPII: false,
        sedeId: candidate.id_sede,
        sedes: [],
      };
      await procesarEnviosExternosService(ctx);
    }
  } catch (error) {
    console.error(JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'error',
      component: 'm3-integration-worker',
      message: error instanceof Error ? error.message : 'Error no identificado',
    }));
  } finally {
    running = false;
  }
}

export function startM3IntegrationWorker(): () => void {
  if (process.env.M3_INTEGRATION_WORKER_ENABLED?.toLowerCase() === 'false') return () => undefined;
  const configured = Number(process.env.M3_INTEGRATION_WORKER_INTERVAL_MS || 60_000);
  const intervalMs = Number.isFinite(configured) ? Math.max(15_000, configured) : 60_000;
  const timer = setInterval(() => void processPendingIntegrations(), intervalMs);
  timer.unref();
  setTimeout(() => void processPendingIntegrations(), 5_000).unref();
  return () => clearInterval(timer);
}
