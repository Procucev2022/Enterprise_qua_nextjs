'use strict';

const pool = require('./pool');
const d1Bridge = require('./d1Bridge');
const { queryCache } = require('./queryCache');
const { sealAuditEntry, verifyAuditTrail } = require('../services/auditService');
const { logger } = require('../services/loggerService');
const { AUDIT_CHAIN_VERIFY_PAGE_SIZE, AUDIT_CHAIN_VERIFY_MAX_ROWS } = require('../config/constants');

// Process-memory fallback used when no DB adapter (D1 or PG pool) is attached (e.g. mocked storage tests)
const inMemoryAuditLogs = [];
let inMemoryChainHead = '';
let inMemoryRootHash = '';
let inMemoryRevision = 0;

function isPersistentSqlStorage() {
  if (!pool.hasStorage()) return false;
  return Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient() || pool.pool);
}

function normalizeAuditTimestampIso(rawTs) {
  if (!rawTs) return new Date().toISOString();
  const str = String(rawTs).trim();
  const utcMatch = str.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s*UTC$/i);
  if (utcMatch) return `${utcMatch[1]}T${utcMatch[2]}.000Z`;
  const parsed = new Date(str);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function normalizeStartBoundIso(startDate) {
  if (!startDate) return null;
  const trimmed = String(startDate).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return `${trimmed}T00:00:00.000Z`;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function normalizeEndBoundIso(endDate) {
  if (!endDate) return null;
  const trimmed = String(endDate).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return `${trimmed}T23:59:59.999Z`;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function matchesInMemoryFilters(entry, { startIso, endIso, actor, search } = {}) {
  if (!entry) return false;
  if (actor && String(entry.userEmail || '').trim().toLowerCase() !== String(actor).trim().toLowerCase()) {
    return false;
  }
  const entryIso = normalizeAuditTimestampIso(entry.timestamp);
  if (startIso && entryIso < startIso) return false;
  if (endIso && entryIso > endIso) return false;
  if (search) {
    const q = String(search).trim().toLowerCase();
    const hay = `${entry.action || ''} ${entry.user || ''} ${entry.userEmail || ''} ${entry.rfqNumber || ''} ${entry.shaSignature || ''}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

function parseRaw(value) {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (cause) {
      const error = new Error('Persisted audit log data contains invalid JSON.');
      error.code = 'INVALID_PERSISTED_RECORD';
      error.cause = cause;
      throw error;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function missingChainStateError() {
  const error = new Error('Audit chain state is missing. Apply the audit-chain-state migration before writing audit entries.');
  error.code = 'AUDIT_CHAIN_STATE_MISSING';
  error.statusCode = 503;
  return error;
}

function nonAtomicAdapterError() {
  const error = new Error('Audit-chain append requires an atomic D1 batch; the D1 HTTP adapter cannot guarantee it.');
  error.code = 'ATOMIC_D1_BATCH_REQUIRED';
  error.statusCode = 503;
  return error;
}

async function appendAuditLogInDB(entry) {
  if (!pool.hasStorage()) return null;

  if (!isPersistentSqlStorage()) {
    const existing = inMemoryAuditLogs.find((candidate) => candidate.id === entry.id);
    if (existing) return existing;

    const sealedEntry = sealAuditEntry(entry, inMemoryChainHead);
    if (inMemoryAuditLogs.length === 0) {
      inMemoryRootHash = sealedEntry.shaSignature;
    }
    inMemoryChainHead = sealedEntry.shaSignature;
    inMemoryRevision += 1;
    inMemoryAuditLogs.unshift(sealedEntry);

    logger.info('Audit log entry recorded in memory', {
      id: sealedEntry.id,
      action: sealedEntry.action,
      shaSignature: sealedEntry.shaSignature,
    });

    return sealedEntry;
  }

  const d1 = d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient();
  const createdAtIso = normalizeAuditTimestampIso(entry.timestamp);
  const actorEmail = entry.userEmail || null;
  const actorRole = entry.userRole || null;

  if (d1) {
    const existingRes = await pool.query(
      'SELECT raw FROM audit_logs WHERE id = $1 LIMIT 1',
      [entry.id],
      { d1: true }
    );
    if (existingRes.rows && existingRes.rows[0]) {
      return parseRaw(existingRes.rows[0].raw);
    }

    const stateRes = await pool.query(
      'SELECT head_hash, root_hash, entry_count, revision FROM audit_chain_state WHERE id = 1 LIMIT 1',
      [],
      { d1: true }
    );
    const state = stateRes.rows && stateRes.rows[0] ? stateRes.rows[0] : null;
    if (!state) {
      throw missingChainStateError();
    }

    const previousHash = state.head_hash || '';
    const sealedEntry = sealAuditEntry(entry, previousHash);
    const nextRevision = Number(state.revision || 0) + 1;
    const nextRoot = state.root_hash || sealedEntry.shaSignature;
    const nextCount = Number(state.entry_count || 0) + 1;

    await d1Bridge.batchD1(d1, [
      {
        text: `INSERT INTO audit_logs (id, sequence, created_at, user_email, user_role, raw)
               VALUES ($1, $2, $3, $4, $5, $6)`,
        params: [sealedEntry.id, nextRevision, createdAtIso, actorEmail, actorRole, JSON.stringify(sealedEntry)],
      },
      {
        text: `UPDATE audit_chain_state
                  SET head_hash = $1,
                      revision = $2,
                      root_hash = $3,
                      entry_count = $4
                WHERE id = 1 AND revision = $5`,
        params: [sealedEntry.shaSignature, nextRevision, nextRoot, nextCount, Number(state.revision || 0)],
      },
    ]);
    queryCache.invalidate('audit_logs');
    return sealedEntry;
  }

  return pool.withTransaction(async (client) => {
    const existingRes = await client.query('SELECT raw FROM audit_logs WHERE id = $1 LIMIT 1', [entry.id]);
    if (existingRes.rows && existingRes.rows[0]) {
      return parseRaw(existingRes.rows[0].raw);
    }

    const stateRes = await client.query(
      'SELECT head_hash, root_hash, entry_count, revision FROM audit_chain_state WHERE id = 1 FOR UPDATE'
    );
    const state = stateRes.rows && stateRes.rows[0] ? stateRes.rows[0] : null;
    if (!state) {
      throw missingChainStateError();
    }

    const previousHash = state.head_hash || '';
    const sealedEntry = sealAuditEntry(entry, previousHash);
    const nextRevision = Number(state.revision || 0) + 1;
    const nextRoot = state.root_hash || sealedEntry.shaSignature;
    const nextCount = Number(state.entry_count || 0) + 1;

    await client.query(
      `INSERT INTO audit_logs (id, sequence, created_at, user_email, user_role, raw)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [sealedEntry.id, nextRevision, createdAtIso, actorEmail, actorRole, JSON.stringify(sealedEntry)]
    );
    await client.query(
      `UPDATE audit_chain_state
          SET head_hash = $1,
              revision = $2,
              root_hash = $3,
              entry_count = $4
        WHERE id = 1`,
      [sealedEntry.shaSignature, nextRevision, nextRoot, nextCount]
    );
    queryCache.invalidate('audit_logs');
    return sealedEntry;
  });
}

