import type { PoolClient } from 'pg';

type PaymentAlertInput = {
  idCobro: string;
  idUsuario: number;
  idCuenta?: string | null;
  idTurnoCaja: string;
  monto: number;
};

function severityFor(score: number): 'BAJA' | 'MEDIA' | 'ALTA' {
  if (score >= 0.8) return 'ALTA';
  if (score >= 0.6) return 'MEDIA';
  return 'BAJA';
}

export async function registerPaymentAnomaly(
  client: PoolClient,
  input: PaymentAlertInput
): Promise<{ id_alerta: string; puntaje: number; severidad: string } | null> {
  const baselineRes = await client.query<{
    cantidad: string;
    promedio: string | null;
    desviacion: string | null;
    duplicado: boolean;
    hora: number;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE c.id_cobro <> $1)::text AS cantidad,
       AVG(c.monto) FILTER (WHERE c.id_cobro <> $1)::text AS promedio,
       STDDEV_POP(c.monto) FILTER (WHERE c.id_cobro <> $1)::text AS desviacion,
       EXISTS (
         SELECT 1
         FROM g4_finanzas.cobro d
         WHERE d.id_cobro <> $1
           AND d.estado = 'REGISTRADO'
           AND d.id_usuario = $2
           AND d.monto = $3::numeric(12,2)
           AND d.id_turno_caja = $4
           AND d.fecha_hora >= CURRENT_TIMESTAMP - INTERVAL '5 minutes'
           AND ($5::varchar IS NULL OR d.id_cuenta = $5)
       ) AS duplicado,
       EXTRACT(HOUR FROM CURRENT_TIMESTAMP)::int AS hora
     FROM g4_finanzas.cobro c
     WHERE c.estado = 'REGISTRADO'
       AND c.fecha_hora >= CURRENT_TIMESTAMP - INTERVAL '90 days'`,
    [input.idCobro, input.idUsuario, input.monto, input.idTurnoCaja, input.idCuenta ?? null]
  );
  const baseline = baselineRes.rows[0];
  const count = Number(baseline?.cantidad ?? 0);
  const average = Number(baseline?.promedio ?? 0);
  const deviation = Number(baseline?.desviacion ?? 0);

  let score = input.monto >= 3000 ? 0.72 : input.monto >= 1000 ? 0.45 : 0;
  const reasons: string[] = [];
  if (count >= 8 && deviation > 0) {
    const zScore = (input.monto - average) / deviation;
    if (zScore >= 4) score = Math.max(score, 0.9);
    else if (zScore >= 3) score = Math.max(score, 0.78);
    else if (zScore >= 2) score = Math.max(score, 0.62);
    if (zScore >= 2) reasons.push(`importe ${zScore.toFixed(1)} desviaciones sobre el histórico`);
  }
  if (baseline?.duplicado) {
    score = 0.98;
    reasons.push('posible cobro duplicado en menos de cinco minutos');
  }
  if ((baseline?.hora ?? 12) < 6 || (baseline?.hora ?? 12) >= 23) {
    score = Math.min(1, score + 0.08);
    reasons.push('operación fuera del horario habitual');
  }
  if (input.monto >= 3000) reasons.push('importe absoluto elevado');
  score = Number(Math.max(0, Math.min(1, score)).toFixed(4));
  if (score < 0.6) return null;

  const inserted = await client.query<{ id_alerta: string }>(
    `INSERT INTO g4_finanzas.alerta_financiera (
       id_usuario, id_cuenta, id_cobro, id_turno_caja, tipo_operacion,
       monto, puntaje_anomalia, severidad, clasificacion, justificacion
     ) VALUES ($1, $2, $3, $4, 'COBRO_ATIPICO', $5::numeric(12,2), $6, $7, 'PENDIENTE', $8)
     ON CONFLICT (id_sede, id_cobro) DO NOTHING
     RETURNING id_alerta`,
    [
      input.idUsuario,
      input.idCuenta ?? null,
      input.idCobro,
      input.idTurnoCaja,
      input.monto.toFixed(2),
      score,
      severityFor(score),
      `Detección automática: ${reasons.join('; ') || 'patrón estadístico atípico'}.`,
    ]
  );
  if (!inserted.rows[0]) return null;
  return { id_alerta: inserted.rows[0].id_alerta, puntaje: score, severidad: severityFor(score) };
}

export async function registerCashDifferenceAlert(
  client: PoolClient,
  input: { idTurnoCaja: string; idUsuario: number; diferencia: number; saldoEsperado: number }
): Promise<{ id_alerta: string; puntaje: number; severidad: string; pendiente: boolean } | null> {
  if (Math.abs(input.diferencia) < 0.01) return null;
  const existing = await client.query<{
    id_alerta: string;
    puntaje_anomalia: string;
    severidad: string;
    clasificacion: string;
  }>(
    `SELECT id_alerta, puntaje_anomalia::text AS puntaje_anomalia, severidad, clasificacion
     FROM g4_finanzas.alerta_financiera
     WHERE id_turno_caja = $1 AND tipo_operacion = 'DESCUADRE_CAJA'
     ORDER BY fecha_hora DESC
     LIMIT 1
     FOR UPDATE`,
    [input.idTurnoCaja]
  );
  if (existing.rows[0]) {
    const row = existing.rows[0];
    return {
      id_alerta: row.id_alerta,
      puntaje: Number(row.puntaje_anomalia),
      severidad: row.severidad,
      pendiente: row.clasificacion === 'PENDIENTE',
    };
  }

  const absolute = Math.abs(input.diferencia);
  const ratio = absolute / Math.max(Math.abs(input.saldoEsperado), 1);
  const score = Number(Math.min(1, Math.max(
    absolute >= 500 || ratio >= 0.1 ? 0.95 : absolute >= 100 || ratio >= 0.05 ? 0.75 : 0.45,
    ratio * 4
  )).toFixed(4));
  const severity = severityFor(score);
  const inserted = await client.query<{ id_alerta: string }>(
    `INSERT INTO g4_finanzas.alerta_financiera (
       id_usuario, id_turno_caja, tipo_operacion, monto, puntaje_anomalia,
       severidad, clasificacion, justificacion
     ) VALUES ($1, $2, 'DESCUADRE_CAJA', $3::numeric(12,2), $4, $5, 'PENDIENTE', $6)
     RETURNING id_alerta`,
    [
      input.idUsuario,
      input.idTurnoCaja,
      absolute.toFixed(2),
      score,
      severity,
      `Detección automática: diferencia de S/ ${input.diferencia.toFixed(2)} (${(ratio * 100).toFixed(2)}% del saldo esperado).`,
    ]
  );
  return { id_alerta: inserted.rows[0].id_alerta, puntaje: score, severidad: severity, pendiente: true };
}

export async function findPendingHighAlert(
  client: PoolClient,
  reference: { idCuenta?: string | null; idTurnoCaja?: string | null }
): Promise<{ id_alerta: string; tipo_operacion: string } | null> {
  const result = await client.query<{ id_alerta: string; tipo_operacion: string }>(
    `SELECT id_alerta, tipo_operacion
     FROM g4_finanzas.alerta_financiera
     WHERE clasificacion = 'PENDIENTE'
       AND severidad = 'ALTA'
       AND (($1::varchar IS NOT NULL AND id_cuenta = $1)
         OR ($2::varchar IS NOT NULL AND id_turno_caja = $2))
     ORDER BY fecha_hora DESC
     LIMIT 1`,
    [reference.idCuenta ?? null, reference.idTurnoCaja ?? null]
  );
  return result.rows[0] ?? null;
}
