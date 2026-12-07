// ==============================================================================
// TEST SAFETY NET: NO REAL DATABASE
// ==============================================================================
// Severs the PostgreSQL connection for every test file before any test runs.
//
// This exists because it went wrong. `backend/.env` is loaded by src/app.js, so
// under `npm test` the pool connected to the real database, and any suite that
// exercised a write without doubling the query layer inserted rows for real. It
// left dozens of fixture records sitting in the live tables alongside genuine
// buyer data.
//
// Nulling the pool makes that impossible rather than merely discouraged: any query
// that reaches the driver now throws pool.NOT_CONFIGURED_MESSAGE, which is a loud,
// obvious failure in the suite that forgot its double.
//
// Tests that need a configured pool assign their own stub and restore it after
// (see buyerAccountResolver.test.js and migrate.test.js).
//
// One pool covers everything now. This used to null two — a MySQL identity pool
// and a Postgres domain pool — and the MySQL one is gone along with its driver.
// ==============================================================================

const fs = jest.requireActual('fs');
const os = require('os');
const path = require('path');

// Every suite gets its own inquiry ledger. The production store uses a local
// JSON file even without a database; sharing that file let API and CRUD tests
// overwrite workspace data and leak records into later suites.
const inquiryTestDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'enterprise-inquiry-tests-'));
const inquiryTestFile = path.join(inquiryTestDirectory, 'enterprise_inquiries.json');
const workspaceInquiryFile = path.resolve(__dirname, '../../data/enterprise_inquiries.json');
const inquiryPath = (file) => typeof file === 'string' && path.resolve(file) === workspaceInquiryFile
  ? inquiryTestFile : file;
jest.doMock('fs', () => ({
  ...fs,
  existsSync: (file) => fs.existsSync(inquiryPath(file)),
  readFileSync: (file, ...args) => fs.readFileSync(inquiryPath(file), ...args),
  writeFileSync: (file, ...args) => fs.writeFileSync(inquiryPath(file), ...args),
}));

afterAll(() => {
  try {
    if (fs.existsSync(inquiryTestFile)) fs.unlinkSync(inquiryTestFile);
    if (fs.existsSync(inquiryTestDirectory)) {
      if (typeof fs.rmSync === 'function') {
        fs.rmSync(inquiryTestDirectory, { recursive: true, force: true });
      } else {
        fs.rmdirSync(inquiryTestDirectory);
      }
    }
  } catch (error) {
    // Ignore cleanup error if temp dir already cleaned up
  }
});

const pool = require('../../src/db/pool');
const authSessionQueries = require('../../src/db/authSessionQueries');
const storeService = require('../../src/services/storeService');
const rfqChaserScheduler = require('../../src/services/rfqChaserScheduler');
const { resetD1HttpClientCache } = require('../../src/db/d1Bridge');

beforeAll(async () => {
  storeService.reset();
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_D1_DATABASE_ID;
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.DATABASE_URL;
  resetD1HttpClientCache();
  if (pool.pool) {
    // Close it rather than dropping the reference, so no socket is left open and
    // jest does not have to be forced to exit.
    try {
      await pool.pool.end();
    } catch {
      // Already closed, or never actually connected. Either is fine.
    }
  }
  pool.pool = null;
  pool.isConfigured = false;
});

// ==============================================================================
// AUTH SESSION STATE DOUBLE
// ==============================================================================
// Issued OTPs and revoked session tokens live in PostgreSQL now, and
// `authenticate` reads the revocation table on every authenticated request. With
// the pool severed above, that read throws, and `assertSessionActive` fails
// closed — which is the correct production behaviour, but it would reject every
// authenticated request in the suite.
//
// So the harness supplies a working in-memory double of just that table. This is
// deliberately here and not in the application module: the app has no in-memory
// fallback for auth state, and adding one to make tests pass is exactly the kind
// of thing this change set removed. Tests get a double; production gets the
// database or an error.
//
// Assigned directly onto the module rather than via jest.spyOn, because several
// suites call jest.restoreAllMocks() in afterEach and would otherwise strip the
// double half way through a file.
const otpRows = new Map();
const revokedSignatures = new Map();
const revokedUserBarriers = new Map();

