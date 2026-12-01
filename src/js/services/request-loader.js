/**
 * Rastreo global de solicitudes HTTP al backend.
 *
 * Todas las llamadas al ERP salen por `apiV1Request` (más los pocos `fetch`
 * directos del asistente IA y de la sesión). Aquí se lleva el contador de
 * peticiones en vuelo para que la interfaz muestre un único indicador de carga
 * continuo, en lugar de dejar al usuario viendo una pantalla quieta.
 */

let inFlight = 0;
const listeners = new Set();

function notify() {
  const loading = inFlight > 0;
  for (const listener of listeners) {
    listener(loading, inFlight);
  }
}

export function beginRequest() {
  inFlight += 1;
  notify();
}

export function endRequest() {
  inFlight = Math.max(0, inFlight - 1);
  notify();
}

/**
 * Envuelve una promesa de red para que libere el indicador aunque falle.
 * Uso: `await trackRequest(fetch(...))`.
 */
export function trackRequest(promise) {
  beginRequest();
  const release = () => endRequest();
  return Promise.resolve(promise).then(
    (value) => {
      release();
      return value;
    },
    (error) => {
      release();
      throw error;
    }
  );
}

/**
 * Suscribe un listener a los cambios de estado. Se invoca de inmediato con el
 * estado actual y devuelve la función de baja.
 */
export function subscribeRequestLoading(listener) {
  listeners.add(listener);
  listener(inFlight > 0, inFlight);
  return () => listeners.delete(listener);
}

let loaderMounted = false;

/**
 * Crea (una sola vez) el indicador global de cargas y lo conecta al rastreo.
 * Se ejecuta desde el arranque de la aplicación, para que esté disponible
 * también durante la carga de sesión y en la pantalla de login.
 */
export function ensureGlobalLoader() {
  if (loaderMounted || typeof document === 'undefined') return;
  loaderMounted = true;

  const root = document.createElement('div');
  root.id = 'global-request-loader';
  root.className = 'global-request-loader';

  const track = document.createElement('div');
  track.className = 'global-request-loader-track';
  track.setAttribute('aria-hidden', 'true');
  const bar = document.createElement('div');
  bar.className = 'global-request-loader-bar';
  track.appendChild(bar);

  const pill = document.createElement('div');
  pill.className = 'global-request-loader-pill';
  pill.setAttribute('role', 'status');
  const spinner = document.createElement('span');
  spinner.className = 'spin global-request-loader-spinner';
  spinner.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  label.textContent = 'Cargando datos del sistema...';
  pill.append(spinner, label);

  root.append(track, pill);
  document.body.appendChild(root);

  subscribeRequestLoading((loading) => {
    root.classList.toggle('is-active', loading);
  });
}
