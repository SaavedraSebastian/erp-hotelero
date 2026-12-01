import { Router } from 'express';
import { authenticateJwt } from '../../middleware/authenticate.ts';
import { requirePermission } from '../../middleware/authorize.ts';
import { validateBody, validateParams, validateQuery } from '../../middleware/validate.ts';
import { paginationQuerySchema } from '../../shared/pagination/index.ts';
import { registerM4Gestion } from '../gestion/m4.ts';
import { PERMISSIONS } from '../seguridad/permissions.ts';
import * as ctrl from './controller.ts';
import {
  ajusteCuentaBodySchema,
  abrirCuentaBodySchema,
  abrirTurnoCajaBodySchema,
  anularCobroBodySchema,
  cerrarTurnoCajaBodySchema,
  consultarIdentidadBodySchema,
  corregirRechazoSunatBodySchema,
  createCobroBodySchema,
  createCuentaConsumoBodySchema,
  createGastoBodySchema,
  createTransferenciaBodySchema,
  decidirAlertaBodySchema,
  decidirGastoBodySchema,
  emitirComprobanteBodySchema,
  enviarDocumentoCorreoBodySchema,
  m4IdParamSchema,
  seguimientoCxcBodySchema,
} from './schemas.ts';

export function createM4Router(): Router {
  const router = Router();
  router.use(authenticateJwt);

  router.post(
    '/cuentas/abrir',
    requirePermission(PERMISSIONS.M4_CUENTA_OPERAR),
    validateBody(abrirCuentaBodySchema),
    ctrl.abrirCuenta
  );

  router.post(
    '/identidad/consultar',
    requirePermission(PERMISSIONS.M4_IDENTIDAD_CONSULTAR),
    validateBody(consultarIdentidadBodySchema),
    ctrl.consultarIdentidad
  );

  router.get(
    '/cuentas',
    requirePermission(PERMISSIONS.M4_CUENTA_CONSULTAR),
    validateQuery(paginationQuerySchema),
    ctrl.listCuentas
  );
  router.get(
    '/cuentas/:id',
    requirePermission(PERMISSIONS.M4_CUENTA_CONSULTAR),
    validateParams(m4IdParamSchema),
    ctrl.getCuentaDetalle
  );
  router.post(
    '/cuentas/:id/consumos',
    requirePermission(PERMISSIONS.M4_CUENTA_OPERAR),
    validateParams(m4IdParamSchema),
    validateBody(createCuentaConsumoBodySchema),
    ctrl.agregarConsumoCuenta
  );
  router.post(
    '/cuentas/:id/reabrir-ajuste',
    requirePermission(PERMISSIONS.M4_CUENTA_REABRIR),
    validateParams(m4IdParamSchema),
    validateBody(ajusteCuentaBodySchema),
    ctrl.reabrirCuentaAjuste
  );
  router.post(
    '/cuentas/:id/cerrar-ajuste',
    requirePermission(PERMISSIONS.M4_CUENTA_REABRIR),
    validateParams(m4IdParamSchema),
    validateBody(ajusteCuentaBodySchema),
    ctrl.cerrarCuentaAjuste
  );
  router.post(
    '/cuentas/:id/enviar-estado-cuenta',
    requirePermission(PERMISSIONS.M4_DOCUMENTO_ENVIAR),
    validateParams(m4IdParamSchema),
    validateBody(enviarDocumentoCorreoBodySchema),
    ctrl.enviarEstadoCuentaCorreo
  );
  router.post(
    '/transferencias',
    requirePermission(PERMISSIONS.M4_CUENTA_OPERAR),
    validateBody(createTransferenciaBodySchema),
    ctrl.transferirConsumos
  );

  router.get(
    '/comprobantes',
    requirePermission(PERMISSIONS.M4_COMPROBANTE_CONSULTAR),
    validateQuery(paginationQuerySchema),
    ctrl.listComprobantes
  );
  router.post(
    '/comprobantes',
    requirePermission(PERMISSIONS.M4_COMPROBANTE_EMITIR),
    validateBody(emitirComprobanteBodySchema),
    ctrl.emitirComprobante
  );
  router.post(
    '/comprobantes/:id/enviar-sunat',
    requirePermission(PERMISSIONS.M4_COMPROBANTE_ENVIAR),
    validateParams(m4IdParamSchema),
    ctrl.enviarComprobanteSunat
  );
  router.post(
    '/comprobantes/:id/corregir-rechazo-sunat',
    requirePermission(PERMISSIONS.M4_COMPROBANTE_ENVIAR),
    validateParams(m4IdParamSchema),
    validateBody(corregirRechazoSunatBodySchema),
    ctrl.corregirRechazoSunat
  );
  router.post(
    '/comprobantes/:id/enviar-correo',
    requirePermission(PERMISSIONS.M4_DOCUMENTO_ENVIAR),
    validateParams(m4IdParamSchema),
    validateBody(enviarDocumentoCorreoBodySchema),
    ctrl.enviarComprobanteCorreo
  );

  router.get(
    '/turnos-caja',
    requirePermission(PERMISSIONS.M4_CAJA_OPERAR),
    validateQuery(paginationQuerySchema),
    ctrl.listTurnosCaja
  );
  router.post(
    '/turnos-caja/abrir',
    requirePermission(PERMISSIONS.M4_CAJA_OPERAR),
    validateBody(abrirTurnoCajaBodySchema),
    ctrl.abrirTurnoCaja
  );
  router.post(
    '/turnos-caja/:id/cerrar',
    requirePermission(PERMISSIONS.M4_CAJA_CERRAR),
    validateParams(m4IdParamSchema),
    validateBody(cerrarTurnoCajaBodySchema),
    ctrl.cerrarTurnoCaja
  );

  router.post(
    '/cobros',
    requirePermission(PERMISSIONS.M4_CAJA_OPERAR),
    validateBody(createCobroBodySchema),
    ctrl.registrarCobro
  );
  router.get(
    '/cobros',
    requirePermission(PERMISSIONS.M4_CUENTA_CONSULTAR),
    validateQuery(paginationQuerySchema),
    ctrl.listCobros
  );
  router.post(
    '/cobros/:id/anular',
    requirePermission(PERMISSIONS.M4_COBRO_ANULAR),
    validateParams(m4IdParamSchema),
    validateBody(anularCobroBodySchema),
    ctrl.anularCobro
  );

  router.get(
    '/gastos',
    requirePermission(PERMISSIONS.M4_GASTO_CONSULTAR),
    validateQuery(paginationQuerySchema),
    ctrl.listGastos
  );
  router.post(
    '/gastos',
    requirePermission(PERMISSIONS.M4_GASTO_REGISTRAR),
    validateBody(createGastoBodySchema),
    ctrl.createGasto
  );
  router.post(
    '/gastos/:id/aprobar',
    requirePermission(PERMISSIONS.M4_GASTO_APROBAR),
    validateParams(m4IdParamSchema),
    validateBody(decidirGastoBodySchema),
    ctrl.aprobarGasto
  );
  router.post(
    '/gastos/:id/rechazar',
    requirePermission(PERMISSIONS.M4_GASTO_APROBAR),
    validateParams(m4IdParamSchema),
    validateBody(decidirGastoBodySchema),
    ctrl.rechazarGasto
  );

  router.get(
    '/cuentas-por-cobrar',
    requirePermission(PERMISSIONS.M4_CXC_CONSULTAR),
    validateQuery(paginationQuerySchema),
    ctrl.listCuentasPorCobrar
  );
  router.post(
    '/cuentas-por-cobrar/:id/seguimientos',
    requirePermission(PERMISSIONS.M4_CXC_ADMINISTRAR),
    validateParams(m4IdParamSchema),
    validateBody(seguimientoCxcBodySchema),
    ctrl.registrarSeguimientoCxc
  );

  router.get(
    '/alertas',
    requirePermission(PERMISSIONS.M4_ALERTA_CONSULTAR),
    validateQuery(paginationQuerySchema),
    ctrl.listAlertasFinancieras
  );
  router.get(
    '/proyecciones',
    requirePermission(PERMISSIONS.IA_USAR),
    validateQuery(paginationQuerySchema),
    ctrl.listProyeccionesFinancieras
  );
  router.post(
    '/alertas/:id/decidir',
    requirePermission(PERMISSIONS.M4_ALERTA_REVISAR),
    validateParams(m4IdParamSchema),
    validateBody(decidirAlertaBodySchema),
    ctrl.decidirAlertaFinanciera
  );

  registerM4Gestion(router);
  return router;
}
