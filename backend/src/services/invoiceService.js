// ==============================================================================
// PAYMENT RECEIPT PDF
// ==============================================================================
// Generates a minimal, on-demand PDF receipt for a completed Zoho subscription
// payment — plan, amount paid, date, payment id, payer. Deliberately not a
// formal GST invoice (no invoice numbering sequence, no tax breakup) per
// explicit scope: a receipt confirming a real payment happened, not a
// compliance document.
// ==============================================================================

function escapePdfText(str) {
  return String(str || '')
    .split('\\').join('\\\\')
    .split('(').join('\\(')
    .split(')').join('\\)');
}

function formatReceiptStatus(link) {
  if (link?.activated) return 'Paid & Activated';
  const rawStatus = String(link?.status || '').trim().toLowerCase();
  if (rawStatus === 'canceled' || rawStatus === 'cancelled') return 'Cancelled';
  if (rawStatus === 'expired' || rawStatus === 'failed') return 'Failed';
  if (rawStatus === 'paid') return 'Paid';
  if (!rawStatus || rawStatus === 'active' || rawStatus === 'created' || rawStatus === 'pending') {
    return 'Unpaid / Pending';
  }
  return String(link.status);
}

function roundCurrency(val) {
  return Math.round((Number(val) + Number.EPSILON) * 100) / 100;
}

/**
 * Computes pre-tax subtotal, 18% GST, and total paid from a payment link record.
 * `link.amount` is stored GST-inclusive (via `computeZohoPlanAmount`), so when
 * explicit `baseAmount`/`gstAmount` fields are absent, GST is backed out rather
 * than applied a second time.
 */
function computeInvoiceGstBreakdown(link, gstRate = 0.18) {
  const totalRaw = Number(link?.totalAmount ?? link?.amount);
  const hasExplicitBase = typeof link?.baseAmount === 'number' && Number.isFinite(link.baseAmount) && link.baseAmount >= 0;
  const hasExplicitGst = typeof link?.gstAmount === 'number' && Number.isFinite(link.gstAmount) && link.gstAmount >= 0;
  if (hasExplicitBase && hasExplicitGst) {
    const baseAmount = roundCurrency(link.baseAmount);
    const gstAmount = roundCurrency(link.gstAmount);
    const totalAmount = Number.isFinite(totalRaw) && totalRaw > 0 ? roundCurrency(totalRaw) : roundCurrency(baseAmount + gstAmount);
    return { baseAmount, gstAmount, totalAmount, gstPercent: Math.round(gstRate * 100) };
  }
  if (!Number.isFinite(totalRaw) || totalRaw <= 0) {
    return { baseAmount: null, gstAmount: null, totalAmount: null, gstPercent: Math.round(gstRate * 100) };
  }
  const totalAmount = roundCurrency(totalRaw);
  const divisor = 1 + (Number.isFinite(gstRate) && gstRate >= 0 ? gstRate : 0.18);
  const baseAmount = roundCurrency(totalAmount / divisor);
  const gstAmount = roundCurrency(totalAmount - baseAmount);
  return { baseAmount, gstAmount, totalAmount, gstPercent: Math.round(gstRate * 100) };
}

function buildReceiptRows({ link, planLabel }) {
  const breakdown = computeInvoiceGstBreakdown(link);
  const rows = [
    ['Payment ID', link?.id || '—'],
    ['Zoho Payment Reference', link?.zohoPaymentLinkId || '—'],
    ['Plan', planLabel || link?.planId || '—'],
  ];
  if (breakdown.baseAmount !== null && breakdown.gstAmount !== null) {
    rows.push(['Subtotal (Pre-Tax)', `Rs. ${breakdown.baseAmount.toFixed(2)}`]);
    rows.push([`GST (${breakdown.gstPercent}%)`, `Rs. ${breakdown.gstAmount.toFixed(2)}`]);
  }
  rows.push(['Amount Paid', `Rs. ${Number(link?.amount || 0).toFixed(2)}`]);
  rows.push(['Status', formatReceiptStatus(link)]);
  rows.push(['Date', link?.updatedAt ? new Date(link.updatedAt).toLocaleString('en-IN') : '—']);
  return rows;
}