async function readAuditChainStateInDB() {
  if (!pool.hasStorage()) return null;
  if (!isPersistentSqlStorage()) {
    return {
      head_hash: inMemoryChainHead,
      root_hash: inMemoryRootHash,
      entry_count: inMemoryAuditLogs.length,
      revision: inMemoryRevision,
    };
  }
  const result = await pool.query(
    'SELECT head_hash, root_hash, entry_count, revision FROM audit_chain_state WHERE id = 1 LIMIT 1',
    [],
    { d1: true }
  );
  const row = result.rows && result.rows[0];
  if (!row) return null;
  return {
    head_hash: row.head_hash || '',
    root_hash: row.root_hash || '',
    entry_count: Number(row.entry_count || 0),
    revision: Number(row.revision || 0),
  };
}

async function readAuditLogPageInDB(beforeSequence = null, pageSize = AUDIT_CHAIN_VERIFY_PAGE_SIZE) {
  if (!pool.hasStorage()) return [];
  if (!isPersistentSqlStorage()) {
    const entriesWithSequence = inMemoryAuditLogs.map((entry, index) => ({
      sequence: inMemoryAuditLogs.length - index,
      entry,
    }));
    if (beforeSequence !== null && beforeSequence !== undefined) {
      return entriesWithSequence.filter((row) => row.sequence < beforeSequence);
    }
    return entriesWithSequence;
  }

  const safeLimit = Math.min(Math.max(Number(pageSize) || AUDIT_CHAIN_VERIFY_PAGE_SIZE, 1), 500);
  const hasCursor = beforeSequence !== null && beforeSequence !== undefined;
  const sql = hasCursor
    ? 'SELECT sequence, raw FROM audit_logs WHERE sequence < $1 ORDER BY sequence DESC LIMIT $2'
    : 'SELECT sequence, raw FROM audit_logs ORDER BY sequence DESC LIMIT $1';
  const params = hasCursor ? [Number(beforeSequence), safeLimit] : [safeLimit];
  const res = await pool.query(sql, params, { d1: true });
  return (res.rows || []).map((row) => ({
    sequence: Number(row.sequence),
    entry: parseRaw(row.raw),
  }));
}

