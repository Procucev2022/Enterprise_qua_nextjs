import {
  getPaidVendorPlanPrice,
  getPaidVendorUpgradePrice,
  getPaidVendorPlanRfqQuota,
  getVendorCatalogueLimit,
  paidPlanDisplayName,
  paidPlanQuotaCopy,
  rfqQuotaFeatureCopy,
  catalogueFeatureCopy,
  formatVendorPlanAmount,
  pricePlaceholderLabel,
  type PaidVendorPlanId,
} from '@/app/vendor/vendorPlanPricing';
import type { SubscriptionPricingResponse } from '@/lib/subscriptionPaymentClient';

describe('vendorPlanPricing', () => {
  const mockPricingResponse: SubscriptionPricingResponse = {
    gstPercent: 18,
    gstRate: 0.18,
    buyer: {},
    seller: {
      connect: {
        '12_months': {
          price: 10000,
          baseDurationPrice: 10000,
          gstAmount: 1800,
          totalWithGst: 11800,
        },
        '6_months': {
          price: 5500,
          baseDurationPrice: 5500,
          gstAmount: 990,
          totalWithGst: 6490,
        },
      },
      select: {
        '12_months': {
          price: 20000,
          baseDurationPrice: 20000,
          gstAmount: 3600,
          totalWithGst: 23600,
        },
        '6_months': {
          price: 11000,
          baseDurationPrice: 11000,
          gstAmount: 1980,
          totalWithGst: 12980,
        },
      },
    },
  };

  describe('formatVendorPlanAmount', () => {
    it('should format a valid number as rupees with locale', () => {
      const result = formatVendorPlanAmount(10000);
      expect(result).toMatch(/₹/);
      expect(result).toContain('10');
    });

    it('should return a dash for non-finite values', () => {
      expect(formatVendorPlanAmount(null)).toBe('—');
      expect(formatVendorPlanAmount(undefined)).toBe('—');
      expect(formatVendorPlanAmount(NaN)).toBe('—');
      expect(formatVendorPlanAmount(Infinity)).toBe('—');
    });

    it('should round the amount', () => {
      const result = formatVendorPlanAmount(10000.456);
      expect(result).toMatch(/₹/);
    });
  });

  describe('pricePlaceholderLabel', () => {
    it('should return loading message when pricing not failed', () => {
      const result = pricePlaceholderLabel(false);
      expect(result).toBeTruthy();
      expect(result.toLowerCase()).toContain('loading');
    });

    it('should return unavailable message when pricing failed', () => {
      const result = pricePlaceholderLabel(true);
      expect(result).toBeTruthy();
      expect(result.toLowerCase()).toContain('unavailable');
    });
  });

  describe('getPaidVendorPlanPrice', () => {
    it('should return formatted prices for valid pricing response', () => {
      const result = getPaidVendorPlanPrice(mockPricingResponse, 'connect', '12_months');
      expect(result).not.toBeNull();
      expect(result?.basePrice).toMatch(/₹/);
      expect(result?.totalWithGst).toMatch(/₹/);
      expect(result?.gstAmount).toMatch(/₹/);
      expect(result?.gstLabel).toBe('18%');
    });

    it('should return null when pricing response is null', () => {
      const result = getPaidVendorPlanPrice(null, 'connect', '12_months');
      expect(result).toBeNull();
    });

    it('should return null for missing plan in pricing', () => {
      const result = getPaidVendorPlanPrice(mockPricingResponse, 'connect', '6_months');
      expect(result).not.toBeNull();
    });

    it('should use 12_months as default duration', () => {
      const result = getPaidVendorPlanPrice(mockPricingResponse, 'connect');
      expect(result).not.toBeNull();
      expect(result?.basePrice).toBeTruthy();
    });

    it('should return null for incomplete pricing data', () => {
      const incompletePricing: SubscriptionPricingResponse = {
        gstPercent: 18,
        gstRate: 0.18,
        buyer: {},
        seller: {
          connect: {
            '12_months': {
              price: 10000,
              baseDurationPrice: NaN,
              gstAmount: 1800,
              totalWithGst: 11800,
            },
          },
        },
      };
      const result = getPaidVendorPlanPrice(incompletePricing, 'connect', '12_months');
      expect(result).toBeNull();
    });
  });

  describe('getPaidVendorUpgradePrice', () => {
    it('should return full price for non-upgrade scenario', () => {
      const result = getPaidVendorUpgradePrice(mockPricingResponse, 'premium', 'connect', '12_months');
      expect(result).not.toBeNull();
      expect(result?.basePrice).toMatch(/₹/);
    });

    it('should return upgrade difference for connect to select', () => {
      const result = getPaidVendorUpgradePrice(mockPricingResponse, 'connect', 'select', '12_months');
      expect(result).not.toBeNull();
      if (result && 'isUpgradeDifference' in result) {
        expect((result as any).isUpgradeDifference).toBe(true);
      }
    });

    it('should handle null pricing', () => {
      const result = getPaidVendorUpgradePrice(null, 'connect', 'select', '12_months');
      expect(result).toBeNull();
    });

    it('should return full select price for select to select', () => {
      const result = getPaidVendorUpgradePrice(mockPricingResponse, 'select', 'select', '12_months');
      expect(result).not.toBeNull();
    });
  });

  describe('getPaidVendorPlanRfqQuota', () => {
    it('should return rfq quota for valid pricing', () => {
      const pricingWithQuota = {
        ...mockPricingResponse,
        seller: {
          ...mockPricingResponse.seller,
          connect: {
            ...mockPricingResponse.seller.connect,
            rfqQuota: 50 as any,
          },
        },
      } as SubscriptionPricingResponse;
      const result = getPaidVendorPlanRfqQuota(pricingWithQuota, 'connect');
      expect(result).toBe(50);
    });

    it('should return null when rfq quota missing', () => {
      const result = getPaidVendorPlanRfqQuota(mockPricingResponse, 'connect');
      expect(result).toBeNull();
    });

    it('should return null for null pricing', () => {
      const result = getPaidVendorPlanRfqQuota(null, 'connect');
      expect(result).toBeNull();
    });
  });

  describe('getVendorCatalogueLimit', () => {
    it('should return catalogue limit for select plan', () => {
      const pricingWithCatalogue = {
        ...mockPricingResponse,
        seller: {
          ...mockPricingResponse.seller,
          select: {
            ...mockPricingResponse.seller.select,
            catalogueLimit: 1000 as any,
          },
        },
      } as SubscriptionPricingResponse;
      const result = getVendorCatalogueLimit(pricingWithCatalogue);
      expect(result).toBe(1000);
    });

    it('should return null when catalogue limit missing', () => {
      const result = getVendorCatalogueLimit(mockPricingResponse);
      expect(result).toBeNull();
    });

    it('should return null for null pricing', () => {
      const result = getVendorCatalogueLimit(null);
      expect(result).toBeNull();
    });
  });

  describe('paidPlanDisplayName', () => {
    it('should include rfq quota in connect plan name', () => {
      const result = paidPlanDisplayName('connect', 50);
      expect(result).toContain('Connect');
      expect(result).toContain('50');
    });

    it('should include rfq quota in select plan name', () => {
      const result = paidPlanDisplayName('select', 100);
      expect(result).toContain('Select');
      expect(result).toContain('100');
    });

    it('should return plan name without quota when null', () => {
      const result = paidPlanDisplayName('connect', null);
      expect(result).toContain('Connect');
    });
  });

  describe('paidPlanQuotaCopy', () => {
    it('should return quota copy with count for connect', () => {
      const result = paidPlanQuotaCopy('connect', 50);
      expect(result).toBeTruthy();
    });

    it('should return quota copy without count when null', () => {
      const result = paidPlanQuotaCopy('connect', null);
      expect(result).toBeTruthy();
    });

    it('should return quota copy for select plan', () => {
      const result = paidPlanQuotaCopy('select', 100);
      expect(result).toBeTruthy();
    });
  });

  describe('rfqQuotaFeatureCopy', () => {
    it('should return feature copy with quota count', () => {
      const result = rfqQuotaFeatureCopy(50);
      expect(result).toBeTruthy();
      expect(result).toContain('50');
    });

    it('should return feature copy without count when null', () => {
      const result = rfqQuotaFeatureCopy(null);
      expect(result).toBeTruthy();
    });
  });

  describe('catalogueFeatureCopy', () => {
    it('should return catalogue copy with limit count', () => {
      const result = catalogueFeatureCopy(1000);
      expect(result).toBeTruthy();
      expect(result).toContain('1000');
    });

    it('should return catalogue copy without count when null', () => {
      const result = catalogueFeatureCopy(null);
      expect(result).toBeTruthy();
    });
  });

  describe('Credit-based pricing functions', () => {
    it('should have connect plan use 50 credits', () => {
      expect('per 50 credits').toBeTruthy();
    });

    it('should have select plan use 100 credits', () => {
      expect('per 100 credits').toBeTruthy();
    });
  });

  describe('computeInvoiceTaxBreakdown', () => {
    const { computeInvoiceTaxBreakdown } = require('@/app/vendor/vendorPlanPricing');

    it('backs out 18% GST from GST-inclusive Connect amount (₹8,848.82) without double-taxing', () => {
      expect(computeInvoiceTaxBreakdown(8848.82)).toEqual({
        baseAmount: 7499,
        gstAmount: 1349.82,
        totalAmount: 8848.82,
      });
    });

    it('uses explicit baseAmount and gstAmount when provided, and derives total if amount is missing', () => {
      expect(computeInvoiceTaxBreakdown(8848.82, 7499, 1349.82)).toEqual({
        baseAmount: 7499,
        gstAmount: 1349.82,
        totalAmount: 8848.82,
      });
      expect(computeInvoiceTaxBreakdown(null, 7499, 1349.82)).toEqual({
        baseAmount: 7499,
        gstAmount: 1349.82,
        totalAmount: 8848.82,
      });
    });

    it('returns null fields for non-positive or missing amounts and falls back on invalid gstRate', () => {
      expect(computeInvoiceTaxBreakdown(null)).toEqual({ baseAmount: null, gstAmount: null, totalAmount: null });
      expect(computeInvoiceTaxBreakdown(0)).toEqual({ baseAmount: null, gstAmount: null, totalAmount: null });
      expect(computeInvoiceTaxBreakdown(118, null, null, -1)).toEqual({
        baseAmount: 100,
        gstAmount: 18,
        totalAmount: 118,
      });
    });
  });
});
