import type { NextFunction, Request, Response } from 'express';
import { parsePagination } from '../../shared/pagination/index.ts';
import * as delivery from './delivery-service.ts';
import { lookupOfficialIdentityService } from './identity-service.ts';
import * as service from './service.ts';

export async function abrirCuenta(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.abrirCuentaService(req.authContext!, req.body);
    res.status(201).json({ data: result });
  } catch (err) { next(err); }
}

export async function listCuentas(req: Request, res: Response, next: NextFunction) {
  try {
    const params = parsePagination(req.query as Record<string, unknown>);
    res.json(await service.getCuentasService(req.authContext!, params));
  } catch (err) {
    next(err);
  }
}

export async function getCuentaDetalle(req: Request, res: Response, next: NextFunction) {
  try {
    res.json(await service.getCuentaDetalleService(req.authContext!, String(req.params.id)));
  } catch (err) {
    next(err);
  }
}

export async function agregarConsumoCuenta(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.agregarConsumoCuentaService(req.authContext!, String(req.params.id), req.body);
    res.status(201).json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function reabrirCuentaAjuste(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.reabrirCuentaAjusteService(
      req.authContext!,
      String(req.params.id),
      req.body.motivo
    );
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function cerrarCuentaAjuste(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.cerrarCuentaAjusteService(
      req.authContext!,
      String(req.params.id),
      req.body.motivo
    );
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function transferirConsumos(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.transferirConsumosService(req.authContext!, req.body);
    res.status(201).json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function listComprobantes(req: Request, res: Response, next: NextFunction) {
  try {
    const params = parsePagination(req.query as Record<string, unknown>);
    res.json(await service.getComprobantesService(req.authContext!, params));
  } catch (err) {
    next(err);
  }
}

export async function emitirComprobante(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.emitirComprobanteService(req.authContext!, req.body);
    res.status(201).json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function enviarComprobanteSunat(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.enviarComprobanteSunatService(req.authContext!, String(req.params.id));
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function corregirRechazoSunat(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.corregirRechazoSunatService(
      req.authContext!,
      String(req.params.id),
      req.body
    );
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function enviarComprobanteCorreo(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await delivery.sendInvoiceEmailService(
      req.authContext!,
      String(req.params.id),
      req.body.correo_destino
    );
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function enviarEstadoCuentaCorreo(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await delivery.sendAccountStatementEmailService(
      req.authContext!,
      String(req.params.id),
      req.body.correo_destino
    );
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function consultarIdentidad(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await lookupOfficialIdentityService(req.authContext!, req.body);
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function listCobros(req: Request, res: Response, next: NextFunction) {
  try {
    const params = parsePagination(req.query as Record<string, unknown>);
    res.json(await service.getCobrosService(req.authContext!, params));
  } catch (err) {
    next(err);
  }
}

export async function listTurnosCaja(req: Request, res: Response, next: NextFunction) {
  try {
    const params = parsePagination(req.query as Record<string, unknown>);
    res.json(await service.getTurnosCajaService(req.authContext!, params));
  } catch (err) {
    next(err);
  }
}

export async function abrirTurnoCaja(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.abrirTurnoCajaService(req.authContext!, req.body);
    res.status(201).json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function cerrarTurnoCaja(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.cerrarTurnoCajaService(req.authContext!, String(req.params.id), req.body);
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function registrarCobro(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.registrarCobroService(req.authContext!, req.body);
    res.status(201).json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function anularCobro(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.anularCobroService(
      req.authContext!,
      String(req.params.id),
      req.body.motivo
    );
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function listGastos(req: Request, res: Response, next: NextFunction) {
  try {
    const params = parsePagination(req.query as Record<string, unknown>);
    res.json(await service.getGastosService(req.authContext!, params));
  } catch (err) {
    next(err);
  }
}

export async function createGasto(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.createGastoService(req.authContext!, req.body);
    res.status(201).json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function aprobarGasto(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.decidirGastoService(
      req.authContext!,
      String(req.params.id),
      'APROBADO',
      req.body.motivo ?? null
    );
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function rechazarGasto(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.decidirGastoService(
      req.authContext!,
      String(req.params.id),
      'RECHAZADO',
      req.body.motivo ?? null
    );
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function listCuentasPorCobrar(req: Request, res: Response, next: NextFunction) {
  try {
    const params = parsePagination(req.query as Record<string, unknown>);
    res.json(await service.getCuentasPorCobrarService(req.authContext!, params));
  } catch (err) {
    next(err);
  }
}

export async function registrarSeguimientoCxc(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.registrarSeguimientoCxcService(
      req.authContext!,
      String(req.params.id),
      req.body
    );
    res.status(201).json({ data: result });
  } catch (err) {
    next(err);
  }
}

export async function listAlertasFinancieras(req: Request, res: Response, next: NextFunction) {
  try {
    const params = parsePagination(req.query as Record<string, unknown>);
    res.json(await service.getAlertasFinancierasService(req.authContext!, params));
  } catch (err) {
    next(err);
  }
}

export async function listProyeccionesFinancieras(req: Request, res: Response, next: NextFunction) {
  try {
    const params = parsePagination(req.query as Record<string, unknown>);
    res.json(await service.getProyeccionesFinancierasService(req.authContext!, params));
  } catch (err) {
    next(err);
  }
}

export async function decidirAlertaFinanciera(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.decidirAlertaFinancieraService(req.authContext!, String(req.params.id), req.body);
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
}
