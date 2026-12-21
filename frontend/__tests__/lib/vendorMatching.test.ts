import {
  normalizeCategory,
  extractRfqCategorySignals,
  extractRfqCategoryFilters,
  hasExplicitAllCategoriesChoice,
  checkVendorRfqCategoryMatch,
  matchVendorAgainstSignals,
  getCategoryMatchedProcucevVendors,
  selectVendorsForCategories,
  scoreVendorLocation,
  rankProcucevVendorsForV3,
  selectTopProcucevVendorsForMode3,
  isVendorSubscribedForMode3,
  normalizeMode3EvaluationScore,
  computeMode3LocationTier,
  compareMode3TierItems,
  compareVendorPincodeProximity,
  minorNamesMatch,
} from '@/lib/vendorMatching';
import type { VendorEntry } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';

describe('vendorMatching module', () => {
  describe('normalizeCategory', () => {
    it('normalizes casing, ampersands, whitespace and punctuation', () => {
      expect(normalizeCategory('Hoses, Valves & Fittings')).toBe('hoses valves and fittings');
      expect(normalizeCategory('  MECHANICAL / ELECTRICAL  ')).toBe('mechanical electrical');
      expect(normalizeCategory('')).toBe('');
      expect(normalizeCategory(null)).toBe('');
    });
  });

  describe('extractRfqCategorySignals', () => {
    it('extracts unique category signals from header and line items', () => {
      const form = {
        majorCategory: 'Mechanical',
        minorCategory: 'Centrifugal Pumps',
        category: 'Pumps',
        lineItems: [
          { majorCategory: 'Mechanical', minorCategory: 'Centrifugal Pumps' },
          { majorCategory: 'Electrical', minorCategory: 'Motors & Drives' },
        ],
      };

      const { signals, rawSignals, minorOnly } = extractRfqCategorySignals(form);
      expect(rawSignals).toContain('Mechanical');
      expect(rawSignals).toContain('Centrifugal Pumps');
      expect(rawSignals).toContain('Motors & Drives');
      // An RFQ that names minor categories is matched by those minors only.
      expect(minorOnly).toBe(true);
      expect(signals).toEqual(['centrifugal pumps', 'motors and drives']);
    });

    it('matches on the major and category labels when the RFQ names no minor category', () => {
      const { signals, minorOnly } = extractRfqCategorySignals({ majorCategory: 'Mechanical', category: 'Pumps' });
      expect(minorOnly).toBe(false);
      expect(signals).toEqual(['mechanical', 'pumps']);
    });

    it('handles empty forms safely', () => {
      const { signals, rawSignals } = extractRfqCategorySignals({});
      expect(signals).toEqual([]);
      expect(rawSignals).toEqual([]);
    });
  });

  describe('matchVendorAgainstSignals', () => {
    const mockVendor = {
      id: 'proc-1',
      name: 'Apex Pumps & Valves Ltd',
      majorCategory: 'Engineering Spares - Mechanical',
      minorCategories: ['Centrifugal Pumps', 'Gate Valves'],
      vendorSelectedCategories: ['Industrial Fluid Handling'],
      clientMappedCategories: [],
      rating: 4.8,
      source: 'procucev_network',
      status: 'PREFERRED ENTERPRISE SUPPLIER',
      contactPerson: 'Apex Contact',
      phone: '+91 9876543210',
      email: 'sales@apexpumps.com',
      location: 'Mumbai',
    } as unknown as VendorEntry;

    it('matches when vendor minor category matches signal with high score', () => {
      const result = matchVendorAgainstSignals(mockVendor, ['centrifugal pumps']);
      expect(result.isMatch).toBe(true);
      expect(result.matchScore).toBe(98);
      expect(result.matchedCategories).toContain('Centrifugal Pumps');
    });

    it('matches when vendor major category matches signal', () => {
      const result = matchVendorAgainstSignals(mockVendor, ['engineering spares mechanical']);
      expect(result.isMatch).toBe(true);
      expect(result.matchScore).toBe(95);
    });

    it('matches client mapped categories and vendor selected categories with exact and partial matches', () => {
      const vendorWithAllCategories: VendorEntry = {
        id: 'proc-all',
        name: 'Omni Supplier',
        majorCategory: 'Mechanical Engineering',
        minorCategories: ['Centrifugal Pumps'],
        clientMappedCategories: ['Industrial Turbines'],
        vendorSelectedCategories: ['Safety Valves'],
        rating: 4.9,
      } as unknown as VendorEntry;

      // Partial minor match
      const minorPartial = matchVendorAgainstSignals(vendorWithAllCategories, ['centrifugal']);
      expect(minorPartial.isMatch).toBe(true);
      expect(minorPartial.matchScore).toBe(92);

      // Exact mapped match
      const mappedExact = matchVendorAgainstSignals(vendorWithAllCategories, ['industrial turbines']);
      expect(mappedExact.isMatch).toBe(true);
      expect(mappedExact.matchScore).toBe(96);

      // Partial mapped match
      const mappedPartial = matchVendorAgainstSignals(vendorWithAllCategories, ['turbines']);
      expect(mappedPartial.isMatch).toBe(true);
      expect(mappedPartial.matchScore).toBe(90);

      // Partial major match
      const majorPartial = matchVendorAgainstSignals(vendorWithAllCategories, ['mechanical']);
      expect(majorPartial.isMatch).toBe(true);
      expect(majorPartial.matchScore).toBe(88);

      // Exact selected match
      const selExact = matchVendorAgainstSignals(vendorWithAllCategories, ['safety valves']);
      expect(selExact.isMatch).toBe(true);
      expect(selExact.matchScore).toBe(94);

      // Partial selected match
      const selPartial = matchVendorAgainstSignals(vendorWithAllCategories, ['valves']);
      expect(selPartial.isMatch).toBe(true);
      expect(selPartial.matchScore).toBe(86);
    });

    it('returns isMatch false when no category signals overlap or inputs are invalid', () => {
      const result = matchVendorAgainstSignals(mockVendor, ['civil and structural steel', 'cement']);
      expect(result.isMatch).toBe(false);
      expect(result.matchScore).toBe(0);
      expect(result.matchedCategories).toEqual([]);

      expect(matchVendorAgainstSignals(null as any, ['cat']).isMatch).toBe(false);
      expect(matchVendorAgainstSignals(mockVendor, []).isMatch).toBe(false);
      expect(matchVendorAgainstSignals(mockVendor, ['']).isMatch).toBe(false);
    });

    it('handles vendor with no category information gracefully', () => {
      const emptyVendor = { id: 'v-empty', name: 'No Cat Vendor' } as unknown as VendorEntry;
      const res = matchVendorAgainstSignals(emptyVendor, ['Civil Works']);
      expect(res.isMatch).toBe(false);
      expect(res.matchScore).toBe(0);
    });

    it('matches through taxonomy hierarchy bidirectionally', () => {
      // Vendor has major 'Civil Works', signal is minor 'Bricks'
      const majorVendor = {
        id: 'v-major',
        name: 'Civil Co',
        majorCategory: 'Civil Works',
      } as unknown as VendorEntry;
      const res1 = matchVendorAgainstSignals(majorVendor, ['Bricks']);
      expect(res1.isMatch).toBe(true);
      expect(res1.matchScore).toBe(93);

      // Vendor has minor 'Bricks', signal is major 'Civil Works'
      const minorVendor = {
        id: 'v-minor',
        name: 'Brick Maker',
        minorCategories: ['Bricks'],
      } as unknown as VendorEntry;
      const res2 = matchVendorAgainstSignals(minorVendor, ['Civil Works']);
      expect(res2.isMatch).toBe(true);
      expect(res2.matchScore).toBe(93);
    });
  });

  describe('getCategoryMatchedProcucevVendors', () => {
    const vendors: VendorEntry[] = [
      {
        id: 'proc-1',
        name: 'Apex Pumps',
        majorCategory: 'Mechanical',
        minorCategories: ['Centrifugal Pumps'],
        rating: 4.8,
        source: 'procucev_network',
      } as unknown as VendorEntry,
      {
        id: 'proc-2',
        name: 'BuildCon Cement',
        majorCategory: 'Civil Works',
        minorCategories: ['Ready Mix Concrete'],
        rating: 4.5,
        source: 'procucev_network',
      } as unknown as VendorEntry,
      {
        id: 'proc-3',
        name: 'Beta Pumps',
        majorCategory: 'Mechanical',
        minorCategories: ['Centrifugal Pumps'],
        rating: 4.2,
        source: 'procucev_network',
      } as unknown as VendorEntry,
      {
        id: 'buyer-v-1',
        name: 'Private Roster Vendor',
        majorCategory: 'Mechanical',
        source: 'buyer_uploaded',
      } as unknown as VendorEntry,
    ];

    it('filters strictly to category-matched Procucev vendors and sorts by score and rating', () => {
      const matched = getCategoryMatchedProcucevVendors(vendors, ['mechanical', 'centrifugal pumps'], 80);
      expect(matched.length).toBeGreaterThanOrEqual(2);
      expect(matched[0].vendor.id).toBe('proc-1');
      expect(matched[1].vendor.id).toBe('proc-3');
    });

    it('returns empty array if no Procucev vendors cover the category or array is empty', () => {
      const matched = getCategoryMatchedProcucevVendors(vendors, ['aerospace composites'], 80);
      expect(matched).toHaveLength(0);
      expect(getCategoryMatchedProcucevVendors(null as any, ['cat'])).toHaveLength(0);
    });
  });

  describe('selectVendorsForCategories', () => {
    const pool: VendorEntry[] = [
      { id: 'v1', name: 'Cat 1 Vendor A', majorCategory: 'Cat1', rating: 4.9 } as unknown as VendorEntry,
      { id: 'v2', name: 'Cat 1 Vendor B', majorCategory: 'Cat1', rating: 4.5 } as unknown as VendorEntry,
      { id: 'v3', name: 'Cat 2 Vendor A', majorCategory: 'Cat2', rating: 4.8 } as unknown as VendorEntry,
      { id: 'v4', name: 'Cat 3 Vendor A', majorCategory: 'Cat3', rating: 4.7 } as unknown as VendorEntry,
      { id: 'v5', name: 'Cat 4 Vendor A', majorCategory: 'Cat4', rating: 4.6 } as unknown as VendorEntry,
      { id: 'v6', name: 'Cat 5 Vendor A', majorCategory: 'Cat5', rating: 4.5 } as unknown as VendorEntry,
    ];

    it('selects up to maxPerCategory per category when distinct categories > 3', () => {
      const result = selectVendorsForCategories(pool, ['Cat1', 'Cat2', 'Cat3', 'Cat4', 'Cat5'], 5);
      expect(result.length).toBe(6);
      const ids = result.map((r) => r.vendor.id);
      expect(ids).toContain('v1');
      expect(ids).toContain('v2');
      expect(ids).toContain('v3');
      expect(ids).toContain('v4');
      expect(ids).toContain('v5');
      expect(ids).toContain('v6');
    });

    it('selects and ranks all matched vendors when categories <= 3', () => {
      const result = selectVendorsForCategories(pool, ['Cat1', 'Cat2']);
      expect(result.length).toBe(3);
      expect(result[0].vendor.id).toBe('v1');
      expect(result[1].vendor.id).toBe('v3');
      expect(result[2].vendor.id).toBe('v2');
    });

    it('sorts matching vendors with equal scores by rating and falls back to vendor email', () => {
      const tiePool: VendorEntry[] = [
        { email: 'low@rating.com', name: 'Low Rated', majorCategory: 'Cat1', rating: 3.5 } as unknown as VendorEntry,
        { email: 'high@rating.com', name: 'High Rated', majorCategory: 'Cat1', rating: 4.8 } as unknown as VendorEntry,
        { email: 'norating@test.com', name: 'No Rating', majorCategory: 'Cat1' } as unknown as VendorEntry,
      ];
      const result = selectVendorsForCategories(tiePool, ['Cat1', 'Cat2', 'Cat3', 'Cat4', 'Cat5'], 2);
      expect(result.length).toBe(2);
      expect(result[0].vendor.email).toBe('high@rating.com');
      expect(result[1].vendor.email).toBe('low@rating.com');

      const directMatches = selectVendorsForCategories(tiePool, ['Cat1']);
      expect(directMatches[0].vendor.email).toBe('high@rating.com');
      expect(directMatches[1].vendor.email).toBe('low@rating.com');
      expect(directMatches[2].vendor.email).toBe('norating@test.com');
    });

    it('prioritizes vendors closer to delivery destination when destination is provided', () => {
      const locPool: VendorEntry[] = [
        { id: 'v-delhi', name: 'Delhi Vendor', majorCategory: 'Cat1', city: 'Delhi', pincode: '110001', rating: 4.9 } as unknown as VendorEntry,
        { id: 'v-mumbai', name: 'Mumbai Vendor', majorCategory: 'Cat1', city: 'Mumbai', pincode: '400001', rating: 4.2 } as unknown as VendorEntry,
      ];
      const result = selectVendorsForCategories(locPool, ['Cat1'], 5, { location: 'Mumbai Plant', pincode: '400001' });
      expect(result.length).toBe(2);
      expect(result[0].vendor.id).toBe('v-mumbai');
      expect(result[1].vendor.id).toBe('v-delhi');
    });

    it('handles location tie-breaks, single dimension location filters, and equal score fallbacks', () => {
      const vendorA = { id: 'v-a', email: 'a@test.com', majorCategory: 'Cat1', city: 'Mumbai', pincode: '400001', rating: 4.5 } as unknown as VendorEntry;
      const vendorB = { id: 'v-b', email: 'b@test.com', majorCategory: 'Cat1', city: 'Mumbai', pincode: '400001', rating: 4.0 } as unknown as VendorEntry;

      // Equal location scores with destination, ranks by rating
      const equalLoc = selectVendorsForCategories([vendorB, vendorA], ['Cat1'], 5, { location: 'Mumbai' });
      expect(equalLoc[0].vendor.id).toBe('v-a');

      // Only pincode in destination
      const pinOnly = selectVendorsForCategories([vendorB, vendorA], ['Cat1'], 5, { pincode: '400001' });
      expect(pinOnly[0].vendor.id).toBe('v-a');

      // Non-matching PIN digits
      const distantVendor = { id: 'v-c', email: 'c@test.com', majorCategory: 'Cat1', pincode: '600001', rating: 4.0 } as unknown as VendorEntry;
      const resDiffPin = selectVendorsForCategories([distantVendor, vendorA], ['Cat1'], 5, { pincode: '400001' });
      expect(resDiffPin[0].vendor.id).toBe('v-a');
    });

    it('handles empty inputs safely', () => {
      expect(selectVendorsForCategories([], ['Cat1'])).toEqual([]);
      expect(selectVendorsForCategories(null as any, ['Cat1'])).toEqual([]);
      expect(selectVendorsForCategories(pool, [])).toEqual([]);
    });
  });

  describe('scoreVendorLocation (V3 360° delivery-location component)', () => {
    const vendorAt = (overrides: Partial<VendorEntry>): VendorEntry =>
      ({ id: 'v', name: 'V', location: '', pincode: '', city: '', state: '', ...overrides } as unknown as VendorEntry);

    it('scores a same-district PIN prefix highest', () => {
      const r = scoreVendorLocation(vendorAt({ pincode: '560001' }), { pincode: '560099' });
      expect(r.score).toBe(100);
      expect(r.reason).toMatch(/district/i);
    });

    it('scores a same postal region (first PIN digit) in the middle', () => {
      const r = scoreVendorLocation(vendorAt({ pincode: '560001' }), { pincode: '590001' });
      expect(r.score).toBe(70);
    });

    it('matches on city name in the destination text', () => {
      const r = scoreVendorLocation(vendorAt({ city: 'Pune' }), { location: 'Pune Plant, Maharashtra' });
      expect(r.score).toBe(85);
      expect(r.reason).toMatch(/Pune/);
    });

    it('matches on state name when city does not match', () => {
      const r = scoreVendorLocation(vendorAt({ state: 'Gujarat' }), { location: 'Hazira, Gujarat' });
      expect(r.score).toBe(60);
    });

    it('matches when the vendor location text mentions a destination token', () => {
      // No city/state fields set, but the free-text location overlaps the destination.
      const r = scoreVendorLocation(vendorAt({ location: 'Coimbatore Industrial Estate' }), { location: 'Coimbatore' });
      expect(r.score).toBe(60);
      expect(r.reason).toMatch(/Regional/i);
    });

    it('returns a neutral score when nothing matches', () => {
      const r = scoreVendorLocation(vendorAt({ location: 'Delhi' }), { location: 'Chennai', pincode: '600001' });
      expect(r.score).toBe(40);
      expect(r.reason).toBe(UI_STRINGS.vendorRanking.locationNotConfirmed);
    });
  });

  describe('rankProcucevVendorsForV3 (top-10 by category + location)', () => {
    const vendor = (overrides: Partial<VendorEntry>): VendorEntry =>
      ({
        id: `v-${Math.random().toString(36).slice(2)}`,
        name: 'Vendor',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['Pumps & Accessories'],
        rating: 4,
        source: 'procucev_network',
        contactPerson: 'C',
        phone: '1',
        email: 'e@x.com',
        location: '',
        pincode: '',
        ...overrides,
      } as unknown as VendorEntry);

    const signals = ['engineering spares - mechanical', 'pumps and accessories'];

    it('excludes buyer-uploaded vendors and keeps only the Procucev network', () => {
      const pool = [
        vendor({ id: 'proc-1', name: 'Net Co' }),
        vendor({ id: 'v-buyer-1', name: 'Private Co', source: 'buyer_uploaded' }),
      ];
      const ranked = rankProcucevVendorsForV3(pool, signals, {}, 10);
      expect(ranked.map((r) => r.vendor.id)).toEqual(['proc-1']);
    });

    it('ranks a geographically closer vendor above an equally-capable distant one', () => {
      const near = vendor({ id: 'near', name: 'Near Co', pincode: '560001' });
      const far = vendor({ id: 'far', name: 'Far Co', pincode: '110001' });
      const ranked = rankProcucevVendorsForV3([far, near], signals, { pincode: '560045' }, 10);
      expect(ranked[0].vendor.id).toBe('near');
      expect(ranked[0].overallScore).toBeGreaterThanOrEqual(ranked[1].overallScore);
    });

    it('caps the result at the requested limit', () => {
      const pool = Array.from({ length: 25 }, (_, i) => vendor({ id: `proc-${i}`, name: `Co ${i}` }));
      expect(rankProcucevVendorsForV3(pool, signals, {}, 10)).toHaveLength(10);
    });

    it('ranks no vendor when there are no category signals, instead of inventing a baseline score', () => {
      const pool = [vendor({ id: 'proc-x', name: 'Baseline Co' })];
      expect(rankProcucevVendorsForV3(pool, [], {}, 10)).toEqual([]);
    });

    it('handles V3 tie-breaks and excludes non-matching vendors', () => {
      const vNoMatch = vendor({ id: 'no-match', majorCategory: 'Aerospace', minorCategories: ['Satellites'] });
      const vSameOverallHighCat = vendor({ id: 'v-high-cat', majorCategory: 'Mechanical', rating: 4.0 });
      const vSameOverallLowCat = vendor({ id: 'v-low-cat', majorCategory: 'Mechanical', rating: 4.8 });
      const pool = [vNoMatch, vSameOverallLowCat, vSameOverallHighCat];
      const res = rankProcucevVendorsForV3(pool, ['mechanical'], {});
      expect(res.some((r) => r.vendor.id === 'no-match')).toBe(false);
      expect(res.length).toBe(2);
    });

    it('returns an empty list for a non-array input', () => {
      expect(rankProcucevVendorsForV3(null as any, signals, {}, 10)).toEqual([]);
    });
  });

  describe('additional branch coverage for category signals and match fallbacks', () => {
    it('extracts signals from extractedEntities with fallback category fields', () => {
      const form = {
        extractedEntities: [
          { category: 'Pumps & Spares', majorCategory: 'Mechanical', minorCategory: 'Centrifugal Pumps' },
        ],
      };
      const { rawSignals } = extractRfqCategorySignals(form);
      expect(rawSignals).toContain('Pumps & Spares');
      expect(rawSignals).toContain('Mechanical');
      expect(rawSignals).toContain('Centrifugal Pumps');
    });

    it('handles whitespace-only and punctuation signals in matchVendorAgainstSignals', () => {
      const v = {
        id: 'v-minor-only',
        name: 'Minor Only Vendor',
        minorCategories: ['Centrifugal Pumps'],
      } as unknown as VendorEntry;
      const res = matchVendorAgainstSignals(v, ['  ---  ', 'centrifugal pumps']);
      expect(res.isMatch).toBe(true);
      expect(res.matchedMajor).toBe('Centrifugal Pumps');
    });

    it('ranks preferredMinors first in rankProcucevVendorsForV3', () => {
      const v1 = {
        id: 'v1',
        name: 'Vendor General',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['General Parts'],
        source: 'procucev_network',
        rating: 4.5,
      };

      const v2 = {
        id: 'v2',
        name: 'Vendor Specific Minor',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['Centrifugal Pumps'],
        source: 'procucev_network',
        rating: 4.0,
      };

      const ranked = rankProcucevVendorsForV3(
        [v1 as any, v2 as any],
        ['Engineering Spares - Mechanical'],
        { location: 'Mumbai' },
        10,
        ['Centrifugal Pumps']
      );

      expect(ranked[0].vendor.id).toBe('v2');
      expect(ranked[0].hasMinorMatch).toBe(true);
      expect(ranked[0].matchedMinorCategory).toBe('Centrifugal Pumps');
      expect(ranked[1].hasMinorMatch).toBe(false);
    });
  });
});

