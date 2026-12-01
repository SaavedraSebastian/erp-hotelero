import { withReadOnlyClient, withTransaction } from '../../shared/database/transaction.ts';
import { buildPaginatedResponse } from '../../shared/pagination/index.ts';
import { maskDocument, maskEmail, maskPhone } from '../../shared/privacy/masking.ts';
import type { AuthContext, PaginationParams } from '../../shared/types/context.ts';
import { sendTransactionalEmail } from '../m4/document-delivery.ts';
import { NotFoundError } from '../../shared/errors/app-error.ts';
import * as repo from './repository.ts';

export async function listSegmentosCrudService(ctx: AuthContext) {
  return withReadOnlyClient((client) => repo.listSegmentosCrud(client), ctx);
}
export async function upsertSegmentoService(ctx: AuthContext, idSegmento: number | null, input: Parameters<typeof repo.upsertSegmento>[2]) {
  return withTransaction(ctx, (client) => repo.upsertSegmento(client, idSegmento, input));
}
export async function ejecutarSegmentacionService(ctx: AuthContext) {
  return withTransaction(ctx, (client) => repo.ejecutarSegmentacion(client));
}
export async function upsertReglaSegmentacionService(ctx: AuthContext, input: Parameters<typeof repo.upsertReglaSegmentacion>[1]) {
  return withTransaction(ctx, (client) => repo.upsertReglaSegmentacion(client, input));
}
export async function listBeneficiosCrudService(ctx: AuthContext) {
  return withReadOnlyClient((client) => repo.listBeneficiosCrud(client), ctx);
}
export async function upsertBeneficioService(ctx: AuthContext, idBeneficio: number | null, input: Parameters<typeof repo.upsertBeneficio>[2]) {
  return withTransaction(ctx, (client) => repo.upsertBeneficio(client, idBeneficio, input));
}
export async function upsertReglaAcumulacionService(ctx: AuthContext, input: Parameters<typeof repo.upsertReglaAcumulacion>[1]) {
  return withTransaction(ctx, (client) => repo.upsertReglaAcumulacion(client, input));
}
export async function listAreasService(ctx: AuthContext) {
  return withReadOnlyClient((client) => repo.listAreas(client), ctx);
}
export async function upsertAreaService(ctx: AuthContext, input: Parameters<typeof repo.upsertArea>[1]) {
  return withTransaction(ctx, (client) => repo.upsertArea(client, input));
}

export async function procesarSlaService(ctx: AuthContext) {
  return withTransaction(ctx, async (client) => {
    const reclamos = await client.query(
      `SELECT r.id_reclamo,r.codigo_seguimiento,r.fecha_limite_sla,
              r.estado,r.prioridad,(h.nombres||' '||h.apellidos) AS huesped
       FROM g5_crm.reclamo r
       JOIN g5_crm.perfil_huesped p ON p.id_perfil=r.id_perfil
       JOIN g1_reservas.huesped h ON h.id_huesped=p.id_huesped
       WHERE r.estado NOT IN ('CERRADO','ANULADO')`
    );
    let procesados = 0;
    for (const reclamo of reclamos.rows) {
      const deadline = reclamo.fecha_limite_sla ? new Date(reclamo.fecha_limite_sla as string).getTime() : 0;
      if (!deadline) continue;
      const now = Date.now();
      const tipo = now > deadline ? 'VENCIDO' : deadline - now <= 24 * 60 * 60 * 1000 ? 'PROXIMO_VENCIMIENTO' : null;
      if (!tipo) continue;
      await client.query(
        `INSERT INTO g5_crm.notificacion_sla(id_reclamo,tipo,destinatario,mensaje,estado)
         VALUES($1,$2,'CRM',$3,'PENDIENTE')
         ON CONFLICT(id_reclamo,tipo) DO NOTHING`,
        [reclamo.id_reclamo,tipo,`Reclamo ${reclamo.codigo_seguimiento}: ${tipo==='VENCIDO'?'SLA vencido':'vence dentro de 24 horas'}`]
      );
      if (tipo === 'VENCIDO' && reclamo.estado !== 'DERIVADO') {
        await client.query(
          `UPDATE g5_crm.reclamo SET estado='DERIVADO',fecha_escalamiento=CURRENT_TIMESTAMP
           WHERE id_reclamo=$1`,
          [reclamo.id_reclamo]
        );
        await client.query(
          `INSERT INTO g5_crm.notificacion_sla(id_reclamo,tipo,destinatario,mensaje,estado)
           VALUES($1,'ESCALADO','Supervisor CRM',$2,'PENDIENTE')
           ON CONFLICT(id_reclamo,tipo) DO NOTHING`,
          [reclamo.id_reclamo,`Reclamo ${reclamo.codigo_seguimiento} escalado por vencimiento de SLA`]
        );
      }
      procesados++;
    }
    return { procesados };
  });
}

