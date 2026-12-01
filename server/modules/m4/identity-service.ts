import { withTransaction } from '../../shared/database/transaction.ts';
import { DomainRuleError, ServiceUnavailableError } from '../../shared/errors/app-error.ts';
import type { AuthContext } from '../../shared/types/context.ts';

function requireG4UserId(ctx: AuthContext): number {
  if (!ctx.idUsuarioG4) {
    throw new DomainRuleError(
      'Tu usuario no está vinculado a un operador activo de Finanzas. Solicita a un administrador que lo asigne en Configuración > Usuarios.'
    );
  }
  return ctx.idUsuarioG4;
}

function firstText(source: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    if (source[key] != null && String(source[key]).trim()) return String(source[key]).trim();
  }
  return '';
}

export async function lookupOfficialIdentityService(
  ctx: AuthContext,
  input: { tipo_documento: 'RUC' | 'DNI'; numero_documento: string }
) {
  const idUsuario = requireG4UserId(ctx);
  const url = process.env.IDENTITY_API_URL?.trim();
  const token = process.env.IDENTITY_API_TOKEN?.trim();
  if (!url || !token) {
    throw new ServiceUnavailableError(
      'La consulta oficial RUC/DNI no está configurada. Define IDENTITY_API_URL e IDENTITY_API_TOKEN.',
      'IDENTITY_PROVIDER_NOT_CONFIGURED'
    );
  }
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        documentType: input.tipo_documento,
        documentNumber: input.numero_documento,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new ServiceUnavailableError(
      error instanceof Error ? error.message : 'No se pudo conectar con el proveedor de identidad.',
      'IDENTITY_PROVIDER_UNAVAILABLE'
    );
  }
  const raw = await response.json().catch(() => ({ message: `Respuesta HTTP ${response.status}` }));
  if (!response.ok) {
    const detail = raw && typeof raw === 'object' && 'message' in raw
      ? String(raw.message)
      : `El proveedor respondió HTTP ${response.status}.`;
    throw new ServiceUnavailableError(detail, 'IDENTITY_PROVIDER_ERROR');
  }
  const wrapper = raw as Record<string, unknown>;
  const source = wrapper.data && typeof wrapper.data === 'object'
    ? wrapper.data as Record<string, unknown>
    : wrapper;
  const nombres = firstText(source, ['razonSocial', 'razon_social', 'nombreCompleto', 'nombre_completo', 'nombre']);
  const fullName = nombres || [
    firstText(source, ['nombres']),
    firstText(source, ['apellidoPaterno', 'apellido_paterno']),
    firstText(source, ['apellidoMaterno', 'apellido_materno']),
  ].filter(Boolean).join(' ');
  if (!fullName) throw new DomainRuleError('El proveedor no devolvió una identidad válida para el documento indicado.');
  const estado = firstText(source, ['estado', 'estadoContribuyente', 'estado_contribuyente']) || 'NO INFORMADO';
  const condicion = firstText(source, ['condicion', 'condicionDomicilio', 'condicion_domicilio']) || 'NO INFORMADA';
  const direccion = firstText(source, ['direccion', 'domicilioFiscal', 'domicilio_fiscal']);
  const noHabido = /NO\s*HABIDO|NO\s*HALLADO/i.test(condicion);
  const provider = firstText(wrapper, ['provider', 'proveedor']) || 'SUNAT_RENIEC';

  return withTransaction(ctx, async (client) => {
    const inserted = await client.query<{ id_consulta: string; fecha_hora: string }>(
      `INSERT INTO g4_finanzas.consulta_identidad_fiscal (
         id_usuario, tipo_documento, numero_documento, nombre_razon_social,
         estado, condicion, direccion, no_habido, proveedor, respuesta
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
       RETURNING id_consulta, fecha_hora::text AS fecha_hora`,
      [idUsuario, input.tipo_documento, input.numero_documento, fullName, estado, condicion,
       direccion || null, noHabido, provider, JSON.stringify(raw)]
    );
    return {
      ...inserted.rows[0],
      tipo_documento: input.tipo_documento,
      numero_documento: input.numero_documento,
      nombre_razon_social: fullName,
      estado,
      condicion,
      direccion: direccion || null,
      no_habido: noHabido,
      proveedor: provider,
    };
  });
}
