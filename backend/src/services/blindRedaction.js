/**
 * Shared Blind Redaction & Tenant-Aware Vendor Ownership Helpers
 *
 * Single source of truth for Mode 3 double-blind PII redaction across REST,
 * GraphQL, outbound email/WhatsApp/SMS invites, quote emails, and Excel exports.
 */

const { MASKED_CONFIDENTIAL_VENDOR_PREFIX } = require('../config/constants');

function redactPhoneNumbersLinear(text) {
  let out = '';
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    const isStart = ch === '+' || (ch >= '0' && ch <= '9');
    const prev = i > 0 ? text[i - 1] : '';
    const prevIsWord = prev >= 'A' && prev <= 'Z' || prev >= 'a' && prev <= 'z' || prev >= '0' && prev <= '9';
    if (isStart && !prevIsWord) {
      let j = i;
      let digits = 0;
      let lastDigitEnd = i;
      while (j < len) {
        const c = text[j];
        if (c >= '0' && c <= '9') {
          digits += 1;
          j += 1;
          lastDigitEnd = j;
        } else if ((c === ' ' || c === '-' || c === '.' || c === '(' || c === ')' || (j === i && c === '+')) && j + 1 < len) {
          j += 1;
        } else {
          break;
        }
      }
      const next = lastDigitEnd < len ? text[lastDigitEnd] : '';
      const nextIsWord = next >= 'A' && next <= 'Z' || next >= 'a' && next <= 'z' || next >= '0' && next <= '9';
      if (digits >= 10 && digits <= 15 && !nextIsWord) {
        out += '[redacted]';
        i = lastDigitEnd;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Redact buyer contact and company identity tokens from free-form RFQ text
 * when exposing Mode 3 double-blind RFQs to non-awarded vendors.
 */
function redactBlindRfqText(text, sourceRfq = null) {
  if (typeof text !== 'string' || !text.trim()) return text;
  let result = text;
  result = result.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[redacted]');
  result = result.replace(/\bhttps?:\/\/\S+|\bwww\.\S+/gi, '[redacted]');
  result = result.replace(/\b[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/gi, '[redacted]');
  result = redactPhoneNumbersLinear(result);
  result = result.replace(/\n\s*(?:thanks\s*(?:&|and)\s*regards|warm\s+regards|best\s+regards|regards|sincerely|cheers)\b[\s\S]*$/i, '').trim();

  const identityTokens = [
    sourceRfq?.buyerCompany,
    sourceRfq?.buyerAccountName,
    sourceRfq?.buyerName,
    sourceRfq?.raisedByName,
    sourceRfq?.buyerEmail,
    sourceRfq?.raisedByEmail,
  ]
    .map((val) => (typeof val === 'string' ? val.trim() : ''))
    .filter((val) => val.length >= 3)
    .sort((a, b) => b.length - a.length);

  for (const token of identityTokens) {
    const lowerToken = token.toLowerCase();
    const lowerResult = result.toLowerCase();
    let nextResult = '';
    let searchFrom = 0;
    let matchIdx = lowerResult.indexOf(lowerToken, searchFrom);
    while (matchIdx !== -1) {
      nextResult += result.slice(searchFrom, matchIdx) + '[redacted]';
      searchFrom = matchIdx + lowerToken.length;
      matchIdx = lowerResult.indexOf(lowerToken, searchFrom);
    }
    if (searchFrom > 0) {
      result = nextResult + result.slice(searchFrom);
    }
  }
  return result.trim();
}

/**
 * Redact commercial, free-form, and attachment-filename fields for blind Mode 3 views.
 */
function redactBlindRfqCommercialFields(targetRfq, sourceRfq) {
  if (!targetRfq) return targetRfq;
  const next = { ...targetRfq };
  const ref = sourceRfq || targetRfq;
  for (const field of ['title', 'description', 'paymentTerms', 'termsAndConditions', 'remarks', 'deliveryLocation']) {
    if (typeof next[field] === 'string') {
      next[field] = redactBlindRfqText(next[field], ref);
    }
  }
  if (typeof next.deliveryPincode === 'string' && next.deliveryPincode.trim()) {
    next.deliveryPincode = next.deliveryPincode.trim().slice(0, 3) + 'XXX';
  }
  if (Array.isArray(next.otherInformation)) {
    next.otherInformation = next.otherInformation
      .map((entry) => (typeof entry === 'string' ? redactBlindRfqText(entry, ref).trim() : entry))
      .filter((entry) => (typeof entry === 'string' ? entry.length > 0 : Boolean(entry)));
  }
  const redactItem = (item) => {
    if (!item || typeof item !== 'object') return item;
    const patched = { ...item };
    if (typeof patched.remarks === 'string') patched.remarks = redactBlindRfqText(patched.remarks, ref);
    if (typeof patched.itemName === 'string') patched.itemName = redactBlindRfqText(patched.itemName, ref);
    if (typeof patched.technicalSpecs === 'string') patched.technicalSpecs = redactBlindRfqText(patched.technicalSpecs, ref);
    return patched;
  };
  if (Array.isArray(next.extractedEntities)) next.extractedEntities = next.extractedEntities.map(redactItem);
  if (Array.isArray(next.items)) next.items = next.items.map(redactItem);
  if (Array.isArray(next.attachments)) {
    next.attachments = next.attachments.map((att, idx) =>
      att && typeof att === 'object'
        ? { ...att, fileName: `RFQ-Attachment-${idx + 1}` }
        : att
    );
  }
  return next;
}

/**
 * Tenant-aware check: returns true only if `vendor` is explicitly owned by `rfq`'s buyer tenant.
 * Prevents a vendor uploaded by Buyer A from being treated as own-vendor on Buyer B's blind RFQ.
 */
function isVendorOwnedByRfqBuyer(vendor, rfq) {
  if (!vendor || typeof vendor !== 'object') return false;
  const rfqBuyerId = String(rfq?.buyerAccountId || rfq?.buyerId || '').trim().toLowerCase();
  const rfqOrgId = String(rfq?.organizationId || rfq?.orgId || '').trim().toLowerCase();
  const rfqBuyerEmail = String(rfq?.buyerEmail || rfq?.raisedByEmail || '').trim().toLowerCase();
  const rfqCompany = String(rfq?.buyerAccountName || rfq?.buyerCompany || '').trim().toLowerCase();
  const hasRfqTenant = Boolean(rfqBuyerId || rfqOrgId || rfqBuyerEmail || rfqCompany);
  if (!hasRfqTenant) return false;

  const vOwnerIds = [vendor.buyerAccountId, vendor.buyerId, vendor.organizationId, vendor.orgId]
    .filter(Boolean)
    .map((v) => String(v).trim().toLowerCase());
  const rfqIds = [rfqBuyerId, rfqOrgId].filter(Boolean);
  if (vOwnerIds.length > 0) {
    if (rfqIds.length > 0 && vOwnerIds.some((id) => rfqIds.includes(id))) return true;
    return false;
  }
  const vBuyerEmail = String(vendor.buyerEmail || '').trim().toLowerCase();
  if (vBuyerEmail && rfqBuyerEmail) {
    return vBuyerEmail === rfqBuyerEmail;
  }
  const vCompany = String(vendor.addedByBuyerCompany || '').trim().toLowerCase();
  if (vCompany && rfqCompany) {
    return vCompany === rfqCompany;
  }
  return false;
}

function formatMaskedVendorLabel(index) {
  const prefix = MASKED_CONFIDENTIAL_VENDOR_PREFIX || 'Procucev Verified Vendor #';
  return prefix.endsWith('#') ? `${prefix}${index}` : `${prefix} #${index}`;
}

module.exports = {
  redactPhoneNumbersLinear,
  redactBlindRfqText,
  redactBlindRfqCommercialFields,
  isVendorOwnedByRfqBuyer,
  formatMaskedVendorLabel,
};