// The real implementations are kept reachable so authSessionQueries.test.js can
// exercise the actual SQL against a stubbed pool. Without this the double would
// shadow them for the whole run and the module would report no coverage at all.
const realAuthSessionQueries = { ...authSessionQueries };

/** Wipe the doubled state. Called between tests so suites cannot leak into each other. */
function resetAuthSessionDouble() {
  otpRows.clear();
  revokedSignatures.clear();
  revokedUserBarriers.clear();
}

authSessionQueries.saveOtp = async (otpKey, code, expiresAt) => {
  otpRows.set(otpKey, { otpKey, code, attempts: 0, expiresAt: new Date(expiresAt).getTime() });
};

authSessionQueries.findOtp = async (otpKey) => {
  const row = otpRows.get(otpKey);
  return row ? { ...row } : null;
};

authSessionQueries.deleteOtp = async (otpKey) => otpRows.delete(otpKey);

authSessionQueries.incrementOtpAttempts = async (otpKey) => {
  const row = otpRows.get(otpKey);
  if (!row) return 0;
  row.attempts += 1;
  return row.attempts;
};

authSessionQueries.revokeToken = async (signature, expiresAt) => {
  if (!revokedSignatures.has(signature)) {
    revokedSignatures.set(signature, new Date(expiresAt).getTime());
  }
};

authSessionQueries.isTokenRevoked = async (signature, userContext = null) => {
  if (revokedSignatures.has(signature)) return true;
  if (userContext && userContext.userId) {
    const entry = revokedUserBarriers.get(String(userContext.userId));
    if (entry && entry.expiresAt > Date.now()) {
      const issuedAtMs = Number(userContext.issuedAtMs || 0);
      if (issuedAtMs <= entry.revokedAtMs) return true;
    }
  }
  return false;
};

authSessionQueries.revokeUserSessions = async (userId, revokedAtMs = Date.now(), ttlMs = 7 * 24 * 60 * 60 * 1000) => {
  revokedUserBarriers.set(String(userId), {
    revokedAtMs: Number(revokedAtMs) || Date.now(),
    expiresAt: (Number(revokedAtMs) || Date.now()) + Math.max(Number(ttlMs) || 60000, 60000),
  });
  return true;
};

authSessionQueries.markUserSessionsRevokedInMemory = (userId, revokedAtMs = Date.now(), ttlMs = 7 * 24 * 60 * 60 * 1000) => {
  revokedUserBarriers.set(String(userId), {
    revokedAtMs: Number(revokedAtMs) || Date.now(),
    expiresAt: (Number(revokedAtMs) || Date.now()) + Math.max(Number(ttlMs) || 60000, 60000),
  });
};

authSessionQueries.clearMemoryRevocations = () => {
  revokedSignatures.clear();
  revokedUserBarriers.clear();
};

authSessionQueries.purgeExpiredAuthState = async () => {
  const now = Date.now();
  let otpsPurged = 0;
  let revokedTokensPurged = 0;
  otpRows.forEach((row, key) => {
    if (row.expiresAt < now) {
      otpRows.delete(key);
      otpsPurged += 1;
    }
  });
  revokedSignatures.forEach((expiresAt, key) => {
    if (expiresAt < now) {
      revokedSignatures.delete(key);
      revokedTokensPurged += 1;
    }
  });
  return { otpsPurged, revokedTokensPurged };
};

authSessionQueries.__resetForTests = resetAuthSessionDouble;
authSessionQueries.__real = realAuthSessionQueries;

afterEach(() => {
  resetAuthSessionDouble();

  // Many unit tests create RFQs, which register real Node timers for delayed
  // vendor chasers. Clear those handles between tests so the suite does not
  // leak timers or require Jest's forced worker shutdown.
  const handles = new Set([
    ...[...rfqChaserScheduler.pendingTimers.values()].flat(),
    ...rfqChaserScheduler.activeScheduledTimers.values(),
    ...rfqChaserScheduler.pendingComparisonTimers.values(),
  ]);
  handles.forEach((handle) => clearTimeout(handle));
  rfqChaserScheduler.pendingTimers.clear();
  rfqChaserScheduler.activeScheduledTimers.clear();
  rfqChaserScheduler.pendingComparisonTimers.clear();
  rfqChaserScheduler.completedMemoryComparisonJobs.clear();
});
