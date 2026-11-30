import {
  createTemplateLibrary,
  getRef,
  h,
  icon,
  loadViewTemplate,
  mount,
  mountRef,
  parseHtmlTemplate,
  setText,
  setVisible,
} from '../utils/dom.js';
import moduleShellHtml from '../../html/modules/modulo-base.html?raw';
import modalesHtml from '../../html/modules/finanzas/modales.html?raw';
import foliosHtml from '../../html/modules/finanzas/folios.html?raw';
import facturacionHtml from '../../html/modules/finanzas/facturacion.html?raw';
import pagosHtml from '../../html/modules/finanzas/pagos.html?raw';
import cxcHtml from '../../html/modules/finanzas/cxc.html?raw';
import cajaHtml from '../../html/modules/finanzas/caja.html?raw';
import gastosHtml from '../../html/modules/finanzas/gastos.html?raw';
import costosHtml from '../../html/modules/finanzas/costos.html?raw';
import reportesHtml from '../../html/modules/finanzas/reportes.html?raw';
import sunatHtml from '../../html/modules/finanzas/sunat.html?raw';
import iaFinancieraHtml from '../../html/modules/finanzas/ia-financiera.html?raw';
import { formatCurrency } from '../utils/formatters.js';
import { getRoute, navigateToView } from '../core/router.js';
import { erpStore } from '../core/store.js';
import { bindPagedContainer } from '../components/paged-view.js';
import { getPagedList, setActivePagedList } from '../services/paged-list.js';
import { apiV1Request } from '../services/api-client.js';
import {
  mapExpenseRows,
  mapFinancialAlertRows,
  mapFinancialProjectionRows,
  mapFolioRows,
  mapInvoiceRows,
  mapPaymentRows,
  mapReceivableRows,
} from '../services/erp-mappers.js';
import { TODAY } from '../data/empty-state.js';
import {
  AccessDeniedCard,
  EmptyState,
  ModuleAIAdvisor,
  ModuleHeader,
  StatTile,
  StatusText,
  openModal,
} from '../components/ui-components.js';
import { renderAreaComparisonChart, renderGroupedBarChart } from '../components/charts.js';

const cloneModal = createTemplateLibrary(modalesHtml);

const VIEW_HTML = {
  folios: foliosHtml,
  facturacion: facturacionHtml,
  pagos: pagosHtml,
  cxc: cxcHtml,
  caja: cajaHtml,
  gastos: gastosHtml,
  costos: costosHtml,
  reportes: reportesHtml,
  sunat: sunatHtml,
  ia_financiera: iaFinancieraHtml,
};

const M4_TABS = [
  { id: 'folios', label: 'Cuenta del Huésped', subtitle: 'Cuentas abiertas de huéspedes: cargos, pagos y saldo.' },
  { id: 'facturacion', label: 'Facturación', subtitle: 'Comprobantes de pago emitidos y su estado.' },
  { id: 'pagos', label: 'Pagos', subtitle: 'Cobros registrados por medio de pago.' },
  { id: 'cxc', label: 'Cuentas por Cobrar', subtitle: 'Cuentas por cobrar, vencimientos y cobranza.' },
  { id: 'caja', label: 'Caja', subtitle: 'Turnos de caja, movimientos y arqueo.' },
  { id: 'gastos', label: 'Gastos', subtitle: 'Gastos operativos por centro de costo.' },
  { id: 'costos', label: 'Costos', subtitle: 'Ingresos y costos por área.' },
  { id: 'reportes', label: 'Reportes', subtitle: 'Ingresos y egresos por período.' },
  { id: 'sunat', label: 'SUNAT', subtitle: 'Comprobantes electrónicos y borrador del XML.' },
  { id: 'ia_financiera', label: 'IA Financiera', subtitle: 'Análisis y alertas financieras.' },
];

const m4Ui = {
  selectedFolioId: '',
  sunatXmlPreviewId: '',
  payMethod: 'Tarjeta Crédito/Débito',
  payRef: '',
  payAmount: '200',
  cashMoveType: 'Egreso',
  cashMoveMethod: 'Efectivo',
  cashMoveConcept: '',
  cashMoveAmount: '50',
  reportPeriod: 'mensual',
};

