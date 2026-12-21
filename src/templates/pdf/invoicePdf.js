/* Invoice — the front page of the signed contract ("Charcoal & Champagne"),
   as the client asked: the invoice must look exactly like the contract's
   first page, without the terms and conditions.

   It reuses the contract's own page-one drawing (contractPdf.js), so the two
   documents stay identical in layout, fonts and colours. Only the wording
   that is specific to a contract changes: an invoice number and issue date
   in the header, a payment line instead of "payable on signing", no signing
   statement, and "INVOICE · INV-…" in the footer. */

import { num, noteText } from './shared.js';
import {
  drawPageOne, bankLine, companyHeader, fmtDateLong, fmtDateShort, registerContractFonts,
} from './contractPdf.js';

export default function renderInvoicePdf(doc, {
  event = {},
  companyDetails = {},
  standardPackage = [],
  extraEquipment = [],
  logo = null,
} = {}) {
  registerContractFonts(doc);

  const companyName = companyDetails?.name || 'USR Music';
  const invoiceNumber = event?.invoice ? `INV-${event.invoice}` : '';

  // Same money rules as before: payments received, less any refund.
  const total = num(event?.total_cost_for_equipment);
  const payments = Array.isArray(event?.event_payments)
    ? event.event_payments.reduce((s, p) => s + num(p.amount), 0)
    : 0;
  const received = num(payments - num(event?.refund_amount));
  const remaining = num(total - received);

  // Basics then Extras. An item's notes (the pencil notes) print in italics
  // under its name.
  const lines = [...standardPackage, ...extraEquipment].map((e) => {
    const quantity = Number(e.quantity) > 0 ? Number(e.quantity) : 1;
    const note = noteText(e.notes);
    return {
      name: e.name || 'Item',
      quantity,
      unit: e.unitPrice ?? 0,
      total: e.totalPrice ?? num(e.unitPrice) * quantity,
      // Items named by their note (no equipment) don't repeat it underneath.
      notes: note && note !== String(e.name ?? '').trim() ? note : null,
    };
  });

  const totals = [];
  if (event?.is_vat_available_for_the_event && companyDetails?.vat) {
    totals.push(['SUBTOTAL (EX VAT)', event.event_amount_without_vat]);
    totals.push(['VAT', event.vat_value]);
  }
  totals.push(['TOTAL', total], ['PAYMENT RECEIVED', received], ['REMAINING BALANCE', remaining]);

  const ref = invoiceNumber ? ` using ${invoiceNumber} as the reference` : '';
  const ctx = {
    page: 1,
    bank: bankLine(companyDetails, companyName),
    label: invoiceNumber ? `INVOICE  ·  ${invoiceNumber}` : 'INVOICE',
  };

  drawPageOne(doc, ctx, {
    logo,
    companyName,
    ...companyHeader(companyDetails),
    clientName: event?.users_events_user_idTousers?.name || 'Client',
    eventDate: fmtDateLong(event?.date),
    venue: event?.venues?.venue || '',
    headerRight: [
      invoiceNumber ? `INVOICE  ${invoiceNumber}` : 'INVOICE',
      `ISSUED  ${fmtDateShort(new Date())}`,
    ],
    lines,
    depositText: remaining > 0
      ? `Please pay the remaining balance by bank transfer${ref}.`
      : 'Paid in full. Thank you.',
    totals,
    totalsNote: remaining > 0
      ? 'The remaining balance is payable no later than seven days before the event date.'
      : null,
    footnote: null,
  });

  return doc;
}
