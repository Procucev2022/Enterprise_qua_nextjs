import type { SubscriptionPricingResponse } from '@/lib/subscriptionPaymentClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { VENDOR_PLAN_PRICING_CONSTANTS } from '@/lib/constants';

/** The paid vendor tiers that are sold through a Zoho payment link. */
export type PaidVendorPlanId = 'connect' | 'select';

const NOT_AVAILABLE_LABEL = '—';

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Text shown in place of a plan price while the pricing API has not answered, or has failed. */
export function pricePlaceholderLabel(pricingFailed: boolean): string {
  return pricingFailed ? UI_STRINGS.vendorWorkspace.priceUnavailable : UI_STRINGS.vendorWorkspace.priceLoading;
}

/** Formats a rupee amount for display, or a dash when the amount was not returned. */
export function formatVendorPlanAmount(value: unknown): string {
  return isFiniteNumber(value) ? `₹${Math.round(value).toLocaleString('en-IN')}` : NOT_AVAILABLE_LABEL;
}

/**
 * The price of a paid vendor tier (defaults to 12 months, supports 6 months), read from the pricing API response.
 * Returns null when the response is missing or any of the three amounts is absent,
 * so callers show a dash or block payment instead of falling back to a fixed price.
 */
export function getPaidVendorPlanPrice(
  pricing: SubscriptionPricingResponse | null,
  plan: PaidVendorPlanId,
  duration: '6_months' | '12_months' = '12_months'
) {
  const row = pricing?.seller?.[plan]?.[duration];
  if (!row) return null;
  if (!isFiniteNumber(row.totalWithGst) || !isFiniteNumber(row.baseDurationPrice) || !isFiniteNumber(row.gstAmount)) {
    return null;
  }
  const gstPercent = pricing?.gstPercent;
  return {
    totalWithGst: formatVendorPlanAmount(row.totalWithGst),
    basePrice: formatVendorPlanAmount(row.baseDurationPrice),
    gstAmount: formatVendorPlanAmount(row.gstAmount),
    gstLabel: isFiniteNumber(gstPercent) ? `${gstPercent}%` : 'GST',
    gstPercent: isFiniteNumber(gstPercent) ? gstPercent : undefined,
    isUpgradeDifference: false as const,
  };
}

/**
 * Computes the incremental upgrade price difference when switching from `connect` to `select`.
 */
export function getPaidVendorUpgradePrice(
  pricing: SubscriptionPricingResponse | null,
  fromPlan: string | null | undefined,
  toPlan: PaidVendorPlanId,
  duration: '6_months' | '12_months' = '12_months'
) {
  if (fromPlan !== 'connect' || toPlan !== 'select') {
    return getPaidVendorPlanPrice(pricing, toPlan, duration);
  }
  const selectRow = pricing?.seller?.select?.[duration];
  const connectRow = pricing?.seller?.connect?.[duration];
  if (
    !selectRow ||
    !connectRow ||
    !isFiniteNumber(selectRow.totalWithGst) ||
    !isFiniteNumber(selectRow.baseDurationPrice) ||
    !isFiniteNumber(selectRow.gstAmount) ||
    !isFiniteNumber(connectRow.totalWithGst) ||
    !isFiniteNumber(connectRow.baseDurationPrice) ||
    !isFiniteNumber(connectRow.gstAmount) ||
    selectRow.totalWithGst <= connectRow.totalWithGst
  ) {
    return getPaidVendorPlanPrice(pricing, toPlan, duration);
  }
  const gstPercent = pricing?.gstPercent;
  return {
    totalWithGst: formatVendorPlanAmount(selectRow.totalWithGst - connectRow.totalWithGst),
    basePrice: formatVendorPlanAmount(selectRow.baseDurationPrice - connectRow.baseDurationPrice),
    gstAmount: formatVendorPlanAmount(selectRow.gstAmount - connectRow.gstAmount),
    gstLabel: isFiniteNumber(gstPercent) ? `${gstPercent}%` : 'GST',
    gstPercent: isFiniteNumber(gstPercent) ? gstPercent : undefined,
    isUpgradeDifference: true as const,
    originalBasePrice: formatVendorPlanAmount(selectRow.baseDurationPrice),
    originalGstAmount: formatVendorPlanAmount(selectRow.gstAmount),
    originalTotalWithGst: formatVendorPlanAmount(selectRow.totalWithGst),
    discountBaseAmount: formatVendorPlanAmount(connectRow.baseDurationPrice),
    discountGstAmount: formatVendorPlanAmount(connectRow.gstAmount),
    discountTotalAmount: formatVendorPlanAmount(connectRow.totalWithGst),
    discountLabel: 'Connect Plan Upgrade Credit',
  };
}