async function listAuditLogsInDB({ limit = 100, startDate = null, endDate = null, actor = null, search = null, fresh = false } = {}) {
  if (!pool.hasStorage()) return [];
  const capped = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const startIso = normalizeStartBoundIso(startDate);
  const endIso = normalizeEndBoundIso(endDate);
  const cleanActor = actor && String(actor).trim() ? String(actor).trim().toLowerCase() : null;
  const cleanSearch = search && String(search).trim() ? String(search).trim().toLowerCase() : null;

  if (!isPersistentSqlStorage()) {
    return inMemoryAuditLogs
      .filter((entry) => matchesInMemoryFilters(entry, { startIso, endIso, actor: cleanActor, search: cleanSearch }))
      .slice(0, capped);
  }

  const pgConditions = [];
  const d1Conditions = [];
  const params = [];
  if (cleanActor) {
    params.push(cleanActor);
    const p = params.length;
    pgConditions.push(`lower(user_email) = $${p}`);
    d1Conditions.push(`user_email = $${p} COLLATE NOCASE`);
  }
  if (startIso) {
    params.push(startIso);
    const p = params.length;
    pgConditions.push(`created_at >= $${p}`);
    d1Conditions.push(`created_at >= $${p}`);
  }
  if (endIso) {
    params.push(endIso);
    const p = params.length;
    pgConditions.push(`created_at <= $${p}`);
    d1Conditions.push(`created_at <= $${p}`);
  }

  const d1Params = [...params];
  const pgParams = [...params];

  if (cleanSearch) {
    const likePattern = `%${cleanSearch}%`;
    pgParams.push(likePattern);
    const pgP = pgParams.length;
    pgConditions.push(`lower(raw::text) LIKE $${pgP}`);
    d1Params.push(likePattern);
    const d1P = d1Params.length;
    d1Conditions.push(`lower(raw) LIKE $${d1P}`);
  }

  pgParams.push(capped);
  d1Params.push(capped);
  const pgWhere = pgConditions.length ? `WHERE ${pgConditions.join(' AND ')}` : '';
  const d1Where = d1Conditions.length ? `WHERE ${d1Conditions.join(' AND ')}` : '';

  const result = await pool.query(
    `SELECT raw FROM audit_logs ${pgWhere} ORDER BY sequence DESC LIMIT $${pgParams.length}`,
    pgParams,
    {
      d1: true,
      d1Text: `SELECT raw FROM audit_logs ${d1Where} ORDER BY sequence DESC LIMIT $${d1Params.length}`,
      d1Params,
      useCache: !fresh && !cleanSearch && !cleanActor && !startIso && !endIso,
      tag: 'audit_logs',
      ttlMs: 15000,
    }
  );
  return (result.rows || []).map((row) => parseRaw(row.raw));
}

async function verifyAuditChainInDB() {
  if (!pool.hasStorage()) return null;

  if (!isPersistentSqlStorage()) {
    const report = verifyAuditTrail(inMemoryAuditLogs, {
      expectedHeadHash: inMemoryChainHead,
      expectedRootHash: inMemoryRootHash,
      expectedEntryCount: inMemoryAuditLogs.length,
    });
    return {
      ...report,
      complete: true,
      source: 'in_memory',
      expectedCount: inMemoryAuditLogs.length,
      chainRevision: inMemoryRevision,
    };
  }

  const state = await readAuditChainStateInDB();
  if (!state) {
    throw missingChainStateError();
  }

  const allEntries = [];
  let cursor = null;
  while (allEntries.length < AUDIT_CHAIN_VERIFY_MAX_ROWS) {
    const page = await readAuditLogPageInDB(cursor, AUDIT_CHAIN_VERIFY_PAGE_SIZE);
    if (!Array.isArray(page) || page.length === 0) break;
    for (const row of page) {
      if (row && row.entry) allEntries.push(row.entry);
    }
    const lastSequence = page[page.length - 1]?.sequence;
    if (page.length < AUDIT_CHAIN_VERIFY_PAGE_SIZE || !Number.isFinite(lastSequence)) break;
    cursor = lastSequence;
  }

  const complete = allEntries.length >= state.entry_count;
  const report = verifyAuditTrail(allEntries, {
    expectedHeadHash: state.head_hash,
    expectedRootHash: state.root_hash,
    expectedEntryCount: state.entry_count,
  });

  return {
    ...report,
    complete,
    source: 'persisted',
    expectedCount: state.entry_count,
    chainRevision: state.revision,
  };
}

function resetInMemoryAuditChainForTesting() {
  inMemoryAuditLogs.length = 0;
  inMemoryChainHead = '';
  inMemoryRootHash = '';
  inMemoryRevision = 0;
}

module.exports = {
  appendAuditLogInDB,
  readAuditChainStateInDB,
  readAuditLogPageInDB,
  listAuditLogsInDB,
  verifyAuditChainInDB,
  parseRaw,
  missingChainStateError,
  nonAtomicAdapterError,
  resetInMemoryAuditChainForTesting,
};