describe('vendorMatching edge branches', () => {
  const procucevVendor = (overrides: Partial<VendorEntry>): VendorEntry =>
    ({
      id: 'p-default',
      name: 'Procucev Partner',
      source: 'procucev_network',
      contactPerson: 'Contact',
      phone: '9999999999',
      email: 'partner@procucev.com',
      ...overrides,
    }) as VendorEntry;

  test('extractRfqCategorySignals reads only the category fields that are present', () => {
    const { rawSignals, signals } = extractRfqCategorySignals({
      category: 'Valves',
      lineItems: [{ majorCategory: undefined, minorCategory: '   ', category: 'Gate Valves' }],
    });
    expect(rawSignals).toEqual(['Valves', 'Gate Valves']);
    expect(signals).toHaveLength(2);
  });

  test('matchVendorAgainstSignals leaves matchedMajor empty when the vendor has no major category and nothing matches', () => {
    const result = matchVendorAgainstSignals(
      procucevVendor({ majorCategory: undefined, minorCategories: ['Valves'] }),
      ['Pumps']
    );
    expect(result.isMatch).toBe(false);
    expect(result.matchedMajor).toBe('');
  });

  test('matchVendorAgainstSignals matches a shorter vendor category inside a longer buyer category', () => {
    const result = matchVendorAgainstSignals(
      procucevVendor({ majorCategory: undefined, minorCategories: ['Pumps'] }),
      ['Centrifugal Pumps']
    );
    expect(result.isMatch).toBe(true);
    expect(result.matchScore).toBe(92);
    expect(result.matchedCategories).toEqual(['Pumps']);
  });

  test('rankProcucevVendorsForV3 puts preferred-minor matches first, then by rating, and tolerates missing minor lists', () => {
    const vendors = [
      procucevVendor({ id: 'a', majorCategory: 'Mechanical', minorCategories: ['Pumps'] }),
      procucevVendor({ id: 'b', majorCategory: 'Mechanical', minorCategories: ['Valves'] }),
      procucevVendor({ id: 'c', majorCategory: 'Mechanical', minorCategories: undefined }),
      procucevVendor({ id: 'd', majorCategory: 'Mechanical', minorCategories: ['Pumps', 'Valves'], rating: 4 }),
      procucevVendor({ id: 'e', majorCategory: 'Mechanical' }),
    ];
    const ranked = rankProcucevVendorsForV3(vendors, ['Mechanical'], {}, 10, ['Pumps']);

    expect(ranked.map((r) => r.vendor.id)).toEqual(['d', 'a', 'b', 'c', 'e']);
    expect(ranked[0].hasMinorMatch).toBe(true);
    expect(ranked.find((r) => r.vendor.id === 'b')?.matchedMinorCategory).toBe('Valves');
    expect(ranked.find((r) => r.vendor.id === 'c')?.matchedMinorCategory).toBeNull();
  });

  test('getCategoryMatchedProcucevVendors orders by match score, then rating, and keeps unrated vendors after rated ones', () => {
    const vendors = [
      procucevVendor({ id: 'x', minorCategories: ['Pumps'] }),
      procucevVendor({ id: 'y', majorCategory: 'Pumps', minorCategories: [] }),
      procucevVendor({ id: 'z', minorCategories: ['Pumps'] }),
      procucevVendor({ id: 'w', minorCategories: ['Pumps'], rating: 3 }),
    ];
    const results = getCategoryMatchedProcucevVendors(vendors, ['Pumps']);
    expect(results.map((r) => r.vendor.id)).toEqual(['w', 'x', 'z', 'y']);
  });

  test('selectVendorsForCategories returns nothing when every signal normalises to empty', () => {
    expect(selectVendorsForCategories([procucevVendor({ id: 'q', minorCategories: ['Pumps'] })], ['  ', ''])).toEqual([]);
  });

  test('selectVendorsForCategories skips keyless vendors and does not pick one vendor twice', () => {
    const vendors = [
      procucevVendor({ id: 'm1', minorCategories: ['Pumps'], rating: 5 }),
      procucevVendor({ id: 'm2', majorCategory: 'Pumps', minorCategories: [] }),
      procucevVendor({ id: 'm3', minorCategories: ['Pumps'] }),
      procucevVendor({ id: 'm4', minorCategories: ['Pumps', 'Valves'], rating: 1 }),
      procucevVendor({ id: 'v1', minorCategories: ['Valves'], rating: 2 }),
      procucevVendor({ id: '', email: '', minorCategories: ['Valves'] }),
    ];
    const selected = selectVendorsForCategories(vendors, ['Pumps', 'Valves'], 10);
    expect(selected.map((s) => s.vendor.id)).toEqual(['m1', 'v1', 'm4', 'm3', 'm2']);
  });
});

