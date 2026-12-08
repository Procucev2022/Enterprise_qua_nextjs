const obdVoiceService = require('../src/services/obdVoiceService');
const obdCallQueries = require('../src/db/obdCallQueries');
const storeService = require('../src/services/storeService');
const rfqController = require('../src/controllers/rfqController');
const rfqChaserScheduler = require('../src/services/rfqChaserScheduler');
const domainQueries = require('../src/db/domainQueries');

// A JWT whose payload is {"exp": <seconds>}; the signature is irrelevant here.
function makeJwt(payload) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${b64({ alg: 'HS256' })}.${b64(payload)}.sig`;
}

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: jest.fn().mockResolvedValue(body),
    text: jest.fn().mockResolvedValue(typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function mockRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

function configureGateway(extra = {}) {
  Object.assign(process.env, {
    OBD_USERNAME: 'user',
    OBD_PASSWORD: 'pass',
    OBD_USER_ID: '500128',
    OBD_DEFAULT_PROMPT_ID: '5555',
    OBD_LOCATION: '{"locationList":[{"locationId":1,"locationName":"ahmedabad"}]}',
    OBD_TEST_LIVE: '1',
    OBD_BALANCE_CHECK: 'false',
    OBD_AUTO_REMINDER_CALLS: 'true',
    OBD_CALL_HOURS: 'any',
    ...extra,
  });
}

/**
 * Routes fetch calls by URL: login, checkBalance and outdial.
 * Each handler may be a response or a function returning one.
 */
function routeFetch({ login, balance, outdial } = {}) {
  const pick = (handler, fallback) => {
    const h = handler === undefined ? fallback : handler;
    return typeof h === 'function' ? h() : h;
  };
  global.fetch = jest.fn(async (url) => {
    if (String(url).includes('/api/obd/login')) return pick(login, jsonResponse({ token: 'tok', userid: '500128' }));
    if (String(url).includes('/checkBalance/')) return pick(balance, jsonResponse({ balance: 100 }));
    if (String(url).includes('/compose/outdial')) return pick(outdial, jsonResponse({ campaignId: 'C-1', message: 'Campaign Created Successfully' }));
    throw new Error(`unexpected url ${url}`);
  });
  return global.fetch;
}

async function sentCampaign(fetchMock) {
  const call = fetchMock.mock.calls.find(([url]) => String(url).includes('/compose/outdial'));
  return JSON.parse(call[1].body.get('campaign'));
}

describe('OBD Voice Calling Service (obdVoiceService)', () => {
  const originalEnv = { ...process.env };
  let originalFetch;
  let originalCfEnv;

  beforeEach(() => {
    obdVoiceService.clearTokenCache();
    process.env = { ...originalEnv };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('OBD_')) delete process.env[key];
    }
    originalFetch = global.fetch;
    originalCfEnv = globalThis.__CF_ENV__;
  });

  afterEach(() => {
    obdVoiceService.clearTokenCache();
    process.env = originalEnv;
    global.fetch = originalFetch;
    globalThis.__CF_ENV__ = originalCfEnv;
    jest.restoreAllMocks();
  });

  describe('configuration', () => {
    test('getEnv reads process.env, then the Worker env, then the fallback', () => {
      process.env.TEST_MY_KEY = 'env_val';
      expect(obdVoiceService.getEnv('TEST_MY_KEY', 'd')).toBe('env_val');
      globalThis.__CF_ENV__ = { TEST_CF_KEY: 'cf_val' };
      expect(obdVoiceService.getEnv('TEST_CF_KEY', 'd')).toBe('cf_val');
      globalThis.__CF_ENV__ = undefined;
      expect(obdVoiceService.getEnv('TEST_NONE_KEY', 'fallback')).toBe('fallback');
      expect(obdVoiceService.getEnv('TEST_NONE_KEY')).toBe('');
    });

    test('account-specific IDs have no defaults', () => {
      const c = obdVoiceService.OBD_CONFIG;
      expect(c.BASE_URL).toBe('https://obdapi2.ivrsms.com');
      expect(c.BALANCE_BASE_URL).toBe('https://api.cloudobd.in');
      expect(c.USERNAME).toBe('');
      expect(c.PASSWORD).toBe('');
      expect(c.USER_ID).toBe('');
      expect(c.WEBHOOK_ID).toBe('');
      expect(c.DEFAULT_PROMPT_ID).toBe('');
      expect(c.DEFAULT_LANGUAGE).toBe('en-IN');
      expect(c.DEFAULT_GENDER).toBe('FEMALE');
      expect(c.LOCATION).toBe('');
      expect(c.CLIS).toBe('');
      expect(c.RETRIES).toBe(0);
      expect(c.RETRY_INTERVAL).toBe(0);
      expect(c.TIMEZONE_OFFSET_MINUTES).toBe(330);
      expect(c.BALANCE_CHECK_ENABLED).toBe(false);
      expect(c.MIN_BALANCE).toBe(0);
      expect(c.AUTO_REMINDER_CALLS_ENABLED).toBe(false);
    });

    test('numeric settings parse, clamp negatives and ignore garbage', () => {
      process.env.OBD_RETRIES = '2';
      process.env.OBD_RETRY_INTERVAL = '-5';
      process.env.OBD_TIMEZONE_OFFSET_MINUTES = 'abc';
      process.env.OBD_MIN_BALANCE = 'x';
      process.env.OBD_BALANCE_CHECK = 'TRUE';
      process.env.OBD_AUTO_REMINDER_CALLS = 'true';
      const c = obdVoiceService.OBD_CONFIG;
      expect(c.RETRIES).toBe(2);
      expect(c.RETRY_INTERVAL).toBe(0);
      expect(c.TIMEZONE_OFFSET_MINUTES).toBe(330);
      expect(c.MIN_BALANCE).toBe(0);
      expect(c.BALANCE_CHECK_ENABLED).toBe(true);
      expect(c.AUTO_REMINDER_CALLS_ENABLED).toBe(true);
    });

    test('getConfigProblem names the missing setting', () => {
      expect(obdVoiceService.getConfigProblem()).toMatch(/OBD_USERNAME/);
      expect(obdVoiceService.isConfigured()).toBe(false);
      process.env.OBD_USERNAME = 'u';
      process.env.OBD_PASSWORD = 'p';
      // No default voice file is needed: each rule carries its own.
      expect(obdVoiceService.getConfigProblem()).toMatch(/OBD_LOCATION/);
      process.env.OBD_LOCATION = '{"locationList":[{"locationId":1,"locationName":"ahmedabad"}]}';
      expect(obdVoiceService.getConfigProblem()).toBeNull();
      expect(obdVoiceService.isConfigured()).toBe(true);
    });
  });

  describe('formatScheduleTime()', () => {
    test('formats in IST by default regardless of the server time zone', () => {
      expect(obdVoiceService.formatScheduleTime(new Date('2026-11-30T20:45:07Z'))).toBe('2026-12-01 02:15:07');
    });

    test('accepts an explicit offset and defaults to now', () => {
      expect(obdVoiceService.formatScheduleTime(new Date('2026-01-02T03:04:05Z'), 0)).toBe('2026-01-02 03:04:05');
      expect(obdVoiceService.formatScheduleTime()).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    });
  });

  describe('readTokenExpiry()', () => {
    test('reads the exp claim in milliseconds', () => {
      expect(obdVoiceService.readTokenExpiry(makeJwt({ exp: 1000 }))).toBe(1000000);
    });

    test('returns null without a usable exp', () => {
      expect(obdVoiceService.readTokenExpiry(makeJwt({ sub: 'x' }))).toBeNull();
      expect(obdVoiceService.readTokenExpiry('no-dots')).toBeNull();
      expect(obdVoiceService.readTokenExpiry('a.!!!notjson.c')).toBeNull();
    });
  });

  describe('getAuthToken()', () => {
    test('throws when credentials are missing', async () => {
      await expect(obdVoiceService.getAuthToken()).rejects.toThrow('OBD credentials not configured');
    });

    test('logs in, caches the token, and keeps the user ID from the login', async () => {
      configureGateway({ OBD_USER_ID: '' });
      const fetchMock = routeFetch({ login: jsonResponse({ token: 'tok-a', userid: '777' }) });
      expect(await obdVoiceService.getAuthToken()).toBe('tok-a');
      expect(await obdVoiceService.getAuthToken()).toBe('tok-a');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(obdVoiceService.getUserId()).toBe('777');
    });

    test('accepts userId spelled in camelCase, and prefers the configured user ID', async () => {
      configureGateway();
      routeFetch({ login: jsonResponse({ token: 'tok', userId: '888' }) });
      await obdVoiceService.getAuthToken();
      expect(obdVoiceService.getUserId()).toBe('500128');
    });

    test('expires the cached token shortly before the JWT exp', async () => {
      configureGateway();
      const now = Date.now();
      const token = makeJwt({ exp: Math.floor((now + 10 * 60 * 1000) / 1000) });
      const fetchMock = routeFetch({ login: () => jsonResponse({ token }) });
      await obdVoiceService.getAuthToken();
      jest.spyOn(Date, 'now').mockReturnValue(now + 6 * 60 * 1000);
      await obdVoiceService.getAuthToken();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('reports a failed login with its HTTP status and body', async () => {
      configureGateway();
      routeFetch({ login: { ok: false, status: 401, text: jest.fn().mockResolvedValue('bad creds') } });
      await expect(obdVoiceService.getAuthToken()).rejects.toThrow('OBD login failed with HTTP 401: bad creds');
    });

    test('reports a failed login whose body cannot be read', async () => {
      configureGateway();
      routeFetch({ login: { ok: false, status: 500, text: jest.fn().mockRejectedValue(new Error('x')) } });
      await expect(obdVoiceService.getAuthToken()).rejects.toThrow('OBD login failed with HTTP 500: ');
    });

    test('rejects a login response without a token', async () => {
      configureGateway();
      routeFetch({ login: jsonResponse({ message: 'Success' }) });
      await expect(obdVoiceService.getAuthToken()).rejects.toThrow('OBD login response missing auth token');
    });
  });

  describe('checkBalance()', () => {
    test.each([
      [{ balance: 42 }, 42],
      [{ availableBalance: '7.5' }, 7.5],
      [{ data: { credits: 3 } }, 3],
      [{ message: 'ok' }, null],
      [{ balance: '' }, null],
      [12, 12],
    ])('reads the balance from %j', async (body, expected) => {
      configureGateway();
      routeFetch({ balance: jsonResponse(body) });
      expect(await obdVoiceService.checkBalance()).toEqual({ ok: true, balance: expected });
    });

    test('reads a plain-text number and a non-JSON string', async () => {
      configureGateway();
      routeFetch({ balance: { ok: true, status: 200, text: jest.fn().mockResolvedValue('99') } });
      expect((await obdVoiceService.checkBalance()).balance).toBe(99);
      routeFetch({ balance: { ok: true, status: 200, text: jest.fn().mockResolvedValue('n/a') } });
      expect((await obdVoiceService.checkBalance({ force: true })).balance).toBeNull();
    });

    test('caches the balance for five minutes unless forced', async () => {
      configureGateway();
      const fetchMock = routeFetch();
      await obdVoiceService.checkBalance();
      await obdVoiceService.checkBalance();
      const balanceCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).includes('checkBalance')).length;
      expect(balanceCalls()).toBe(1);
      await obdVoiceService.checkBalance({ force: true });
      expect(balanceCalls()).toBe(2);
    });

    test('calls the balance host with the user ID', async () => {
      configureGateway();
      const fetchMock = routeFetch();
      await obdVoiceService.checkBalance();
      expect(fetchMock.mock.calls.some(([u]) => u === 'https://api.cloudobd.in/api/obd/checkBalance/500128')).toBe(true);
    });

    test('reports an HTTP failure, a thrown error and an unknown user ID', async () => {
      configureGateway();
      routeFetch({ balance: jsonResponse({}, { ok: false, status: 500 }) });
      expect(await obdVoiceService.checkBalance()).toEqual({ ok: false, balance: null, error: 'Balance check failed with HTTP 500' });

      routeFetch({ balance: () => { throw new Error('offline'); } });
      expect(await obdVoiceService.checkBalance()).toEqual({ ok: false, balance: null, error: 'offline' });

      obdVoiceService.clearTokenCache();
      process.env.OBD_USER_ID = '';
      routeFetch({ login: jsonResponse({ token: 'tok' }) });
      expect((await obdVoiceService.checkBalance()).error).toMatch(/user ID is unknown/);
    });
  });

  describe('sendRfqVoiceReminder()', () => {
    test('returns a stub success in tests unless OBD_TEST_LIVE is set', async () => {
      expect(await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543210' }))
        .toEqual({ success: true, status: 'sent', campaignId: 'obd-test-camp-id' });
    });

    test('reports not_configured with the reason', async () => {
      process.env.OBD_TEST_LIVE = '1';
      const result = await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543210' });
      expect(result.status).toBe('not_configured');
      expect(result.error).toMatch(/OBD_USERNAME/);
    });

    test('rejects numbers that are not 10 digits', async () => {
      configureGateway();
      expect((await obdVoiceService.sendRfqVoiceReminder({ phone: '123' })).status).toBe('skipped');
      expect((await obdVoiceService.sendRfqVoiceReminder({})).status).toBe('skipped');
    });

    test('sends the ICS Action 2 / Template 0 payload in IST with no webhook when none is configured', async () => {
      configureGateway();
      const fetchMock = routeFetch();
      const result = await obdVoiceService.sendRfqVoiceReminder({ phone: '+91 98765-43210', vendorName: 'Acme & Co', rfqNumber: 'RFQ-1/2' });
      expect(result).toEqual({ success: true, status: 'sent', campaignId: 'C-1', message: 'Campaign Created Successfully' });
      const campaign = await sentCampaign(fetchMock);
      expect(campaign).toMatchObject({
        action: 2,
        userId: '500128',
        templateId: 0,
        contactList: 'mobile_number\n9876543210',
        welcomePId: 5555,
        menuPId: '',
        retries: 0,
        retryInterval: 0,
        location: '{"locationList":[{"locationId":1,"locationName":"ahmedabad"}]}',
        clis: '',
        webhook: false,
        webhookId: '',
        ttsRows: '[]',
      });
      expect(campaign.campaignName.startsWith('RFQ_RFQ-12_')).toBe(true);
      const expected = obdVoiceService.formatScheduleTime(new Date(), 330).slice(0, 13);
      expect(campaign.scheduleTime.slice(0, 13)).toBe(expected);
      const outdial = fetchMock.mock.calls.find(([u]) => String(u).includes('outdial'));
      expect(outdial[1].headers.Authorization).toBe('Bearer tok');
    });

    test('sends the configured webhook, location, caller numbers and retries', async () => {
      configureGateway({
        OBD_WEBHOOK_ID: '93',
        OBD_LOCATION: '{"locationList":[{"locationId":1,"locationName":"ahmedabad"}]}',
        OBD_CLIS: '{"cliList":[{"cliId":"1","cli":"8787777771"}]}',
        OBD_RETRIES: '2',
        OBD_RETRY_INTERVAL: '900',
      });
      const fetchMock = routeFetch();
      await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543210' });
      const campaign = await sentCampaign(fetchMock);
      expect(campaign).toMatchObject({
        webhook: true,
        webhookId: '93',
        location: '{"locationList":[{"locationId":1,"locationName":"ahmedabad"}]}',
        clis: '{"cliList":[{"cliId":"1","cli":"8787777771"}]}',
        retries: 2,
        retryInterval: 900,
      });
    });

    test('uses template 1 for DTMF and 7/8 for TTS', async () => {
      configureGateway();
      let fetchMock = routeFetch();
      await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543210', dtmf: '1', promptId: '77' });
      let campaign = await sentCampaign(fetchMock);
      expect(campaign).toMatchObject({ templateId: 1, dtmf: '1', welcomePId: 77, menuPId: '77', menuWaitTime: '5', rePrompt: '1' });

      obdVoiceService.clearTokenCache();
      fetchMock = routeFetch();
      await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543211', useTts: true, vendorName: 'V', rfqNumber: 'R1', gender: 'male', language: 'hi-IN' });
      campaign = await sentCampaign(fetchMock);
      expect(campaign.templateId).toBe(7);
      expect(campaign.contactList).toBe('mobile_number,tts_1,tts_2\n9876543211,V,R1');
      expect(campaign.gender).toBe('MALE');
      expect(campaign.language).toBe('hi-IN');
      expect(JSON.parse(campaign.ttsRows).ttsList[0]).toEqual({ ttsType: 'prompt', value: '5555', variableType: '' });

      obdVoiceService.clearTokenCache();
      process.env.OBD_USE_TTS = 'true';
      fetchMock = routeFetch();
      await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543212', dtmf: '2' });
      campaign = await sentCampaign(fetchMock);
      expect(campaign).toMatchObject({ templateId: 8, welcomePId: '', menuPId: '5555', gender: 'FEMALE', language: 'en-IN' });
    });

    test('throttles a second call to the same number within 30 seconds', async () => {
      configureGateway();
      routeFetch();
      expect((await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543210' })).success).toBe(true);
      expect((await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543210' })).status).toBe('throttled');
    });

    test('does not place a call when the balance is at or below the minimum', async () => {
      configureGateway({ OBD_BALANCE_CHECK: 'true', OBD_MIN_BALANCE: '5' });
      const fetchMock = routeFetch({ balance: jsonResponse({ balance: 5 }) });
      const result = await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543210' });
      expect(result.status).toBe('insufficient_balance');
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('outdial'))).toBe(false);
    });

    test('places the call when the balance is enough or cannot be checked', async () => {
      configureGateway({ OBD_BALANCE_CHECK: 'true' });
      routeFetch({ balance: jsonResponse({ balance: 50 }) });
      expect((await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543210' })).success).toBe(true);

      obdVoiceService.clearTokenCache();
      routeFetch({ balance: jsonResponse({}, { ok: false, status: 404 }) });
      expect((await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543210' })).success).toBe(true);
    });

    test('logs in again and retries once when the gateway rejects the token', async () => {
      configureGateway();
      let outdialCalls = 0;
      let logins = 0;
      routeFetch({
        login: () => { logins += 1; return jsonResponse({ token: `tok-${logins}` }); },
        outdial: () => {
          outdialCalls += 1;
          return outdialCalls === 1 ? jsonResponse({ message: 'expired' }, { ok: false, status: 401 }) : jsonResponse({ campaignId: 'C-2' });
        },
      });
      const result = await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543210' });
      expect(result).toMatchObject({ success: true, campaignId: 'C-2', message: 'Campaign Created Successfully' });
      expect(logins).toBe(2);
    });

    test('reports not_configured when no user ID is configured or returned', async () => {
      configureGateway({ OBD_USER_ID: '' });
      routeFetch({ login: jsonResponse({ token: 'tok' }) });
      expect((await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543210' })).status).toBe('not_configured');
    });

    test('reports gateway rejections and network errors as failed', async () => {
      configureGateway();
      routeFetch({ outdial: jsonResponse({ message: 'Insufficient credits' }, { ok: false, status: 400 }) });
      expect(await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543210' }))
        .toEqual({ success: false, status: 'failed', error: 'Insufficient credits' });

      routeFetch({ outdial: { ok: false, status: 502, json: jest.fn().mockRejectedValue(new Error('html')) } });
      expect((await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543210' })).error).toBe('HTTP 502');

      routeFetch({ outdial: () => { throw new Error('socket hang up'); } });
      expect((await obdVoiceService.sendRfqVoiceReminder({ phone: '9876543210' })).error).toBe('socket hang up');
    });
  });

  describe('call status and stats', () => {
    test.each([
      ['ANSWERED', undefined, 'answered'],
      ['Connected', undefined, 'answered'],
      ['No Answer', undefined, 'no_answer'],
      ['RINGING', 0, 'no_answer'],
      ['busy', undefined, 'busy'],
      ['CONGESTION', undefined, 'failed'],
      ['', 12, 'answered'],
      [undefined, 0, 'completed'],
      ['completed', undefined, 'completed'],
      ['Some New State', undefined, 'some_new_state'],
    ])('normalizes %p (duration %p) to %p', (raw, duration, expected) => {
      expect(obdVoiceService.normalizeCallStatus(raw, duration)).toBe(expected);
    });

    test('summarizeCallStats counts placed and answered calls and averages durations', () => {
      expect(obdVoiceService.summarizeCallStats(undefined)).toEqual({ total: 0, connected: 0, avgDuration: null });
      expect(obdVoiceService.summarizeCallStats([
        null,
        { call: { status: 'pending' } },
        { call: { status: 'queued', campaignId: 'c1' } },
        { call: { status: 'answered', duration: 10 } },
        { call: { status: 'answered', duration: 21 } },
        { call: { status: 'answered' } },
        { call: { status: 'no_answer' } },
      ])).toEqual({ total: 5, connected: 3, avgDuration: 16 });
    });
  });

  describe('recordCallAttempt()', () => {
    test('creates the follow-up record and counts attempts', () => {
      const rfq = {};
      const record = obdVoiceService.recordCallAttempt(rfq, { id: 'v1', name: 'V1' }, { success: true, campaignId: 'C9' });
      expect(record).toMatchObject({ vendorId: 'v1', call: { status: 'queued', campaignId: 'C9', attempts: 1 } });
      expect(rfq.followUpData.callStats).toEqual({ total: 1, connected: 0, avgDuration: null });

      obdVoiceService.recordCallAttempt(rfq, { vendorId: 'v1', vendorName: 'V1' }, { success: false, status: 'throttled', error: 'wait' });
      expect(rfq.followUpData.vendors).toHaveLength(1);
      expect(rfq.followUpData.vendors[0].call).toMatchObject({ status: 'throttled', attempts: 2, error: 'wait', campaignId: null });
    });

    test('matches an existing record by name and defaults a failure status', () => {
      const rfq = { followUpData: { vendors: 'bad' } };
      obdVoiceService.recordCallAttempt(rfq, { name: 'Named' }, { success: true, campaignId: 'C1' });
      const record = obdVoiceService.recordCallAttempt(rfq, { name: ' named ' }, { success: false });
      expect(rfq.followUpData.vendors).toHaveLength(1);
      expect(record.call).toMatchObject({ status: 'failed', error: null });
    });
  });

  describe('recordCallOutcome()', () => {
    const baseRfq = () => ({
      followUpData: {
        vendors: [
          { vendorId: 'v1', vendorName: 'One', phone: '9000000001', call: { status: 'queued', campaignId: 'C1', attempts: 1 } },
          { id: 'v2', name: 'Two', mobile: '+91 9000000002', call: { messageId: 'C2' } },
          { vendorId: 'v3', vendorName: 'Three', mobileNumber: '9000000003' },
        ],
      },
    });

    test('returns null without an RFQ or a matching vendor', () => {
      expect(obdVoiceService.recordCallOutcome(null, {})).toBeNull();
      expect(obdVoiceService.recordCallOutcome(baseRfq(), { campaignId: 'nope' })).toBeNull();
      const empty = {};
      expect(obdVoiceService.recordCallOutcome(empty)).toBeNull();
      expect(empty.followUpData.vendors).toEqual([]);
    });

    test('matches by vendor ID and records an answered call with duration', () => {
      const rfq = baseRfq();
      const record = obdVoiceService.recordCallOutcome(rfq, { vendorId: 'v1', campaignId: 'C1', status: 'ANSWERED', duration: '30', dtmf: 1 });
      expect(record.call).toMatchObject({ status: 'answered', duration: 30, dtmf: '1', campaignId: 'C1', attempts: 1 });
      expect(record.call.answeredAt).toBeDefined();
      expect(rfq.followUpData.callStats).toEqual({ total: 2, connected: 1, avgDuration: 30 });
    });

    test('matches by campaign ID (messageId), by name and by phone', () => {
      const rfq = baseRfq();
      expect(obdVoiceService.recordCallOutcome(rfq, { vendorId: 'missing', campaignId: 'C2', status: 'busy' }).id).toBe('v2');
      expect(rfq.followUpData.vendors[1].call.campaignId).toBe('C2');
      expect(obdVoiceService.recordCallOutcome(rfq, { vendorName: 'THREE', status: 'no answer' }).vendorId).toBe('v3');
      expect(obdVoiceService.recordCallOutcome(baseRfq(), { phone: '919000000002' }).id).toBe('v2');
      const r = obdVoiceService.recordCallOutcome(baseRfq(), { phone: '9000000003', duration: 'x' });
      expect(r.call).toMatchObject({ status: 'completed', duration: undefined, campaignId: null });
    });
  });

  describe('dispatchVendorCall()', () => {
    const rfq = { id: 'rfq-d', rfqNumber: 'RFQ-D', title: 'T', buyerAccountId: 'acc' };

    test('skips a vendor without a phone number', async () => {
      expect(await obdVoiceService.dispatchVendorCall({ rfq, vendor: { id: 'v' } }))
        .toMatchObject({ success: false, status: 'skipped', tracked: false });
      expect((await obdVoiceService.dispatchVendorCall()).status).toBe('skipped');
    });

    test('does not track a call the gateway did not accept', async () => {
      process.env.OBD_TEST_LIVE = '1';
      const result = await obdVoiceService.dispatchVendorCall({ rfq, vendor: { id: 'v', phone: '9876543210' } });
      expect(result).toMatchObject({ success: false, status: 'not_configured', tracked: false });
    });

    test('stores the campaign in memory when no database is configured', async () => {
      const result = await obdVoiceService.dispatchVendorCall({ rfq, vendor: { vendorId: 'v', vendorName: 'Vee', mobile: '9876543210' }, source: 'batch' });
      expect(result).toMatchObject({ success: true, campaignId: 'obd-test-camp-id', tracked: true });
      const { campaign } = await obdVoiceService.findCallCampaign({ campaignId: 'obd-test-camp-id' });
      expect(campaign).toMatchObject({ rfq_id: 'rfq-d', vendor_id: 'v', vendor_name: 'Vee', phone: '9876543210' });
    });

    test('stores the campaign in the database when one is configured', async () => {
      const insert = jest.spyOn(obdCallQueries, 'insertCallCampaign').mockResolvedValue(true);
      const result = await obdVoiceService.dispatchVendorCall({ rfq: { rfqNumber: 'RFQ-N' }, vendor: { phone: '9876543210' } });
      expect(result.tracked).toBe(true);
      expect(insert).toHaveBeenCalledWith(expect.objectContaining({
        campaignId: 'obd-test-camp-id', rfqId: 'RFQ-N', vendorId: null, vendorName: null, buyerAccountId: null, source: 'manual',
      }));
    });

    test('still reports the call as placed when storing the campaign fails', async () => {
      jest.spyOn(obdCallQueries, 'insertCallCampaign').mockRejectedValue(new Error('db down'));
      const result = await obdVoiceService.dispatchVendorCall({ rfq, vendor: { id: 'v', name: 'N', phone: '9876543210' } });
      expect(result).toMatchObject({ success: true, tracked: false });
    });

    describe('voice file of a manual or batch call', () => {
      const rules = [
        { name: 'raised', vendorType: 'auto_matched_network', when: 'rfq_raised', delayMinutes: 0, promptId: '322752' },
        { name: 'not_dl', vendorType: 'auto_matched_network', when: 'not_downloaded', delayMinutes: 360, promptId: '322752' },
        { name: 'dl', vendorType: 'auto_matched_network', when: 'downloaded_no_quote', delayMinutes: 360, promptId: '322754' },
        { name: 'cm', vendorType: 'cm_assigned,cm_created', when: 'quote_pending', delayMinutes: 60, promptId: '322756' },
        { name: 'client', vendorType: 'buyer_uploaded', when: 'quote_pending', delayMinutes: 360, promptId: '' },
      ];
      let unlocked;
      beforeEach(() => {
        configureGateway({ OBD_CALL_RULES: JSON.stringify(rules) });
        delete process.env.OBD_DEFAULT_PROMPT_ID;
        jest.spyOn(obdCallQueries, 'insertCallCampaign').mockResolvedValue(true);
        unlocked = jest.spyOn(domainQueries, 'hasVendorUnlockedRfqInDB').mockResolvedValue(false);
      });

      test('plays the file of the reminder rule that fits the vendor now', async () => {
        let fetchMock = routeFetch();
        await obdVoiceService.dispatchVendorCall({ rfq, vendor: { id: 'v1', phone: '9000000001' } });
        expect((await sentCampaign(fetchMock)).welcomePId).toBe(322752);

        unlocked.mockResolvedValue(true);
        fetchMock = routeFetch();
        await obdVoiceService.dispatchVendorCall({ rfq, vendor: { id: 'v2', phone: '9000000002' } });
        expect((await sentCampaign(fetchMock)).welcomePId).toBe(322754);

        fetchMock = routeFetch();
        const cmRfq = { ...rfq, assignedVendors: [{ id: 'v3', inviteOrigin: 'cm_assigned' }] };
        await obdVoiceService.dispatchVendorCall({ rfq: cmRfq, vendor: { id: 'v3', phone: '9000000003' } });
        expect((await sentCampaign(fetchMock)).welcomePId).toBe(322756);
        expect(unlocked).toHaveBeenCalledTimes(2);
      });

      test('places no call when no voice file fits and no fallback is set', async () => {
        const fetchMock = routeFetch();
        const clientRfq = { ...rfq, assignedVendors: [{ id: 'v4', inviteOrigin: 'buyer_uploaded' }] };
        const result = await obdVoiceService.dispatchVendorCall({ rfq: clientRfq, vendor: { id: 'v4', phone: '9000000004' } });
        expect(result).toMatchObject({ success: false, status: 'skipped', tracked: false });
        expect(result.error).toMatch(/promptId/);
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/compose/outdial'))).toBe(false);
      });

      test('uses OBD_DEFAULT_PROMPT_ID only as a fallback, including when the rules are broken', async () => {
        process.env.OBD_DEFAULT_PROMPT_ID = '999';
        process.env.OBD_CALL_RULES = '[{"name":';
        const fetchMock = routeFetch();
        await obdVoiceService.dispatchVendorCall({ rfq, vendor: { id: 'v5', phone: '9000000005' } });
        expect((await sentCampaign(fetchMock)).welcomePId).toBe(999);
        expect(unlocked).not.toHaveBeenCalled();
      });

      test('a file passed by the scheduler wins, and an empty one means no call', async () => {
        let fetchMock = routeFetch();
        await obdVoiceService.dispatchVendorCall({ rfq, vendor: { id: 'v6', phone: '9000000006' }, promptId: '322751', source: 'scheduler' });
        expect((await sentCampaign(fetchMock)).welcomePId).toBe(322751);

        fetchMock = routeFetch();
        const result = await obdVoiceService.dispatchVendorCall({ rfq, vendor: { id: 'v7', phone: '9000000007' }, promptId: '', source: 'scheduler' });
        expect(result.status).toBe('skipped');
        expect(unlocked).not.toHaveBeenCalled();
      });

      test('a vendor without an ID is not looked up for downloads', async () => {
        const fetchMock = routeFetch();
        await obdVoiceService.dispatchVendorCall({ rfq, vendor: { phone: '9000000008' } });
        expect((await sentCampaign(fetchMock)).welcomePId).toBe(322752);
        expect(unlocked).not.toHaveBeenCalled();
      });
    });
  });

  describe('findCallCampaign() and completeCallCampaign()', () => {
    test('finds by campaign ID in the database', async () => {
      jest.spyOn(obdCallQueries, 'getCallCampaign').mockResolvedValue({ campaign_id: 'DB1' });
      expect(await obdVoiceService.findCallCampaign({ campaignId: 'DB1' })).toEqual({ campaign: { campaign_id: 'DB1' } });
    });

    test('reports an unknown campaign and a missing identifier', async () => {
      expect(await obdVoiceService.findCallCampaign({ campaignId: 'nope' })).toEqual({ campaign: null, reason: 'unknown_campaign' });
      expect(await obdVoiceService.findCallCampaign({ phone: 'abc' })).toEqual({ campaign: null, reason: 'no_identifier' });
    });

    test('matches a phone only when exactly one call to it is waiting', async () => {
      const dbRows = jest.spyOn(obdCallQueries, 'getOpenCallCampaignsForPhone');
      dbRows.mockResolvedValueOnce([{ campaign_id: 'P1' }]);
      expect((await obdVoiceService.findCallCampaign({ phone: '9876543210' })).campaign).toEqual({ campaign_id: 'P1' });

      dbRows.mockResolvedValueOnce([{ campaign_id: 'P1' }, { campaign_id: 'P2' }]);
      expect(await obdVoiceService.findCallCampaign({ phone: '9876543210' })).toEqual({ campaign: null, reason: 'ambiguous_phone' });

      dbRows.mockResolvedValue([]);
      expect(await obdVoiceService.findCallCampaign({ phone: '9876543210' })).toEqual({ campaign: null, reason: 'unknown_phone' });

      await obdVoiceService.dispatchVendorCall({ rfq: { id: 'r' }, vendor: { id: 'v', phone: '9876543299' } });
      expect((await obdVoiceService.findCallCampaign({ phone: '9876543299' })).campaign.campaign_id).toBe('obd-test-camp-id');
    });

    test('completes an in-memory campaign, or delegates to the database', async () => {
      await obdVoiceService.dispatchVendorCall({ rfq: { id: 'r' }, vendor: { id: 'v', phone: '9876543298' } });
      expect(await obdVoiceService.completeCallCampaign('obd-test-camp-id', { status: 'answered', duration: 5 })).toBe(true);
      expect((await obdVoiceService.findCallCampaign({ campaignId: 'obd-test-camp-id' })).campaign.status).toBe('answered');
      expect((await obdVoiceService.findCallCampaign({ phone: '9876543298' })).reason).toBe('unknown_phone');

      const complete = jest.spyOn(obdCallQueries, 'completeCallCampaign').mockResolvedValue(true);
      expect(await obdVoiceService.completeCallCampaign('DB9', { status: 'busy' })).toBe(true);
      expect(complete).toHaveBeenCalledWith('DB9', { status: 'busy' });
    });
  });

  describe('rfqController call webhook', () => {
    const SECRET = 'whsec_test';

    test('refuses every callback when OBD_WEBHOOK_SECRET is not set, even if other webhook secrets are', () => {
      process.env.WEBHOOK_SECRET = 'other';
      process.env.ACTION_CENTER_COMM_WEBHOOK_SECRET = 'other2';
      const res = mockRes();
      const next = jest.fn();
      rfqController.verifyCallWebhookSignature({ headers: { 'x-webhook-secret': 'other' }, body: {} }, res, next);
      expect(res.status).toHaveBeenCalledWith(503);
      expect(next).not.toHaveBeenCalled();
    });

    test('accepts the secret from headers, a Bearer token, the query string or an HMAC of the body', () => {
      process.env.OBD_WEBHOOK_SECRET = SECRET;
      const verify = rfqController.verifyCallWebhookAuthenticity;
      expect(verify({ headers: { 'x-webhook-secret': SECRET }, body: {} }).valid).toBe(true);
      expect(verify({ headers: { 'x-gateway-secret': SECRET } }).valid).toBe(true);
      expect(verify({ headers: { authorization: `Bearer ${SECRET}` }, body: {} }).valid).toBe(true);
      expect(verify({ headers: {}, query: { secret: SECRET }, body: {} }).valid).toBe(true);
      const crypto = require('crypto');
      const rawBody = '{"campaignId":"1"}';
      const hmac = crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex');
      expect(verify({ headers: { 'x-signature': hmac }, rawBody, body: {} }).valid).toBe(true);
      const hmacOfParsed = crypto.createHmac('sha256', SECRET).update('{}').digest('hex');
      expect(verify({ headers: { 'x-obd-signature': hmacOfParsed } }).valid).toBe(true);
    });

    test('rejects a missing or wrong secret and a mismatched account', () => {
      process.env.OBD_WEBHOOK_SECRET = SECRET;
      process.env.OBD_USER_ID = '500128';
      const verify = rfqController.verifyCallWebhookAuthenticity;
      expect(verify({ headers: { authorization: 'Basic x' }, body: {} })).toMatchObject({ valid: false, status: 401, error: expect.stringMatching(/Missing/) });
      expect(verify({ headers: { 'x-webhook-secret': 'wrong' }, body: {} })).toMatchObject({ valid: false, error: expect.stringMatching(/Invalid/) });
      expect(verify({ headers: { 'x-webhook-secret': SECRET }, body: { user_id: '1' } })).toMatchObject({ valid: false, error: expect.stringMatching(/account mismatch/) });
      expect(verify({ headers: { 'x-webhook-secret': SECRET }, body: { userId: '500128' } }).valid).toBe(true);

      const res = mockRes();
      rfqController.verifyCallWebhookSignature({ headers: {}, body: {} }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(401);
      const next = jest.fn();
      rfqController.verifyCallWebhookSignature({ headers: { 'x-webhook-secret': SECRET } }, mockRes(), next);
      expect(next).toHaveBeenCalled();
    });

    test('returns 400 without a phone or campaign ID', async () => {
      const res = mockRes();
      await rfqController.handleCallWebhook({ body: {} }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(400);
      const res2 = mockRes();
      await rfqController.handleCallWebhook({}, res2, jest.fn());
      expect(res2.status).toHaveBeenCalledWith(400);
    });

    test('acknowledges a callback that matches no placed call without changing anything', async () => {
      const apply = jest.spyOn(storeService, 'applyRfqCallUpdate');
      const res = mockRes();
      await rfqController.handleCallWebhook({ body: { campid: 'unknown-camp', mobile_no: '9876543210' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ updated: false, reason: 'unknown_campaign' }));
      expect(apply).not.toHaveBeenCalled();
    });

    test('updates the RFQ and vendor the campaign was placed for', async () => {
      const rfq = {
        id: 'rfq-wh-1',
        rfqNumber: 'RFQ-WH-1',
        status: 'Open',
        assignedVendors: [{ id: 'v-wh', name: 'Webhook Vendor', phone: '9876543210' }],
      };
      storeService.rfqs = [rfq];
      await obdVoiceService.dispatchVendorCall({ rfq, vendor: rfq.assignedVendors[0] });

      const res = mockRes();
      await rfqController.handleCallWebhook({
        body: { campaign_id: 'obd-test-camp-id', call_status: 'ANSWERED', call_duration: '42', keypress: '1' },
      }, res, jest.fn());

      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ updated: true, rfqNumber: 'RFQ-WH-1', status: 'answered' }));
      const stored = storeService.rfqs.find((r) => r.id === 'rfq-wh-1');
      const vendor = stored.followUpData.vendors.find((v) => v.vendorId === 'v-wh');
      expect(vendor.call).toMatchObject({ status: 'answered', duration: 42, dtmf: '1' });
      expect(storeService.getRFQById('rfq-wh-1').followUpData.callStats).toEqual({ total: 1, connected: 1, avgDuration: 42 });
    });

    test('matches by phone alone and reports updated:false when the RFQ is gone', async () => {
      jest.spyOn(obdVoiceService, 'findCallCampaign').mockResolvedValue({
        campaign: { campaign_id: 'C-GONE', rfq_id: 'rfq-gone', phone: '9876543210' },
      });
      jest.spyOn(obdVoiceService, 'completeCallCampaign').mockResolvedValue(true);
      jest.spyOn(storeService, 'applyRfqCallUpdate').mockResolvedValue(null);
      const res = mockRes();
      await rfqController.handleCallWebhook({ body: { phone: '9876543210', hangup_cause: 'busy', billing_duration: 0, dtmf_sequence: '' } }, res, jest.fn());
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ updated: false, rfqNumber: null, status: 'busy' }));
    });

    test('reads the call result from answer_status ahead of a generic status field', async () => {
      jest.spyOn(obdVoiceService, 'findCallCampaign').mockResolvedValue({
        campaign: { campaign_id: 'C-AS', rfq_id: 'rfq-as', phone: '9876543210' },
      });
      jest.spyOn(obdVoiceService, 'completeCallCampaign').mockResolvedValue(true);
      jest.spyOn(storeService, 'applyRfqCallUpdate').mockResolvedValue(null);
      const res = mockRes();
      await rfqController.handleCallWebhook({ body: { campaignId: 'C-AS', status: 'completed', answer_status: 'ANSWERED' } }, res, jest.fn());
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ status: 'answered' }));
    });

    test('passes errors to next()', async () => {
      jest.spyOn(obdVoiceService, 'findCallCampaign').mockRejectedValue(new Error('db'));
      const next = jest.fn();
      await rfqController.handleCallWebhook({ body: { campaignId: 'x' } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));
    });
  });

  describe('rfqController.initiateVendorCall()', () => {
    const admin = { role: 'admin', email: 'admin@example.com' };
    const callRfq = () => ({
      id: 'rfq-call-1',
      rfqNumber: 'RFQ-CALL-1',
      title: 'Call RFQ',
      status: 'Open',
      buyerAccountId: 'acc-1',
      assignedVendors: [
        { id: 'v-1', name: 'Vendor One', phone: '9876543210' },
        { id: 'v-nophone', name: 'No Phone' },
      ],
    });

    beforeEach(() => {
      configureGateway();
      delete process.env.OBD_TEST_LIVE;
    });

    test('refuses a missing session (401) and a vendor role (403)', async () => {
      const res = mockRes();
      await rfqController.initiateVendorCall({ params: { id: 'x' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(401);
      const res2 = mockRes();
      await rfqController.initiateVendorCall({ user: { role: 'vendor' }, params: { id: 'x' }, body: {} }, res2, jest.fn());
      expect(res2.status).toHaveBeenCalledWith(403);
    });

    test('returns 404 for an unknown RFQ', async () => {
      storeService.rfqs = [];
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: admin, params: { id: 'missing' }, body: {} }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('returns 503 with the reason when the gateway is not configured', async () => {
      storeService.rfqs = [callRfq()];
      delete process.env.OBD_LOCATION;
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: admin, params: { id: 'rfq-call-1' }, body: { vendorId: 'v-1' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json.mock.calls[0][0].error).toMatch(/OBD_LOCATION/);
    });

    test('refuses to call a number that does not belong to a vendor on the RFQ', async () => {
      storeService.rfqs = [callRfq()];
      const dispatch = jest.spyOn(obdVoiceService, 'dispatchVendorCall');
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: admin, params: { id: 'rfq-call-1' }, body: { phone: '9999999999' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(404);
      const res2 = mockRes();
      await rfqController.initiateVendorCall({ user: admin, params: { id: 'rfq-call-1' }, body: { vendorId: 'not-on-rfq', phone: '9999999999' } }, res2, jest.fn());
      expect(res2.status).toHaveBeenCalledWith(404);
      expect(dispatch).not.toHaveBeenCalled();
    });

    test('returns 400 when the vendor has no phone on record', async () => {
      storeService.rfqs = [callRfq()];
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: admin, params: { id: 'rfq-call-1' }, body: { vendorId: 'v-nophone', phone: '9999999999' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(400);
    });

    test('dials the vendor number on record, ignoring a phone in the body, and records the attempt', async () => {
      storeService.rfqs = [callRfq()];
      const dispatch = jest.spyOn(obdVoiceService, 'dispatchVendorCall');
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: admin, params: { id: 'rfq-call-1' }, body: { vendorId: 'v-1', phone: '9999999999', dtmf: '1' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, campaignId: 'obd-test-camp-id', vendorName: 'Vendor One' }));
      expect(dispatch.mock.calls[0][0].vendor.phone).toBe('9876543210');
      expect(dispatch.mock.calls[0][0].dtmf).toBe('1');
      const stored = storeService.rfqs.find((r) => r.id === 'rfq-call-1');
      const record = stored.followUpData.vendors.find((v) => v.vendorId === 'v-1');
      expect(record.call).toMatchObject({ status: 'queued', campaignId: 'obd-test-camp-id', attempts: 1 });
    });

    test('finds a roster vendor by name and takes the phone from the vendor master', async () => {
      const rfq = callRfq();
      rfq.followUpData = { vendors: [{ vendorId: 'v-net', vendorName: 'Network Vendor' }] };
      storeService.rfqs = [rfq];
      jest.spyOn(storeService, 'getVendorById').mockReturnValue({ id: 'v-net', name: 'Network Vendor', mobile: '9876500000' });
      const dispatch = jest.spyOn(obdVoiceService, 'dispatchVendorCall');
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: admin, params: { id: 'rfq-call-1' }, body: { vendorName: ' network vendor ' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(200);
      expect(dispatch.mock.calls[0][0].vendor).toMatchObject({ id: 'v-net', name: 'Network Vendor', phone: '9876500000' });
    });

    test('still reports a placed call as placed when saving it on the RFQ fails, so it is not retried', async () => {
      storeService.rfqs = [callRfq()];
      jest.spyOn(storeService, 'applyRfqCallUpdate').mockRejectedValue(new Error('db down'));
      const res = mockRes();
      const next = jest.fn();
      await rfqController.initiateVendorCall({ user: admin, params: { id: 'rfq-call-1' }, body: { vendorId: 'v-1' } }, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, recorded: false, campaignId: 'obd-test-camp-id' }));
    });

    test('returns 422 when the gateway does not accept the call', async () => {
      storeService.rfqs = [callRfq()];
      jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockResolvedValue({ success: false, status: 'failed', error: 'Line busy' });
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: admin, params: { id: 'rfq-call-1' }, body: { vendorName: 'Vendor One' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(422);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: 'Line busy', vendorName: 'Vendor One' }));
    });

    test('passes errors to next()', async () => {
      jest.spyOn(storeService, 'getRFQByIdAsync').mockRejectedValueOnce(new Error('Async error'));
      const next = jest.fn();
      await rfqController.initiateVendorCall({ user: admin, params: { id: 'x' }, body: {} }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));
    });
  });

  describe('rfqController.triggerBatchChaser() with the call channel', () => {
    const admin = { role: 'admin', email: 'admin@example.com' };
    const batchRfq = () => ({
      id: 'rfq-batch-1',
      rfqNumber: 'RFQ-BATCH-1',
      title: 'Batch RFQ',
      status: 'Open',
      assignedVendors: [
        { id: 'v-b1', name: 'Vendor 1', phone: '9876543210' },
        { id: 'v-b2', name: 'Vendor 2', mobile: '9876543211' },
        { id: 'v-b3', name: 'Vendor 3' },
      ],
    });

    beforeEach(() => {
      configureGateway();
    });

    test('places each call, reports per-vendor outcomes and records campaign IDs on the RFQ', async () => {
      storeService.rfqs = [batchRfq()];
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
      jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockImplementation(async ({ vendor, source }) => {
        expect(source).toBe('batch');
        if (vendor.id === 'v-b2') return { success: false, status: 'failed', error: 'Line busy' };
        if (vendor.id === 'v-b3') return { success: false, status: 'skipped', error: 'No phone number on record for this vendor' };
        return { success: true, status: 'sent', campaignId: 'CB-1' };
      });
      const res = mockRes();
      await rfqController.triggerBatchChaser({ user: admin, params: { id: 'rfq-batch-1' }, body: { channels: ['call'] } }, res, jest.fn());

      const body = res.json.mock.calls[0][0];
      expect(body.sentCount).toBe(1);
      expect(body.error).toBeUndefined();
      const byVendor = Object.fromEntries(body.results.map((r) => [r.vendorId, r]));
      expect(byVendor['v-b1']).toMatchObject({ status: 'sent', success: true, messageId: 'CB-1' });
      expect(byVendor['v-b2']).toMatchObject({ status: 'failed', error: 'Line busy' });
      expect(byVendor['v-b3']).toMatchObject({ status: 'skipped' });

      const stored = storeService.rfqs.find((r) => r.id === 'rfq-batch-1');
      const calls = Object.fromEntries(stored.followUpData.vendors.map((v) => [v.vendorId, v.call]));
      expect(calls['v-b1']).toMatchObject({ status: 'queued', campaignId: 'CB-1' });
      expect(calls['v-b2']).toMatchObject({ status: 'failed', error: 'Line busy' });
      expect(calls['v-b3']).toBeUndefined();
    });

    test('marks a call that throws as failed, and survives a failed save', async () => {
      storeService.rfqs = [batchRfq()];
      jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockRejectedValue(new Error(''));
      jest.spyOn(storeService, 'applyRfqCallUpdate').mockRejectedValue(new Error('db down'));
      const res = mockRes();
      await rfqController.triggerBatchChaser({ user: admin, params: { id: 'rfq-batch-1' }, body: { channels: ['call'] } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json.mock.calls[0][0].results.every((r) => r.status === 'failed' && r.error === 'Call failed')).toBe(true);
    });

    test('leaves call rows as not configured when the gateway is not configured', async () => {
      storeService.rfqs = [batchRfq()];
      delete process.env.OBD_USERNAME;
      const dispatch = jest.spyOn(obdVoiceService, 'dispatchVendorCall');
      const res = mockRes();
      await rfqController.triggerBatchChaser({ user: admin, params: { id: 'rfq-batch-1' }, body: { channels: ['call'] } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(422);
      expect(dispatch).not.toHaveBeenCalled();
    });

    test('records nothing when every vendor is skipped', async () => {
      storeService.rfqs = [batchRfq()];
      jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockResolvedValue({ success: false, status: 'skipped' });
      const apply = jest.spyOn(storeService, 'applyRfqCallUpdate');
      const res = mockRes();
      await rfqController.triggerBatchChaser({ user: admin, params: { id: 'rfq-batch-1' }, body: { channels: ['call'] } }, res, jest.fn());
      expect(apply).not.toHaveBeenCalled();
      expect(res.json.mock.calls[0][0].results.every((r) => r.status === 'skipped' && r.error === null)).toBe(true);
    });
  });

  describe('storeService.applyRfqCallUpdate()', () => {
    test('returns null for an unknown RFQ', async () => {
      storeService.rfqs = [];
      expect(await storeService.applyRfqCallUpdate('nope', jest.fn())).toBeNull();
    });

    test('mutates the stored RFQ and keeps derived call stats on later reads', async () => {
      storeService.rfqs = [{ id: 'rfq-ap', rfqNumber: 'RFQ-AP', status: 'Open', assignedVendors: [{ id: 'va', name: 'A' }] }];
      const updated = await storeService.applyRfqCallUpdate('RFQ-AP', (rfq) => {
        obdVoiceService.recordCallAttempt(rfq, { id: 'va', name: 'A' }, { success: true, campaignId: 'CA' });
      });
      expect(updated).toBe(storeService.rfqs[0]);
      expect(storeService.getRFQById('rfq-ap').followUpData.callStats).toEqual({ total: 1, connected: 0, avgDuration: null });
    });
  });

  describe('rfqChaserScheduler._dispatchCall()', () => {
    const rfq = { id: 'rfq-s', rfqNumber: 'RFQ-S', title: 'Sched' };
    const vendor = { id: 'v-s', name: 'Sched Vendor', phone: '9876543210' };

    beforeEach(() => {
      jest.spyOn(domainQueries, 'markChaserJobFiredInDB').mockResolvedValue(undefined);
      jest.spyOn(domainQueries, 'markChaserJobFailedInDB').mockResolvedValue(undefined);
      jest.spyOn(domainQueries, 'insertChaserJobInDB').mockResolvedValue(null);
    });

    test('is skipped in tests unless OBD_TEST_LIVE is set', async () => {
      expect(await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job')).toEqual({ channel: 'call', skipped: true });
    });

    test('closes the job without calling when the gateway is off, auto calls are disabled, or there is no phone', async () => {
      process.env.OBD_TEST_LIVE = '1';
      expect(await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-1')).toMatchObject({ skipped: true, reason: 'calling_not_configured' });
      configureGateway({ OBD_AUTO_REMINDER_CALLS: 'false' });
      expect(await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-2')).toMatchObject({ skipped: true, reason: 'calling_not_configured' });
      process.env.OBD_AUTO_REMINDER_CALLS = 'true';
      expect(await rfqChaserScheduler._dispatchCall(rfq, { id: 'v' }, 'job-3')).toMatchObject({ skipped: true, reason: 'no_phone' });
      expect(domainQueries.markChaserJobFiredInDB).toHaveBeenCalledTimes(3);
    });

    test('places the call and records it on the RFQ (timer path)', async () => {
      configureGateway();
      jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockResolvedValue({ success: true, status: 'sent', campaignId: 'CS-1' });
      const apply = jest.spyOn(storeService, 'applyRfqCallUpdate').mockImplementation(async (id, mutate) => {
        const target = {};
        mutate(target);
        expect(target.followUpData.vendors[0].call.campaignId).toBe('CS-1');
        return target;
      });
      const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-ok');
      expect(result).toEqual({ channel: 'call', success: true, campaignId: 'CS-1', rule: 'procucev_vendor_not_downloaded' });
      expect(apply).toHaveBeenCalledWith('rfq-s', expect.any(Function));
      expect(domainQueries.markChaserJobFiredInDB).toHaveBeenCalledWith('job-ok');
    });

    test('writes the attempt onto the cached RFQ in a cron batch', async () => {
      configureGateway();
      jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockResolvedValue({ success: false, status: 'failed', error: 'busy' });
      const apply = jest.spyOn(storeService, 'applyRfqCallUpdate');
      const cached = { rfqNumber: 'RFQ-C' };
      const options = { updatedRfqNumbers: new Set(), firedJobIds: [] };
      const result = await rfqChaserScheduler._dispatchCall(cached, vendor, 'job-c', options, 2);
      expect(result).toEqual({ channel: 'call', success: false, campaignId: undefined, rule: 'procucev_vendor_not_downloaded', error: 'busy' });
      expect(cached.followUpData.vendors[0].call).toMatchObject({ status: 'failed', error: 'busy' });
      expect(options.updatedRfqNumbers.has('RFQ-C')).toBe(true);
      expect(apply).not.toHaveBeenCalled();
      expect(domainQueries.markChaserJobFailedInDB).toHaveBeenCalledWith('job-c', 'busy', 2);
    });

    test('closes a skipped job, uses a default error, and logs a failed RFQ save', async () => {
      configureGateway();
      const dispatch = jest.spyOn(obdVoiceService, 'dispatchVendorCall');
      dispatch.mockResolvedValueOnce({ success: false, status: 'skipped' });
      await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-skip');
      expect(domainQueries.markChaserJobFiredInDB).toHaveBeenCalledWith('job-skip');

      dispatch.mockResolvedValueOnce({ success: false, status: 'failed' });
      jest.spyOn(storeService, 'applyRfqCallUpdate').mockRejectedValue(new Error('save failed'));
      await rfqChaserScheduler._dispatchCall({ rfqNumber: 'RFQ-NOID' }, vendor, 'job-f');
      expect(domainQueries.markChaserJobFailedInDB).toHaveBeenCalledWith('job-f', 'voice gateway error', 1);

      dispatch.mockResolvedValueOnce({ success: true, status: 'sent', campaignId: 'X' });
      await rfqChaserScheduler._dispatchCall(rfq, vendor, null);
    });

    test('marks the job failed when dispatch throws', async () => {
      configureGateway();
      jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockRejectedValue(new Error('boom'));
      expect(await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-x')).toEqual({ channel: 'call', success: false, error: 'boom' });
      expect(domainQueries.markChaserJobFailedInDB).toHaveBeenCalledWith('job-x', 'boom', 1);
      expect(await rfqChaserScheduler._dispatchCall(rfq, vendor, null)).toMatchObject({ success: false });
    });

    describe('OBD_CALL_RULES', () => {
      let dispatch;
      beforeEach(() => {
        configureGateway();
        dispatch = jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockResolvedValue({ success: true, status: 'sent', campaignId: 'R-1' });
        jest.spyOn(storeService, 'applyRfqCallUpdate').mockResolvedValue({});
        jest.spyOn(domainQueries, 'hasVendorUnlockedRfqInDB').mockResolvedValue(false);
        jest.spyOn(domainQueries, 'rescheduleChaserJobInDB').mockResolvedValue(true);
      });

      const longAgo = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();

      test('does not call a vendor who has already quoted', async () => {
        const quotedRfq = { ...rfq, quotes: [{ vendorId: 'v-s' }] };
        const result = await rfqChaserScheduler._dispatchCall(quotedRfq, vendor, 'chaser-RFQ-S-v-s-call', {}, 1, { createdAt: longAgo });
        expect(result).toMatchObject({ skipped: true, reason: 'quote_submitted' });
        expect(dispatch).not.toHaveBeenCalled();
      });

      test('does not call on a closed RFQ', async () => {
        const result = await rfqChaserScheduler._dispatchCall({ ...rfq, status: 'Closed' }, vendor, 'job-closed', {}, 1, { createdAt: longAgo });
        expect(result).toMatchObject({ skipped: true, reason: 'rfq_closed' });
        expect(dispatch).not.toHaveBeenCalled();
      });

      test('uses the downloaded rule and its voice file for a Procucev vendor who unlocked the RFQ, and queues the retry', async () => {
        process.env.OBD_CALL_RULES = JSON.stringify([
          { name: 'not_dl', vendorType: 'auto_matched_network', when: 'not_downloaded', delayMinutes: 360, promptId: '111', maxRetries: 0 },
          { name: 'dl_no_quote', vendorType: 'auto_matched_network', when: 'downloaded_no_quote', delayMinutes: 360, promptId: '222', maxRetries: 1, retryAfterMinutes: 30 },
        ]);
        domainQueries.hasVendorUnlockedRfqInDB.mockResolvedValue(true);
        const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'chaser-RFQ-S-v-s-call', {}, 1, { createdAt: longAgo });
        expect(result).toMatchObject({ success: true, rule: 'dl_no_quote' });
        expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ promptId: '222', source: 'scheduler' }));
        expect(domainQueries.insertChaserJobInDB).toHaveBeenCalledWith(expect.objectContaining({ id: 'chaser-RFQ-S-v-s-call-retry1', channel: 'call' }));
        const retryAt = new Date(domainQueries.insertChaserJobInDB.mock.calls[0][0].fireAt).getTime();
        expect(retryAt - Date.now()).toBeGreaterThan(29 * 60000);
        expect(retryAt - Date.now()).toBeLessThanOrEqual(30 * 60000);
      });

      test('calls a CM-invited vendor after one hour, not six', async () => {
        const cmRfq = { ...rfq, assignedVendors: [{ id: 'v-s', inviteOrigin: 'cm_assigned' }] };
        const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
        const result = await rfqChaserScheduler._dispatchCall(cmRfq, vendor, 'job-cm', {}, 1, { createdAt: twoHoursAgo });
        expect(result).toMatchObject({ success: true, rule: 'cm_invited_vendor_no_quote' });
      });

      test('moves the job when the rule delay has not passed yet', async () => {
        const justNow = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-early', {}, 1, { createdAt: justNow });
        expect(result).toMatchObject({ skipped: true, deferred: true, reason: 'rule_delay' });
        expect(domainQueries.rescheduleChaserJobInDB).toHaveBeenCalledWith('job-early', expect.any(String));
        expect(dispatch).not.toHaveBeenCalled();
      });

      test('moves the job to the next calling-hours start', async () => {
        process.env.OBD_CALL_HOURS = '00:00-00:01';
        const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-night', {}, 1, { createdAt: longAgo });
        expect(result).toMatchObject({ deferred: true, reason: 'outside_call_hours' });
        expect(dispatch).not.toHaveBeenCalled();
      });

      test('retries only after an unanswered call', async () => {
        const latest = jest.spyOn(obdVoiceService, 'getLatestCallStatus').mockResolvedValue('answered');
        let result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'chaser-RFQ-S-v-s-call-retry1');
        expect(result).toMatchObject({ skipped: true, reason: 'previous_call_answered' });
        expect(dispatch).not.toHaveBeenCalled();

        latest.mockResolvedValue('queued');
        result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'chaser-RFQ-S-v-s-call-retry1');
        expect(result).toMatchObject({ skipped: true, reason: 'previous_call_queued' });

        latest.mockResolvedValue('no_answer');
        result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'chaser-RFQ-S-v-s-call-retry1');
        expect(result).toMatchObject({ success: true });
        expect(domainQueries.insertChaserJobInDB).not.toHaveBeenCalled();

        result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'chaser-RFQ-S-v-s-call-retry2');
        expect(result).toMatchObject({ skipped: true, reason: 'retries_used' });
      });

      test('stops all automatic calls when the rules or hours are invalid', async () => {
        process.env.OBD_CALL_RULES = '[{"name":';
        expect(await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-bad')).toMatchObject({ skipped: true, reason: 'call_rules_invalid' });
        delete process.env.OBD_CALL_RULES;
        process.env.OBD_CALL_HOURS = 'evening';
        expect(await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-bad2')).toMatchObject({ skipped: true, reason: 'call_hours_invalid' });
        expect(dispatch).not.toHaveBeenCalled();
      });

      test('skips a vendor type that no enabled rule covers', async () => {
        process.env.OBD_CALL_RULES = JSON.stringify([{ name: 'cm_only', vendorType: 'cm_assigned', when: 'quote_pending', delayMinutes: 60 }]);
        const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-none', {}, 1, { createdAt: longAgo });
        expect(result).toMatchObject({ skipped: true, reason: 'no_matching_rule' });
      });

      describe('"RFQ raised" call', () => {
        const rules = [
          { name: 'procucev_raised', vendorType: 'auto_matched_network', when: 'rfq_raised', delayMinutes: 0, promptId: '322752', maxRetries: 1, retryAfterMinutes: 30 },
          { name: 'not_dl', vendorType: 'auto_matched_network', when: 'not_downloaded', delayMinutes: 360, promptId: '111', maxRetries: 0 },
          { name: 'dl_no_quote', vendorType: 'auto_matched_network', when: 'downloaded_no_quote', delayMinutes: 360, promptId: '322754', maxRetries: 0 },
        ];
        beforeEach(() => { process.env.OBD_CALL_RULES = JSON.stringify(rules); });

        test('a "-call-raised" job plays the RFQ-raised voice file and queues its own retry', async () => {
          const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'chaser-RFQ-S-v-s-call-raised', {}, 1, { createdAt: new Date().toISOString() });
          expect(result).toMatchObject({ success: true, rule: 'procucev_raised' });
          expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ promptId: '322752' }));
          expect(domainQueries.hasVendorUnlockedRfqInDB).not.toHaveBeenCalled();
          expect(domainQueries.insertChaserJobInDB).toHaveBeenCalledWith(expect.objectContaining({ id: 'chaser-RFQ-S-v-s-call-raised-retry1', channel: 'call' }));
        });

        test('the reminder job still uses the reminder rule, not the raised one', async () => {
          domainQueries.hasVendorUnlockedRfqInDB.mockResolvedValue(true);
          const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'chaser-RFQ-S-v-s-call', {}, 1, { createdAt: longAgo });
          expect(result).toMatchObject({ success: true, rule: 'dl_no_quote' });
          expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ promptId: '322754' }));
        });

        test('a raised retry is skipped once the vendor has quoted', async () => {
          jest.spyOn(obdVoiceService, 'getLatestCallStatus').mockResolvedValue('no_answer');
          const quotedRfq = { ...rfq, quotes: [{ vendorId: 'v-s' }] };
          const result = await rfqChaserScheduler._dispatchCall(quotedRfq, vendor, 'chaser-RFQ-S-v-s-call-raised-retry1');
          expect(result).toMatchObject({ skipped: true, reason: 'quote_submitted' });
          expect(dispatch).not.toHaveBeenCalled();
        });

        test('a raised job is skipped when no rfq_raised rule covers the vendor', async () => {
          process.env.OBD_CALL_RULES = JSON.stringify(rules.slice(1));
          const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'chaser-RFQ-S-v-s-call-raised', {}, 1, { createdAt: longAgo });
          expect(result).toMatchObject({ skipped: true, reason: 'no_matching_rule' });
          expect(dispatch).not.toHaveBeenCalled();
        });
      });
    });
  });
});