/**
 * Reads a plan limit that the pricing API returns on a seller plan entry. The API may omit
 * it, so a missing or non-positive value is null, and the copy built from it names no number.
 */
function readSellerPlanLimit(
  pricing: SubscriptionPricingResponse | null,
  plan: PaidVendorPlanId,
  field: 'rfqQuota' | 'catalogueLimit'
): number | null {
  const entry: unknown = pricing?.seller?.[plan];
  if (typeof entry !== 'object' || entry === null) return null;
  const value: unknown = (entry as Record<string, unknown>)[field];
  return isFiniteNumber(value) && value > 0 ? Math.floor(value) : null;
}

/** RFQ downloads a paid tier includes per 3-month period, or null when the pricing API does not return it. */
export function getPaidVendorPlanRfqQuota(pricing: SubscriptionPricingResponse | null, plan: PaidVendorPlanId): number | null {
  return readSellerPlanLimit(pricing, plan, 'rfqQuota');
}

/** Product limit of the Select tier's item catalogue, or null when the pricing API does not return it. */
export function getVendorCatalogueLimit(pricing: SubscriptionPricingResponse | null): number | null {
  return readSellerPlanLimit(pricing, 'select', 'catalogueLimit');
}

/** Name of a paid tier as shown in the payment dialog. */
export function paidPlanDisplayName(plan: PaidVendorPlanId, rfqQuota: number | null): string {
  const copy = UI_STRINGS.vendorWorkspace;
  if (plan === 'connect') {
    return rfqQuota !== null ? formatString(copy.connectPlanNameWithCount, { count: rfqQuota }) : copy.connectPlanName;
  }
  return rfqQuota !== null ? formatString(copy.selectPlanNameWithCount, { count: rfqQuota }) : copy.selectPlanName;
}

/** One-line description of a paid tier's RFQ download quota. */
export function paidPlanQuotaCopy(plan: PaidVendorPlanId, rfqQuota: number | null): string {
  const copy = UI_STRINGS.vendorWorkspace;
  if (plan === 'connect') {
    return rfqQuota !== null ? formatString(copy.connectQuotaWithCount, { count: rfqQuota }) : copy.connectQuotaWithoutCount;
  }
  return rfqQuota !== null ? formatString(copy.selectQuotaWithCount, { count: rfqQuota }) : copy.selectQuotaWithoutCount;
}

/** Feature line for the RFQ download quota on a plan card. */
export function rfqQuotaFeatureCopy(rfqQuota: number | null): string {
  const copy = UI_STRINGS.vendorWorkspace;
  return rfqQuota !== null ? formatString(copy.rfqQuotaFeatureWithCount, { count: rfqQuota }) : copy.rfqQuotaFeatureWithoutCount;
}

/** Feature line for the catalogue product limit on the Select card. */
export function catalogueFeatureCopy(catalogueLimit: number | null): string {
  const copy = UI_STRINGS.vendorWorkspace;
  return catalogueLimit !== null
    ? formatString(copy.catalogueFeatureWithCount, { count: catalogueLimit })
    : copy.catalogueFeatureWithoutCount;
}

function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Computes pre-tax subtotal, 18% GST, and grand total from a stored payment-link record.
 * Stored `amount` values are GST-inclusive (`7499 * 1.18 = 8848.82`), so GST is backed out
 * when explicit `baseAmount`/`gstAmount` fields are not already present.
 */
export function computeInvoiceTaxBreakdown(
  amount: number | null | undefined,
  explicitBaseAmount?: number | null,
  explicitGstAmount?: number | null,
  gstRate = 0.18
): { baseAmount: number | null; gstAmount: number | null; totalAmount: number | null } {
  const hasBase = isFiniteNumber(explicitBaseAmount) && explicitBaseAmount >= 0;
  const hasGst = isFiniteNumber(explicitGstAmount) && explicitGstAmount >= 0;
  if (hasBase && hasGst) {
    const baseAmount = roundCurrency(explicitBaseAmount);
    const gstAmount = roundCurrency(explicitGstAmount);
    const totalAmount = isFiniteNumber(amount) && amount > 0 ? roundCurrency(amount) : roundCurrency(baseAmount + gstAmount);
    return { baseAmount, gstAmount, totalAmount };
  }
  if (!isFiniteNumber(amount) || amount <= 0) {
    return { baseAmount: null, gstAmount: null, totalAmount: null };
  }
  const totalAmount = roundCurrency(amount);
  const divisor = 1 + (isFiniteNumber(gstRate) && gstRate >= 0 ? gstRate : 0.18);
  const baseAmount = roundCurrency(totalAmount / divisor);
  const gstAmount = roundCurrency(totalAmount - baseAmount);
  return { baseAmount, gstAmount, totalAmount };
}