export async function clasificarOpinionService(ctx: AuthContext, idOpinion: number, input: { texto?: string | null }) {
  return withTransaction(ctx, async (client) => {
    const opinion = await client.query<{ texto_seudonimizado: string | null }>(
      `SELECT texto_seudonimizado FROM g5_crm.opinion WHERE id_opinion=$1`,
      [idOpinion]
    );
    if (!opinion.rows[0]) throw new NotFoundError('Opinión no encontrada.');
    const texto = (input.texto ?? opinion.rows[0].texto_seudonimizado ?? '').toLowerCase();
    const negativos = ['malo','pesimo','pésimo','terrible','queja','reclamo','sucio','demora','insatisf'];
    const positivos = ['excelente','bueno','agradable','recomiendo','perfecto','feliz','limpio'];
    const negativo = negativos.some((word) => texto.includes(word));
    const positivo = positivos.some((word) => texto.includes(word));
    const sentimiento = negativo ? 'NEGATIVO' : positivo ? 'POSITIVO' : 'NEUTRO';
    const confianza = texto ? (negativo || positivo ? 0.75 : 0.50) : 0.25;
    const result = await client.query(
      `UPDATE g5_crm.opinion
       SET sentimiento_ia=$2,confianza=$3,estado_clasificacion='CLASIFICADA',
           es_critica=CASE WHEN $2='NEGATIVO' THEN TRUE ELSE es_critica END
       WHERE id_opinion=$1
       RETURNING id_opinion,sentimiento_ia,confianza::text AS confianza,estado_clasificacion,es_critica`,
      [idOpinion,sentimiento,confianza]
    );
    if (sentimiento === 'NEGATIVO') {
      await client.query(
        `UPDATE g5_crm.opinion SET motivo=COALESCE(motivo,'Derivación automática por sentimiento negativo') WHERE id_opinion=$1`,
        [idOpinion]
      );
      const opinionData = await client.query<{
        id_perfil: number;
        id_estadia: string | null;
        id_area: number | null;
        texto_seudonimizado: string | null;
      }>(
        `SELECT id_perfil,id_estadia::text AS id_estadia,id_area,texto_seudonimizado
         FROM g5_crm.opinion WHERE id_opinion=$1`,
        [idOpinion]
      );
      const data = opinionData.rows[0];
      if (data?.id_estadia) {
        const descripcion = (data.texto_seudonimizado || 'Opinión negativa derivada automáticamente').slice(0,500);
        const existing = await client.query(
          `SELECT 1 FROM g5_crm.reclamo
           WHERE id_perfil=$1 AND id_estadia=$2::bigint
             AND motivo='Sentimiento negativo' AND descripcion=$3 LIMIT 1`,
          [data.id_perfil,data.id_estadia,descripcion]
        );
        if (!existing.rows[0]) {
          const nextCode = await client.query<{ codigo: string }>(
            `SELECT 'REC-'||LPAD((COALESCE(MAX(id_reclamo),0)+1)::text,6,'0') AS codigo FROM g5_crm.reclamo`
          );
          await client.query(
            `INSERT INTO g5_crm.reclamo
               (codigo_seguimiento,id_perfil,id_estadia,id_area,tipo,canal,descripcion,motivo,prioridad,
                sentimiento_ia,confianza,es_critico,estado)
             VALUES($1,$2,$3::bigint,$4,'RECLAMO','ASISTENTE',$5,'Sentimiento negativo','CRITICA',
                    'NEGATIVO',$6,TRUE,'DERIVADO')`,
            [nextCode.rows[0].codigo,data.id_perfil,data.id_estadia,data.id_area ?? null,descripcion,confianza]
          );
        }
      }
    }
    return result.rows[0];
  });
}

