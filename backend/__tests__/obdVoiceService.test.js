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
        .toMatchObject({ success: true, status: 'sent', campaignId: 'obd-test-camp-id' });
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
      expect(result).toMatchObject({ success: true, status: 'sent', campaignId: 'C-1', message: 'Campaign Created Successfully' });
      expect(result.contactResults).toEqual([{ ok: true, phone: '9876543210' }]);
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
        .toMatchObject({ success: false, status: 'failed', error: 'Insufficient credits' });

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
        campaignId: 'obd-test-camp-id:9876543210', rfqId: 'RFQ-N', vendorId: null, vendorName: null, buyerAccountId: null, source: 'manual',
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

  describe('one ICS campaign for many calls', () => {
    const rfqA = { id: 'rfq-a', rfqNumber: 'RFQ-A' };
    const rfqB = { id: 'rfq-b', rfqNumber: 'RFQ-B' };
    let insert;
    beforeEach(() => {
      configureGateway({ OBD_DEFAULT_PROMPT_ID: '' });
      insert = jest.spyOn(obdCallQueries, 'insertCallCampaign').mockResolvedValue(true);
    });

    test('puts every valid number on its own line of one campaign', async () => {
      const fetchMock = routeFetch();
      const result = await obdVoiceService.sendRfqVoiceReminder({
        promptId: '322752',
        contacts: [
          { phone: '9100000001', rfqNumber: 'RFQ-A' },
          { phone: 'abc' },
          { phone: '+91 91000-00002', rfqNumber: 'RFQ-A' },
          { phone: '9100000001', rfqNumber: 'RFQ-A' },
        ],
      });
      expect(result).toMatchObject({ success: true, campaignId: 'C-1' });
      expect(result.contactResults.map((c) => c.ok)).toEqual([true, false, true, false]);
      expect(result.contactResults[1].status).toBe('skipped');
      expect(result.contactResults[3].error).toMatch(/same campaign/);
      const campaign = await sentCampaign(fetchMock);
      expect(campaign.contactList).toBe('mobile_number\n9100000001\n9100000002');
      expect(campaign.welcomePId).toBe(322752);
      expect(campaign.campaignName).toMatch(/^RFQ_RFQ-A_/);
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/compose/outdial'))).toHaveLength(1);

      // Those numbers were just called, so an immediate second campaign leaves them out.
      const again = await obdVoiceService.sendRfqVoiceReminder({ promptId: '322752', contacts: [{ phone: '9100000001' }] });
      expect(again).toMatchObject({ success: false, status: 'throttled' });
    });

    test('writes one TTS row per number', async () => {
      const fetchMock = routeFetch();
      await obdVoiceService.sendRfqVoiceReminder({
        useTts: true,
        promptId: '7',
        campaignLabel: 'Many RFQs!',
        contacts: [{ phone: '9100000011', vendorName: 'A & B', rfqNumber: 'R1' }, { phone: '9100000012' }],
      });
      const campaign = await sentCampaign(fetchMock);
      expect(campaign.contactList).toBe('mobile_number,tts_1,tts_2\n9100000011,A  B,R1\n9100000012,Partner,RFQ');
      expect(campaign.campaignName).toMatch(/^RFQ_ManyRFQs_/);
    });

    test('a campaign with no valid number is not sent', async () => {
      const fetchMock = routeFetch();
      const result = await obdVoiceService.sendRfqVoiceReminder({ promptId: '1', contacts: [{ phone: '12' }] });
      expect(result).toMatchObject({ success: false, status: 'skipped' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await obdVoiceService.sendRfqVoiceReminder({ promptId: '1', contacts: [] }))
        .toMatchObject({ success: false, status: 'skipped', error: 'No number to call' });
    });

    test('reports the ICS hourly campaign limit as rate_limited for every number', async () => {
      routeFetch({ outdial: jsonResponse({ message: 'Campaign Hourly Limit Reached. Please try after sometime!!' }, { ok: false, status: 400 }) });
      const result = await obdVoiceService.sendRfqVoiceReminder({ promptId: '1', contacts: [{ phone: '9100000021' }, { phone: '9100000022' }] });
      expect(result).toMatchObject({ success: false, status: 'rate_limited' });
      expect(result.contactResults.every((c) => c.status === 'rate_limited')).toBe(true);
      expect(obdVoiceService.isHourlyLimitError('campaign HOURLY limit reached')).toBe(true);
      expect(obdVoiceService.isHourlyLimitError('Insufficient credits')).toBe(false);
      expect(obdVoiceService.isHourlyLimitError(undefined)).toBe(false);
    });

    test('campaign-level problems apply to every number', async () => {
      configureGateway({ OBD_USER_ID: '' });
      routeFetch({ login: jsonResponse({ token: 'tok' }) });
      let result = await obdVoiceService.sendRfqVoiceReminder({ promptId: '1', contacts: [{ phone: '9100000031' }, { phone: 'x' }] });
      expect(result.status).toBe('not_configured');
      expect(result.contactResults.map((c) => c.status)).toEqual(['not_configured', 'skipped']);

      delete process.env.OBD_USERNAME;
      result = await obdVoiceService.sendRfqVoiceReminder({ contacts: [{ phone: '9100000032' }] });
      expect(result.contactResults[0]).toMatchObject({ ok: false, status: 'not_configured' });
    });

    test('dispatchVendorCalls stores one row per vendor, keyed by campaign and phone', async () => {
      const fetchMock = routeFetch({ outdial: jsonResponse({ campaignId: 'C-77' }) });
      const results = await obdVoiceService.dispatchVendorCalls([
        { rfq: rfqA, vendor: { id: 'v1', name: 'One', phone: '9100000041' } },
        { rfq: rfqB, vendor: { vendorId: 'v2', vendorName: 'Two', mobile: '9100000042' } },
        { rfq: rfqA, vendor: { id: 'v3' } },
        { rfq: rfqA, vendor: { id: 'v4', phone: '9100000041' } },
      ], { source: 'scheduler', promptId: '322758' });
      expect(results.map((r) => r.status)).toEqual(['sent', 'sent', 'skipped', 'skipped']);
      expect(results[0]).toMatchObject({ success: true, campaignId: 'C-77', tracked: true });
      expect(results[3].error).toMatch(/same campaign/);
      expect(insert.mock.calls.map(([row]) => [row.campaignId, row.vendorId, row.rfqNumber, row.source])).toEqual([
        ['C-77:9100000041', 'v1', 'RFQ-A', 'scheduler'],
        ['C-77:9100000042', 'v2', 'RFQ-B', 'scheduler'],
      ]);
      const campaign = await sentCampaign(fetchMock);
      expect(campaign.campaignName).toMatch(/^RFQ_RFQ-REMINDERS_/);
    });

    test('dispatchVendorCalls reports a refused campaign on every vendor', async () => {
      routeFetch({ outdial: jsonResponse({ message: 'Campaign Hourly Limit Reached' }, { ok: false, status: 400 }) });
      const results = await obdVoiceService.dispatchVendorCalls([
        { rfq: rfqA, vendor: { id: 'v1', phone: '9100000051' } },
        { rfq: rfqA, vendor: { id: 'v2', phone: '9100000052' } },
      ], { promptId: '1' });
      expect(results.every((r) => r.status === 'rate_limited' && r.tracked === false)).toBe(true);
      expect(insert).not.toHaveBeenCalled();
      expect(await obdVoiceService.dispatchVendorCalls([{ vendor: { phone: '9100000053' } }])).toEqual([
        expect.objectContaining({ status: 'skipped' }),
      ]);
      expect(await obdVoiceService.dispatchVendorCalls()).toEqual([]);
    });

    test('a call that cannot be stored is placed but not tracked', async () => {
      routeFetch();
      insert.mockRejectedValue(new Error('db down'));
      const [result] = await obdVoiceService.dispatchVendorCalls([{ rfq: rfqA, vendor: { id: 'v1', phone: '9100000061' } }], { promptId: '1' });
      expect(result).toMatchObject({ success: true, tracked: false });
    });

    test('dispatchVendorCallsGrouped sends one campaign per voice file, split at the size limit', async () => {
      configureGateway({
        OBD_DEFAULT_PROMPT_ID: '',
        OBD_MAX_CONTACTS_PER_CAMPAIGN: '2',
        OBD_CALL_RULES: JSON.stringify([
          { name: 'cm', vendorType: 'cm_assigned', when: 'quote_pending', delayMinutes: 60, promptId: '322756' },
          { name: 'client', vendorType: 'buyer_uploaded', when: 'quote_pending', delayMinutes: 360, promptId: '322758' },
        ]),
      });
      const rfq = {
        id: 'rfq-g', rfqNumber: 'RFQ-G',
        assignedVendors: ['c1', 'c2', 'c3'].map((id) => ({ id, inviteOrigin: 'cm_assigned' }))
          .concat([{ id: 'b1', inviteOrigin: 'buyer_uploaded' }]),
      };
      let n = 0;
      const fetchMock = routeFetch({ outdial: () => jsonResponse({ campaignId: `G-${++n}` }) });
      const results = await obdVoiceService.dispatchVendorCallsGrouped([
        { rfq, vendor: { id: 'c1', phone: '9100000071' } },
        { rfq, vendor: { id: 'b1', phone: '9100000072' } },
        { rfq, vendor: { id: 'c2', phone: '9100000073' } },
        { rfq, vendor: { id: 'c3', phone: '9100000074' } },
        { rfq, vendor: { id: 'x1', phone: '9100000075' }, promptId: '322751' },
      ], { source: 'batch' });
      const campaigns = fetchMock.mock.calls
        .filter(([url]) => String(url).includes('/compose/outdial'))
        .map(([, init]) => JSON.parse(init.body.get('campaign')));
      expect(campaigns.map((c) => [c.welcomePId, c.contactList.split('\n').length - 1])).toEqual([
        [322756, 2], [322756, 1], [322758, 1], [322751, 1],
      ]);
      expect(results.map((r) => r.campaignId)).toEqual(['G-1', 'G-3', 'G-1', 'G-2', 'G-4']);
      expect(obdVoiceService.OBD_CONFIG.MAX_CONTACTS_PER_CAMPAIGN).toBe(2);
      process.env.OBD_MAX_CONTACTS_PER_CAMPAIGN = '5000';
      expect(obdVoiceService.OBD_CONFIG.MAX_CONTACTS_PER_CAMPAIGN).toBe(1000);
      delete process.env.OBD_MAX_CONTACTS_PER_CAMPAIGN;
      expect(obdVoiceService.OBD_CONFIG.MAX_CONTACTS_PER_CAMPAIGN).toBe(100);
    });

    test('dispatchVendorCallsGrouped marks a group that throws as failed', async () => {
      jest.spyOn(obdCallQueries, 'insertCallCampaign').mockImplementation(() => { throw new Error('unexpected'); });
      jest.spyOn(obdVoiceService, 'cleanPhoneNumber');
      const items = [{ rfq: rfqA, vendor: { id: 'v1', phone: '9100000081' }, promptId: '1' }];
      Object.defineProperty(items[0], 'vendor', { get() { throw new Error('bad vendor'); } });
      const results = await obdVoiceService.dispatchVendorCallsGrouped(items);
      expect(results[0]).toMatchObject({ success: false, status: 'failed', error: 'bad vendor' });
      expect(await obdVoiceService.dispatchVendorCallsGrouped()).toEqual([]);
    });

    test('dispatchVendorCallsGrouped fails only the vendor whose voice file cannot be chosen', async () => {
      configureGateway({ OBD_DEFAULT_PROMPT_ID: '' });
      routeFetch({ outdial: () => jsonResponse({ campaignId: 'V-1' }) });
      const broken = { vendor: { id: 'v-bad', phone: '9100000091' } };
      Object.defineProperty(broken, 'rfq', { get() { throw new Error('rule lookup failed'); } });
      const results = await obdVoiceService.dispatchVendorCallsGrouped([
        broken,
        { rfq: rfqA, vendor: { id: 'v-ok', phone: '9100000092' }, promptId: '322751' },
      ]);
      expect(results[0]).toMatchObject({ success: false, status: 'failed', error: 'rule lookup failed' });
      expect(results[1]).toMatchObject({ success: true, campaignId: 'V-1' });
    });

    test('normalizeCallResults always returns one outcome object per vendor', () => {
      const ok = { success: true, campaignId: 'C-1' };
      expect(obdVoiceService.normalizeCallResults([ok], 3)).toEqual([
        ok,
        { success: false, status: 'failed', error: 'No result returned for this call', tracked: false },
        { success: false, status: 'failed', error: 'No result returned for this call', tracked: false },
      ]);
      expect(obdVoiceService.normalizeCallResults({ not: 'an array' }, 1, 'Call failed')).toEqual([
        { success: false, status: 'failed', error: 'Call failed', tracked: false },
      ]);
      expect(obdVoiceService.normalizeCallResults([null, 'x'], 2).every((r) => r.success === false)).toBe(true);
      expect(obdVoiceService.normalizeCallResults(undefined, 0)).toEqual([]);
    });

    test('callRowId and icsCampaignIdOf', () => {
      expect(obdVoiceService.callRowId('C1', '+91 91000 00001')).toBe('C1:9100000001');
      expect(obdVoiceService.icsCampaignIdOf('C1:9100000001')).toBe('C1');
      expect(obdVoiceService.icsCampaignIdOf('C1')).toBe('C1');
      expect(obdVoiceService.icsCampaignIdOf(null)).toBe('');
    });

    test('a callback finds the right vendor in a shared campaign by phone', async () => {
      const rows = {
        'C-5:9100000091': { campaign_id: 'C-5:9100000091', vendor_id: 'v1' },
        OLD: { campaign_id: 'OLD', vendor_id: 'v-old' },
      };
      jest.spyOn(obdCallQueries, 'getCallCampaign').mockImplementation(async (id) => rows[id] || null);
      const list = jest.spyOn(obdCallQueries, 'getCallsForCampaign').mockResolvedValue([]);
      expect((await obdVoiceService.findCallCampaign({ campaignId: 'C-5', phone: '919100000091' })).campaign.vendor_id).toBe('v1');
      expect((await obdVoiceService.findCallCampaign({ campaignId: 'OLD', phone: '9100000099' })).campaign.vendor_id).toBe('v-old');
      expect(await obdVoiceService.findCallCampaign({ campaignId: 'C-5', phone: '9100000092' })).toEqual({ campaign: null, reason: 'unknown_campaign' });

      list.mockResolvedValue([rows['C-5:9100000091']]);
      expect((await obdVoiceService.findCallCampaign({ campaignId: 'C-5' })).campaign.vendor_id).toBe('v1');
      list.mockResolvedValue([rows['C-5:9100000091'], { campaign_id: 'C-5:9100000093' }]);
      expect(await obdVoiceService.findCallCampaign({ campaignId: 'C-5' })).toEqual({ campaign: null, reason: 'ambiguous_campaign' });
    });

    test('a callback finds an in-memory call of a shared campaign', async () => {
      insert.mockResolvedValue(false);
      routeFetch({ outdial: jsonResponse({ campaignId: 'MEM-1' }) });
      await obdVoiceService.dispatchVendorCalls([
        { rfq: rfqA, vendor: { id: 'm1', phone: '9100000101' } },
        { rfq: rfqA, vendor: { id: 'm2', phone: '9100000102' } },
      ], { promptId: '1' });
      jest.spyOn(obdCallQueries, 'getCallCampaign').mockResolvedValue(null);
      jest.spyOn(obdCallQueries, 'getCallsForCampaign').mockResolvedValue([]);
      expect((await obdVoiceService.findCallCampaign({ campaignId: 'MEM-1', phone: '9100000102' })).campaign.vendor_id).toBe('m2');
      expect((await obdVoiceService.findCallCampaign({ campaignId: 'MEM-1' })).reason).toBe('ambiguous_campaign');
    });
  });

  describe('getCallsToPhoneSince()', () => {
    test('reads stored calls, or in-memory ones without storage', async () => {
      const read = jest.spyOn(obdCallQueries, 'getCallsForPhoneSince').mockResolvedValue([{ campaign_id: 'A:9100000501' }]);
      expect(await obdVoiceService.getCallsToPhoneSince('+91 91000 00501', '2026-01-01T00:00:00.000Z')).toEqual([{ campaign_id: 'A:9100000501' }]);
      expect(read).toHaveBeenCalledWith('9100000501', '2026-01-01T00:00:00.000Z');
      expect(await obdVoiceService.getCallsToPhoneSince('x', '2026-01-01')).toEqual([]);
      expect(await obdVoiceService.getCallsToPhoneSince('9100000501', '')).toEqual([]);

      configureGateway();
      routeFetch({ outdial: jsonResponse({ campaignId: 'MEM-P' }) });
      jest.spyOn(obdCallQueries, 'insertCallCampaign').mockResolvedValue(false);
      await obdVoiceService.dispatchVendorCall({ rfq: { id: 'r', rfqNumber: 'R' }, vendor: { id: 'v', phone: '9100000502' }, promptId: '1' });
      read.mockResolvedValue([]);
      const rows = await obdVoiceService.getCallsToPhoneSince('9100000502', '2000-01-01T00:00:00.000Z');
      expect(rows.map((r) => r.campaign_id)).toEqual(['MEM-P:9100000502']);
      expect(await obdVoiceService.getCallsToPhoneSince('9100000502', '2999-01-01T00:00:00.000Z')).toEqual([]);
    });
  });

  describe('getCampaignsCreatedSince()', () => {
    test('counts each ICS campaign once and finds the oldest', async () => {
      jest.spyOn(obdCallQueries, 'getCallsCreatedSince').mockResolvedValue([
        { campaign_id: 'A:9100000801', created_at: '2026-12-09T08:00:00.000Z' },
        { campaign_id: 'A:9100000802', created_at: '2026-12-09T07:59:00.000Z' },
        { campaign_id: 'OLD', created_at: '2026-12-09T08:10:00.000Z' },
        { campaign_id: '', created_at: '2026-12-09T08:10:00.000Z' },
        { campaign_id: 'BAD', created_at: 'x' },
      ]);
      const r = await obdVoiceService.getCampaignsCreatedSince('2026-12-09T07:30:00.000Z');
      expect(r).toEqual({ count: 2, oldestAt: new Date('2026-12-09T07:59:00.000Z') });
      obdCallQueries.getCallsCreatedSince.mockResolvedValue([]);
      expect(await obdVoiceService.getCampaignsCreatedSince('2999-01-01T00:00:00.000Z')).toEqual({ count: 0, oldestAt: null });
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
      expect((await obdVoiceService.findCallCampaign({ phone: '9876543299' })).campaign.campaign_id).toBe('obd-test-camp-id:9876543299');
    });

    test('completes an in-memory campaign, or delegates to the database', async () => {
      await obdVoiceService.dispatchVendorCall({ rfq: { id: 'r' }, vendor: { id: 'v', phone: '9876543298' } });
      expect(await obdVoiceService.completeCallCampaign('obd-test-camp-id:9876543298', { status: 'answered', duration: 5 })).toBe(true);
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
    const cm = { role: 'category_manager', email: 'cm@example.com' };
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

    test.each(['admin', 'vendor'])('only buyers and category managers may place a manual call: %s gets 403 and nothing is dialled', async (role) => {
      storeService.rfqs = [callRfq()];
      const dial = jest.spyOn(obdVoiceService, 'dispatchVendorCall');
      const res = mockRes();
      await rfqController.initiateVendorCall(
        { user: { role, email: `${role}@example.com` }, params: { id: 'rfq-call-1' }, body: { vendorId: 'v-1' } },
        res,
        jest.fn()
      );
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ success: false, error: 'Only buyers and category managers can place calls to vendors.' });
      expect(dial).not.toHaveBeenCalled();
    });

    test('a buyer is not refused by the role check', async () => {
      storeService.rfqs = [callRfq()];
      const res = mockRes();
      await rfqController.initiateVendorCall(
        { user: { role: 'buyer', email: 'buyer@example.com' }, params: { id: 'rfq-call-1' }, body: { vendorId: 'v-1' } },
        res,
        jest.fn()
      );
      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    test.each(['Closed', 'Expired', 'PO Generated', 'Awarded', 'Cancelled'])('a %s RFQ gets 400 closed and nothing is dialled', async (status) => {
      storeService.rfqs = [{ ...callRfq(), status }];
      const dial = jest.spyOn(obdVoiceService, 'dispatchVendorCall');
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: cm, params: { id: 'rfq-call-1' }, body: { vendorId: 'v-1' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ success: false, closed: true, error: 'This RFQ is closed, so the vendor was not called.' });
      expect(dial).not.toHaveBeenCalled();
    });

    test('refuses with 409 a vendor whose phone was already called today, and dials nothing', async () => {
      storeService.rfqs = [callRfq()];
      const since = jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockResolvedValue([{ status: 'no_answer', created_at: new Date().toISOString() }]);
      const dial = jest.spyOn(obdVoiceService, 'dispatchVendorCall');
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: cm, params: { id: 'rfq-call-1' }, body: { vendorId: 'v-1' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        success: false,
        alreadyCalledToday: true,
        error: 'This vendor was already called today. The next call can be placed tomorrow.',
      });
      expect(dial).not.toHaveBeenCalled();
      // Counted from the start of today (IST), for the vendor's own number.
      const [phone, sinceIso] = since.mock.calls[0];
      expect(phone).toMatch(/9876543210$/);
      expect(sinceIso).toBe(require('../src/services/obdCallRules').startOfCallDay(new Date()).toISOString());
    });

    test('refuses with 503 when today\'s calls cannot be read, and dials nothing', async () => {
      storeService.rfqs = [callRfq()];
      jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockRejectedValue(new Error('d1 down'));
      const dial = jest.spyOn(obdVoiceService, 'dispatchVendorCall');
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: cm, params: { id: 'rfq-call-1' }, body: { vendorId: 'v-1' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(503);
      expect(dial).not.toHaveBeenCalled();
    });

    test('places the call when the vendor has no call today', async () => {
      storeService.rfqs = [callRfq()];
      jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockResolvedValue([]);
      jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockResolvedValue({ success: true, status: 'sent', campaignId: 'C-T1' });
      jest.spyOn(storeService, 'applyRfqCallUpdate').mockResolvedValue(undefined);
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: cm, params: { id: 'rfq-call-1' }, body: { vendorId: 'v-1' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(200);
      expect(obdVoiceService.dispatchVendorCall).toHaveBeenCalledTimes(1);
    });

    test('returns 404 for an unknown RFQ', async () => {
      storeService.rfqs = [];
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: cm, params: { id: 'missing' }, body: {} }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('returns 503 with the reason when the gateway is not configured', async () => {
      storeService.rfqs = [callRfq()];
      delete process.env.OBD_LOCATION;
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: cm, params: { id: 'rfq-call-1' }, body: { vendorId: 'v-1' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json.mock.calls[0][0].error).toMatch(/OBD_LOCATION/);
    });

    test('refuses to call a number that does not belong to a vendor on the RFQ', async () => {
      storeService.rfqs = [callRfq()];
      const dispatch = jest.spyOn(obdVoiceService, 'dispatchVendorCall');
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: cm, params: { id: 'rfq-call-1' }, body: { phone: '9999999999' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(404);
      const res2 = mockRes();
      await rfqController.initiateVendorCall({ user: cm, params: { id: 'rfq-call-1' }, body: { vendorId: 'not-on-rfq', phone: '9999999999' } }, res2, jest.fn());
      expect(res2.status).toHaveBeenCalledWith(404);
      expect(dispatch).not.toHaveBeenCalled();
    });

    test('returns 400 when the vendor has no phone on record', async () => {
      storeService.rfqs = [callRfq()];
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: cm, params: { id: 'rfq-call-1' }, body: { vendorId: 'v-nophone', phone: '9999999999' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(400);
    });

    test('dials the vendor number on record, ignoring a phone in the body, and records the attempt', async () => {
      storeService.rfqs = [callRfq()];
      const dispatch = jest.spyOn(obdVoiceService, 'dispatchVendorCall');
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: cm, params: { id: 'rfq-call-1' }, body: { vendorId: 'v-1', phone: '9999999999', dtmf: '1' } }, res, jest.fn());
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
      await rfqController.initiateVendorCall({ user: cm, params: { id: 'rfq-call-1' }, body: { vendorName: ' network vendor ' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(200);
      expect(dispatch.mock.calls[0][0].vendor).toMatchObject({ id: 'v-net', name: 'Network Vendor', phone: '9876500000' });
    });

    test('still reports a placed call as placed when saving it on the RFQ fails, so it is not retried', async () => {
      storeService.rfqs = [callRfq()];
      jest.spyOn(storeService, 'applyRfqCallUpdate').mockRejectedValue(new Error('db down'));
      const res = mockRes();
      const next = jest.fn();
      await rfqController.initiateVendorCall({ user: cm, params: { id: 'rfq-call-1' }, body: { vendorId: 'v-1' } }, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, recorded: false, campaignId: 'obd-test-camp-id' }));
    });

    test('returns 422 when the gateway does not accept the call', async () => {
      storeService.rfqs = [callRfq()];
      jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockResolvedValue({ success: false, status: 'failed', error: 'Line busy' });
      const res = mockRes();
      await rfqController.initiateVendorCall({ user: cm, params: { id: 'rfq-call-1' }, body: { vendorName: 'Vendor One' } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(422);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: 'Line busy', vendorName: 'Vendor One' }));
    });

    test('resolves masked "Procucev Verified Vendor #<N>" label for Mode 2 and Mode 3 buyer calls', async () => {
      const rfq3 = callRfq();
      rfq3.sourcingMode = 'mode_3';
      storeService.rfqs = [rfq3];
      const dispatchSpy = jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockResolvedValue({
        success: true,
        status: 'sent',
        campaignId: 'camp-masked-1',
      });
      const res3 = mockRes();
      await rfqController.initiateVendorCall(
        { user: cm, params: { id: 'rfq-call-1' }, body: { vendorName: 'Procucev Verified Vendor #1' } },
        res3,
        jest.fn()
      );
      expect(res3.status).toHaveBeenCalledWith(200);
      expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({
        vendor: expect.objectContaining({ id: 'v-1', phone: '9876543210' }),
      }));

      // Mode 2 skips assignedVendors confidential entries and numbers from followUpData.vendors
      const rfq2 = {
        id: 'rfq-call-m2',
        rfqNumber: 'RFQ-CALL-M2',
        title: 'Mode 2 Call RFQ',
        status: 'Quotes Pending',
        sourcingMode: 'mode_2',
        assignedVendors: [
          { id: 'v-m2-assigned', name: 'Hidden Assigned Network', source: 'procucev_network', phone: '9876500001' },
        ],
        followUpData: {
          vendors: [
            { id: 'v-m2-roster', vendorName: 'Network Roster Vendor', source: 'procucev_network', phone: '9876500002' },
          ],
        },
      };
      storeService.rfqs = [rfq2];
      dispatchSpy.mockClear();
      const res2 = mockRes();
      await rfqController.initiateVendorCall(
        { user: cm, params: { id: 'rfq-call-m2' }, body: { vendorName: 'Procucev Verified Vendor #1' } },
        res2,
        jest.fn()
      );
      expect(res2.status).toHaveBeenCalledWith(200);
      expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({
        vendor: expect.objectContaining({ id: 'v-m2-roster', phone: '9876500002' }),
      }));

      // Skips buyer-owned vendor, falls back to DB for missing phone, and 404s when index is out of bounds
      const rfqFallback = {
        id: 'rfq-call-fb',
        rfqNumber: 'RFQ-CALL-FB',
        title: 'Fallback Call RFQ',
        status: 'Quotes Pending',
        sourcingMode: 'mode_3',
        assignedVendors: [
          { id: 'v-own', name: 'Buyer Own', source: 'buyer_uploaded', isOwnVendor: true, phone: '9876500003' },
          { id: 'v-nophone', source: 'procucev_network' },
        ],
        followUpData: { vendors: [] },
      };
      storeService.rfqs = [rfqFallback];
      const dbSpy = jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce({
        id: 'v-nophone',
        name: 'DB Vendor Name',
        mobile: '9876500004',
      });
      dispatchSpy.mockClear();
      const resFb = mockRes();
      await rfqController.initiateVendorCall(
        { user: cm, params: { id: 'rfq-call-fb' }, body: { vendorName: 'Procucev Verified Vendor #1' } },
        resFb,
        jest.fn()
      );
      expect(dbSpy).toHaveBeenCalledWith('v-nophone', 'all');
      expect(resFb.status).toHaveBeenCalledWith(200);
      expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({
        vendor: expect.objectContaining({ id: 'v-nophone', name: 'DB Vendor Name', phone: '9876500004' }),
      }));

      const res404 = mockRes();
      await rfqController.initiateVendorCall(
        { user: cm, params: { id: 'rfq-call-fb' }, body: { vendorName: 'Procucev Verified Vendor #99' } },
        res404,
        jest.fn()
      );
      expect(res404.status).toHaveBeenCalledWith(404);

      // Express Mode bypasses the 1-call-per-day limit on manual calls
      jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockResolvedValue([{ campaign_id: 'c-prev', created_at: new Date().toISOString() }]);
      storeService.rfqs = [{ ...rfqFallback, id: 'rfq-call-express', rfqNumber: 'RFQ-CALL-EXPRESS', notificationMode: 'fast', assignedVendors: [{ id: 'v-1', name: 'Express V', phone: '9876543210' }] }];
      const resExpress = mockRes();
      await rfqController.initiateVendorCall(
        { user: cm, params: { id: 'rfq-call-express' }, body: { vendorId: 'v-1' } },
        resExpress,
        jest.fn()
      );
      expect(resExpress.status).toHaveBeenCalledWith(200);
    });

    test('passes errors to next()', async () => {
      jest.spyOn(storeService, 'getRFQByIdAsync').mockRejectedValueOnce(new Error('Async error'));
      const next = jest.fn();
      await rfqController.initiateVendorCall({ user: cm, params: { id: 'x' }, body: {} }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));
    });
  });

  describe('rfqController.triggerBatchChaser() with the call channel', () => {
    const cm = { role: 'category_manager', email: 'cm@example.com' };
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

    test.each(['admin'])('a %s may not include the call channel: 403, and nothing is sent on any channel', async (role) => {
      storeService.rfqs = [batchRfq()];
      const grouped = jest.spyOn(obdVoiceService, 'dispatchVendorCallsGrouped');
      const batch = jest.spyOn(storeService, 'triggerBatchChaser');
      const res = mockRes();
      await rfqController.triggerBatchChaser(
        { user: { role, email: `${role}@example.com` }, params: { id: 'rfq-batch-1' }, body: { channels: ['call', 'sms'] } },
        res,
        jest.fn()
      );
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ success: false, error: 'Only buyers and category managers can place calls to vendors.' });
      expect(batch).not.toHaveBeenCalled();
      expect(grouped).not.toHaveBeenCalled();
    });

    test('a closed RFQ refuses a batch with the call channel: 400 closed, nothing sent on any channel', async () => {
      storeService.rfqs = [{ ...batchRfq(), status: 'Closed' }];
      const grouped = jest.spyOn(obdVoiceService, 'dispatchVendorCallsGrouped');
      const batch = jest.spyOn(storeService, 'triggerBatchChaser');
      const res = mockRes();
      await rfqController.triggerBatchChaser({ user: cm, params: { id: 'rfq-batch-1' }, body: { channels: ['call', 'sms'] } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ success: false, closed: true, error: 'This RFQ is closed, so the vendor was not called.' });
      expect(batch).not.toHaveBeenCalled();
      expect(grouped).not.toHaveBeenCalled();
    });

    test('places each call, reports per-vendor outcomes and records campaign IDs on the RFQ', async () => {
      storeService.rfqs = [batchRfq()];
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
      const grouped = jest.spyOn(obdVoiceService, 'dispatchVendorCallsGrouped').mockImplementation(async (items, { source }) => {
        expect(source).toBe('batch');
        return items.map(({ vendor }) => {
          if (vendor.id === 'v-b2') return { success: false, status: 'failed', error: 'Line busy' };
          if (vendor.id === 'v-b3') return { success: false, status: 'skipped', error: 'No phone number on record for this vendor' };
          return { success: true, status: 'sent', campaignId: 'CB-1' };
        });
      });
      const res = mockRes();
      await rfqController.triggerBatchChaser({ user: cm, params: { id: 'rfq-batch-1' }, body: { channels: ['call'] } }, res, jest.fn());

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
      // All three vendors went to the gateway in one grouped request.
      expect(grouped).toHaveBeenCalledTimes(1);
      expect(grouped.mock.calls[0][0]).toHaveLength(3);
    });

    test('skips a vendor already called today and calls the rest', async () => {
      storeService.rfqs = [batchRfq()];
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
      jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockImplementation(async (phone) => (
        String(phone).endsWith('9876543210') ? [{ status: 'answered', created_at: new Date().toISOString() }] : []
      ));
      const grouped = jest.spyOn(obdVoiceService, 'dispatchVendorCallsGrouped').mockImplementation(async (items) => (
        items.map(({ vendor }) => (vendor.id === 'v-b3'
          ? { success: false, status: 'skipped', error: 'No phone number on record for this vendor' }
          : { success: true, status: 'sent', campaignId: 'CB-2' }))
      ));
      const res = mockRes();
      await rfqController.triggerBatchChaser({ user: cm, params: { id: 'rfq-batch-1' }, body: { channels: ['call'] } }, res, jest.fn());

      const body = res.json.mock.calls[0][0];
      const byVendor = Object.fromEntries(body.results.map((r) => [r.vendorId, r]));
      expect(byVendor['v-b1']).toMatchObject({
        status: 'skipped',
        error: 'This vendor was already called today. The next call can be placed tomorrow.',
      });
      expect(byVendor['v-b2']).toMatchObject({ status: 'sent', success: true });
      expect(body.sentCount).toBe(1);
      expect(grouped.mock.calls[0][0].map(({ vendor }) => vendor.id)).toEqual(['v-b2', 'v-b3']);
    });

    test('says the vendor was already called today when that is why a call-only batch sent nothing', async () => {
      storeService.rfqs = [{ ...batchRfq(), assignedVendors: [{ id: 'v-b1', name: 'Vendor 1', phone: '9876543210' }] }];
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
      jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockResolvedValue([{ status: 'answered', created_at: new Date().toISOString() }]);
      const grouped = jest.spyOn(obdVoiceService, 'dispatchVendorCallsGrouped');
      const res = mockRes();
      await rfqController.triggerBatchChaser({ user: cm, params: { id: 'rfq-batch-1' }, body: { channels: ['call'] } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(422);
      expect(res.json.mock.calls[0][0].error).toBe('This vendor was already called today. The next call can be placed tomorrow.');
      expect(grouped).not.toHaveBeenCalled();
    });

    test('calls a phone shared by two vendors of the batch only once', async () => {
      storeService.rfqs = [{
        ...batchRfq(),
        assignedVendors: [
          { id: 'v-s1', name: 'Shared 1', phone: '9876543212' },
          { id: 'v-s2', name: 'Shared 2', phone: '+91 98765 43212' },
        ],
      }];
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
      jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockResolvedValue([]);
      const grouped = jest.spyOn(obdVoiceService, 'dispatchVendorCallsGrouped').mockImplementation(async (items) => (
        items.map(() => ({ success: true, status: 'sent', campaignId: 'CB-3' }))
      ));
      const res = mockRes();
      await rfqController.triggerBatchChaser({ user: cm, params: { id: 'rfq-batch-1' }, body: { channels: ['call'] } }, res, jest.fn());

      expect(grouped.mock.calls[0][0].map(({ vendor }) => vendor.id)).toEqual(['v-s1']);
      const byVendor = Object.fromEntries(res.json.mock.calls[0][0].results.map((r) => [r.vendorId, r]));
      expect(byVendor['v-s2']).toMatchObject({ status: 'skipped' });
    });

    test('marks a call that throws as failed, and survives a failed save', async () => {
      storeService.rfqs = [batchRfq()];
      jest.spyOn(obdVoiceService, 'dispatchVendorCallsGrouped').mockRejectedValue(new Error(''));
      jest.spyOn(storeService, 'applyRfqCallUpdate').mockRejectedValue(new Error('db down'));
      const res = mockRes();
      await rfqController.triggerBatchChaser({ user: cm, params: { id: 'rfq-batch-1' }, body: { channels: ['call'] } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json.mock.calls[0][0].results.every((r) => r.status === 'failed' && r.error === 'Call failed')).toBe(true);
    });

    test('a malformed result from the gateway layer fails the rows instead of throwing', async () => {
      storeService.rfqs = [batchRfq()];
      jest.spyOn(obdVoiceService, 'dispatchVendorCallsGrouped').mockResolvedValue({ unexpected: true });
      const res = mockRes();
      const next = jest.fn();
      await rfqController.triggerBatchChaser({ user: cm, params: { id: 'rfq-batch-1' }, body: { channels: ['call'] } }, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json.mock.calls[0][0].results.every((r) => r.status === 'failed' && r.error === 'Call failed')).toBe(true);
    });

    test('one call record that throws does not drop the campaign IDs of the others', async () => {
      storeService.rfqs = [batchRfq()];
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
      jest.spyOn(obdVoiceService, 'dispatchVendorCallsGrouped').mockImplementation(async (items) => items.map(({ vendor }) => ({
        success: true, status: 'sent', campaignId: `CB-${vendor.id}`,
      })));
      const realRecord = obdVoiceService.recordCallAttempt;
      jest.spyOn(obdVoiceService, 'recordCallAttempt').mockImplementation((stored, vendor, callRes) => {
        if (vendor.id === 'v-b1') throw new Error('bad record');
        return realRecord(stored, vendor, callRes);
      });
      const res = mockRes();
      await rfqController.triggerBatchChaser({ user: cm, params: { id: 'rfq-batch-1' }, body: { channels: ['call'] } }, res, jest.fn());
      expect(res.json.mock.calls[0][0].sentCount).toBe(3);
      const stored = storeService.rfqs.find((r) => r.id === 'rfq-batch-1');
      const calls = Object.fromEntries(stored.followUpData.vendors.map((v) => [v.vendorId, v.call]));
      expect(calls['v-b1']).toBeUndefined();
      expect(calls['v-b2']).toMatchObject({ status: 'queued', campaignId: 'CB-v-b2' });
      expect(calls['v-b3']).toMatchObject({ status: 'queued', campaignId: 'CB-v-b3' });
    });

    test('leaves call rows as not configured when the gateway is not configured', async () => {
      storeService.rfqs = [batchRfq()];
      delete process.env.OBD_USERNAME;
      const dispatch = jest.spyOn(obdVoiceService, 'dispatchVendorCallsGrouped');
      const res = mockRes();
      await rfqController.triggerBatchChaser({ user: cm, params: { id: 'rfq-batch-1' }, body: { channels: ['call'] } }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(422);
      expect(dispatch).not.toHaveBeenCalled();
    });

    test('records nothing when every vendor is skipped', async () => {
      storeService.rfqs = [batchRfq()];
      jest.spyOn(obdVoiceService, 'dispatchVendorCallsGrouped').mockImplementation(async (items) => items.map(() => ({ success: false, status: 'skipped' })));
      const apply = jest.spyOn(storeService, 'applyRfqCallUpdate');
      const res = mockRes();
      await rfqController.triggerBatchChaser({ user: cm, params: { id: 'rfq-batch-1' }, body: { channels: ['call'] } }, res, jest.fn());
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

    describe('database reads and writes that fail before the call', () => {
      const obdCallRules = require('../src/services/obdCallRules');

      test('an unreadable download state is treated as not downloaded and the call still goes out', async () => {
        configureGateway();
        jest.spyOn(domainQueries, 'hasVendorUnlockedRfqInDB').mockRejectedValue(new Error('d1 down'));
        jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockResolvedValue([]);
        const dispatch = jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockResolvedValue({ success: true, status: 'sent', campaignId: 'DL-1' });
        jest.spyOn(storeService, 'applyRfqCallUpdate').mockResolvedValue(null);
        const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-dl');
        expect(domainQueries.hasVendorUnlockedRfqInDB).toHaveBeenCalled();
        expect(dispatch).toHaveBeenCalled();
        expect(result).toMatchObject({ success: true, campaignId: 'DL-1' });
      });

      test('an unreadable last call status on a retry is treated as unknown', async () => {
        configureGateway();
        const latest = jest.spyOn(obdVoiceService, 'getLatestCallStatus').mockRejectedValue(new Error('d1 down'));
        jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockResolvedValue([]);
        jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockResolvedValue({ success: true, status: 'sent', campaignId: 'R-1' });
        jest.spyOn(storeService, 'applyRfqCallUpdate').mockResolvedValue(null);
        await expect(rfqChaserScheduler._dispatchCall(rfq, vendor, obdCallRules.nextRetryJobId('job-r'))).resolves.toBeDefined();
        expect(latest).toHaveBeenCalledWith('RFQ-S', 'v-s');
      });

      test('a deferred call whose job cannot be moved is closed as not rescheduled', async () => {
        configureGateway();
        jest.spyOn(obdCallRules, 'decideCall').mockReturnValue({ action: 'defer', reason: 'outside_hours', fireAt: new Date(Date.now() + 3600000) });
        jest.spyOn(domainQueries, 'rescheduleChaserJobInDB').mockRejectedValue(new Error('d1 down'));
        const dispatch = jest.spyOn(obdVoiceService, 'dispatchVendorCall');
        expect(await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-def')).toMatchObject({
          skipped: true,
          reason: 'outside_hours_not_rescheduled',
        });
        expect(dispatch).not.toHaveBeenCalled();
      });

      test('when today\'s calls cannot be read and the job cannot be moved, nothing is called', async () => {
        configureGateway();
        jest.spyOn(domainQueries, 'hasVendorUnlockedRfqInDB').mockResolvedValue(false);
        jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockRejectedValue(new Error('d1 down'));
        jest.spyOn(domainQueries, 'rescheduleChaserJobInDB').mockRejectedValue(new Error('d1 down'));
        const dispatch = jest.spyOn(obdVoiceService, 'dispatchVendorCall');
        expect(await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-daily')).toMatchObject({
          skipped: true,
          reason: 'daily_calls_unreadable_not_rescheduled',
        });
        expect(dispatch).not.toHaveBeenCalled();
      });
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

      test('moves the job an hour later when ICS reports its hourly campaign limit', async () => {
        dispatch.mockResolvedValue({ success: false, status: 'rate_limited', error: 'Campaign Hourly Limit Reached' });
        const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'chaser-RFQ-S-v-s-call', {}, 3, { createdAt: longAgo });
        expect(result).toMatchObject({ skipped: true, deferred: true, reason: 'ics_hourly_limit' });
        const [jobId, fireAt] = domainQueries.rescheduleChaserJobInDB.mock.calls[0];
        expect(jobId).toBe('chaser-RFQ-S-v-s-call');
        expect(new Date(fireAt).getTime() - Date.now()).toBeGreaterThanOrEqual(59 * 60000);
        expect(domainQueries.markChaserJobFailedInDB).not.toHaveBeenCalled();

        // When the job cannot be moved, it is marked failed as before.
        domainQueries.rescheduleChaserJobInDB.mockResolvedValue(false);
        await rfqChaserScheduler._dispatchCall(rfq, vendor, 'chaser-RFQ-S-v-s-call', {}, 3, { createdAt: longAgo });
        expect(domainQueries.markChaserJobFailedInDB).toHaveBeenCalledWith('chaser-RFQ-S-v-s-call', 'Campaign Hourly Limit Reached', 3);
      });

      test('the cron places the calls that are due together in one campaign per voice file', async () => {
        process.env.CHASER_DISPATCH_ENABLED = 'true';
        process.env.OBD_CALL_RULES = JSON.stringify([
          { name: 'p_not_dl', vendorType: 'auto_matched_network', when: 'not_downloaded', delayMinutes: 360, promptId: '322752', maxRetries: 0 },
          { name: 'cm', vendorType: 'cm_assigned', when: 'quote_pending', delayMinutes: 60, promptId: '322756', maxRetries: 0 },
        ]);
        const cronRfq = { ...rfq, assignedVendors: [{ id: 'v-cm', inviteOrigin: 'cm_assigned' }] };
        const job = (vendorId, phone) => ({
          id: `chaser-RFQ-S-${vendorId}-call`, rfq_number: 'RFQ-S', vendor_id: vendorId, vendor_name: vendorId,
          vendor_phone: phone, channel: 'call', attempts: 1, created_at: longAgo,
        });
        jest.spyOn(domainQueries, 'claimDueChaserJobsFromDB').mockResolvedValue([
          job('v-a', '9100000201'), job('v-b', '9100000202'), job('v-cm', '9100000203'), job('v-c', '9100000204'),
          { ...job('v-q', '9100000205'), channel: 'fax' },
        ]);
        jest.spyOn(domainQueries, 'getRFQByNumberFromDB').mockResolvedValue(cronRfq);
        jest.spyOn(domainQueries, 'upsertRFQInDB').mockResolvedValue(undefined);
        jest.spyOn(domainQueries, 'markChaserJobsFiredInDB').mockResolvedValue(undefined);
        const many = jest.spyOn(obdVoiceService, 'dispatchVendorCalls').mockImplementation(async (items) => items.map((item, i) => (
          item.vendor.id === 'v-c'
            ? { success: false, status: 'failed', error: 'busy' }
            : { success: true, status: 'sent', campaignId: `M-${i}` }
        )));
        try {
          const summary = await rfqChaserScheduler.dispatchDueChaserJobs();
          expect(summary).toEqual({ claimed: 5, sent: 3, failed: 2, skipped: 0 });
          // Three Procucev vendors share one voice file → one campaign; the CM vendor's file goes alone.
          expect(many).toHaveBeenCalledTimes(1);
          expect(many.mock.calls[0][0].map((item) => item.vendor.id)).toEqual(['v-a', 'v-b', 'v-c']);
          expect(many.mock.calls[0][1]).toMatchObject({ source: 'scheduler', promptId: '322752' });
          expect(dispatch).toHaveBeenCalledTimes(1);
          expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ promptId: '322756' }));
          expect(domainQueries.markChaserJobFailedInDB).toHaveBeenCalledWith('chaser-RFQ-S-v-c-call', 'busy', 1);
          expect(domainQueries.upsertRFQInDB).toHaveBeenCalledTimes(1);
          expect(cronRfq.followUpData.vendors.map((v) => v.vendorId).sort()).toEqual(['v-a', 'v-b', 'v-c', 'v-cm']);
        } finally {
          delete process.env.CHASER_DISPATCH_ENABLED;
        }
      });

      test('a short result from a grouped campaign keeps the placed call and fails only the missing one', async () => {
        process.env.CHASER_DISPATCH_ENABLED = 'true';
        jest.spyOn(domainQueries, 'claimDueChaserJobsFromDB').mockResolvedValue(['v-a', 'v-b'].map((id, i) => ({
          id: `chaser-RFQ-S-${id}-call`, rfq_number: 'RFQ-S', vendor_id: id, vendor_name: id,
          vendor_phone: `910000031${i}`, channel: 'call', attempts: 1, created_at: longAgo,
        })));
        jest.spyOn(domainQueries, 'getRFQByNumberFromDB').mockResolvedValue({ ...rfq });
        jest.spyOn(domainQueries, 'upsertRFQInDB').mockResolvedValue(undefined);
        jest.spyOn(domainQueries, 'markChaserJobsFiredInDB').mockResolvedValue(undefined);
        // The gateway layer answers for the first vendor only.
        jest.spyOn(obdVoiceService, 'dispatchVendorCalls').mockResolvedValue([{ success: true, status: 'sent', campaignId: 'S-1' }]);
        try {
          expect(await rfqChaserScheduler.dispatchDueChaserJobs()).toEqual({ claimed: 2, sent: 1, failed: 1, skipped: 0 });
          expect(domainQueries.markChaserJobFailedInDB).toHaveBeenCalledWith('chaser-RFQ-S-v-b-call', 'no result', 1);
        } finally {
          delete process.env.CHASER_DISPATCH_ENABLED;
        }
      });

      test('a grouped campaign that throws fails every job in it', async () => {
        process.env.CHASER_DISPATCH_ENABLED = 'true';
        jest.spyOn(domainQueries, 'claimDueChaserJobsFromDB').mockResolvedValue(['v-a', 'v-b'].map((id, i) => ({
          id: `chaser-RFQ-S-${id}-call`, rfq_number: 'RFQ-S', vendor_id: id, vendor_name: id,
          vendor_phone: `910000030${i}`, channel: 'call', attempts: 2, created_at: longAgo,
        })));
        jest.spyOn(domainQueries, 'getRFQByNumberFromDB').mockResolvedValue({ ...rfq });
        jest.spyOn(obdVoiceService, 'dispatchVendorCalls').mockRejectedValue(new Error('gateway down'));
        try {
          expect(await rfqChaserScheduler.dispatchDueChaserJobs()).toEqual({ claimed: 2, sent: 0, failed: 2, skipped: 0 });
          expect(domainQueries.markChaserJobFailedInDB).toHaveBeenCalledWith('chaser-RFQ-S-v-b-call', 'gateway down', 2);
        } finally {
          delete process.env.CHASER_DISPATCH_ENABLED;
        }
      });

      describe('one call per vendor per day', () => {
        const nextLocalMidnight = () => new Date(rfqCallRules().startOfCallDay(new Date()).getTime() + 86400000).toISOString();
        const rfqCallRules = () => require('../src/services/obdCallRules');

        test('a vendor who picked up a call today is moved to the next day, not called', async () => {
          const today = jest.spyOn(obdVoiceService, 'getCallsToPhoneSince')
            .mockResolvedValue([{ status: 'answered', created_at: new Date().toISOString() }]);
          const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'chaser-RFQ-S-v-s-call', {}, 1, { createdAt: longAgo });
          expect(result).toMatchObject({ skipped: true, deferred: true, reason: 'vendor_answered_today' });
          expect(dispatch).not.toHaveBeenCalled();
          expect(today).toHaveBeenCalledWith('9876543210', rfqCallRules().startOfCallDay(new Date()).toISOString());
          expect(domainQueries.rescheduleChaserJobInDB).toHaveBeenCalledWith('chaser-RFQ-S-v-s-call', nextLocalMidnight());
        });

        test('the next day starts at the opening of calling hours', async () => {
          process.env.OBD_CALL_HOURS = '09:00-21:00';
          jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockResolvedValue([
            { status: 'no_answer', created_at: new Date().toISOString() }, { status: 'no_answer', created_at: new Date().toISOString() },
          ]);
          const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-limit', {}, 1, { createdAt: longAgo });
          if (result.reason === 'outside_call_hours') return; // the test ran outside 09:00-21:00 IST
          expect(result).toMatchObject({ deferred: true, reason: 'vendor_daily_call_limit' });
          const fireAt = new Date(domainQueries.rescheduleChaserJobInDB.mock.calls[0][1]);
          expect(fireAt.toISOString()).toBe(new Date(new Date(nextLocalMidnight()).getTime() + 9 * 3600000).toISOString());
        });

        test('a second call goes out when the first one today was not picked up', async () => {
          jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockResolvedValue([{ status: 'no_answer', created_at: longAgo }]);
          const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-second', {}, 1, { createdAt: longAgo });
          expect(result).toMatchObject({ success: true });
          expect(dispatch).toHaveBeenCalledTimes(1);
        });

        test('tries again in 30 minutes when today\'s calls cannot be read, and closes the job if it cannot be moved', async () => {
          jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockRejectedValue(new Error('db down'));
          const before = Date.now();
          let result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-unreadable', {}, 1, { createdAt: longAgo });
          expect(result).toMatchObject({ deferred: true, reason: 'daily_calls_unreadable' });
          const fireAt = new Date(domainQueries.rescheduleChaserJobInDB.mock.calls[0][1]).getTime();
          expect(fireAt - before).toBeGreaterThanOrEqual(30 * 60000);
          expect(fireAt - before).toBeLessThan(31 * 60000);

          domainQueries.rescheduleChaserJobInDB.mockResolvedValue(false);
          result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-unreadable', {}, 1, { createdAt: longAgo });
          expect(result).toMatchObject({ skipped: true, reason: 'daily_calls_unreadable_not_rescheduled' });
          expect(domainQueries.markChaserJobFiredInDB).toHaveBeenCalledWith('job-unreadable');
          expect(dispatch).not.toHaveBeenCalled();
        });

        test('the cron calls a vendor with several RFQs due once, and moves the other RFQs to the next day', async () => {
          process.env.CHASER_DISPATCH_ENABLED = 'true';
          const rfqs = { 'RFQ-1': { id: 'r1', rfqNumber: 'RFQ-1' }, 'RFQ-2': { id: 'r2', rfqNumber: 'RFQ-2' }, 'RFQ-3': { id: 'r3', rfqNumber: 'RFQ-3' } };
          const job = (rfqNumber, vendorId, phone) => ({
            id: `chaser-${rfqNumber}-${vendorId}-call`, rfq_number: rfqNumber, vendor_id: vendorId, vendor_name: vendorId,
            vendor_phone: phone, channel: 'call', attempts: 1, created_at: longAgo,
          });
          jest.spyOn(domainQueries, 'claimDueChaserJobsFromDB').mockResolvedValue([
            job('RFQ-1', 'v-x', '9100000401'), job('RFQ-2', 'v-x', '+91 91000 00401'), job('RFQ-3', 'v-y', '9100000402'),
          ]);
          jest.spyOn(domainQueries, 'getRFQByNumberFromDB').mockImplementation(async (n) => rfqs[n]);
          jest.spyOn(domainQueries, 'upsertRFQInDB').mockResolvedValue(undefined);
          jest.spyOn(domainQueries, 'markChaserJobsFiredInDB').mockResolvedValue(undefined);
          const many = jest.spyOn(obdVoiceService, 'dispatchVendorCalls')
            .mockImplementation(async (items) => items.map(() => ({ success: true, status: 'sent', campaignId: 'D-1' })));
          try {
            expect(await rfqChaserScheduler.dispatchDueChaserJobs()).toEqual({ claimed: 3, sent: 2, failed: 0, skipped: 1 });
            expect(many.mock.calls[0][0].map((item) => item.rfq.rfqNumber)).toEqual(['RFQ-1', 'RFQ-3']);
            expect(domainQueries.rescheduleChaserJobInDB).toHaveBeenCalledWith('chaser-RFQ-2-v-x-call', nextLocalMidnight());

            // When the duplicate cannot be moved it is closed instead.
            domainQueries.rescheduleChaserJobInDB.mockResolvedValue(false);
            domainQueries.markChaserJobsFiredInDB.mockClear();
            await rfqChaserScheduler.dispatchDueChaserJobs();
            expect(domainQueries.markChaserJobsFiredInDB.mock.calls[0][0]).toContain('chaser-RFQ-2-v-x-call');
          } finally {
            delete process.env.CHASER_DISPATCH_ENABLED;
          }
        });
      });

      describe('hourly campaign budget', () => {
        const campaignsAgo = (n, minutesAgo) => Array.from({ length: n }, (_, i) => ({
          campaign_id: `B-${i}:91000006${String(i).padStart(2, '0')}`,
          created_at: new Date(Date.now() - minutesAgo * 60000).toISOString(),
        }));

        test('a call over OBD_MAX_CAMPAIGNS_PER_HOUR waits until the oldest campaign is an hour old', async () => {
          process.env.OBD_MAX_CAMPAIGNS_PER_HOUR = '3';
          jest.spyOn(obdCallQueries, 'getCallsCreatedSince').mockResolvedValue(campaignsAgo(3, 40));
          const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-budget', {}, 1, { createdAt: longAgo });
          expect(result).toMatchObject({ skipped: true, deferred: true, reason: 'campaign_hourly_budget' });
          expect(dispatch).not.toHaveBeenCalled();
          const fireAt = new Date(domainQueries.rescheduleChaserJobInDB.mock.calls[0][1]).getTime();
          expect(fireAt - Date.now()).toBeGreaterThan(20 * 60000);
          expect(fireAt - Date.now()).toBeLessThanOrEqual(21 * 60000 + 1000);
        });

        test('a held call that cannot be moved is retried later as a failure', async () => {
          process.env.OBD_MAX_CAMPAIGNS_PER_HOUR = '1';
          jest.spyOn(obdCallQueries, 'getCallsCreatedSince').mockResolvedValue(campaignsAgo(1, 59.5));
          domainQueries.rescheduleChaserJobInDB.mockResolvedValue(false);
          const before = Date.now();
          const result = await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-held', {}, 2, { createdAt: longAgo });
          expect(result).toMatchObject({ success: false, error: 'Call held: hourly campaign limit reached' });
          expect(domainQueries.markChaserJobFailedInDB).toHaveBeenCalledWith('job-held', 'Call held: hourly campaign limit reached', 2);
          expect(Date.now() - before).toBeLessThan(5000);
        });

        test('places the call when the count cannot be read', async () => {
          jest.spyOn(obdVoiceService, 'getCampaignsCreatedSince').mockRejectedValue(new Error('db down'));
          expect(await rfqChaserScheduler._dispatchCall(rfq, vendor, 'job-count', {}, 1, { createdAt: longAgo })).toMatchObject({ success: true });
        });

        test('the cron sends the fullest campaigns that fit and holds the rest', async () => {
          process.env.CHASER_DISPATCH_ENABLED = 'true';
          process.env.OBD_MAX_CAMPAIGNS_PER_HOUR = '2';
          process.env.OBD_CALL_RULES = JSON.stringify([
            { name: 'p', vendorType: 'auto_matched_network', when: 'not_downloaded', delayMinutes: 0, promptId: '322752', maxRetries: 0 },
            { name: 'cm', vendorType: 'cm_assigned', when: 'quote_pending', delayMinutes: 0, promptId: '322756', maxRetries: 0 },
            { name: 'client', vendorType: 'buyer_uploaded', when: 'quote_pending', delayMinutes: 0, promptId: '322758', maxRetries: 0 },
          ]);
          const cronRfq = {
            id: 'r-b', rfqNumber: 'RFQ-B',
            assignedVendors: [{ id: 'cm1', inviteOrigin: 'cm_assigned' }, { id: 'cm2', inviteOrigin: 'cm_assigned' }, { id: 'cl1', inviteOrigin: 'buyer_uploaded' }],
          };
          const job = (id, n) => ({
            id: `chaser-RFQ-B-${id}-call`, rfq_number: 'RFQ-B', vendor_id: id, vendor_name: id,
            vendor_phone: `91000007${n}`, channel: 'call', attempts: 1, created_at: longAgo,
          });
          jest.spyOn(domainQueries, 'claimDueChaserJobsFromDB').mockResolvedValue([
            job('p1', 10), job('cm1', 11), job('p2', 12), job('cl1', 13), job('p3', 14), job('cm2', 15),
          ]);
          jest.spyOn(domainQueries, 'getRFQByNumberFromDB').mockResolvedValue(cronRfq);
          jest.spyOn(domainQueries, 'upsertRFQInDB').mockResolvedValue(undefined);
          jest.spyOn(domainQueries, 'markChaserJobsFiredInDB').mockResolvedValue(undefined);
          jest.spyOn(obdCallQueries, 'getCallsCreatedSince').mockResolvedValue([]);
          const many = jest.spyOn(obdVoiceService, 'dispatchVendorCalls')
            .mockImplementation(async (items) => items.map(() => ({ success: true, status: 'sent', campaignId: 'BB' })));
          try {
            expect(await rfqChaserScheduler.dispatchDueChaserJobs()).toEqual({ claimed: 6, sent: 5, failed: 0, skipped: 1 });
            expect(many.mock.calls.map(([items, opts]) => [opts.promptId, items.length])).toEqual([['322752', 3], ['322756', 2]]);
            expect(dispatch).not.toHaveBeenCalled();
            expect(domainQueries.rescheduleChaserJobInDB.mock.calls.map(([id]) => id)).toEqual(['chaser-RFQ-B-cl1-call']);
          } finally {
            delete process.env.CHASER_DISPATCH_ENABLED;
          }
        });
      });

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