describe('vendorMatching minor-only matching', () => {
  const vendorWithMinor = {
    id: 'v-min',
    name: 'Minor Vendor',
    majorCategory: 'Mechanical',
    minorCategories: ['Bearings & Accessories'],
    rating: 4,
    source: 'procucev_network',
  } as unknown as VendorEntry;
  const vendorMajorOnly = {
    id: 'v-maj',
    name: 'Major Vendor',
    majorCategory: 'Engineering Spares - Mechanical',
    minorCategories: [],
    rating: 5,
    source: 'procucev_network',
  } as unknown as VendorEntry;
  const vendorSibling = {
    id: 'v-sib',
    name: 'Accessory Vendor',
    majorCategory: 'Engineering Spares - Mechanical',
    minorCategories: ['Accessories'],
    rating: 4,
    source: 'procucev_network',
  } as unknown as VendorEntry;

  it('minorNamesMatch accepts the same name or its plural, and rejects a name that only contains the other', () => {
    expect(minorNamesMatch('bearings and accessories', 'bearings and accessories')).toBe(true);
    expect(minorNamesMatch('box', 'boxes')).toBe(true);
    expect(minorNamesMatch('boxes', 'box')).toBe(true);
    expect(minorNamesMatch('steel', 'steels')).toBe(true);
    expect(minorNamesMatch('steels', 'steel')).toBe(true);
    expect(minorNamesMatch('accessories', 'bearings and accessories')).toBe(false);
    expect(minorNamesMatch('', 'steel')).toBe(false);
  });

  it('matches only a minor-level label, never the major or a sibling minor', () => {
    const signals = ['bearings and accessories'];
    const minorMatch = matchVendorAgainstSignals(vendorWithMinor, signals, true);
    expect(minorMatch.isMatch).toBe(true);
    expect(minorMatch.matchScore).toBe(98);
    expect(matchVendorAgainstSignals(vendorMajorOnly, signals, true).isMatch).toBe(false);
    expect(matchVendorAgainstSignals(vendorSibling, signals, true).isMatch).toBe(false);
  });

  it('accepts the plural of a minor, and a major that is itself named like the minor', () => {
    const plural = { ...vendorWithMinor, minorCategories: ['Steel'] } as unknown as VendorEntry;
    expect(matchVendorAgainstSignals(plural, ['steels'], true).isMatch).toBe(true);
    const majorNamed = { id: 'v-mn', name: 'Named', majorCategory: 'Steels', minorCategories: [] } as unknown as VendorEntry;
    expect(matchVendorAgainstSignals(majorNamed, ['steels'], true).matchScore).toBe(95);
  });

  it('scores selected and client-mapped labels exactly in minor-only mode, never by token', () => {
    const selected = {
      id: 'v-sel',
      name: 'Selected',
      majorCategory: 'Mechanical',
      vendorSelectedCategories: ['Safety Valves'],
      minorCategories: [],
    } as unknown as VendorEntry;
    expect(matchVendorAgainstSignals(selected, ['safety valves'], true).matchScore).toBe(94);
    expect(matchVendorAgainstSignals(selected, ['valves'], true).isMatch).toBe(false);

    const mapped = {
      id: 'v-map',
      name: 'Mapped',
      majorCategory: 'Mechanical',
      clientMappedCategories: ['Industrial Turbines'],
      minorCategories: [],
    } as unknown as VendorEntry;
    expect(matchVendorAgainstSignals(mapped, ['industrial turbines'], true).matchScore).toBe(96);
    expect(matchVendorAgainstSignals(mapped, ['turbines'], true).isMatch).toBe(false);
  });

  it('does not reach a vendor through the taxonomy parent of a minor-only signal', () => {
    const parentMajor = {
      id: 'v-parent',
      name: 'Parent',
      majorCategory: 'Engineering Spares - Mechanical',
      minorCategories: ['Pumps & Accessories'],
    } as unknown as VendorEntry;
    expect(matchVendorAgainstSignals(parentMajor, ['bearings and accessories'], true).isMatch).toBe(false);
  });

  it('selects, matches and ranks only the vendors carrying the minor', () => {
    const pool = [vendorWithMinor, vendorMajorOnly, vendorSibling];
    const signals = ['bearings and accessories'];
    expect(selectVendorsForCategories(pool, signals, 5, undefined, true).map((r) => r.vendor.id)).toEqual(['v-min']);
    expect(getCategoryMatchedProcucevVendors(pool, signals, 80, true).map((r) => r.vendor.id)).toEqual(['v-min']);

    const ranked = rankProcucevVendorsForV3(
      pool,
      signals,
      { location: null, pincode: null },
      10,
      ['Bearings & Accessories'],
      true
    );
    expect(ranked.map((r) => r.vendor.id)).toEqual(['v-min']);
    expect(ranked[0].hasMinorMatch).toBe(true);
  });
});