export async function enviarCampanaService(ctx: AuthContext, idCampana: number) {
  return withTransaction(ctx, async (client) => {
    const campaign = await client.query(
      `SELECT c.*,s.nombre AS segmento
       FROM g5_crm.campana c JOIN g5_crm.segmento s ON s.id_segmento=c.id_segmento
       WHERE c.id_campana=$1 FOR UPDATE`,
      [idCampana]
    );
    if (!campaign.rows[0]) throw new NotFoundError('Campaña no encontrada.');
    const campana = campaign.rows[0];
    if (campana.estado === 'CERRADA' || campana.estado === 'CANCELADA') {
      throw new Error('La campaña no admite nuevos envíos.');
    }
    const destinatarios = await client.query(
      `SELECT p.id_perfil,h.correo
       FROM g5_crm.perfil_huesped p
       JOIN g1_reservas.huesped h ON h.id_huesped=p.id_huesped
       WHERE p.id_segmento=$1 AND h.marketing_opt_in=TRUE AND h.consentimiento_iso27701=TRUE
         AND h.correo IS NOT NULL`,
      [campana.id_segmento]
    );
    let enviados = 0;
    for (const destinatario of destinatarios.rows) {
      const key = `campaign:${idCampana}:profile:${destinatario.id_perfil}`;
      const existing = await client.query(`SELECT id_envio,estado_envio FROM g5_crm.envio_campana WHERE idempotency_key=$1`, [key]);
      if (existing.rows[0]?.estado_envio === 'ENVIADO') continue;
      await client.query(
        `INSERT INTO g5_crm.envio_campana(id_campana,id_perfil,correo_destino,canal,estado_envio,intentos,idempotency_key)
         VALUES($1,$2,$3,$4,'PENDIENTE',1,$5)
         ON CONFLICT(idempotency_key) DO UPDATE
         SET intentos=g5_crm.envio_campana.intentos+1,estado_envio='PENDIENTE',fecha_reintento=CURRENT_TIMESTAMP`,
        [idCampana,destinatario.id_perfil,destinatario.correo,campana.canal,key]
      );
      try {
        if (campana.canal === 'CORREO') {
          await sendTransactionalEmail({
            to: destinatario.correo,
            subject: campana.nombre,
            html: campana.mensaje,
            idempotencyKey: key,
            attachments: [],
          });
        } else {
          await client.query(
            `INSERT INTO g5_crm.notificacion_interna
               (id_campana,id_perfil,destinatario,titulo,mensaje,estado,fecha_envio,idempotency_key)
             VALUES($1,$2,'CRM',$3,$4,'ENVIADA',CURRENT_TIMESTAMP,$5)
             ON CONFLICT(idempotency_key) DO UPDATE
             SET estado='ENVIADA',fecha_envio=CURRENT_TIMESTAMP`,
            [idCampana,destinatario.id_perfil,campana.nombre,campana.mensaje,key]
          );
        }
        await client.query(
          `UPDATE g5_crm.envio_campana SET estado_envio='ENVIADO',fecha_envio=CURRENT_TIMESTAMP,resultado=$2::jsonb
           WHERE idempotency_key=$1`,
          [key,JSON.stringify({ provider: 'EMAIL_API', at: new Date().toISOString() })]
        );
        enviados++;
      } catch (error) {
        await client.query(
          `UPDATE g5_crm.envio_campana SET estado_envio='FALLIDO',mensaje_error=$2
           WHERE idempotency_key=$1`,
          [key,error instanceof Error ? error.message.slice(0,500):'Fallo de proveedor']
        );
      }
    }
    await client.query(`UPDATE g5_crm.campana SET estado='ACTIVA' WHERE id_campana=$1`, [idCampana]);
    return { destinatarios: destinatarios.rowCount ?? 0, enviados };
  });
}

