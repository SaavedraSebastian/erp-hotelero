import { Router } from 'express';
import { z } from 'zod';
import { getAllRolePermissions } from '../../auth-rbac.ts';
import { authenticateJwt } from '../../middleware/authenticate.ts';
import { validateBody, validateParams } from '../../middleware/validate.ts';
import { getOperationalTimestampLima } from '../../shared/dates/lima.ts';
import { ForbiddenError } from '../../shared/errors/app-error.ts';
import type { AuthContext } from '../../shared/types/context.ts';
import { listFinanceOperators, listSecurityDirectory, updateSecurityFinanceLink } from './repository.ts';

const userIdParamsSchema = z.object({ id: z.string().trim().min(1).max(120) });
const financeLinkBodySchema = z.object({
  idUsuarioG4: z.number().int().positive().max(2147483647).nullable(),
});

function requireSecurityUserAdmin(ctx: AuthContext): void {
  const upperRoles = ctx.roles.map((role) => role.trim().toUpperCase());
  const allowed =
    upperRoles.some((role) => ['ADMIN_SISTEMA', 'SUPER_ADMIN', 'ADMINISTRADOR', 'ADMIN'].includes(role)) ||
    ctx.permisos.includes('seguridad.usuario.administrar');
  if (!allowed) {
    throw new ForbiddenError('Solo un administrador puede vincular usuarios con Finanzas.');
  }
}

export function createSeguridadRouter(): Router {
  const router = Router();

  router.get('/me', authenticateJwt, (req, res) => {
    const ctx = req.authContext!;
    res.json({
      usuario: {
        id: ctx.authUserId,
        idErp: ctx.usuarioId,
        codigo: ctx.codigoUsuario,
        nombre: ctx.nombre,
        departamento: ctx.departamento,
        turno: ctx.turno ?? null,
        canViewFullPII: ctx.canViewFullPII,
      },
      roles: ctx.roles,
      permisos: ctx.permisos,
      sedeActiva: ctx.sedeId,
      sedes: ctx.sedes,
      fechaOperativa: getOperationalTimestampLima(),
    });
  });

  router.get('/directory', authenticateJwt, async (req, res, next) => {
    try {
      const ctx = req.authContext!;
      const upperRoles = ctx.roles.map((r) => r.trim().toUpperCase());
      const allowed =
        upperRoles.some((r) => ['ADMIN_SISTEMA', 'SUPER_ADMIN', 'ADMINISTRADOR', 'ADMIN', 'AUDITOR', 'AUDITOR_GENERAL'].includes(r)) ||
        ctx.permisos.includes('auditoria.consultar') ||
        ctx.permisos.includes('seguridad.usuario.administrar');

      if (!allowed) {
        throw new ForbiddenError('Solo Administrador o Auditor pueden consultar el directorio de usuarios.');
      }

      const users = await listSecurityDirectory();
      res.json({
        users,
        permissions: getAllRolePermissions(),
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/finance-operators', authenticateJwt, async (req, res, next) => {
    try {
      requireSecurityUserAdmin(req.authContext!);
      res.json({ data: await listFinanceOperators() });
    } catch (err) {
      next(err);
    }
  });

  router.put(
    '/directory/:id/finance-link',
    authenticateJwt,
    validateParams(userIdParamsSchema),
    validateBody(financeLinkBodySchema),
    async (req, res, next) => {
      try {
        const ctx = req.authContext!;
        requireSecurityUserAdmin(ctx);
        const params = userIdParamsSchema.parse(req.params);
        const body = req.body as z.infer<typeof financeLinkBodySchema>;
        const result = await updateSecurityFinanceLink(
          params.id,
          body.idUsuarioG4,
          ctx
        );
        res.json({ data: result });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
