import assert from 'node:assert/strict';
import test from 'node:test';
import { sugerirAjuste, updateTipoHabitacionSchema } from '../server/modules/gestion/m1.ts';
import { createReservationBodySchema, updateReservationBodySchema } from '../server/modules/m1/schemas.ts';
import { upsertPersonalBodySchema, programarTurnoBodySchema } from '../server/modules/m2/schemas.ts';
import {
  upsertSegmentoBodySchema,
  upsertReglaSegmentacionBodySchema,
  upsertBeneficioBodySchema,
  upsertAreaBodySchema,
  upsertReglaAcumulacionBodySchema,
  clasificarOpinionBodySchema,
} from '../server/modules/m5/schemas.ts';
import { abrirCuentaBodySchema } from '../server/modules/m4/schemas.ts';

const validReservation = {
  id_huesped: '1',
  id_tarifa: '2',
  id_canal_reserva: '3',
  fecha_ingreso: '2026-12-10',
  fecha_salida: '2026-12-12',
  cantidad_huespedes: 2,
  habitaciones: [{ id_habitacion: '10', cantidad_huespedes: 2 }],
  observaciones: null,
  acompanantes: [{
    tipo_documento: 'DNI',
    numero_documento: '12345678',
    nombres: 'Ana',
    apellidos: 'Torres',
  }],
};

test('RF-RR-03 acepta una reserva con un acompañante por huésped adicional', () => {
  assert.equal(createReservationBodySchema.safeParse(validReservation).success, true);
});

test('RF-RR-03 permite reservar solo con el titular', () => {
  const { acompanantes: _acompanantes, ...reservation } = validReservation;
  assert.equal(
    createReservationBodySchema.safeParse({
      ...reservation,
      cantidad_huespedes: 1,
      habitaciones: [{ id_habitacion: '10', cantidad_huespedes: 1 }],
    }).success,
    true
  );
});

test('RF-RR-03 rechaza una reserva con acompañantes faltantes', () => {
  const result = createReservationBodySchema.safeParse({
    ...validReservation,
    acompanantes: [],
  });
  assert.equal(result.success, false);
});

test('RF-RR-03 rechaza acompañantes de más respecto del total de huéspedes', () => {
  const companion = validReservation.acompanantes[0];
  const result = createReservationBodySchema.safeParse({
    ...validReservation,
    acompanantes: [
      companion,
      { ...companion, numero_documento: '87654321' },
    ],
  });
  assert.equal(result.success, false);
});

test('RF-RR-03 rechaza salida anterior o igual al ingreso', () => {
  const result = createReservationBodySchema.safeParse({
    ...validReservation,
    fecha_salida: validReservation.fecha_ingreso,
  });
  assert.equal(result.success, false);
});

test('RF-RR-03 exige motivo al modificar la reserva', () => {
  const result = updateReservationBodySchema.safeParse({ ...validReservation, motivo: 'x' });
  assert.equal(result.success, false);
});

test('RF-RR-01 exige un cambio real al editar un tipo de habitación', () => {
  assert.equal(updateTipoHabitacionSchema.safeParse({ motivo: 'Corrección administrativa' }).success, false);
  assert.equal(updateTipoHabitacionSchema.safeParse({ capacidad: 4, motivo: 'Ajuste de capacidad' }).success, true);
});

test('RIA-RR-01 aplica los tramos explicables de ocupación', () => {
  assert.equal(sugerirAjuste(0.9), 10);
  assert.equal(sugerirAjuste(0.72), 5);
  assert.equal(sugerirAjuste(0.6), 0);
  assert.equal(sugerirAjuste(0.45), -5);
  assert.equal(sugerirAjuste(0.2), -10);
});

test('G2 exige datos completos al crear personal y turnos', () => {
  assert.equal(upsertPersonalBodySchema.safeParse({
    nombres: 'Ana', apellidos: 'Torres', area: 'Housekeeping', capacidad_tareas: 8,
  }).success, true);
  assert.equal(programarTurnoBodySchema.safeParse({
    id_personal: '12', fecha: '2026-12-02', id_turno: 'M',
  }).success, true);
  assert.equal(programarTurnoBodySchema.safeParse({
    id_personal: '12', fecha: 'fecha-mal', id_turno: 'X',
  }).success, false);
});

test('G5 valida segmentos, beneficios, áreas y reglas', () => {
  assert.equal(upsertSegmentoBodySchema.safeParse({
    codigo_segmento: 'VIP', nombre: 'Huéspedes VIP',
  }).success, true);
  assert.equal(upsertReglaSegmentacionBodySchema.safeParse({
    nombre: 'VIP recurrente', idSegmento: 1, condiciones: { min_estadias: 5 },
  }).success, true);
  assert.equal(upsertBeneficioBodySchema.safeParse({
    codigo_beneficio: 'UPGRADE', nombre: 'Upgrade', puntos_requeridos: 500,
  }).success, true);
  assert.equal(upsertAreaBodySchema.safeParse({
    codigo_area: 'CRM', nombre: 'Atención al huésped',
  }).success, true);
  assert.equal(upsertReglaAcumulacionBodySchema.safeParse({
    codigo: 'ESTADIA', nombre: 'Puntos por estadía', factor: 10,
    vigencia_desde: '2026-12-01',
  }).success, true);
  assert.equal(upsertReglaAcumulacionBodySchema.safeParse({
    codigo: 'ESTADIA', nombre: 'Puntos por estadía', factor: 10,
    vigencia_desde: '2026-12-10', vigencia_hasta: '2026-12-01',
  }).success, false);
});

test('G5 acepta clasificación automática neutral sin texto externo', () => {
  assert.equal(clasificarOpinionBodySchema.safeParse({ texto: null }).success, true);
});

test('G4 exige huésped al abrir una cuenta manual', () => {
  assert.equal(abrirCuentaBodySchema.safeParse({
    id_huesped: '20', motivo: 'Apertura administrativa',
  }).success, true);
  assert.equal(abrirCuentaBodySchema.safeParse({
    motivo: 'Apertura administrativa',
  }).success, false);
});