export function renderFinanzasModule() {
  const root = parseHtmlTemplate(moduleShellHtml);
  const headerSlot = getRef(root, 'header-slot');
  const bodySlot = getRef(root, 'body-slot');

  function getStatusVariant(status) {
    if (['Liquidado', 'Emitida', 'Emitida (Interna)', 'Cobrada', 'Pagado', 'Aprobado', 'Abierta', 'Cerrado'].includes(status)) return 'success';
    if (['Abierto', 'Vigente', 'Pendiente', 'Cerrada'].includes(status)) return 'warning';
    if (['Vencida', 'Anulada', 'Rechazado'].includes(status)) return 'danger';
    return 'info';
  }

  function formatChargeOrigin(charge) {
    const cat = charge.category || '';
    if (charge.sourceModule === 'M1' || cat === 'Alojamiento') return 'Recepción · Alojamiento';
    if (charge.sourceModule === 'M3') return `Servicios · ${cat || 'POS'}`;
    if (charge.sourceModule === 'M2') return 'Mantenimiento';
    return `Finanzas · ${cat || 'Manual'}`;
  }

  function openManualChargeModal(folio) {
    openModal({
      title: `Agregar Cargo Manual · ${folio.code}`,
      subtitle: `${folio.guestName} · Hab. ${folio.roomNumber}`,
      renderBody: (close) => {
        const form = cloneModal('modal-cargo-manual');
        const descIn = getRef(form, 'description');
        const catSel = getRef(form, 'category');
        const amtIn = getRef(form, 'amount');
        amtIn.value = '45';

        getRef(form, 'cancel-btn')?.addEventListener('click', close);
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          if (!descIn.value.trim()) return;
          erpStore.addManualFolioCharge(folio.id, descIn.value.trim(), catSel.value, Number(amtIn.value));
          close();
        });
        return form;
      },
    });
  }

  function openVoidPaymentModal(payment) {
    openModal({
      title: `Anular cobro · ${payment.id}`,
      subtitle: `${payment.guestName || 'Huésped'} · ${payment.roomNumber ? `Hab. ${payment.roomNumber}` : 'Folio'}`,
      renderBody: (close) => {
        const form = cloneModal('modal-anular-cobro');
        const reasonInput = getRef(form, 'reason');
        const submitBtn = getRef(form, 'submit-btn');
        setText(form, 'summary', `${formatCurrency(payment.amount)} mediante ${payment.method}.`);
        setText(form, 'effect-detail', payment.receivableId
          ? 'El cobro se conservará como anulado, el importe volverá al saldo de la CxC y dejará de formar parte del turno abierto.'
          : 'El cobro se conservará como anulado, el importe volverá al saldo pendiente del folio y dejará de formar parte del turno abierto.');
        getRef(form, 'cancel-btn')?.addEventListener('click', close);
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const reason = reasonInput.value.trim();
          if (reason.length < 5) {
            reasonInput.setCustomValidity('Indica un motivo de al menos 5 caracteres.');
            reasonInput.reportValidity();
            return;
          }
          reasonInput.setCustomValidity('');
          submitBtn.disabled = true;
          const result = await erpStore.voidFolioPayment(payment.id, reason);
          submitBtn.disabled = false;
          if (result?.ok) {
            getPagedList('m4.cobros', { path: '/m4/cobros', map: mapPaymentRows, pageSize: 10 }).reload();
            close();
          }
        });
        reasonInput.addEventListener('input', () => reasonInput.setCustomValidity(''));
        return form;
      },
    });
  }

  function openFolioAdjustmentModal(folio, action) {
    const reopening = action === 'reopen';
    openModal({
      title: `${reopening ? 'Reabrir para ajuste' : 'Cerrar ajuste'} · ${folio.code}`,
      subtitle: `${folio.guestName} · ${folio.roomNumber ? `Hab. ${folio.roomNumber}` : 'Sin habitación'}`,
      renderBody: (close) => {
        const form = cloneModal('modal-ajuste-folio');
        const reasonInput = getRef(form, 'reason');
        const submitBtn = getRef(form, 'submit-btn');
        setText(form, 'effect-title', reopening ? 'Modo de corrección exclusivamente financiera' : 'Cierre definitivo del ajuste');
        setText(form, 'summary', `Saldo actual: ${formatCurrency(folio.balance)}.`);
        setText(form, 'effect-detail', reopening
          ? 'Permitirá cargos manuales, cobros y anulaciones en Finanzas, pero el folio no estará disponible en POS ni Servicios.'
          : 'El cierre solo se completará si el saldo pendiente es cero.');
        setText(form, 'reason-label', reopening ? 'Motivo de reapertura' : 'Motivo de cierre');
        submitBtn.textContent = reopening ? 'Reabrir en modo ajuste' : 'Cerrar ajuste';
        getRef(form, 'cancel-btn')?.addEventListener('click', close);
        reasonInput.addEventListener('input', () => reasonInput.setCustomValidity(''));
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const reason = reasonInput.value.trim();
          if (reason.length < 5) {
            reasonInput.setCustomValidity('Indica un motivo de al menos 5 caracteres.');
            reasonInput.reportValidity();
            return;
          }
          submitBtn.disabled = true;
          const result = reopening
            ? await erpStore.reopenFolioForAdjustment(folio.id, reason)
            : await erpStore.closeAdjustedFolio(folio.id, reason);
          submitBtn.disabled = false;
          if (result?.ok) {
            getPagedList('m4.cuentas.cerradas', { path: '/m4/cuentas?status=CERRADA', map: mapFolioRows, pageSize: 10 }).reload();
            close();
          }
        });
        return form;
      },
    });
  }

  function openReceivablePaymentModal(receivable) {
    openModal({
      title: `Registrar cobranza · ${receivable.documentRef || receivable.id}`,
      subtitle: receivable.clientName,
      renderBody: (close) => {
        const form = cloneModal('modal-pago-cxc');
        const amountInput = getRef(form, 'amount');
        const methodSelect = getRef(form, 'method');
        const referenceInput = getRef(form, 'reference');
        const noteInput = getRef(form, 'note');
        const submitBtn = getRef(form, 'submit-btn');
        const idempotencyKey = globalThis.crypto?.randomUUID?.()
          || `cxc-${receivable.id}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        amountInput.value = String(receivable.pendingAmount);
        amountInput.max = String(receivable.pendingAmount);
        setText(form, 'summary', `Pendiente: ${formatCurrency(receivable.pendingAmount)} · vencimiento ${receivable.dueDate}.`);
        getRef(form, 'cancel-btn')?.addEventListener('click', close);
        methodSelect.addEventListener('change', () => {
          referenceInput.required = methodSelect.value !== 'Efectivo';
        });
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const amount = Number(amountInput.value);
          if (!(amount > 0) || amount > receivable.pendingAmount + 0.001) {
            amountInput.setCustomValidity(`El monto debe ser mayor a cero y no superar ${formatCurrency(receivable.pendingAmount)}.`);
            amountInput.reportValidity();
            return;
          }
          amountInput.setCustomValidity('');
          if (methodSelect.value !== 'Efectivo' && !referenceInput.value.trim()) {
            referenceInput.setCustomValidity('Ingresa el número de operación.');
            referenceInput.reportValidity();
            return;
          }
          referenceInput.setCustomValidity('');
          submitBtn.disabled = true;
          const result = await erpStore.registerReceivablePayment(receivable.id, {
            amount,
            method: methodSelect.value,
            reference: referenceInput.value.trim(),
            note: noteInput.value.trim(),
            idempotencyKey,
          });
          submitBtn.disabled = false;
          if (result?.ok) {
            getPagedList('m4.cxc', { path: '/m4/cuentas-por-cobrar', map: mapReceivableRows, pageSize: 10 }).reload();
            getPagedList('m4.cobros', { path: '/m4/cobros', map: mapPaymentRows, pageSize: 10 }).reload();
            close();
          }
        });
        amountInput.addEventListener('input', () => amountInput.setCustomValidity(''));
        referenceInput.addEventListener('input', () => referenceInput.setCustomValidity(''));
        return form;
      },
    });
  }

  function openReceivableFollowUpModal(receivable) {
    openModal({
      title: `Seguimiento de cobranza · ${receivable.documentRef || receivable.id}`,
      subtitle: receivable.clientName,
      renderBody: (close) => {
        const form = cloneModal('modal-seguimiento-cxc');
        const channelSelect = getRef(form, 'channel');
        const commitmentInput = getRef(form, 'payment-commitment');
        const nextActionInput = getRef(form, 'next-action');
        const resultInput = getRef(form, 'result');
        const submitBtn = getRef(form, 'submit-btn');
        commitmentInput.min = TODAY;
        nextActionInput.min = TODAY;
        setText(form, 'summary', `Pendiente ${formatCurrency(receivable.pendingAmount)} · vence ${receivable.dueDate}.`);
        mount(
          getRef(form, 'history'),
          receivable.followUps.length === 0
            ? h('p', { className: 'text-xs text-slate-500' }, 'Todavía no hay gestiones registradas.')
            : [
                h('strong', { className: 'text-xs text-navy' }, 'Últimas gestiones'),
                ...receivable.followUps.map((followUp) => h(
                  'div',
                  { className: 'p-2 border rounded-md text-xs' },
                  h('div', { className: 'row-between gap-2' },
                    h('strong', null, followUp.channel),
                    h('span', { className: 'text-11 text-slate-400' }, followUp.createdAt.slice(0, 16).replace('T', ' '))
                  ),
                  h('p', { className: 'text-slate-600 mt-0.5' }, followUp.result),
                  h('p', { className: 'text-11 text-slate-500' }, [
                    followUp.paymentCommitment ? `Compromiso: ${followUp.paymentCommitment}` : '',
                    followUp.nextActionDate ? `Próxima gestión: ${followUp.nextActionDate}` : '',
                  ].filter(Boolean).join(' · '))
                )),
              ]
        );
        getRef(form, 'cancel-btn')?.addEventListener('click', close);
        resultInput.addEventListener('input', () => resultInput.setCustomValidity(''));
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const resultText = resultInput.value.trim();
          if (resultText.length < 5) {
            resultInput.setCustomValidity('Describe la gestión con al menos 5 caracteres.');
            resultInput.reportValidity();
            return;
          }
          submitBtn.disabled = true;
          const result = await erpStore.addReceivableFollowUp(receivable.id, {
            channel: channelSelect.value,
            result: resultText,
            paymentCommitment: commitmentInput.value,
            nextActionDate: nextActionInput.value,
          });
          submitBtn.disabled = false;
          if (result?.ok) {
            getPagedList('m4.cxc', { path: '/m4/cuentas-por-cobrar', map: mapReceivableRows, pageSize: 10 }).reload();
            close();
          }
        });
        return form;
      },
    });
  }

  function openCashShiftModal() {
    openModal({
      title: 'Abrir turno de caja',
      subtitle: 'El fondo inicial debe coincidir con el efectivo entregado al cajero.',
      renderBody: (close) => {
        const form = cloneModal('modal-abrir-caja');
        const balanceInput = getRef(form, 'opening-balance');
        const submitBtn = getRef(form, 'submit-btn');
        const shiftCode = new Date().getHours() < 14 ? 'Mañana' : new Date().getHours() < 22 ? 'Tarde' : 'Noche';
        setText(form, 'shift-label', `Turno calculado por la hora actual: ${shiftCode}.`);
        balanceInput.value = '1500.00';
        getRef(form, 'cancel-btn')?.addEventListener('click', close);
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const balance = Number(balanceInput.value);
          if (!Number.isFinite(balance) || balance < 0) {
            balanceInput.setCustomValidity('Ingresa un fondo inicial válido.');
            balanceInput.reportValidity();
            return;
          }
          balanceInput.setCustomValidity('');
          submitBtn.disabled = true;
          const result = await erpStore.openCashShift(balance);
          submitBtn.disabled = false;
          if (result?.ok) close();
        });
        balanceInput.addEventListener('input', () => balanceInput.setCustomValidity(''));
        return form;
      },
    });
  }

  function openCloseCashShiftModal(shift, canAuthorizeVariance) {
    openModal({
      title: 'Arqueo y cierre del turno',
      subtitle: `Turno abierto por el usuario ${shift.cashier}`,
      renderBody: (close) => {
        const form = cloneModal('modal-cerrar-caja');
        const countedInput = getRef(form, 'counted');
        const differenceEl = getRef(form, 'difference');
        const justificationInput = getRef(form, 'justification');
        const exceptionInput = getRef(form, 'exception-reason');
        const submitBtn = getRef(form, 'submit-btn');
        const expected = Number(shift.expectedBalance || 0);
        setText(form, 'expected', formatCurrency(expected));
        countedInput.value = expected.toFixed(2);

        const updateDifference = () => {
          const counted = Number(countedInput.value);
          const difference = Number.isFinite(counted) ? Number((counted - expected).toFixed(2)) : 0;
          differenceEl.textContent = `${difference > 0 ? '+' : ''}${formatCurrency(difference)}`;
          differenceEl.className = `font-mono ${Math.abs(difference) >= 0.01 ? 'text-danger' : 'text-success'}`;
          const hasVariance = Math.abs(difference) >= 0.01;
          setVisible(form, 'variance-fields', hasVariance);
          justificationInput.required = hasVariance;
          exceptionInput.required = hasVariance;
          submitBtn.disabled = hasVariance && !canAuthorizeVariance;
          setText(form, 'authorization-note', canAuthorizeVariance
            ? 'El descuadre quedará autorizado con tu sesión y registrado en auditoría. No puedes autorizar un turno abierto por ti mismo.'
            : 'Tu perfil puede cerrar un arqueo exacto, pero un responsable financiero debe iniciar sesión para autorizar este descuadre.');
          return difference;
        };
        updateDifference();
        countedInput.addEventListener('input', () => {
          countedInput.setCustomValidity('');
          updateDifference();
        });
        getRef(form, 'cancel-btn')?.addEventListener('click', close);
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const counted = Number(countedInput.value);
          if (!Number.isFinite(counted) || counted < 0) {
            countedInput.setCustomValidity('Ingresa el efectivo contado al cierre.');
            countedInput.reportValidity();
            return;
          }
          const difference = updateDifference();
          if (Math.abs(difference) >= 0.01
            && (justificationInput.value.trim().length < 5 || exceptionInput.value.trim().length < 5)) {
            justificationInput.setCustomValidity('Describe el descuadre con al menos 5 caracteres.');
            justificationInput.reportValidity();
            return;
          }
          justificationInput.setCustomValidity('');
          submitBtn.disabled = true;
          const result = await erpStore.closeCashShift({
            countedBalance: counted,
            justification: Math.abs(difference) >= 0.01 ? justificationInput.value.trim() : '',
            exceptionReason: Math.abs(difference) >= 0.01 ? exceptionInput.value.trim() : '',
          });
          submitBtn.disabled = false;
          if (result?.ok) close();
        });
        justificationInput.addEventListener('input', () => justificationInput.setCustomValidity(''));
        return form;
      },
    });
  }

  function openIssueInvoiceModal(directPayment = null) {
    const state = erpStore.state;
    const defaultFolio = directPayment ? null : state.folios[0];
    openModal({
      title: directPayment ? `Emitir comprobante · ${directPayment.consumptionCode}` : 'Emitir Comprobante Interno',
      subtitle: directPayment
        ? 'El total se toma del pago directo registrado y no puede modificarse.'
        : 'Calcula subtotal e IGV (18%) automáticamente según los cargos vinculados.',
      renderBody: (close) => {
        const form = cloneModal('modal-comprobante');
        const typeSel = getRef(form, 'type');
        const folioSel = getRef(form, 'folio');
        const nameIn = getRef(form, 'customer-name');
        const documentTypeSel = getRef(form, 'document-type');
        const docIn = getRef(form, 'customer-doc');
        const addressIn = getRef(form, 'address');
        const lookupBtn = getRef(form, 'identity-lookup-btn');
        const acceptNotFound = getRef(form, 'accept-not-found');
        const descIn = getRef(form, 'description');
        const amtIn = getRef(form, 'amount');
        let identityLookup = null;

        const resetIdentityLookup = () => {
          const hadLookup = Boolean(identityLookup);
          identityLookup = null;
          if (hadLookup) {
            nameIn.value = '';
            addressIn.value = '';
          }
          nameIn.readOnly = false;
          addressIn.readOnly = false;
          acceptNotFound.checked = false;
          setVisible(form, 'identity-result', false);
          setVisible(form, 'not-found-wrap', false);
        };

        const syncLookupAvailability = () => {
          const requiresLookup = ['RUC', 'DNI'].includes(documentTypeSel.value);
          lookupBtn.classList.toggle('hidden', !requiresLookup);
          resetIdentityLookup();
        };

        setVisible(form, 'folio-wrap', !directPayment);
        if (!directPayment) {
          mount(
            folioSel,
            state.folios.map((f) => h('option', { value: f.id }, `${f.code} · ${f.guestName} (${formatCurrency(f.totalCharges)})`))
          );
          if (defaultFolio) folioSel.value = defaultFolio.id;
        }
        nameIn.value = directPayment?.guestName || defaultFolio?.guestName || '';
        docIn.value = '';
        descIn.value = directPayment
          ? `Venta directa (${directPayment.consumptionCode})`
          : `Servicios de hospedaje y consumos (${defaultFolio?.code || 'FOL'})`;
        amtIn.value = directPayment ? String(directPayment.amount) : defaultFolio ? String(defaultFolio.totalCharges) : '';
        amtIn.readOnly = Boolean(directPayment);

        const syncDocumentTypes = () => {
          const factura = typeSel.value === 'Factura';
          mount(documentTypeSel, ...(factura
            ? [h('option', { value: 'RUC' }, 'RUC')]
            : [
                h('option', { value: 'DNI' }, 'DNI'),
                h('option', { value: 'CE' }, 'Carné de extranjería'),
                h('option', { value: 'PAS' }, 'Pasaporte'),
              ]));
          docIn.placeholder = factura ? '11 dígitos' : 'Documento del cliente';
          syncLookupAvailability();
        };
        typeSel.addEventListener('change', syncDocumentTypes);
        documentTypeSel.addEventListener('change', syncLookupAvailability);
        docIn.addEventListener('input', resetIdentityLookup);
        syncDocumentTypes();

        lookupBtn.addEventListener('click', async () => {
          lookupBtn.disabled = true;
          lookupBtn.textContent = 'Consultando…';
          const result = await erpStore.lookupOfficialIdentity(documentTypeSel.value, docIn.value);
          lookupBtn.disabled = false;
          lookupBtn.textContent = 'Consultar';
          if (!result?.ok) return;
          identityLookup = result.data;
          nameIn.value = identityLookup.nombre_razon_social || '';
          addressIn.value = identityLookup.direccion || '';
          nameIn.readOnly = true;
          addressIn.readOnly = Boolean(identityLookup.direccion);
          setText(
            form,
            'identity-result',
            `${identityLookup.tipo_documento} ${identityLookup.numero_documento} · ${identityLookup.estado} · ${identityLookup.condicion}`
          );
          setVisible(form, 'identity-result', true);
          setVisible(form, 'not-found-wrap', Boolean(identityLookup.no_habido));
        });

        if (!directPayment) {
          folioSel.addEventListener('change', () => {
            const f = state.folios.find((x) => x.id === folioSel.value);
            if (f) {
              nameIn.value = f.guestName;
              amtIn.value = String(f.totalCharges);
              descIn.value = `Servicios de hospedaje y consumos (${f.code})`;
            }
          });
        }

        getRef(form, 'cancel-btn')?.addEventListener('click', close);
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const requiresLookup = ['RUC', 'DNI'].includes(documentTypeSel.value);
          if (requiresLookup && !identityLookup) {
            lookupBtn.click();
            return;
          }
          if (identityLookup?.no_habido && !acceptNotFound.checked) {
            acceptNotFound.setCustomValidity('Debes reconocer la condición NO HABIDO para continuar.');
            acceptNotFound.reportValidity();
            return;
          }
          acceptNotFound.setCustomValidity('');
          const result = await erpStore.issueInvoice({
            type: typeSel.value,
            folioId: directPayment ? undefined : folioSel.value || undefined,
            consumptionCode: directPayment?.consumptionCode || undefined,
            customerName: nameIn.value.trim(),
            customerDoc: docIn.value.trim(),
            documentType: documentTypeSel.value,
            address: addressIn.value.trim(),
            identityLookupId: identityLookup?.id_consulta,
            acceptNotFoundCondition: Boolean(identityLookup?.no_habido && acceptNotFound.checked),
            items: [{ description: descIn.value.trim(), amount: Number(amtIn.value) }],
          });
          if (result?.ok) {
            close();
            if (directPayment) getPagedList('m4.cobros', { path: '/m4/cobros', map: mapPaymentRows, pageSize: 10 }).reload();
          }
        });
        return form;
      },
    });
  }

  function openPreviewInvoiceModal(inv) {
    openModal({
      title: `${inv.type} ${inv.series}-${inv.number}`,
      subtitle: `${inv.issuedAt} · Estado: ${inv.status}`,
      renderBody: (close) => {
        const box = cloneModal('modal-vista-comprobante');
        setText(box, 'buyer', `Adquiriente: ${inv.customerName} (${inv.customerDoc})`);
        setText(box, 'sunat-status', inv.sunatStatus);
        mountRef(
          box,
          'items-tbody',
          inv.items.map((it) => {
            const row = cloneModal('fila-item-comprobante');
            setText(row, 'desc', it.description);
            setText(row, 'amount', formatCurrency(it.amount));
            return row;
          })
        );
        setText(box, 'subtotal', formatCurrency(inv.subtotal));
        setText(box, 'igv', formatCurrency(inv.igv));
        setText(box, 'total', formatCurrency(inv.total));
        mountRef(box, 'print-icon', icon('printer', 'w-3.5'));
        getRef(box, 'print-btn')?.addEventListener('click', () => window.print());
        getRef(box, 'close-btn')?.addEventListener('click', close);
        return box;
      },
    });
  }

  function openVoidInvoiceModal(invoice) {
    openModal({
      title: `Anular ${invoice.type} · ${invoice.series}-${invoice.number}`,
      subtitle: 'Anulación total mediante nota de crédito vinculada',
      renderBody: (close) => {
        const form = cloneModal('modal-anular-comprobante');
        const reasonInput = getRef(form, 'reason');
        const submitBtn = getRef(form, 'submit-btn');
        setText(form, 'summary', `${invoice.customerName} · ${formatCurrency(invoice.total)}.`);
        getRef(form, 'cancel-btn')?.addEventListener('click', close);
        reasonInput.addEventListener('input', () => reasonInput.setCustomValidity(''));
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const reason = reasonInput.value.trim();
          if (reason.length < 5) {
            reasonInput.setCustomValidity('Indica un motivo de al menos 5 caracteres.');
            reasonInput.reportValidity();
            return;
          }
          reasonInput.setCustomValidity('');
          submitBtn.disabled = true;
          const result = await erpStore.voidInvoice(invoice.id, reason);
          submitBtn.disabled = false;
          if (result?.ok) {
            getPagedList('m4.comprobantes', { path: '/m4/comprobantes', map: mapInvoiceRows, pageSize: 10 }).reload();
            getPagedList('m4.cobros', { path: '/m4/cobros', map: mapPaymentRows, pageSize: 10 }).reload();
            close();
          }
        });
        return form;
      },
    });
  }

  function openTaxCorrectionModal(invoice, onSaved) {
    openModal({
      title: `Corregir rechazo SUNAT · ${invoice.series}-${invoice.number}`,
      subtitle: invoice.cdrDescription || 'Revisa los datos observados por el proveedor tributario.',
      renderBody: (close) => {
        const form = cloneModal('modal-corregir-rechazo-sunat');
        const documentType = getRef(form, 'document-type');
        const customerDoc = getRef(form, 'customer-doc');
        const customerName = getRef(form, 'customer-name');
        const address = getRef(form, 'address');
        const reason = getRef(form, 'reason');
        const submitBtn = getRef(form, 'submit-btn');
        setText(form, 'summary', `${invoice.type} ${invoice.series}-${invoice.number} · ${formatCurrency(invoice.total)}`);
        documentType.value = invoice.customerDocumentType || (invoice.type === 'Factura' ? 'RUC' : 'DNI');
        customerDoc.value = invoice.customerDoc || '';
        customerName.value = invoice.customerName || '';
        address.value = invoice.customerAddress || '';
        getRef(form, 'cancel-btn')?.addEventListener('click', close);
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const doc = customerDoc.value.trim();
          if (documentType.value === 'RUC' && !/^\d{11}$/.test(doc)) {
            customerDoc.setCustomValidity('El RUC debe contener exactamente 11 dígitos.');
            customerDoc.reportValidity();
            return;
          }
          if (documentType.value === 'DNI' && !/^\d{8}$/.test(doc)) {
            customerDoc.setCustomValidity('El DNI debe contener exactamente 8 dígitos.');
            customerDoc.reportValidity();
            return;
          }
          customerDoc.setCustomValidity('');
          submitBtn.disabled = true;
          const result = await erpStore.correctRejectedInvoice(invoice.id, {
            documentType: documentType.value,
            customerDoc: doc,
            customerName: customerName.value,
            address: address.value,
            reason: reason.value,
          });
          submitBtn.disabled = false;
          if (result?.ok) {
            close();
            await onSaved?.();
          }
        });
        return form;
      },
    });
  }

  function openDocumentEmailModal({ title, attachmentDetail, defaultEmail = '', send }) {
    openModal({
      title: 'Enviar documento por correo',
      subtitle: 'El envío quedará registrado en la trazabilidad financiera.',
      renderBody: (close) => {
        const form = cloneModal('modal-enviar-documento-correo');
        const emailInput = getRef(form, 'email');
        const submitBtn = getRef(form, 'submit-btn');
        setText(form, 'document-title', title);
        setText(form, 'attachment-detail', attachmentDetail);
        emailInput.value = defaultEmail;
        getRef(form, 'cancel-btn')?.addEventListener('click', close);
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          if (!emailInput.checkValidity()) {
            emailInput.reportValidity();
            return;
          }
          submitBtn.disabled = true;
          const result = await send(emailInput.value.trim());
          submitBtn.disabled = false;
          if (result?.ok) close();
        });
        return form;
      },
    });
  }

  function openExpenseModal() {
    openModal({
      title: 'Registrar Gasto Operativo',
      renderBody: (close) => {
        const form = cloneModal('modal-gasto');
        const catSel = getRef(form, 'category');
        const ccSel = getRef(form, 'cost-center');
        const supIn = getRef(form, 'supplier');
        const docIn = getRef(form, 'doc-ref');
        const amtIn = getRef(form, 'amount');
        const descIn = getRef(form, 'description');
        const submitBtn = form.querySelector('button[type="submit"]');
        const costCenters = erpStore.state?.costCenters ?? [];

        catSel.value = 'Servicios Básicos';
        if (costCenters.length > 0) {
          mount(ccSel, costCenters.map((center) => h('option', { value: center.name }, center.name)));
        }
        ccSel.value = costCenters.some((center) => center.name === 'Administración')
          ? 'Administración'
          : ccSel.options[0]?.value || '';
        docIn.value = 'F002-00412';
        amtIn.value = '350';

        getRef(form, 'cancel-btn')?.addEventListener('click', close);
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          if (!supIn.value.trim() || !descIn.value.trim()) return;
          submitBtn.disabled = true;
          const result = await erpStore.addOperatingExpense({
            date: TODAY,
            category: catSel.value,
            costCenter: ccSel.value,
            supplier: supIn.value.trim(),
            description: descIn.value.trim(),
            amount: Number(amtIn.value),
            documentRef: docIn.value.trim(),
          });
          submitBtn.disabled = false;
          if (result?.ok) {
            getPagedList('m4.gastos', { path: '/m4/gastos', map: mapExpenseRows, pageSize: 10 }).reload();
            close();
          }
        });
        return form;
      },
    });
  }

  function openExpenseDecisionModal(expense, decision) {
    const approving = decision === 'APROBADO';
    openModal({
      title: approving ? 'Aprobar gasto' : 'Rechazar gasto',
      subtitle: `${expense.documentRef || expense.id} · ${expense.supplier}`,
      renderBody: (close) => {
        const form = cloneModal('modal-decision-gasto');
        const reasonWrap = getRef(form, 'reason-wrap');
        const reasonInput = getRef(form, 'reason');
        const submitBtn = getRef(form, 'submit-btn');
        setText(form, 'expense-summary', `${formatCurrency(expense.amount)} · ${expense.category}`);
        setText(form, 'expense-detail', `${expense.costCenter} · ${expense.description}`);
        setText(form, 'reason-label', approving ? 'Observación de aprobación (opcional)' : 'Motivo del rechazo');
        reasonInput.required = !approving;
        reasonWrap.classList.toggle('hidden', false);
        submitBtn.textContent = approving ? 'Confirmar aprobación' : 'Confirmar rechazo';
        submitBtn.classList.add(approving ? 'btn-primary' : 'btn-danger');
        getRef(form, 'cancel-btn')?.addEventListener('click', close);
        reasonInput.addEventListener('input', () => reasonInput.setCustomValidity(''));
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const reason = reasonInput.value.trim();
          if ((!approving || reason.length > 0) && reason.length < 5) {
            reasonInput.setCustomValidity(approving
              ? 'La observación debe tener al menos 5 caracteres o quedar vacía.'
              : 'Explica el rechazo con al menos 5 caracteres.');
            reasonInput.reportValidity();
            return;
          }
          submitBtn.disabled = true;
          const result = await erpStore.decideOperatingExpense(expense.id, decision, reason);
          submitBtn.disabled = false;
          if (result?.ok) {
            getPagedList('m4.gastos', { path: '/m4/gastos', map: mapExpenseRows, pageSize: 10 }).reload();
            close();
          }
        });
        return form;
      },
    });
  }

  function openFinancialAlertReviewModal(alert) {
    openModal({
      title: 'Revisar alerta financiera',
      subtitle: `${alert.operationType} · ${alert.id}`,
      renderBody: (close) => {
        const form = cloneModal('modal-revision-alerta-financiera');
        const classificationSelect = getRef(form, 'classification');
        const justificationInput = getRef(form, 'justification');
        const submitBtn = getRef(form, 'submit-btn');
        setText(form, 'alert-summary', `${formatCurrency(alert.amount)} · severidad ${alert.severity}`);
        setText(form, 'alert-detail', `Puntaje de anomalía: ${alert.anomalyScore.toFixed(2)} · ${alert.createdAt.slice(0, 16).replace('T', ' ')}`);
        getRef(form, 'cancel-btn')?.addEventListener('click', close);
        justificationInput.addEventListener('input', () => justificationInput.setCustomValidity(''));
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const justification = justificationInput.value.trim();
          if (justification.length < 5) {
            justificationInput.setCustomValidity('Describe la decisión con al menos 5 caracteres.');
            justificationInput.reportValidity();
            return;
          }
          submitBtn.disabled = true;
          const result = await erpStore.reviewFinancialAlert(alert.id, classificationSelect.value, justification);
          submitBtn.disabled = false;
          if (result?.ok) {
            getPagedList('m4.alertas', { path: '/m4/alertas', map: mapFinancialAlertRows, pageSize: 10 }).reload();
            close();
          }
        });
        return form;
      },
    });
  }

  function renderContent() {
    setActivePagedList(null); // cada pantalla paginada se vuelve a enlazar al dibujarse
    const state = erpStore.state;
    const currentUser = erpStore.currentUser;
    if (!state || !currentUser) return;

    const route = getRoute();
    const visibleTabs = M4_TABS.filter((t) => erpStore.canViewTab('m4', t.id));

    const defaultTab = erpStore.getDefaultTab('m4') || visibleTabs[0]?.id || 'folios';
    const requestedTab = route.tab || defaultTab;
    const activeTab = visibleTabs.some((t) => t.id === requestedTab) ? requestedTab : defaultTab;
    const activeMeta = M4_TABS.find((t) => t.id === activeTab);
    const isTabDenied = Boolean(route.tab && !erpStore.canViewTab('m4', route.tab));
    const canEditCurrentTab = erpStore.canEditTab('m4', activeTab);
    const financialRoles = new Set((currentUser.officialRoles ?? [currentUser.role]).map((role) => String(role).toUpperCase()));
    const canManageFolioAdjustments = ['ADMIN', 'ADMINISTRADOR', 'ADMIN_SISTEMA', 'SUPER_ADMIN', 'JEFE_FINANZAS', 'GERENTE_FINANCIERO', 'GERENTE_FINANZAS']
      .some((role) => financialRoles.has(role));
    const erpPermissions = new Set(currentUser.erpPermisos ?? []);
    const canApproveExpenses = erpPermissions.has('*')
      || erpPermissions.has('m4.gasto.aprobar')
      || canManageFolioAdjustments;
    const canReviewFinancialAlerts = erpPermissions.has('*')
      || erpPermissions.has('m4.alerta.revisar')
      || canManageFolioAdjustments;
    const canSendDocuments = erpPermissions.has('*')
      || erpPermissions.has('m4.documento.enviar')
      || canManageFolioAdjustments;

    if (!m4Ui.selectedFolioId && state.folios.length > 0) m4Ui.selectedFolioId = state.folios[0].id;
    const selectedFolio = state.folios.find((f) => f.id === m4Ui.selectedFolioId) || state.folios[0];
    const activeCashShift = state.cashShifts.find((c) => c.status === 'Abierta');

    // Totales de los últimos 30 días, calculados en la base de datos.
    const fin = state.financeSummary;
    const totalBilled = fin?.billed ?? 0;
    const totalCollected = fin?.collected ?? 0;
    const totalPending = fin?.receivable ?? 0;
    const totalExpenses = fin?.expenses ?? 0;

    let tabBody = null;

    if (isTabDenied) {
      tabBody = AccessDeniedCard({
        resourceName: `Facturación y Finanzas · ${route.tab}`,
        roleLabel: currentUser.roleLabel,
        onBack: () => navigateToView('/finanzas', defaultTab, true),
      });
    } else if (activeTab === 'folios') {
      const { root: view, clone } = loadViewTemplate(VIEW_HTML.folios);
      tabBody = view;

      setText(tabBody, 'folios-heading', `Folios de Estadías (${state.folios.length})`);
      mountRef(
        tabBody,
        'folios-list',
        state.folios.map((f) => {
          const btn = clone('item-folio-lista');
          if (selectedFolio?.id === f.id) {
            btn.style.borderColor = 'var(--teal-600)';
          }
          setText(btn, 'code-room', `${f.code} · Hab. ${f.roomNumber}`);
          mountRef(btn, 'status', StatusText({ label: f.status, variant: getStatusVariant(f.status) }));
          setText(btn, 'guest', f.guestName);
          setText(btn, 'total', `Cargos: ${formatCurrency(f.totalCharges)}`);
          const balEl = getRef(btn, 'balance');
          balEl.textContent = `Saldo: ${formatCurrency(f.balance)}`;
          balEl.classList.add(f.balance > 0 ? 'text-warning' : 'text-success');
          btn.addEventListener('click', () => {
            m4Ui.selectedFolioId = f.id;
            renderContent();
          });
          return btn;
        })
      );

      if (selectedFolio) {
        const detail = clone('detalle-folio');
        setText(detail, 'code-room', `${selectedFolio.code} · Habitación ${selectedFolio.roomNumber}`);
        setText(detail, 'guest', selectedFolio.guestName);
        setText(detail, 'opened-at', [
          `Apertura: ${selectedFolio.openedAt}`,
          selectedFolio.deliveryStatus
            ? `Último correo: ${selectedFolio.deliveryStatus}${selectedFolio.deliveryEmail ? ` a ${selectedFolio.deliveryEmail}` : ''}`
            : '',
        ].filter(Boolean).join(' · '));

        setVisible(detail, 'charge-btn', canEditCurrentTab);
        if (canEditCurrentTab) {
          mountRef(detail, 'charge-icon', icon('plus', 'w-3.5'));
          getRef(detail, 'charge-btn').addEventListener('click', () => openManualChargeModal(selectedFolio));
        }

        setVisible(detail, 'email-statement-btn', canEditCurrentTab && canSendDocuments);
        if (canEditCurrentTab && canSendDocuments) {
          getRef(detail, 'email-statement-btn').addEventListener('click', () => openDocumentEmailModal({
            title: `Estado de cuenta · ${selectedFolio.guestName}`,
            attachmentDetail: 'Se adjuntará el estado de cuenta completo en PDF.',
            defaultEmail: selectedFolio.guestEmail,
            send: async (email) => {
              const result = await erpStore.sendAccountStatementEmail(selectedFolio.id, email);
              if (result?.ok) renderContent();
              return result;
            },
          }));
        }

        const showCollect = erpStore.canEditTab('m4', 'pagos') && selectedFolio.balance > 0;
        setVisible(detail, 'collect-btn', showCollect);
        if (showCollect) {
          getRef(detail, 'collect-btn').addEventListener('click', () => {
            m4Ui.selectedFolioId = selectedFolio.id;
            m4Ui.payAmount = String(selectedFolio.balance);
            navigateToView('/finanzas', 'pagos');
          });
        }

        const showCloseAdjustment = canEditCurrentTab && canManageFolioAdjustments
          && selectedFolio.status === 'Ajuste' && selectedFolio.balance <= 0.01;
        setVisible(detail, 'close-adjustment-btn', showCloseAdjustment);
        if (showCloseAdjustment) {
          getRef(detail, 'close-adjustment-btn').addEventListener('click', () => openFolioAdjustmentModal(selectedFolio, 'close'));
        }

        mountRef(
          detail,
          'kpis',
          StatTile({ label: 'Total Cargos', value: formatCurrency(selectedFolio.totalCharges) }),
          StatTile({ label: 'Pagos Recibidos', value: formatCurrency(selectedFolio.totalPayments), tone: 'success' }),
          StatTile({ label: 'Saldo Pendiente', value: formatCurrency(selectedFolio.balance), tone: selectedFolio.balance > 0 ? 'warning' : 'teal' })
        );

        mountRef(
          detail,
          'charges-tbody',
          selectedFolio.charges.map((c) => {
            const row = clone('fila-cargo-folio');
            setText(row, 'date', c.date);
            setText(row, 'source', formatChargeOrigin(c));
            setText(row, 'desc', c.description);
            setText(row, 'amount', formatCurrency(c.amount));
            return row;
          })
        );

        mountRef(
          detail,
          'payments-list',
          selectedFolio.payments.length === 0
            ? h('div', { className: 'p-3 text-xs text-slate-500' }, 'Sin pagos aplicados aún.')
            : selectedFolio.payments.map((p) => {
                const row = clone('fila-pago-aplicado');
                setText(row, 'summary', `${p.date} · ${p.method}`);
                setText(row, 'meta', `(${p.reference} · ${p.receivedBy})`);
                setText(row, 'amount', `-${formatCurrency(p.amount)}`);
                return row;
              })
        );

        mountRef(tabBody, 'detail-slot', detail);
      } else {
        mountRef(
          tabBody,
          'detail-slot',
          EmptyState({ iconName: 'receipt', title: 'Selecciona un folio', description: 'Elige una cuenta de huésped para ver el detalle.' })
        );
      }
      const renderClosedFolios = (rows) => {
        const frag = document.createDocumentFragment();
        for (const folio of rows) {
          const row = clone('fila-folio-cerrado');
          setText(row, 'code', folio.code);
          setText(row, 'guest', folio.guestName || 'Sin huésped');
          setText(row, 'room', folio.roomNumber ? `Hab. ${folio.roomNumber}` : 'Sin habitación');
          setText(row, 'closed-at', folio.closedAt || '—');
          setText(row, 'reason', folio.closeReason || 'Sin motivo registrado');
          setText(row, 'balance', formatCurrency(folio.balance));
          setVisible(row, 'reopen-btn', canEditCurrentTab && canManageFolioAdjustments);
          if (canEditCurrentTab && canManageFolioAdjustments) {
            getRef(row, 'reopen-btn').addEventListener('click', () => openFolioAdjustmentModal(folio, 'reopen'));
          }
          frag.appendChild(row);
        }
        return frag;
      };
      bindPagedContainer({
        container: getRef(tabBody, 'closed-tbody'),
        key: 'm4.cuentas.cerradas',
        list: getPagedList('m4.cuentas.cerradas', { path: '/m4/cuentas?status=CERRADA', map: mapFolioRows, pageSize: 10 }),
        filters: { searchPlaceholder: 'Buscar huésped o habitación…' },
        renderBody: renderClosedFolios,
        empty: { iconName: 'receipt', title: 'Sin folios cerrados', description: 'Todavía no existen folios cerrados en esta sede.' },
      });
    } else if (activeTab === 'facturacion') {
      const { root: view, clone } = loadViewTemplate(VIEW_HTML.facturacion);
      tabBody = view;
      setVisible(tabBody, 'issue-btn', canEditCurrentTab);
      if (canEditCurrentTab) {
        mountRef(tabBody, 'issue-icon', icon('plus', 'w-3.5'));
        getRef(tabBody, 'issue-btn').addEventListener('click', openIssueInvoiceModal);
      }
      const renderInvoiceRows = (rows) => {
        const frag = document.createDocumentFragment();
        for (const inv of rows) {
          frag.appendChild((() => {
          const row = clone('fila-comprobante');
          setText(row, 'doc-title', `${inv.type} ${inv.series}-${inv.number}`);
          setText(row, 'issued-at', [
            inv.issuedAt,
            inv.referenceDocument ? `Ref. ${inv.referenceDocument}` : '',
            inv.creditNoteDocument ? `NC ${inv.creditNoteDocument}` : '',
            inv.deliveryStatus ? `Correo ${inv.deliveryStatus}` : '',
          ].filter(Boolean).join(' · '));
          setText(row, 'customer-name', inv.customerName);
          setText(row, 'customer-doc', inv.customerDoc);
          setText(row, 'subtotal-igv', `${formatCurrency(inv.subtotal)} / ${formatCurrency(inv.igv)}`);
          setText(row, 'total', formatCurrency(inv.total));
          const displayStatus = inv.status === 'Emitida' ? 'Emitida (Interna)' : inv.status;
          mountRef(row, 'status', StatusText({ label: displayStatus, variant: getStatusVariant(displayStatus) }));
          mountRef(row, 'preview-icon', icon('printer', 'w-3.5'));
          getRef(row, 'preview-btn').addEventListener('click', () => openPreviewInvoiceModal(inv));

          const canEmailInvoice = canEditCurrentTab && canSendDocuments
            && ['ACEPTADO_SUNAT', 'OBSERVADO'].includes(String(inv.sunatStatus).toUpperCase());
          setVisible(row, 'email-btn', canEmailInvoice);
          if (canEmailInvoice) {
            getRef(row, 'email-btn').addEventListener('click', () => openDocumentEmailModal({
              title: `${inv.type} ${inv.series}-${inv.number}`,
              attachmentDetail: 'Se adjuntarán la representación PDF y el XML tributario.',
              defaultEmail: inv.customerEmail || inv.deliveryEmail,
              send: async (email) => {
                const result = await erpStore.sendInvoiceEmail(inv.id, email);
                if (result?.ok) {
                  await getPagedList('m4.comprobantes', { path: '/m4/comprobantes', map: mapInvoiceRows, pageSize: 10 }).reload();
                }
                return result;
              },
            }));
          }

          const sunatAccepted = ['ACEPTADO_SUNAT', 'OBSERVADO'].includes(String(inv.sunatStatus).toUpperCase());
          const showVoid = canEditCurrentTab && inv.type !== 'Nota credito'
            && sunatAccepted
            && !inv.annulmentRequested
            && !inv.creditNoteDocument
            && inv.status !== 'Anulado';
          setVisible(row, 'void-btn', showVoid);
          if (showVoid) getRef(row, 'void-btn').addEventListener('click', () => openVoidInvoiceModal(inv));
          return row;
        })());
        }
        return frag;
      };
      bindPagedContainer({
        container: getRef(tabBody, 'tbody'),
        key: 'm4.comprobantes',
        list: getPagedList('m4.comprobantes', { path: '/m4/comprobantes', map: mapInvoiceRows, pageSize: 10 }),
        filters: {
          searchPlaceholder: 'Buscar serie-número, cliente o documento…',
          dates: true,
          statusOptions: [
            { value: '', label: 'Todos los estados' },
            { value: 'ACEPTADO', label: 'Aceptado' },
            { value: 'ENVIADO,FIRMADO', label: 'Enviado / firmado' },
            { value: 'RECHAZADO', label: 'Rechazado' },
            { value: 'ANULADO', label: 'Anulado' },
          ],
        },
        renderBody: renderInvoiceRows,
        empty: { iconName: 'fileText', title: 'Sin comprobantes', description: 'Aún no se han emitido comprobantes.' },
        noMatch: { iconName: 'fileText', title: 'Sin comprobantes coincidentes', description: 'Prueba con otro estado, fechas o búsqueda.' },
      });
    } else if (activeTab === 'pagos') {
      const openPaymentFolios = state.folios.filter((f) => f.balance > 0.01);
      if (!m4Ui.payAmount && selectedFolio) m4Ui.payAmount = String(selectedFolio.balance || '');

      const { root: view, clone } = loadViewTemplate(VIEW_HTML.pagos);
      tabBody = view;
      mountRef(tabBody, 'pay-icon', icon('creditCard', 'w-4 text-teal'));

      const folioSel = getRef(tabBody, 'folio-select');
      mount(
        folioSel,
        state.folios.map((f) =>
          h('option', { value: f.id, selected: selectedFolio?.id === f.id }, `${f.code} — ${f.guestName} (Hab. ${f.roomNumber}) · Saldo: ${formatCurrency(f.balance)}`)
        )
      );
      if (selectedFolio) folioSel.value = selectedFolio.id;
      folioSel.addEventListener('change', (e) => {
        m4Ui.selectedFolioId = e.target.value;
        const found = state.folios.find((x) => x.id === e.target.value);
        if (found) m4Ui.payAmount = String(found.balance);
        renderContent();
      });

      const methodSel = getRef(tabBody, 'method-select');
      methodSel.value = m4Ui.payMethod;
      methodSel.addEventListener('change', (e) => {
        m4Ui.payMethod = e.target.value;
      });

      const amtIn = getRef(tabBody, 'amount-input');
      amtIn.value = m4Ui.payAmount || String(selectedFolio?.balance || 0);
      amtIn.addEventListener('input', (e) => {
        m4Ui.payAmount = e.target.value;
      });

      const refIn = getRef(tabBody, 'ref-input');
      refIn.value = m4Ui.payRef;
      refIn.addEventListener('input', (e) => {
        m4Ui.payRef = e.target.value;
      });

      setVisible(tabBody, 'confirm-btn', canEditCurrentTab);
      if (canEditCurrentTab) {
        mountRef(tabBody, 'confirm-icon', icon('check', 'w-4'));
        getRef(tabBody, 'confirm-btn').addEventListener('click', async () => {
          const amt = Number(m4Ui.payAmount || selectedFolio?.balance || 0);
          if (!selectedFolio || amt <= 0) return;
          const result = await erpStore.registerFolioPayment(selectedFolio.id, amt, m4Ui.payMethod, m4Ui.payRef);
          if (result?.ok) {
            m4Ui.payRef = '';
            m4Ui.payAmount = '';
            getPagedList('m4.cobros', { path: '/m4/cobros', map: mapPaymentRows, pageSize: 10 }).reload();
          }
        });
      }

      setText(tabBody, 'pending-title', 'Saldos Pendientes por Liquidar');
      mountRef(
        tabBody,
        'pending-list',
        openPaymentFolios.length === 0
          ? clone('pagos-todos-liquidados')
          : openPaymentFolios.map((f) => {
              const row = clone('fila-folio-pendiente');
              setText(row, 'title', `${f.code} · ${f.guestName} (Hab. ${f.roomNumber})`);
              setText(row, 'paid-meta', `Pagado: ${formatCurrency(f.totalPayments)} de ${formatCurrency(f.totalCharges)}`);
              setText(row, 'balance', formatCurrency(f.balance));
              return row;
            })
      );

      const renderPaymentRows = (rows) => {
        const frag = document.createDocumentFragment();
        for (const payment of rows) {
          const row = clone('fila-cobro');
          setText(row, 'date', payment.date || '—');
          setText(row, 'code', payment.consumptionCode || payment.id);
          setText(row, 'source', payment.source);
          setText(row, 'concept', [payment.area, payment.concept, payment.reference ? `Ref. ${payment.reference}` : '', payment.annulReason ? `Anulado: ${payment.annulReason}` : ''].filter(Boolean).join(' · ') || (payment.receivableId ? 'Cobranza de cuenta por cobrar' : 'Cobro de folio'));
          setText(row, 'guest', payment.guestName || payment.receivableClient || (payment.source === 'Pago directo M3' ? 'Venta directa' : 'Sin huésped asociado'));
          setText(row, 'room', payment.roomNumber ? `Hab. ${payment.roomNumber}` : 'Sin habitación');
          setText(row, 'method', payment.method);
          setText(row, 'amount', formatCurrency(payment.amount));
          mountRef(row, 'status', StatusText({ label: payment.status, variant: getStatusVariant(payment.status) }));
          const canInvoiceDirect = payment.source === 'Pago directo M3' && payment.status === 'Registrado'
            && !payment.invoiceId && erpStore.canEditTab('m4', 'facturacion');
          setVisible(row, 'invoice-btn', canInvoiceDirect);
          setText(row, 'invoice-issued', payment.invoiceStatus === 'Anulado' ? 'Comprobante anulado' : 'Emitido');
          setVisible(row, 'invoice-issued', Boolean(payment.invoiceId));
          if (canInvoiceDirect) getRef(row, 'invoice-btn').addEventListener('click', () => openIssueInvoiceModal(payment));
          const canAnnul = Boolean(payment.accountId || payment.receivableId) && payment.status === 'Registrado'
            && (Boolean(payment.receivableId) || !payment.invoiceId || payment.invoiceStatus === 'Anulado')
            && erpStore.canEditTab('m4', 'pagos');
          setVisible(row, 'annul-btn', canAnnul);
          if (canAnnul) getRef(row, 'annul-btn').addEventListener('click', () => openVoidPaymentModal(payment));
          frag.appendChild(row);
        }
        return frag;
      };
      bindPagedContainer({
        container: getRef(tabBody, 'payments-tbody'),
        key: 'm4.cobros',
        list: getPagedList('m4.cobros', { path: '/m4/cobros', map: mapPaymentRows, pageSize: 10 }),
        filters: {
          searchPlaceholder: 'Buscar operación, huésped, habitación o concepto…',
          statusOptions: [
            { value: '', label: 'Todos los estados' },
            { value: 'REGISTRADO', label: 'Registrados' },
            { value: 'ANULADO', label: 'Anulados' },
          ],
          dates: true,
        },
        renderBody: renderPaymentRows,
        empty: { iconName: 'creditCard', title: 'Sin cobros', description: 'Todavía no hay cobros registrados en esta sede.' },
        noMatch: { iconName: 'search', title: 'Sin cobros coincidentes', description: 'Prueba con otros filtros o fechas.' },
      });
    } else if (activeTab === 'cxc') {
      const { root: view, clone } = loadViewTemplate(VIEW_HTML.cxc);
      tabBody = view;
      const renderReceivableRows = (rows) => {
        const frag = document.createDocumentFragment();
        for (const ar of rows) {
          frag.appendChild((() => {
          const row = clone('fila-cxc');
          setText(row, 'client', ar.clientName);
          setText(row, 'doc', ar.documentRef);
          setText(row, 'dates', `${ar.issueDate || TODAY} → ${ar.dueDate}`);
          const origAmt = ar.originalAmount ?? ar.pendingAmount;
          const paidAmt = ar.paidAmount ?? 0;
          setText(row, 'orig-paid', `${formatCurrency(origAmt)} / ${formatCurrency(paidAmt)}`);
          setText(row, 'pending', formatCurrency(ar.pendingAmount));
          mountRef(row, 'status', StatusText({ label: ar.status, variant: getStatusVariant(ar.status) }));
          setText(row, 'note', ar.followUpNote || '');

          const canPay = ar.pendingAmount > 0 && canEditCurrentTab;
          setVisible(row, 'pay-btn', canPay);
          setVisible(row, 'follow-up-btn', canPay);
          if (canPay) {
            getRef(row, 'pay-btn').addEventListener('click', () => openReceivablePaymentModal(ar));
            getRef(row, 'follow-up-btn').addEventListener('click', () => openReceivableFollowUpModal(ar));
          }
          return row;
        })());
        }
        return frag;
      };
      bindPagedContainer({
        container: getRef(tabBody, 'tbody'),
        key: 'm4.cxc',
        list: getPagedList('m4.cxc', { path: '/m4/cuentas-por-cobrar', map: mapReceivableRows, pageSize: 10 }),
        filters: {
          searchPlaceholder: 'Buscar cliente o documento…',
          statusOptions: [
            { value: '', label: 'Todas' },
            { value: 'VIGENTE,VENCIDA', label: 'Pendientes' },
            { value: 'VENCIDA', label: 'Vencidas' },
            { value: 'PAGADA', label: 'Pagadas' },
          ],
        },
        renderBody: renderReceivableRows,
        empty: { iconName: 'wallet', title: 'Sin cuentas por cobrar', description: 'No hay cuentas por cobrar registradas.' },
        noMatch: { iconName: 'wallet', title: 'Sin cuentas coincidentes', description: 'Prueba con otro estado o búsqueda.' },
      });
    } else if (activeTab === 'caja') {
      const { root: cajaWrapper, clone } = loadViewTemplate(VIEW_HTML.caja);
      tabBody = cajaWrapper;

      if (!activeCashShift) {
        const closedView = clone('vista-caja-cerrada');
        setVisible(closedView, 'open-shift-btn', canEditCurrentTab);
        if (canEditCurrentTab) {
          getRef(closedView, 'open-shift-btn').addEventListener('click', openCashShiftModal);
        }
        mount(tabBody, closedView);
      } else {
        const openView = clone('vista-caja-abierta');
        mountRef(
          openView,
          'kpis',
          StatTile({ label: 'Estado Turno Caja', value: activeCashShift.status, meta: `Cajero: ${activeCashShift.cashier}`, tone: 'teal' }),
          StatTile({ label: 'Fondo Inicial', value: formatCurrency(activeCashShift.openingBalance), meta: activeCashShift.openedAt }),
          StatTile({ label: 'Ingresos / Egresos', value: `${formatCurrency(activeCashShift.totalInflows)} / -${formatCurrency(activeCashShift.totalOutflows)}` }),
          StatTile({ label: 'Saldo Esperado', value: formatCurrency(activeCashShift.expectedBalance), tone: 'success' })
        );

        mountRef(openView, 'wallet-icon', icon('wallet', 'w-4 text-teal'));
        const typeSel = getRef(openView, 'move-type');
        const conceptIn = getRef(openView, 'move-concept');
        const amtIn = getRef(openView, 'move-amount');

        typeSel.value = m4Ui.cashMoveType;
        conceptIn.value = m4Ui.cashMoveConcept;
        amtIn.value = m4Ui.cashMoveAmount;
        typeSel.disabled = !canEditCurrentTab;
        conceptIn.disabled = !canEditCurrentTab;
        amtIn.disabled = !canEditCurrentTab;

        setVisible(openView, 'actions-wrap', canEditCurrentTab);
        if (canEditCurrentTab) {
          typeSel.addEventListener('change', (e) => { m4Ui.cashMoveType = e.target.value; });
          conceptIn.addEventListener('input', (e) => { m4Ui.cashMoveConcept = e.target.value; });
          amtIn.addEventListener('input', (e) => { m4Ui.cashMoveAmount = e.target.value; });

          getRef(openView, 'add-move-btn').addEventListener('click', () => {
            const amt = Number(m4Ui.cashMoveAmount);
            if (!m4Ui.cashMoveConcept.trim() || amt <= 0) return;
            erpStore.addCashMovement(m4Ui.cashMoveType, m4Ui.cashMoveMethod, m4Ui.cashMoveConcept, amt);
            m4Ui.cashMoveConcept = '';
            m4Ui.cashMoveAmount = '50';
          });

          getRef(openView, 'close-shift-btn').addEventListener('click', () =>
            openCloseCashShiftModal(activeCashShift, canManageFolioAdjustments)
          );
        }

        setText(openView, 'movements-title', 'Movimientos del Turno Actual');
        mountRef(
          openView,
          'movements-list',
          activeCashShift.movements.map((mv) => {
            const row = clone('fila-movimiento-caja');
            setText(row, 'title', mv.concept);
            setText(row, 'meta', `${mv.time} · ${mv.method}`);
            const amtEl = getRef(row, 'amount');
            amtEl.textContent = `${mv.type === 'Ingreso' ? '+' : '-'}${formatCurrency(mv.amount)}`;
            amtEl.classList.add(mv.type === 'Ingreso' ? 'text-success' : 'text-danger');
            return row;
          })
        );
        mount(tabBody, openView);
      }
    } else if (activeTab === 'gastos') {
      const { root: view, clone } = loadViewTemplate(VIEW_HTML.gastos);
      tabBody = view;
      setVisible(tabBody, 'new-btn', canEditCurrentTab);
      if (canEditCurrentTab) {
        mountRef(tabBody, 'new-icon', icon('plus', 'w-3.5'));
        getRef(tabBody, 'new-btn').addEventListener('click', openExpenseModal);
      }
      const renderExpenseRows = (rows) => {
        const frag = document.createDocumentFragment();
        for (const ex of rows) {
          frag.appendChild((() => {
          const row = clone('fila-gasto');
          setText(row, 'date', ex.date);
          setText(row, 'doc-ref', ex.documentRef || '—');
          setText(row, 'category', ex.category);
          setText(row, 'cost-center', ex.costCenter);
          setText(row, 'supplier', ex.supplier);
          setText(row, 'description', `${ex.description}${ex.sourceModule !== 'MANUAL' ? ` · Origen ${ex.sourceModule} ${ex.sourceReference}` : ''}`);
          setText(row, 'amount', formatCurrency(ex.amount));
          mountRef(row, 'status', StatusText({ label: ex.status, variant: getStatusVariant(ex.status) }));
          const isPending = ex.status === 'Pendiente';
          const ownExpense = String(ex.createdById) === String(currentUser.erpId);
          const canDecide = isPending && canApproveExpenses && !ownExpense;
          setVisible(row, 'actions', canDecide);
          if (canDecide) {
            getRef(row, 'approve-btn').addEventListener('click', () => openExpenseDecisionModal(ex, 'APROBADO'));
            getRef(row, 'reject-btn').addEventListener('click', () => openExpenseDecisionModal(ex, 'RECHAZADO'));
          }
          setText(row, 'decision-detail', isPending
            ? ownExpense && canApproveExpenses ? 'Requiere otro aprobador' : 'Pendiente de decisión'
            : `${ex.decidedAt ? ex.decidedAt.slice(0, 16).replace('T', ' ') : 'Decidido'}${ex.decisionReason ? ` · ${ex.decisionReason}` : ''}`);
          return row;
        })());
        }
        return frag;
      };
      bindPagedContainer({
        container: getRef(tabBody, 'tbody'),
        key: 'm4.gastos',
        list: getPagedList('m4.gastos', { path: '/m4/gastos', map: mapExpenseRows, pageSize: 10 }),
        filters: {
          searchPlaceholder: 'Buscar concepto, proveedor o centro de costo…',
          dates: true,
          statusOptions: [
            { value: '', label: 'Todos los estados' },
            { value: 'PENDIENTE', label: 'Pendiente' },
            { value: 'APROBADO', label: 'Aprobado' },
            { value: 'RECHAZADO', label: 'Rechazado' },
          ],
        },
        renderBody: renderExpenseRows,
        empty: { iconName: 'receipt', title: 'Sin gastos', description: 'Aún no hay gastos registrados.' },
        noMatch: { iconName: 'receipt', title: 'Sin gastos coincidentes', description: 'Prueba con otro estado, fechas o búsqueda.' },
      });
    } else if (activeTab === 'costos') {
      // Ingresos por área (consumos) y costos por centro de costo (gastos aprobados), de los últimos 30 días.
      const costCenters = (state.financeSummary?.areas ?? []).slice(0, 8).map((a) => ({ area: a.name, ingresos: a.ingresos, costos: a.costos }));
      const maxCostChartVal = Math.max(0, ...costCenters.flatMap((c) => [c.ingresos, c.costos]));

      const { root: view } = loadViewTemplate(VIEW_HTML.costos);
      tabBody = view;
      mountRef(
        tabBody,
        'chart-slot',
        renderGroupedBarChart({
          data: costCenters,
          labelKey: 'area',
          series: [
            { key: 'ingresos', name: 'Ingreso Asociado (S/)', color: '#0D9488' },
            { key: 'costos', name: 'Costo / Gasto (S/)', color: '#0F172A' },
          ],
          legendSeries: [
            { key: 'costos', name: 'Costo / Gasto (S/)', color: '#0F172A' },
            { key: 'ingresos', name: 'Ingreso Asociado (S/)', color: '#0D9488' },
          ],
          formatValue: (v) => formatCurrency(v),
          height: 260,
          yMax: null,
        })
      );
    } else if (activeTab === 'reportes') {
      const monthlySeries = state.financeSummary?.weekly ?? [];
      const quarterlySeries = state.financeSummary?.monthly ?? [];

      const { root: view } = loadViewTemplate(VIEW_HTML.reportes);
      tabBody = view;

      mountRef(
        tabBody,
        'kpis',
        StatTile({ label: 'Facturado (30 días)', value: formatCurrency(totalBilled), tone: 'teal' }),
        StatTile({ label: 'Cobrado (30 días)', value: formatCurrency(totalCollected), tone: 'success' }),
        StatTile({ label: 'Cuentas por Cobrar', value: formatCurrency(totalPending), tone: 'warning' }),
        StatTile({ label: 'Gastos aprobados (30 días)', value: formatCurrency(totalExpenses) })
      );

      const toggleGroup = getRef(tabBody, 'period-toggle');
      if (toggleGroup) {
        toggleGroup.querySelectorAll('[data-period]').forEach((btn) => {
          if (btn.dataset.period === m4Ui.reportPeriod) btn.classList.add('is-active');
          btn.addEventListener('click', () => {
            m4Ui.reportPeriod = btn.dataset.period;
            renderContent();
          });
        });
      }

      const isMensual = m4Ui.reportPeriod === 'mensual';
      mountRef(
        tabBody,
        'chart-slot',
        renderAreaComparisonChart({
          data: isMensual ? monthlySeries : quarterlySeries,
          labelKey: 'month',
          series: [
            { key: 'egresos', name: 'Egresos (S/)', color: '#0F172A' },
            { key: 'ingresos', name: 'Ingresos (S/)', color: '#0D9488' },
          ],
          formatValue: (v) => formatCurrency(v),
          height: 250,
          yMax: null,
        })
      );
    } else if (activeTab === 'sunat') {
      const { root: view, clone } = loadViewTemplate(VIEW_HTML.sunat);
      tabBody = view;
      mountRef(tabBody, 'queue-icon', icon('fileText', 'w-4 text-teal'));
      mountRef(tabBody, 'xml-icon', icon('fileCode', 'w-4 text-navy'));
      const xmlPre = getRef(tabBody, 'xml-pre');
      xmlPre.textContent = 'Selecciona un comprobante para inspeccionar el XML generado.';
      const canSendTaxDocuments = erpPermissions.has('*')
        || erpPermissions.has('m4.comprobante.enviar')
        || canManageFolioAdjustments;
      const statusLabels = {
        PENDIENTE: 'Pendiente',
        ACEPTADO_SUNAT: 'Aceptado SUNAT',
        OBSERVADO: 'Aceptado con observación',
        RECHAZADO_SUNAT: 'Rechazado SUNAT',
      };
      const renderTaxQueue = (rows) => rows.map((inv) => {
          const item = clone('item-cola-sunat');
          if (m4Ui.sunatXmlPreviewId === inv.id) item.classList.add('bg-teal-soft');
          setText(item, 'title', `${inv.type} ${inv.series}-${inv.number}`);
          setText(item, 'subtitle', `${inv.customerName} · ${formatCurrency(inv.total)} · ${inv.taxAttempts} intento(s)`);
          setText(item, 'error', inv.taxLastError || inv.cdrDescription || inv.taxCorrectionReason || '');
          const taxStatus = String(inv.sunatStatus || 'PENDIENTE').toUpperCase();
          mountRef(item, 'status', StatusText({
            label: statusLabels[taxStatus] || taxStatus,
            variant: taxStatus === 'ACEPTADO_SUNAT' || taxStatus === 'OBSERVADO'
              ? 'success' : taxStatus === 'RECHAZADO_SUNAT' ? 'danger' : 'warning',
          }));
          getRef(item, 'preview-btn').addEventListener('click', () => {
            m4Ui.sunatXmlPreviewId = inv.id;
            xmlPre.textContent = inv.xmlUbl || 'El comprobante no contiene XML UBL.';
          });
          const canSend = canSendTaxDocuments && taxStatus === 'PENDIENTE';
          const canCorrect = canSendTaxDocuments && taxStatus === 'RECHAZADO_SUNAT';
          const actionButton = getRef(item, 'send-btn');
          setVisible(item, 'send-btn', canSend || canCorrect);
          if (canCorrect) {
            actionButton.textContent = 'Corregir rechazo';
            actionButton.addEventListener('click', () => openTaxCorrectionModal(inv, async () => {
              await getPagedList('m4.sunat', { path: '/m4/comprobantes', map: mapInvoiceRows, pageSize: 10 }).reload();
            }));
          } else if (canSend) {
            actionButton.addEventListener('click', async () => {
              const button = actionButton;
              button.disabled = true;
              await erpStore.sendInvoiceToSunat(inv.id);
              button.disabled = false;
              await getPagedList('m4.sunat', { path: '/m4/comprobantes', map: mapInvoiceRows, pageSize: 10 }).reload();
            });
          }
          return item;
        });
      bindPagedContainer({
        container: getRef(tabBody, 'queue-list'),
        key: 'm4.sunat',
        list: getPagedList('m4.sunat', { path: '/m4/comprobantes', map: mapInvoiceRows, pageSize: 10 }),
        filters: {
          searchPlaceholder: 'Buscar serie, cliente o documento…',
          dates: true,
        },
        renderBody: renderTaxQueue,
        empty: { iconName: 'fileText', title: 'Sin comprobantes', description: 'No existen comprobantes para enviar.' },
        noMatch: { iconName: 'search', title: 'Sin comprobantes coincidentes', description: 'Prueba con otra búsqueda o rango de fechas.' },
      });
    } else if (activeTab === 'ia_financiera') {
      const { root: view, clone } = loadViewTemplate(VIEW_HTML.ia_financiera);
      tabBody = view;
      mountRef(tabBody, 'alert-icon', icon('alertTriangle', 'w-4 text-warning'));

      const projectionForm = getRef(tabBody, 'projection-form');
      const projectionPeriod = getRef(tabBody, 'projection-period');
      const projectionType = getRef(tabBody, 'projection-type');
      const projectionBase = getRef(tabBody, 'projection-base');
      const projectionAssumption = getRef(tabBody, 'projection-assumption');
      const projectionResult = getRef(tabBody, 'projection-result');
      const projectionSubmit = getRef(tabBody, 'projection-submit');
      const projectionList = getPagedList('m4.proyecciones', { path: '/m4/proyecciones', map: mapFinancialProjectionRows, pageSize: 10 });

      const loadBaseProjections = async () => {
        const response = await apiV1Request('/m4/proyecciones?status=BASE&page=1&pageSize=100');
        const rows = mapFinancialProjectionRows(response?.items ?? response?.data ?? []);
        const matching = rows.filter((item) => item.period === Number(projectionPeriod.value));
        mount(
          projectionBase,
          matching.length > 0
            ? matching.map((item) => h('option', { value: item.id }, `${item.period} días · ${formatCurrency(item.estimatedCashFlow)} · ${item.createdAt.slice(0, 16).replace('T', ' ')}`))
            : h('option', { value: '' }, 'Primero genera una proyección base de este horizonte')
        );
      };
      const syncProjectionType = () => {
        const scenario = projectionType.value === 'ESCENARIO';
        setVisible(tabBody, 'projection-base-wrap', scenario);
        setVisible(tabBody, 'projection-assumption-wrap', scenario);
        if (scenario) void loadBaseProjections();
      };
      projectionType.addEventListener('change', syncProjectionType);
      projectionPeriod.addEventListener('change', () => {
        if (projectionType.value === 'ESCENARIO') void loadBaseProjections();
      });
      syncProjectionType();

      projectionForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const scenario = projectionType.value === 'ESCENARIO';
        if (scenario && (!projectionBase.value || !projectionAssumption.value.trim())) {
          erpStore.pushToast({ title: 'Escenario incompleto', detail: 'Selecciona una proyección base e indica el supuesto a evaluar.', type: 'warning' });
          return;
        }
        projectionSubmit.disabled = true;
        projectionSubmit.textContent = 'Generando…';
        try {
          const response = await apiV1Request('/ai/finanzas/evaluar', {
            method: 'POST',
            timeoutMs: 60_000,
            body: {
              periodo: Number(projectionPeriod.value),
              tipo: projectionType.value,
              idProyeccionBase: scenario ? projectionBase.value : undefined,
              escenarioSupuesto: scenario ? projectionAssumption.value.trim() : undefined,
            },
          });
          const result = response?.data;
          projectionResult.classList.remove('hidden');
          projectionResult.replaceChildren(
            h('div', { className: 'font-semibold text-sm text-navy' }, `${result.periodo} días · ${result.tipo}`),
            h('div', { className: 'grid-2 text-xs mt-2' },
              h('span', null, `Monto estimado: ${formatCurrency(Number(result.monto_estimado))}`),
              h('span', null, `Flujo estimado: ${formatCurrency(Number(result.flujo_caja_estimado))}`),
              result.comparacion ? h('span', null, `Variación de monto: ${formatCurrency(Number(result.comparacion.variacionMonto))}`) : null,
              result.comparacion ? h('span', null, `Variación de flujo: ${formatCurrency(Number(result.comparacion.variacionFlujo))}`) : null
            ),
            h('p', { className: 'text-xs text-slate-600 mt-2' }, result.analisis),
            h('p', { className: 'text-11 text-slate-500 mt-1' }, 'Resultado informativo: un responsable debe validarlo antes de tomar decisiones.')
          );
          await projectionList.reload();
          if (!scenario) await loadBaseProjections();
        } catch (error) {
          erpStore.pushToast({ title: 'No se pudo generar la proyección', detail: error?.message || 'Error en el servicio financiero.', type: 'danger' });
        } finally {
          projectionSubmit.disabled = false;
          projectionSubmit.textContent = 'Generar proyección';
        }
      });

      const renderProjections = (rows) => rows.map((projection) => {
        const item = clone('item-proyeccion-financiera');
        setText(item, 'title', `${projection.period} días · ${projection.type === 'BASE' ? 'Base' : 'Escenario'}`);
        mountRef(item, 'status', StatusText({ label: projection.type, variant: projection.type === 'BASE' ? 'info' : 'warning' }));
        setText(item, 'amount', `Monto estimado: ${formatCurrency(projection.estimatedAmount)}`);
        setText(item, 'cash-flow', `Flujo de caja: ${formatCurrency(projection.estimatedCashFlow)}`);
        setText(item, 'range', `Rango: ${formatCurrency(projection.lowerBound)} – ${formatCurrency(projection.upperBound)}`);
        setText(item, 'date', projection.createdAt.slice(0, 16).replace('T', ' '));
        setText(item, 'assumption', projection.type === 'ESCENARIO'
          ? `Supuesto: ${projection.assumptions?.supuesto || 'No indicado'} · Base ${projection.baseId || '—'}`
          : projection.assumptions?.resumen || 'Proyección operativa base');
        return item;
      });
      bindPagedContainer({
        container: getRef(tabBody, 'projections-list'),
        key: 'm4.proyecciones',
        list: projectionList,
        filters: {
          dates: true,
          statusOptions: [
            { value: '', label: 'Todos los tipos' },
            { value: 'BASE', label: 'Base' },
            { value: 'ESCENARIO', label: 'Escenarios' },
          ],
        },
        renderBody: renderProjections,
        empty: { iconName: 'chart', title: 'Sin proyecciones', description: 'Genera la primera proyección financiera.' },
        noMatch: { iconName: 'search', title: 'Sin proyecciones coincidentes', description: 'Prueba otro tipo o rango de fechas.' },
      });

      const overdueAr = state.receivables.filter((r) => r.status === 'Vencida');
      const overdueSum = overdueAr.reduce((s, r) => s + r.pendingAmount, 0);
      const highFolios = state.folios.filter((f) => f.status === 'Abierto' && f.balance > 600);

      const derivedAlerts = [];
      if (overdueAr.length > 0) {
        derivedAlerts.push({
          variant: 'danger',
          iconName: 'xCircle',
          headline: `${overdueAr.length} cuenta(s) por cobrar vencida(s)`,
          detail: `Monto en mora: ${formatCurrency(overdueSum)}. Requiere gestión prioritaria de cobranza.`,
        });
      }
      if (highFolios.length > 0) {
        derivedAlerts.push({
          variant: 'warning',
          iconName: 'clock',
          headline: `${highFolios.length} folio(s) abierto(s) superan S/ 600 de saldo`,
          detail: `Solicitar pre-autorización o abono parcial antes del check-out (${highFolios.map((f) => f.code).join(', ')}).`,
        });
      }
      if (derivedAlerts.length === 0) {
        derivedAlerts.push({
          variant: 'success',
          iconName: 'checkCircle',
          headline: 'Sin anomalías críticas de cartera ni folios abiertos',
          detail: 'Los saldos por cobrar y la liquidez del turno actual se encuentran dentro de los parámetros esperados.',
        });
      }

      const classificationLabels = {
        PENDIENTE: 'Pendiente',
        CONFIRMADA: 'Confirmada',
        JUSTIFICADA: 'Justificada',
        FALSO_POSITIVO: 'Falso positivo',
      };
      const renderFinancialAlerts = (rows) => rows.map((alert) => {
        const item = clone('item-alerta-financiera');
        const severityVariant = alert.severity === 'ALTA' || alert.severity === 'CRITICA'
          ? 'danger'
          : alert.severity === 'MEDIA' ? 'warning' : 'info';
        const colorCls = severityVariant === 'danger' ? 'text-danger' : severityVariant === 'warning' ? 'text-warning' : 'text-teal';
        getRef(item, 'headline-wrap').classList.add(colorCls);
        mountRef(item, 'icon', icon('alertTriangle', 'w-3.5'));
        setText(item, 'headline', `${alert.operationType} · ${formatCurrency(alert.amount)}`);
        setText(item, 'detail', alert.justification || `Puntaje ${alert.anomalyScore.toFixed(2)} · severidad ${alert.severity}.`);
        setText(item, 'meta', `${alert.createdAt.slice(0, 16).replace('T', ' ')}${alert.accountId ? ` · Cuenta ${alert.accountId}` : ''}${alert.emailStatus !== 'SIN_ENVIO' ? ` · Correo ${alert.emailStatus.toLowerCase()}` : ''}`);
        const pending = alert.classification === 'PENDIENTE';
        mountRef(item, 'status', StatusText({
          label: classificationLabels[alert.classification] || alert.classification,
          variant: pending ? severityVariant : alert.classification === 'CONFIRMADA' ? 'danger' : 'success',
        }));
        const ownAlert = String(alert.operatorId) === String(currentUser.erpId);
        const canReview = pending && canReviewFinancialAlerts && !ownAlert;
        setVisible(item, 'review-btn', canReview);
        if (canReview) getRef(item, 'review-btn').addEventListener('click', () => openFinancialAlertReviewModal(alert));
        if (pending && ownAlert && canReviewFinancialAlerts) {
          setText(item, 'meta', `${getRef(item, 'meta').textContent} · requiere otro revisor`);
        } else if (!pending && alert.reviewedAt) {
          setText(item, 'meta', `${getRef(item, 'meta').textContent} · revisada ${alert.reviewedAt.slice(0, 16).replace('T', ' ')}`);
        }
        return item;
      });

      bindPagedContainer({
        container: getRef(tabBody, 'alerts-list'),
        key: 'm4.alertas',
        list: getPagedList('m4.alertas', { path: '/m4/alertas', map: mapFinancialAlertRows, pageSize: 10 }),
        filters: {
          statusOptions: [
            { value: '', label: 'Todas las clasificaciones' },
            { value: 'PENDIENTE', label: 'Pendientes' },
            { value: 'CONFIRMADA', label: 'Confirmadas' },
            { value: 'JUSTIFICADA', label: 'Justificadas' },
            { value: 'FALSO_POSITIVO', label: 'Falsos positivos' },
          ],
        },
        renderBody: renderFinancialAlerts,
        empty: { iconName: 'checkCircle', title: 'Sin alertas registradas', description: 'El motor no ha generado alertas financieras.' },
        noMatch: { iconName: 'search', title: 'Sin alertas coincidentes', description: 'Prueba con otra clasificación.' },
      });

      mountRef(
        tabBody,
        'derived-alerts-list',
        derivedAlerts.map((al) => {
          const item = clone('item-alerta-financiera');
          const colorCls = al.variant === 'danger' ? 'text-danger' : al.variant === 'warning' ? 'text-warning' : 'text-success';
          getRef(item, 'headline-wrap').classList.add(colorCls);
          mountRef(item, 'icon', icon(al.iconName, 'w-3.5'));
          setText(item, 'headline', al.headline);
          setText(item, 'detail', al.detail);
          setText(item, 'meta', 'Indicador calculado en tiempo real');
          return item;
        })
      );

      mountRef(
        tabBody,
        'advisor-slot',
        ModuleAIAdvisor({
          moduleId: 'm4-finanzas',
          moduleName: 'Facturación y Finanzas',
          title: 'Asesor IA de Proyecciones Financieras y Detección de Anomalías',
          description: 'Analiza liquidez, flujo de caja, margen por centro de costo y riesgos en cuentas por cobrar.',
          suggestedPrompts: [
            'Genera una proyección de flujo de caja a 30 días considerando cuentas por cobrar y gastos recurrentes.',
            'Identifica oportunidades para mejorar el margen operativo entre Alojamiento y Alimentos y Bebidas.',
            'Sugiere acciones de control interno para las alertas financieras actuales.',
          ],
          contextData: {
            totalCargosFolios: totalBilled,
            totalCobrado: totalCollected,
            saldoPendienteTotal: totalPending,
            totalGastos: totalExpenses,
            cxc: state.receivables,
            cajaActiva: activeCashShift,
          },
        })
      );
    }

    mount(
      headerSlot,
      ModuleHeader({
        moduleNumber: canEditCurrentTab ? 'Facturación y Finanzas' : 'Facturación y Finanzas · Solo lectura',
        title: activeMeta?.label ?? 'Facturación y Finanzas',
        subtitle: activeMeta?.subtitle ?? '',
      })
    );
    mount(bodySlot, tabBody);
  }

  renderContent();
  return root;
}
