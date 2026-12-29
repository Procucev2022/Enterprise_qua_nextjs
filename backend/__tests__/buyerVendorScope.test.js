const { buyerScopeIdsFor } = require('../src/services/buyerVendorScope');

describe('buyerScopeIdsFor', () => {
  test('returns no identifiers when there is no signed-in user and no buyer account', () => {
    expect(buyerScopeIdsFor(null)).toEqual([]);
    expect(buyerScopeIdsFor(undefined, null)).toEqual([]);
  });

  test('lists the buyer account identifiers first, then the sign-in identifiers, omitting stale JWT orgIds when the account has organizationId', () => {
    const ids = buyerScopeIdsFor(
      { sub: 'sub-1', id: 'user-1', email: 'buyer@acme.test', orgId: 'org-stale-jwt', organizationId: 'org-stale-jwt-2' },
      { id: 'buyer-acc-1', corporateEmail: 'procurement@acme.test', organizationId: 'org-acc-9' }
    );

    expect(ids).toEqual([
      'buyer-acc-1',
      'procurement@acme.test',
      'org-acc-9',
      'sub-1',
      'user-1',
      'buyer@acme.test',
    ]);
  });

  test('falls back to user orgId and organizationId when the buyer account has no organizationId', () => {
    const ids = buyerScopeIdsFor(
      { sub: 'sub-1', email: 'buyer@acme.test', orgId: 'org-user-1', organizationId: 'org-user-2' },
      { id: 'buyer-acc-1', corporateEmail: 'procurement@acme.test', organizationId: null },
      'org-extra-3'
    );

    expect(ids).toEqual([
      'buyer-acc-1',
      'procurement@acme.test',
      'sub-1',
      'buyer@acme.test',
      'org-user-1',
      'org-user-2',
      'org-extra-3',
    ]);
  });

  test('skips every identifier that is missing or blank', () => {
    expect(buyerScopeIdsFor({ email: 'buyer@acme.test' }, { id: '', organizationId: null })).toEqual(['buyer@acme.test']);
  });

  test('includes organizationId and extraOrgId fallback when supplied', () => {
    const ids = buyerScopeIdsFor(
      { sub: 'sub-1', email: 'buyer@acme.test', organizationId: 'org-claim-1' },
      { id: 'buyer-acc-1', organizationId: 'org-claim-1' },
      'org-extra-2'
    );
    expect(ids).toEqual(['buyer-acc-1', 'org-claim-1', 'sub-1', 'buyer@acme.test', 'org-extra-2']);
  });
});
