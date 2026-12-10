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
        { name: 'cm', vendorType: 'cm_assigned, cm_created', when: 'quote_pending', delayMinutes: 90, promptId: 322756 },
      ]));
      expect(error).toBeNull();
      expect(rules[0]).toEqual({
        name: 'cm',
        vendorTypes: ['cm_assigned', 'cm_created'],
        when: 'quote_pending',
        delayMinutes: 90,
        retryAfterMinutes: 30,
        maxRetries: 0,
        promptId: '322756',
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

  describe('"RFQ raised" stage', () => {
    const { rules, error } = obdCallRules.parseRules(JSON.stringify([
      { name: 'client_raised', vendorType: 'buyer_uploaded', when: 'rfq_raised', delayMinutes: 0, promptId: '322751' },
      { name: 'client_no_quote', vendorType: 'buyer_uploaded', when: 'quote_pending', delayMinutes: 360, promptId: '322758' },
      { name: 'procucev_not_dl', vendorType: 'auto_matched_network', when: 'not_downloaded', delayMinutes: 360 },
    ]));
    const now = new Date('2026-12-03T06:30:00Z');
    const base = { rules, rfq: { status: 'Quotes Pending' }, vendorType: 'buyer_uploaded', quoted: false, downloaded: false, retryNumber: 0, now, callWindow: { start: 540, end: 1260 } };

    test('accepts rfq_raised rules and keeps the stages apart', () => {
      expect(error).toBeNull();
      expect(obdCallRules.ruleStage(rules[0])).toBe('raised');
      expect(obdCallRules.ruleStage(rules[1])).toBe('reminder');
      expect(obdCallRules.decideCall({ ...base, stage: 'raised' }).rule.name).toBe('client_raised');
      expect(obdCallRules.decideCall(base).rule.name).toBe('client_no_quote');
      expect(obdCallRules.decideCall({ ...base, stage: 'raised', quoted: true }).reason).toBe('quote_submitted');
      expect(obdCallRules.decideCall({ ...base, stage: 'raised', vendorType: 'auto_matched_network' }).reason).toBe('no_matching_rule');
    });

    test('delays are worked out per stage', () => {
      expect(obdCallRules.firstCallDelayMinutes(rules, 'buyer_uploaded', 'raised')).toBe(0);
      expect(obdCallRules.firstCallDelayMinutes(rules, 'buyer_uploaded')).toBe(360);
      expect(obdCallRules.firstCallDelayMinutes(rules, 'auto_matched_network', 'raised')).toBeNull();
    });

    test('reads the stage from the job ID and keeps it on retries', () => {
      expect(obdCallRules.callStageFromJobId('chaser-RFQ1-v1-call-raised')).toBe('raised');
      expect(obdCallRules.callStageFromJobId('chaser-RFQ1-v1-call-raised-retry1')).toBe('raised');
      expect(obdCallRules.callStageFromJobId('chaser-RFQ1-v1-call')).toBe('reminder');
      expect(obdCallRules.callStageFromJobId('chaser-RFQ1-v1-call-retry1')).toBe('reminder');
      expect(obdCallRules.callStageFromJobId(null)).toBe('reminder');
      expect(obdCallRules.nextRetryJobId('chaser-RFQ1-v1-call-raised')).toBe('chaser-RFQ1-v1-call-raised-retry1');
    });

    test('voiceForVendor gives the reminder rule file, never the raised one', () => {
      expect(obdCallRules.voiceForVendor(rules, 'buyer_uploaded', false)).toBe('322758');
      expect(obdCallRules.voiceForVendor(rules, 'auto_matched_network', false)).toBe('');
      expect(obdCallRules.voiceForVendor(rules, 'cm_assigned', false)).toBe('');
    });

    test('needsDownloadState only for download-based rules', () => {
      expect(obdCallRules.needsDownloadState(rules, 'buyer_uploaded')).toBe(false);
      expect(obdCallRules.needsDownloadState(rules, 'auto_matched_network')).toBe(true);
      expect(obdCallRules.needsDownloadState(undefined, 'auto_matched_network')).toBe(false);
    });

    test('the default rules have no RFQ-raised call', () => {
      const defaults = obdCallRules.parseRules('').rules;
      expect(obdCallRules.VENDOR_TYPES.every((t) => obdCallRules.firstCallDelayMinutes(defaults, t, 'raised') === null)).toBe(true);
    });
  });

  test('firstCallDelayMinutes is the shortest enabled delay for the type', () => {
    const { rules } = obdCallRules.parseRules('');
    expect(obdCallRules.firstCallDelayMinutes(rules, 'cm_created')).toBe(60);
    expect(obdCallRules.firstCallDelayMinutes(rules, 'auto_matched_network')).toBe(360);
    expect(obdCallRules.firstCallDelayMinutes([], 'auto_matched_network')).toBeNull();
  });

  describe('one call per vendor per day', () => {
    // 2026-12-09 14:00 IST
    const now = new Date('2026-12-09T08:30:00.000Z');
    const nextDay = '2026-12-09T18:30:00.000Z'; // 2026-12-10 00:00 IST
    const at = (minutesAgo) => new Date(now.getTime() - minutesAgo * 60000).toISOString();

    test('the day starts at local (IST) midnight', () => {
      expect(obdCallRules.startOfCallDay(now).toISOString()).toBe('2026-12-08T18:30:00.000Z');
      expect(obdCallRules.startOfCallDay(new Date('2026-12-09T19:00:00.000Z')).toISOString()).toBe('2026-12-09T18:30:00.000Z');
      expect(obdCallRules.startOfCallDay(now, 0).toISOString()).toBe('2026-12-09T00:00:00.000Z');
    });

    test('the daily limit defaults to 2 and is read from OBD_MAX_CALLS_PER_VENDOR_PER_DAY', () => {
      expect(obdCallRules.getMaxCallsPerVendorPerDay()).toBe(2);
      process.env.OBD_MAX_CALLS_PER_VENDOR_PER_DAY = '1';
      expect(obdCallRules.getMaxCallsPerVendorPerDay()).toBe(1);
      process.env.OBD_MAX_CALLS_PER_VENDOR_PER_DAY = '0';
      expect(obdCallRules.getMaxCallsPerVendorPerDay()).toBe(2);
      process.env.OBD_MAX_CALLS_PER_VENDOR_PER_DAY = '50';
      expect(obdCallRules.getMaxCallsPerVendorPerDay()).toBe(10);
    });

    test('the first call of the day goes out', () => {
      expect(obdCallRules.decideDailyVendorCall([], { now })).toEqual({ action: 'call' });
      expect(obdCallRules.decideDailyVendorCall(undefined, { now })).toEqual({ action: 'call' });
    });

    test('one more call only when the earlier call was not picked up', () => {
      for (const status of ['no_answer', 'busy', 'failed', 'ringing']) {
        expect(obdCallRules.decideDailyVendorCall([{ status, created_at: at(40) }], { now, maxPerDay: 2 })).toEqual({ action: 'call' });
      }
    });

    test('a vendor who picked up is not called again that day', () => {
      expect(obdCallRules.decideDailyVendorCall([{ status: 'answered', created_at: at(40) }], { now, maxPerDay: 2 }))
        .toEqual({ action: 'defer', reason: 'vendor_answered_today', fireAt: new Date(nextDay) });
      // even when a later call went unanswered
      expect(obdCallRules.decideDailyVendorCall([
        { status: 'no_answer', created_at: at(10) }, { status: 'answered', created_at: at(200) },
      ], { now, maxPerDay: 5 }).reason).toBe('vendor_answered_today');
    });

    test('no more than the daily limit', () => {
      const two = [{ status: 'no_answer', created_at: at(200) }, { status: 'no_answer', created_at: at(100) }];
      expect(obdCallRules.decideDailyVendorCall(two, { now, maxPerDay: 2 }))
        .toEqual({ action: 'defer', reason: 'vendor_daily_call_limit', fireAt: new Date(nextDay) });
      expect(obdCallRules.decideDailyVendorCall([{ status: 'no_answer', created_at: at(40) }], { now, maxPerDay: 1 }).reason)
        .toBe('vendor_daily_call_limit');
    });

    test('waits for the result of a recent call, then gives up for the day', () => {
      expect(obdCallRules.decideDailyVendorCall([{ status: 'queued', created_at: at(20) }], { now }))
        .toEqual({ action: 'defer', reason: 'waiting_for_previous_call_result', fireAt: new Date(now.getTime() + 30 * 60000) });
      expect(obdCallRules.decideDailyVendorCall([{ status: 'sent', created_at: at(119) }], { now }).reason).toBe('waiting_for_previous_call_result');
      expect(obdCallRules.decideDailyVendorCall([{ status: 'initiated', created_at: at(5) }], { now }).reason).toBe('waiting_for_previous_call_result');
      expect(obdCallRules.decideDailyVendorCall([{ status: 'initiated', created_at: at(130) }], { now }).reason).toBe('previous_call_result_unknown');
      expect(obdCallRules.decideDailyVendorCall([{ status: 'queued', created_at: at(150) }], { now }))
        .toEqual({ action: 'defer', reason: 'previous_call_result_unknown', fireAt: new Date(nextDay) });
      expect(obdCallRules.decideDailyVendorCall([{ status: 'queued' }], { now }).reason).toBe('previous_call_result_unknown');
    });

    test('an unclear result waits for the next day', () => {
      expect(obdCallRules.decideDailyVendorCall([{ status: 'completed', created_at: at(60) }], { now }).reason).toBe('previous_call_completed');
      expect(obdCallRules.decideDailyVendorCall([{ created_at: at(60) }, null], { now }).reason).toBe('previous_call_unknown');
    });
  });
});
