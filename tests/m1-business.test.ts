import assert from 'node:assert/strict';
import test from 'node:test';
import { sugerirAjuste, updateTipoHabitacionSchema } from '../server/modules/gestion/m1.ts';
import { createReservationBodySchema, updateReservationBodySchema } from '../server/modules/m1/schemas.ts';

const validReservation = {
  id_huesped: '1',
  id_tarifa: '2',
  id_canal_reserva: '3',
  fecha_ingreso: '2026-12-10',
  fecha_salida: '2026-12-12',
  cantidad_huespedes: 2,
  habitaciones: [{ id_habitacion: '10', cantidad_huespedes: 2 }],
  observaciones: null,
};

test('RF-RR-03 acepta una reserva consistente', () => {
  assert.equal(createReservationBodySchema.safeParse(validReservation).success, true);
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