describe('Mode 3 top-10 vendor selection', () => {
  const makeNetVendor = (overrides: Partial<VendorEntry> & { id: string }): VendorEntry =>
    ({
      name: `Vendor ${overrides.id}`,
      contactPerson: 'Network Contact',
      phone: '+91-9000000000',
      email: `${overrides.id}@net.example`,
      source: 'procucev_network',
      rating: 4.5,
      ...overrides,
    }) as VendorEntry;

  const makePrivateVendor = (overrides: Partial<VendorEntry> & { id: string }): VendorEntry =>
    ({
      name: `Private ${overrides.id}`,
      contactPerson: 'Private Contact',
      phone: '+91-9000000001',
      email: `${overrides.id}@priv.example`,
      source: 'buyer_uploaded',
      buyerId: 'buyer-1',
      rating: 5.0,
      ...overrides,
    }) as VendorEntry;

  it('ignores All Categories sentinel in extractRfqCategorySignals while flagging explicit All Categories choice', () => {
    const allOnlyForm = {
      majorCategory: 'All Categories',
      minorCategory: 'All Categories',
      lineItems: [{ majorCategory: 'All Categories', minorCategory: '' }],
    };
    expect(extractRfqCategorySignals(allOnlyForm)).toEqual({ signals: [], rawSignals: [], minorOnly: false });
    expect(hasExplicitAllCategoriesChoice(allOnlyForm)).toBe(true);

    const blankForm = { majorCategory: '', minorCategory: '', lineItems: [{ majorCategory: '', minorCategory: '' }] };
    expect(hasExplicitAllCategoriesChoice(blankForm)).toBe(false);

    const narrowedWithAll = {
      majorCategory: 'All Categories',
      minorCategory: 'Laptop',
      lineItems: [{ majorCategory: 'IT', minorCategory: 'Laptop' }],
    };
    expect(hasExplicitAllCategoriesChoice(narrowedWithAll)).toBe(false);
    expect(extractRfqCategorySignals(narrowedWithAll)).toEqual({
      signals: ['laptop'],
      rawSignals: ['Laptop', 'IT'],
      minorOnly: true,
    });
  });

  it('rankProcucevVendorsForV3 recognizes minor matches in vendorSelectedCategories, clientMappedCategories, and plural stems', () => {
    const vendors = [
      makeNetVendor({ id: 'v-sel', vendorSelectedCategories: ['Boxes'], majorCategory: 'Packaging' }),
      makeNetVendor({ id: 'v-map', clientMappedCategories: ['Box'], majorCategory: 'Packaging' }),
    ];
    const ranked = rankProcucevVendorsForV3(
      vendors,
      ['boxes'],
      { location: null, pincode: null },
      10,
      ['Boxes'],
      true
    );
    expect(ranked.map((r) => r.vendor.id)).toEqual(expect.arrayContaining(['v-sel', 'v-map']));
    expect(ranked.every((r) => r.hasMinorMatch && (r.matchedMinorCategory === 'Boxes' || r.matchedMinorCategory === 'Box'))).toBe(true);
  });

  it('selectTopProcucevVendorsForMode3 returns top 10 combining minor matches first plus parent-major top-up', () => {
    const minorMatches = [
      makeNetVendor({ id: 'v-m1', majorCategory: 'IT', minorCategories: ['Laptop'], city: 'Bengaluru', pincode: '560001', rating: 4.9 }),
      makeNetVendor({ id: 'v-m2', majorCategory: 'IT', vendorSelectedCategories: ['Laptop'], city: 'Delhi', rating: 4.2 }),
    ];
    const majorOnly = Array.from({ length: 12 }, (_, idx) =>
      makeNetVendor({
        id: `v-maj-${idx}`,
        majorCategory: 'IT',
        minorCategories: ['Routers'],
        city: idx < 2 ? 'Bengaluru' : 'Pune',
        rating: 4.8 - idx * 0.05,
      })
    );
    const privateVendor = makePrivateVendor({ id: 'v-priv', majorCategory: 'IT', minorCategories: ['Laptop'] });

    const top10 = selectTopProcucevVendorsForMode3([...minorMatches, ...majorOnly, privateVendor], {
      majorCategory: 'IT',
      minorCategory: 'Laptop',
      deliveryLocation: 'Bengaluru',
      deliveryPincode: '560058',
      lineItems: [{ majorCategory: 'IT', minorCategory: 'Laptop' }],
    }, 10);

    expect(top10).toHaveLength(10);
    expect(top10.some((r) => r.vendor.id === 'v-priv')).toBe(false);
    expect(top10.slice(0, 2).map((r) => r.vendor.id)).toEqual(['v-m1', 'v-m2']);
    expect(top10.slice(0, 2).every((r) => r.hasMinorMatch)).toBe(true);
    expect(top10.slice(2).every((r) => !r.hasMinorMatch)).toBe(true);
  });

  it('selectTopProcucevVendorsForMode3 stops after Tier 1 when enough minor matches fill top 10', () => {
    const twelveMinors = Array.from({ length: 12 }, (_, idx) =>
      makeNetVendor({
        id: `v-full-${idx}`,
        majorCategory: 'Mechanical',
        minorCategories: ['Centrifugal Pumps'],
        rating: 4.0 + idx * 0.05,
      })
    );
    const top10 = selectTopProcucevVendorsForMode3(twelveMinors, {
      majorCategory: 'Mechanical',
      lineItems: [{ majorCategory: 'Mechanical', minorCategory: 'Centrifugal Pumps' }],
    }, 10);
    expect(top10).toHaveLength(10);
    expect(top10.every((r) => r.hasMinorMatch)).toBe(true);
  });

  it('selectTopProcucevVendorsForMode3 ranks top 10 by location & rating on explicit All Categories, while staying empty for blank RFQs', () => {
    const pool = [
      makeNetVendor({ id: 'v-no-major', rating: undefined, city: 'Jaipur', pincode: '302001' }),
      ...Array.from({ length: 11 }, (_, idx) =>
        makeNetVendor({
          id: `v-all-${idx}`,
          majorCategory: idx % 2 === 0 ? 'IT' : 'Civil Works',
          city: idx === 5 ? 'Bengaluru' : 'Jaipur',
          pincode: idx === 5 ? '560058' : '302001',
          rating: 3.5 + (idx % 3) * 0.5,
        })
      ),
    ];

    expect(selectTopProcucevVendorsForMode3(null as unknown as VendorEntry[], { majorCategory: 'IT' })).toEqual([]);
    expect(selectTopProcucevVendorsForMode3([makePrivateVendor({ id: 'only-priv', majorCategory: 'IT' })], { majorCategory: 'IT' })).toEqual([]);
    expect(selectTopProcucevVendorsForMode3(pool, { majorCategory: '', lineItems: [] })).toEqual([]);
    expect(selectTopProcucevVendorsForMode3([], { majorCategory: 'All Categories' })).toEqual([]);
    expect(selectTopProcucevVendorsForMode3(pool, { majorCategory: 'All Categories' }, 0)).toEqual([]);

    const allTop = selectTopProcucevVendorsForMode3(pool, {
      majorCategory: 'All Categories',
      deliveryLocation: 'Bengaluru',
      deliveryPincode: '560058',
      lineItems: [{ majorCategory: 'All Categories' }],
    }, 10);
    expect(allTop).toHaveLength(10);
    expect(allTop[0].vendor.id).toBe('v-all-5');

    const majorOnlyTop = selectTopProcucevVendorsForMode3(pool, {
      majorCategory: 'IT',
      lineItems: [{ majorCategory: 'IT', minorCategory: '' }],
    });
    expect(majorOnlyTop.every((r) => r.vendor.majorCategory === 'IT')).toBe(true);

    const unknownMinorNoMajor = selectTopProcucevVendorsForMode3(pool, {
      lineItems: [{ minorCategory: 'Exotic Widget XYZ' }],
    });
    expect(unknownMinorNoMajor).toEqual([]);
  });

  it('covers Mode 3 4-tier ranking helpers (subscription, 0% eval, location tier, comparator)', () => {
    expect(isVendorSubscribedForMode3(null)).toBe(false);
    expect(isVendorSubscribedForMode3(makeNetVendor({ id: 's-1', subscriptionPlan: 'free_trial' } as unknown as Partial<VendorEntry> & { id: string }))).toBe(false);
    expect(isVendorSubscribedForMode3(makeNetVendor({ id: 's-2', subscriptionPlan: 'premium' } as unknown as Partial<VendorEntry> & { id: string }))).toBe(false);
    expect(isVendorSubscribedForMode3(makeNetVendor({ id: 's-3', subscriptionPlan: 'connect' } as unknown as Partial<VendorEntry> & { id: string }))).toBe(true);
    expect(isVendorSubscribedForMode3(makeNetVendor({ id: 's-4', isSubscribed: true } as unknown as Partial<VendorEntry> & { id: string }))).toBe(true);
    expect(isVendorSubscribedForMode3(makeNetVendor({ id: 's-5', isSubscribed: 'true' } as unknown as Partial<VendorEntry> & { id: string }))).toBe(true);
    expect(isVendorSubscribedForMode3(makeNetVendor({ id: 's-6', isSubscribed: 1 } as unknown as Partial<VendorEntry> & { id: string }))).toBe(true);

    expect(normalizeMode3EvaluationScore(0)).toBe(0);
    expect(normalizeMode3EvaluationScore('0')).toBe(0);
    expect(normalizeMode3EvaluationScore(84.4)).toBe(84);
    expect(normalizeMode3EvaluationScore(null)).toBeNull();
    expect(normalizeMode3EvaluationScore(undefined)).toBeNull();
    expect(normalizeMode3EvaluationScore('')).toBeNull();
    expect(normalizeMode3EvaluationScore('  ')).toBeNull();
    expect(normalizeMode3EvaluationScore(true)).toBeNull();
    expect(normalizeMode3EvaluationScore(-1)).toBeNull();
    expect(normalizeMode3EvaluationScore('not-a-number')).toBeNull();

    const dest = { pincode: '500032', city: 'Hyderabad', state: 'Telangana', location: 'Hyderabad, Telangana' };
    expect(computeMode3LocationTier(makeNetVendor({ id: 'l-1', pincode: '500032' }), dest).tier).toBe(6);
    expect(computeMode3LocationTier(makeNetVendor({ id: 'l-2', pincode: '500081' }), dest).tier).toBe(5);
    expect(computeMode3LocationTier(makeNetVendor({ id: 'l-3', pincode: '501234' }), dest).tier).toBe(4);
    expect(computeMode3LocationTier(makeNetVendor({ id: 'l-4', pincode: '560001' }), dest).tier).toBe(3);
    expect(computeMode3LocationTier(makeNetVendor({ id: 'l-5', city: 'Hyderabad', pincode: '' }), dest).tier).toBe(2);
    expect(computeMode3LocationTier(makeNetVendor({ id: 'l-6', city: '', state: 'Telangana', pincode: '' }), dest).tier).toBe(1);
    expect(computeMode3LocationTier(makeNetVendor({ id: 'l-7', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' }), dest).tier).toBe(0);
    expect(computeMode3LocationTier(makeNetVendor({ id: 'l-8', city: 'Pune', pincode: '' }), { location: 'Pune, Maharashtra' }).tier).toBe(2);
    expect(computeMode3LocationTier(makeNetVendor({ id: 'l-9', city: '', state: 'Maharashtra', pincode: '' }), { location: 'Nagpur, Maharashtra' }).tier).toBe(1);

    const makeItem = (id: string, overrides: Partial<{ isSubscribed: boolean; evalScore: number | null; isActive: boolean; locationTier: number; rating: number; createdAt: string }>) => ({
      vendor: makeNetVendor({ id, rating: overrides.rating, createdAt: overrides.createdAt } as unknown as Partial<VendorEntry> & { id: string }),
      isSubscribed: Boolean(overrides.isSubscribed),
      evalScore: overrides.evalScore === undefined ? null : overrides.evalScore,
      isActive: Boolean(overrides.isActive),
      locationTier: overrides.locationTier || 0,
    });

    const sorted = [
      makeItem('plain-old', { createdAt: '2024-01-01T00:00:00Z', rating: 3 }),
      makeItem('nearby', { locationTier: 5, rating: 3 }),
      makeItem('active-new', { isActive: true, rating: 3, createdAt: '2026-01-01T00:00:00Z' }),
      makeItem('active-rated', { isActive: true, rating: 5, createdAt: '2024-01-01T00:00:00Z' }),
      makeItem('eval-0', { evalScore: 0 }),
      makeItem('eval-90', { evalScore: 90 }),
      makeItem('sub', { isSubscribed: true }),
    ].sort(compareMode3TierItems);

    expect(sorted.map((x) => x.vendor.id)).toEqual([
      'sub',
      'eval-90',
      'eval-0',
      'active-rated',
      'active-new',
      'nearby',
      'plain-old',
    ]);
  });

  it('extractRfqCategoryFilters infers canonical parent major from taxonomy and deduplicates labels', () => {
    const filters = extractRfqCategoryFilters({
      majorCategory: 'All Categories',
      minorCategory: 'Centrifugal Pumps',
      lineItems: [{ majorCategory: 'Mechanical', minorCategory: 'Centrifugal Pumps' }],
    });
    expect(filters.minors).toEqual(['Centrifugal Pumps']);
    expect(filters.majors.map((m) => m.toLowerCase())).toContain('mechanical');
  });

  it('extracts pincode from vendor address/location and tie-breaks equal ratings by exact/closer PIN proximity', () => {
    const exactInAddress = { id: 'v-exact', name: 'Exact', location: 'ITO, Central Delhi 110002', majorCategory: 'IT', minorCategories: ['Laptop'], source: 'procucev_network', rating: 4 } as unknown as VendorEntry;
    const farDistrict = { id: 'v-far-pin', name: 'FarDistrict', pincode: '110099', majorCategory: 'IT', minorCategories: ['Laptop'], source: 'procucev_network', rating: 4 } as unknown as VendorEntry;
    const midDistrict = { id: 'v-mid-pin', name: 'MidDistrict', pincode: '110005', majorCategory: 'IT', minorCategories: ['Laptop'], source: 'procucev_network', rating: 4 } as unknown as VendorEntry;

    expect(scoreVendorLocation(exactInAddress, { pincode: '110002' }).score).toBe(100);
    expect(compareVendorPincodeProximity(exactInAddress, farDistrict, '110002')).toBeLessThan(0);
    expect(compareVendorPincodeProximity(midDistrict, farDistrict, '110002')).toBeLessThan(0);
    expect(compareVendorPincodeProximity(exactInAddress, farDistrict, '12')).toBe(0);
    expect(compareVendorPincodeProximity({ city: 'Delhi' } as unknown as VendorEntry, { city: 'Noida' } as unknown as VendorEntry, '110002')).toBe(0);

    const v3Ranked = rankProcucevVendorsForV3([farDistrict, midDistrict, exactInAddress], ['Laptop'], { pincode: '110002' }, 3, ['Laptop'], true);
    expect(v3Ranked.map((r) => r.vendor.id)).toEqual(['v-exact', 'v-mid-pin', 'v-far-pin']);

    const catRanked = selectVendorsForCategories([farDistrict, exactInAddress], ['Laptop'], 2, { pincode: '110002' });
    expect(catRanked.map((r) => r.vendor.id)).toEqual(['v-exact', 'v-far-pin']);

    const allCatTop = selectTopProcucevVendorsForMode3([farDistrict, midDistrict, exactInAddress], {
      majorCategory: 'All Categories',
      deliveryPincode: '110002',
    });
    expect(allCatTop.map((r) => r.vendor.id)).toEqual(['v-exact', 'v-mid-pin', 'v-far-pin']);
  });

  describe('checkVendorRfqCategoryMatch', () => {
    it('returns isMatch false when vendor is null or undefined', () => {
      const res = checkVendorRfqCategoryMatch(null as any, { signals: ['Pumps'] });
      expect(res.isMatch).toBe(false);
      expect(res.matchScore).toBe(0);
    });

    it('returns isMatch true with 100 score when RFQ has no signals', () => {
      const vendor = { id: 'v1', name: 'Vendor 1', majorCategory: 'Electrical' } as unknown as VendorEntry;
      const res = checkVendorRfqCategoryMatch(vendor, { signals: [], rawSignals: [] });
      expect(res.isMatch).toBe(true);
      expect(res.matchScore).toBe(100);
      expect(res.matchedCategories).toContain('Electrical');
    });

    it('matches vendors with strict minor category (Tier 1)', () => {
      const vendor = {
        id: 'v1',
        name: 'Pump Supplier',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['Centrifugal Pumps'],
      } as unknown as VendorEntry;
      const res = checkVendorRfqCategoryMatch(vendor, {
        signals: ['Centrifugal Pumps'],
        minorOnly: true,
      });
      expect(res.isMatch).toBe(true);
      expect(res.isStrictMinorMatch).toBe(true);
      expect(res.matchScore).toBeGreaterThanOrEqual(95);
    });

    it('matches vendors through parent major taxonomy association (Tier 3)', () => {
      // Vendor only has parent majorCategory registered (common in bulk buyer uploads)
      const vendor = {
        id: 'v-bulk',
        name: 'Industrial Spares Corp',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: [],
      } as unknown as VendorEntry;
      const res = checkVendorRfqCategoryMatch(vendor, {
        signals: ['Centrifugal Pumps'],
        rawSignals: ['Centrifugal Pumps'],
        minorOnly: true,
      });
      expect(res.isMatch).toBe(true);
      expect(res.matchedMajor).toBe('Engineering Spares - Mechanical');
    });

    it('matches vendors through broad raw signals containing RFQ major category (Tier 2)', () => {
      const vendor = {
        id: 'v-elec',
        name: 'Volt Supplies',
        majorCategory: 'Electrical Equipment',
        minorCategories: [],
      } as unknown as VendorEntry;
      const res = checkVendorRfqCategoryMatch(vendor, {
        signals: ['LED Flood Lights'],
        rawSignals: ['Electrical Equipment', 'LED Flood Lights'],
        minorOnly: true,
      });
      expect(res.isMatch).toBe(true);
    });

    it('matches vendors through direct majorCategory fallback token matching (Tier 4)', () => {
      const vendor = {
        id: 'v-civil',
        name: 'Concrete Ltd',
        majorCategory: 'Civil Works & Construction',
        minorCategories: [],
      } as unknown as VendorEntry;
      const res = checkVendorRfqCategoryMatch(vendor, {
        signals: ['Civil Works'],
        rawSignals: ['Civil Works'],
        minorOnly: false,
        majorCategory: 'Civil Works',
      });
      expect(res.isMatch).toBe(true);
    });

    it('correctly identifies true category mismatch when vendor has zero category overlap', () => {
      const vendor = {
        id: 'v-it',
        name: 'Cloud Solutions Inc',
        majorCategory: 'Information Technology',
        minorCategories: ['Cloud Hosting', 'Software Development'],
      } as unknown as VendorEntry;
      const res = checkVendorRfqCategoryMatch(vendor, {
        signals: ['Centrifugal Pumps'],
        rawSignals: ['Centrifugal Pumps', 'Mechanical Spares'],
        minorOnly: true,
        majorCategory: 'Engineering Spares - Mechanical',
      });
      expect(res.isMatch).toBe(false);
      expect(res.matchScore).toBe(0);
      expect(res.matchedCategories).toHaveLength(0);
    });

    it('prevents 571 vendors false positive mismatch scenario', () => {
      // Simulate 571 uploaded vendors that have division majorCategory but empty structured minor
      const vendors571: VendorEntry[] = Array.from({ length: 571 }, (_, i) => ({
        id: `v-${i}`,
        name: `Approved Vendor ${i}`,
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: [],
        rating: 4.5,
      })) as unknown as VendorEntry[];

      const categorySignalSet = {
        signals: ['Centrifugal Pumps'],
        rawSignals: ['Engineering Spares - Mechanical', 'Centrifugal Pumps'],
        minorOnly: true,
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategory: 'Centrifugal Pumps',
      };

      const matched: VendorEntry[] = [];
      const mismatched: VendorEntry[] = [];

      for (const v of vendors571) {
        const evalRes = checkVendorRfqCategoryMatch(v, categorySignalSet);
        if (evalRes.isMatch) {
          matched.push(v);
        } else {
          mismatched.push(v);
        }
      }

      // None of the 571 valid division vendors should be falsely identified as mismatched
      expect(matched.length).toBe(571);
      expect(mismatched.length).toBe(0);
    });
  });
});