function sanitizePerfilPii(row: repo.PerfilHuespedRow, canViewFullPII: boolean): repo.PerfilHuespedRow {
  if (canViewFullPII) return row;
  return {
    ...row,
    numero_documento: maskDocument(row.numero_documento, false),
    correo: row.correo ? maskEmail(row.correo, false) : null,
    telefono: row.telefono ? maskPhone(row.telefono, false) : null,
  };
}

export async function getPerfilesService(ctx: AuthContext, pagination: PaginationParams) {
  const offset = (pagination.page - 1) * pagination.pageSize;
  const { rows, total } = await withReadOnlyClient(
    (client) => repo.listPerfiles(client, pagination.pageSize, offset, { search: pagination.search, status: pagination.status }),
    ctx
  );
  const masked = rows.map((row) => sanitizePerfilPii(row, ctx.canViewFullPII));
  return buildPaginatedResponse(masked, total, pagination.page, pagination.pageSize);
}

export async function getPerfilDetalleService(ctx: AuthContext, idPerfil: number) {
  // Escribe log_auditoria ('CONSULTA') via g5_crm.registrar_consulta_sensible -> requiere transacción RW
  const detail = await withTransaction(ctx, (client) => repo.getPerfilDetalleAndAuditConsulta(client, idPerfil));
  return {
    ...detail,
    perfil: sanitizePerfilPii(detail.perfil, ctx.canViewFullPII),
  };
}

export async function addPreferenciaService(
  ctx: AuthContext,
  idPerfil: number,
  input: { categoria: string; descripcion: string; origen: string; vigente: boolean }
) {
  return withTransaction(ctx, (client) => repo.addPreferencia(client, idPerfil, input));
}

export async function getSegmentosService(ctx: AuthContext) {
  const rows = await withReadOnlyClient((client) => repo.listSegmentosDistribucion(client), ctx);
  return { items: rows };
}

export async function getFidelizacionPerfilService(ctx: AuthContext, idPerfil: number) {
  return withReadOnlyClient((client) => repo.getFidelizacionPerfil(client, idPerfil), ctx);
}

export async function registrarMovimientoPuntosService(
  ctx: AuthContext,
  input: Parameters<typeof repo.registrarMovimientoPuntos>[1]
) {
  return withTransaction(ctx, (client) => repo.registrarMovimientoPuntos(client, input));
}

export async function getReclamosService(ctx: AuthContext, pagination: PaginationParams) {
  const offset = (pagination.page - 1) * pagination.pageSize;
  const { rows, total } = await withReadOnlyClient(
    (client) => repo.listReclamos(client, pagination.pageSize, offset, { search: pagination.search, status: pagination.status }),
    ctx
  );
  return buildPaginatedResponse(rows, total, pagination.page, pagination.pageSize);
}

export async function createReclamoService(
  ctx: AuthContext,
  input: Parameters<typeof repo.createReclamo>[1]
) {
  return withTransaction(ctx, (client) => repo.createReclamo(client, input));
}

