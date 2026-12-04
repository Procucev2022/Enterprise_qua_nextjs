const obdCallRules = require('../src/services/obdCallRules');

describe('obdCallRules', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.OBD_CALL_RULES;
    delete process.env.OBD_CALL_HOURS;
    obdCallRules.clearRulesCache();
  });

  afterEach(() => {
    process.env = originalEnv;
    obdCallRules.clearRulesCache();
  });

  describe('parseRules()', () => {
    test('uses the four default rules when the setting is empty', () => {
      const { rules, error, source } = obdCallRules.parseRules('');
      expect(error).toBeNull();
      expect(source).toBe('default');
      expect(rules.map((r) => [r.name, r.delayMinutes, r.retryAfterMinutes, r.maxRetries])).toEqual([
        ['client_vendor_no_quote', 360, 30, 1],
        ['procucev_vendor_not_downloaded', 360, 30, 1],
        ['procucev_vendor_downloaded_no_quote', 360, 30, 1],
        ['cm_invited_vendor_no_quote', 60, 30, 1],
      ]);
    });

    test('reads a rule with a comma-separated vendorType and fills optional fields', () => {
      const { rules, error } = obdCallRules.parseRules(JSON.stringify([
        { name: 'cm', vendorType: 'cm_assigned, cm_created', when: 'quote_pending', delayMinutes: 90, promptId: 320940 },
      ]));
      expect(error).toBeNull();
      expect(rules[0]).toEqual({
        name: 'cm',
        vendorTypes: ['cm_assigned', 'cm_created'],
        when: 'quote_pending',
        delayMinutes: 90,
        retryAfterMinutes: 30,
        maxRetries: 0,
        promptId: '320940',
        enabled: true,
      });
    });

    test.each([
      ['[{"name":', /not valid JSON/],
      ['{"name":"x"}', /must be a JSON array/],
      ['[1]', /must be an object/],
      ['[{"vendorType":"cm_assigned","when":"quote_pending","delayMinutes":1}]', /needs a "name"/],
      ['[{"name":"a","when":"quote_pending","delayMinutes":1}]', /needs "vendorType"/],
      ['[{"name":"a","vendorType":"supplier","when":"quote_pending","delayMinutes":1}]', /unknown vendorType "supplier"/],
      ['[{"name":"a","vendorType":"cm_assigned","when":"later","delayMinutes":1}]', /unknown "when" value "later"/],
      ['[{"name":"a","vendorType":"cm_assigned","when":"quote_pending","delayMinutes":"60"}]', /delayMinutes/],
      ['[{"name":"a","vendorType":"cm_assigned","when":"quote_pending","delayMinutes":1,"maxRetries":4}]', /maxRetries/],
      ['[{"name":"a","vendorType":"cm_assigned","when":"quote_pending","delayMinutes":1,"maxRetries":1,"retryAfterMinutes":0}]', /retryAfterMinutes/],
      ['[{"name":"a","vendorType":"cm_assigned","when":"quote_pending","delayMinutes":1,"promptId":"abc"}]', /promptId/],
      ['[{"name":"a","vendorType":"cm_assigned","when":"quote_pending","delayMinutes":1,"enabled":"yes"}]', /enabled/],
      ['[{"name":"a","vendorType":"cm_assigned","when":"quote_pending","delayMinutes":1},{"name":"a","vendorType":"cm_created","when":"quote_pending","delayMinutes":1}]', /two rules named "a"/],
    ])('rejects %s', (value, message) => {
      const { rules, error } = obdCallRules.parseRules(value);
      expect(rules).toEqual([]);
      expect(error).toMatch(message);
    });

    test('getRules re-reads the setting when it changes', () => {
      expect(obdCallRules.getRules().source).toBe('default');
      process.env.OBD_CALL_RULES = '[]';
      expect(obdCallRules.getRules()).toEqual({ rules: [], error: null, source: 'setting' });
    });
  });

  describe('call hours', () => {
    test('defaults to 09:00-21:00 and accepts "any"', () => {
      expect(obdCallRules.parseCallHours('')).toEqual({ window: { start: 540, end: 1260 }, error: null });
      expect(obdCallRules.parseCallHours('any')).toEqual({ window: null, error: null });
      expect(obdCallRules.parseCallHours('21:00-09:00').error).toMatch(/start before end/);
      expect(obdCallRules.parseCallHours('9am-9pm').error).toMatch(/09:00-21:00/);
    });

    test('moves a time outside the window to the next start, in Indian time', () => {
      const window = { start: 540, end: 1260 };
      // 10:00 IST is inside.
      const inside = new Date('2026-12-03T04:30:00Z');
      expect(obdCallRules.nextAllowedCallTime(inside, window, 330)).toBe(inside);
      // 07:00 IST → 09:00 IST the same day.
      expect(obdCallRules.nextAllowedCallTime(new Date('2026-12-03T01:30:00Z'), window, 330).toISOString()).toBe('2026-12-03T03:30:00.000Z');
      // 22:30 IST → 09:00 IST the next day.
      expect(obdCallRules.nextAllowedCallTime(new Date('2026-12-03T17:00:00Z'), window, 330).toISOString()).toBe('2026-12-04T03:30:00.000Z');
      expect(obdCallRules.nextAllowedCallTime(inside, null, 330)).toBe(inside);
    });
  });

  describe('vendors', () => {
    test('classifies vendors from the RFQ record', () => {
      const rfq = {
        assignedVendors: [
          { id: 'a', inviteOrigin: 'cm_assigned' },
          { id: 'b', isCmCreated: true },
          { id: 'c', source: 'buyer_uploaded' },
        ],
      };
      expect(obdCallRules.classifyVendor(rfq, { id: 'a' })).toBe('cm_assigned');
      expect(obdCallRules.classifyVendor(rfq, { id: 'b' })).toBe('cm_created');
      expect(obdCallRules.classifyVendor(rfq, { id: 'c' })).toBe('buyer_uploaded');
      expect(obdCallRules.classifyVendor(rfq, { id: 'd' })).toBe('auto_matched_network');
      expect(obdCallRules.classifyVendor({}, { id: 'e', isCmAssigned: true })).toBe('cm_assigned');
    });

    test('detects a quotation by bid status, vendor ID or email', () => {
      expect(obdCallRules.hasVendorQuoted({ followUpData: { vendors: [{ id: 'a', bidStatus: 'Submitted' }] } }, { id: 'a' })).toBe(true);
      expect(obdCallRules.hasVendorQuoted({ quotes: [{ vendorId: 'a' }] }, { id: 'a' })).toBe(true);
      expect(obdCallRules.hasVendorQuoted({ quotes: [{ vendorEmail: 'A@x.com' }] }, { id: 'z', email: 'a@x.com' })).toBe(true);
      expect(obdCallRules.hasVendorQuoted({ quotes: [{ vendorId: 'b' }] }, { id: 'a' })).toBe(false);
    });

    test('matches a vendor by phone when the RFQ entry has no ID', () => {
      const rfq = { assignedVendors: [{ phone: '+91 98765 43210', inviteOrigin: 'cm_created' }] };
      expect(obdCallRules.classifyVendor(rfq, { phone: '9876543210' })).toBe('cm_created');
    });
  });

  describe('decideCall()', () => {
    const { rules } = obdCallRules.parseRules('');
    const now = new Date('2026-12-03T06:30:00Z'); // 12:00 IST
    const base = { rules, rfq: { status: 'Quotes Pending' }, vendorType: 'auto_matched_network', quoted: false, downloaded: false, retryNumber: 0, now, callWindow: { start: 540, end: 1260 } };

    test('picks the rule for the download state', () => {
      expect(obdCallRules.decideCall(base).rule.name).toBe('procucev_vendor_not_downloaded');
      expect(obdCallRules.decideCall({ ...base, downloaded: true }).rule.name).toBe('procucev_vendor_downloaded_no_quote');
      expect(obdCallRules.decideCall({ ...base, vendorType: 'buyer_uploaded' }).rule.name).toBe('client_vendor_no_quote');
    });

    test('skips quoted vendors, stopped RFQs and disabled rules', () => {
      expect(obdCallRules.decideCall({ ...base, quoted: true })).toEqual({ action: 'skip', reason: 'quote_submitted' });
      expect(obdCallRules.decideCall({ ...base, rfq: { status: 'Expired' } })).toEqual({ action: 'skip', reason: 'rfq_closed' });
      expect(obdCallRules.decideCall({ ...base, rfq: null }).reason).toBe('rfq_closed');
      const disabled = rules.map((r) => ({ ...r, enabled: false }));
      expect(obdCallRules.decideCall({ ...base, rules: disabled })).toEqual({ action: 'skip', reason: 'no_matching_rule' });
    });

    test('waits for the rule delay, then for calling hours', () => {
      const scheduledFrom = new Date(now.getTime() - 60 * 60000);
      const early = obdCallRules.decideCall({ ...base, scheduledFrom });
      expect(early.action).toBe('defer');
      expect(early.fireAt.toISOString()).toBe('2026-12-03T11:30:00.000Z');

      const cm = obdCallRules.decideCall({ ...base, vendorType: 'cm_assigned', scheduledFrom });
      expect(cm.action).toBe('call');

      const night = obdCallRules.decideCall({ ...base, now: new Date('2026-12-03T17:00:00Z') });
      expect(night).toMatchObject({ action: 'defer', reason: 'outside_call_hours' });
      expect(night.fireAt.toISOString()).toBe('2026-12-04T03:30:00.000Z');
    });

    test('retries only after a missed call and within maxRetries', () => {
      expect(obdCallRules.decideCall({ ...base, retryNumber: 1, lastCallStatus: 'busy' }).action).toBe('call');
      expect(obdCallRules.decideCall({ ...base, retryNumber: 1, lastCallStatus: 'ringing' }).action).toBe('call');
      expect(obdCallRules.decideCall({ ...base, retryNumber: 1, lastCallStatus: 'answered' }).reason).toBe('previous_call_answered');
      expect(obdCallRules.decideCall({ ...base, retryNumber: 1, lastCallStatus: null }).reason).toBe('previous_call_result_unknown');
      expect(obdCallRules.decideCall({ ...base, retryNumber: 2, lastCallStatus: 'no_answer' }).reason).toBe('retries_used');
    });
  });

  test('builds and reads retry job IDs', () => {
    expect(obdCallRules.nextRetryJobId('chaser-RFQ1-v1-call')).toBe('chaser-RFQ1-v1-call-retry1');
    expect(obdCallRules.nextRetryJobId('chaser-RFQ1-v1-call-retry1')).toBe('chaser-RFQ1-v1-call-retry2');
    expect(obdCallRules.retryNumberFromJobId('chaser-RFQ1-v1-call')).toBe(0);
    expect(obdCallRules.retryNumberFromJobId('chaser-RFQ1-v1-call-retry2')).toBe(2);
  });

  test('firstCallDelayMinutes is the shortest enabled delay for the type', () => {
    const { rules } = obdCallRules.parseRules('');
    expect(obdCallRules.firstCallDelayMinutes(rules, 'cm_created')).toBe(60);
    expect(obdCallRules.firstCallDelayMinutes(rules, 'auto_matched_network')).toBe(360);
    expect(obdCallRules.firstCallDelayMinutes([], 'auto_matched_network')).toBeNull();
  });
});