function generatePureReceiptPdf({ link = {}, payerName, payerEmail, planLabel }) {
  const content = [];
  content.push('BT');
  content.push('/F2 20 Tf', '50 780 Td', `(${escapePdfText('Procucev')}) Tj`);
  content.push('/F1 11 Tf', '0 -18 Td', '0.33 0.33 0.33 rg', `(${escapePdfText('Payment Receipt')}) Tj`, '0 0 0 rg');
  content.push('0 -30 Td', '/F2 10 Tf', `(${escapePdfText('Receipt for')}) Tj`);
  content.push('/F1 10 Tf', '0 -15 Td', `(${escapePdfText(payerName || '—')}) Tj`);
  if (payerEmail) {
    content.push('0 -13 Td', `(${escapePdfText(payerEmail)}) Tj`);
  }
  content.push('0 -25 Td');
  const rows = buildReceiptRows({ link, planLabel });
  for (const [label, val] of rows) {
    content.push(
      '/F2 10 Tf',
      `(${escapePdfText(label)}) Tj`,
      '170 0 Td',
      '/F1 10 Tf',
      `(${escapePdfText(val)}) Tj`,
      '-170 -18 Td'
    );
  }
  content.push(
    '0 -30 Td',
    '/F1 8 Tf',
    '0.53 0.53 0.53 rg',
    `(${escapePdfText('This is a system-generated receipt confirming a payment recorded against the Procucev platform. It is not a formal tax invoice.')}) Tj`,
    'ET'
  );

  const streamText = content.join('\n');
  const streamLength = Buffer.byteLength(streamText, 'utf8');
  const objects = [
    null,
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${streamLength} >>\nstream\n${streamText}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
  ];

  let header = '%PDF-1.4\n';
  let body = '';
  const offsets = [];
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = Buffer.byteLength(header + body, 'utf8');
    body += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const startxref = Buffer.byteLength(header + body, 'utf8');
  let xref = `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`;
  return Buffer.from(header + body + xref + trailer, 'utf8');
}

/**
 * Render a payment-link record as a receipt PDF, returned as a Buffer.
 *
 * `link` is a storeService payment-link record (id, zohoPaymentLinkId,
 * planId, amount, status, createdAt, updatedAt). `payer` carries whatever
 * display name/email the caller already resolved (vendor or buyer account) —
 * this module has no opinion on which.
 */
function generateReceiptPdf({ link, payerName, payerEmail, planLabel }) {
  let PDFDocument = null;
  try {
    PDFDocument = require('pdfkit');
  } catch {
    PDFDocument = null;
  }

  if (PDFDocument) {
    return new Promise((resolve) => {
      try {
        const doc = new PDFDocument({ size: 'A4', margin: 50 });
        const chunks = [];
        doc.on('data', (chunk) => chunks.push(chunk));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', () => {
          resolve(generatePureReceiptPdf({ link, payerName, payerEmail, planLabel }));
        });

        doc.fontSize(20).font('Helvetica-Bold').text('Procucev', { continued: false });
        doc.fontSize(11).font('Helvetica').fillColor('#555555').text('Payment Receipt').moveDown(1.5);
        doc.fillColor('#000000');

        doc.fontSize(10).font('Helvetica-Bold').text('Receipt for');
        doc.font('Helvetica').text(payerName || '—');
        if (payerEmail) doc.text(payerEmail);
        doc.moveDown(1);

        const rows = buildReceiptRows({ link, planLabel });

        const labelX = 50;
        const valueX = 220;
        doc.font('Helvetica-Bold');
        rows.forEach(([label, value]) => {
          const y = doc.y;
          doc.font('Helvetica-Bold').text(label, labelX, y, { width: 160 });
          doc.font('Helvetica').text(String(value), valueX, y, { width: 300 });
          doc.moveDown(0.6);
        });

        doc.moveDown(2);
        doc
          .fontSize(8)
          .fillColor('#888888')
          .text(
            'This is a system-generated receipt confirming a payment recorded against the Procucev platform. It is not a formal tax invoice.',
            { width: 495 }
          );

        doc.end();
      } catch {
        resolve(generatePureReceiptPdf({ link, payerName, payerEmail, planLabel }));
      }
    });
  }

  return Promise.resolve(generatePureReceiptPdf({ link, payerName, payerEmail, planLabel }));
}

module.exports = { generateReceiptPdf, generatePureReceiptPdf, formatReceiptStatus, computeInvoiceGstBreakdown };