export async function avanzarReclamoService(
  ctx: AuthContext,
  idReclamo: number,
  input: { estado: 'DERIVADO' | 'EN_ATENCION' | 'CERRADO'; idArea?: number | null; observacion?: string | null }
) {
  return withTransaction(ctx, (client) => repo.avanzarReclamo(client, idReclamo, input, ctx.codigoUsuario));
}

export async function solicitarCompensacionService(
  ctx: AuthContext,
  idReclamo: number,
  input: { tipoCompensacion: string; monto: string }
) {
  return withTransaction(ctx, (client) => repo.solicitarCompensacion(client, idReclamo, input));
}

export async function decidirCompensacionService(
  ctx: AuthContext,
  idCompensacion: number,
  input: { estado: 'APROBADA' | 'RECHAZADA' | 'NOTIFICADA' | 'APLICADA' | 'FUERA_DE_PLAZO'; motivoRechazo?: string | null }
) {
  return withTransaction(ctx, (client) => repo.decidirCompensacion(client, idCompensacion, input, ctx.codigoUsuario));
}

export async function getCampanasService(ctx: AuthContext, pagination: PaginationParams) {
  const offset = (pagination.page - 1) * pagination.pageSize;
  const { rows, total } = await withReadOnlyClient(
    (client) => repo.listCampanas(client, pagination.pageSize, offset, { search: pagination.search, status: pagination.status }),
    ctx
  );
  return buildPaginatedResponse(rows, total, pagination.page, pagination.pageSize);
}

export async function createCampanaService(
  ctx: AuthContext,
  input: Parameters<typeof repo.createCampana>[1]
) {
  return withTransaction(ctx, (client) => repo.createCampana(client, input));
}

export async function cambiarEstadoCampanaService(
  ctx: AuthContext,
  idCampana: number,
  estado: 'ACTIVA' | 'CERRADA' | 'CANCELADA'
) {
  return withTransaction(ctx, (client) => repo.cambiarEstadoCampana(client, idCampana, estado));
}

export async function getOpinionesService(ctx: AuthContext, pagination: PaginationParams) {
  const offset = (pagination.page - 1) * pagination.pageSize;
  const { rows, total } = await withReadOnlyClient(
    (client) => repo.listOpiniones(client, pagination.pageSize, offset, { search: pagination.search, status: pagination.status }),
    ctx
  );
  return buildPaginatedResponse(rows, total, pagination.page, pagination.pageSize);
}

export async function createOpinionService(
  ctx: AuthContext,
  input: Parameters<typeof repo.createOpinionConSubtipo>[1]
) {
  return withTransaction(ctx, (client) => repo.createOpinionConSubtipo(client, input));
}

export async function responderOpinionService(ctx: AuthContext, idOpinion: number, respuestaHotel: string) {
  return withTransaction(ctx, (client) => repo.responderResena(client, idOpinion, respuestaHotel, ctx.codigoUsuario));
}

export async function getSolicitudesService(ctx: AuthContext, pagination: PaginationParams) {
  const offset = (pagination.page - 1) * pagination.pageSize;
  const { rows, total } = await withReadOnlyClient(
    (client) => repo.listSolicitudesHuesped(client, pagination.pageSize, offset, { search: pagination.search, status: pagination.status }),
    ctx
  );
  return buildPaginatedResponse(rows, total, pagination.page, pagination.pageSize);
}

export async function createSolicitudService(
  ctx: AuthContext,
  input: Parameters<typeof repo.createSolicitudHuesped>[1]
) {
  return withTransaction(ctx, (client) => repo.createSolicitudHuesped(client, input));
}

export async function updateSolicitudEstadoService(
  ctx: AuthContext,
  idSolicitud: number,
  estado: 'REGISTRADA' | 'DERIVADA' | 'EN_ATENCION' | 'ATENDIDA' | 'CANCELADA',
  notasResolucion?: string | null
) {
  return withTransaction(ctx, (client) =>
    repo.updateSolicitudHuespedEstado(client, idSolicitud, estado, notasResolucion)
  );
}
