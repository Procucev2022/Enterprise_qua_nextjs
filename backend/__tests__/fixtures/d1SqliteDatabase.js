// An in-memory SQLite database built from the real D1 schema: schema.d1.sql, then every numbered
// *.d1.sql migration in order, the way scripts/migrate-d1.js applies them. Tests use it to check
// the query plans and results of D1 statements against the indexes production actually has.
//
// A few migrations repeat a change that schema.d1.sql already contains (for example adding a column
// that the schema now declares). Those statements fail with "duplicate column" or "already exists"
// and are skipped, as migrate-d1 does; any other failure stops the build.
const fs = require('fs');
const path = require('path');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  // node:sqlite requires Node 22+; callers skip their suite when it is missing.
}

const DB_DIR = path.resolve(__dirname, '../../src/db');
const MIGRATIONS_DIR = path.join(DB_DIR, 'migrations');
const TOLERATED_REPLAY_ERRORS = /duplicate column|already exists/i;

function d1SchemaFiles() {
  return [path.join(DB_DIR, 'schema.d1.sql')].concat(
    fs.readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith('.d1.sql'))
      .sort()
      .map((name) => path.join(MIGRATIONS_DIR, name))
  );
}

function applySqlFile(db, file) {
  const sql = fs.readFileSync(file, 'utf8');
  try {
    db.exec(sql);
    return;
  } catch {
    // Apply statement by statement so one replayed statement does not stop the rest of the file.
  }
  // The same splitter migrate-d1 uses, so trigger bodies stay whole.
  const { splitStatements } = require('../../scripts/migrate-d1');
  for (const statement of splitStatements(sql)) {
    try {
      db.exec(`${statement};`);
    } catch (err) {
      if (!TOLERATED_REPLAY_ERRORS.test(String(err.message))) {
        throw new Error(`${path.basename(file)}: ${err.message}`);
      }
    }
  }
}

/** A new in-memory database with the full D1 schema. */
function createD1SqliteDatabase() {
  const db = new DatabaseSync(':memory:');
  for (const file of d1SchemaFiles()) applySqlFile(db, file);
  return db;
}

/**
 * Installs `db` as the Workers D1 binding (globalThis.__CF_ENV__.DB). Every statement run through
 * it is pushed to `statements` as { sql, plan }, where plan is its EXPLAIN QUERY PLAN detail list.
 */
function installD1Binding(db, statements = []) {
  const run = (sql, args) => {
    const returnsRows = /^\s*(SELECT|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
    const explainable = /^\s*(SELECT|WITH|UPDATE|DELETE)\b/i.test(sql);
    const plan = explainable ? db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((row) => row.detail) : [];
    statements.push({ sql, plan });
    if (returnsRows) {
      const results = db.prepare(sql).all(...args);
      return { results, success: true, meta: { changes: results.length } };
    }
    const info = db.prepare(sql).run(...args);
    return { results: [], success: true, meta: { changes: Number(info?.changes || 0) } };
  };
  globalThis.__CF_ENV__ = {
    DB: {
      prepare(sql) {
        return {
          bind: (...args) => ({ all: async () => run(sql, args) }),
          all: async () => run(sql, []),
        };
      },
      async batch(preparedStatements) {
        const out = [];
        for (const stmt of preparedStatements) {
          out.push(await stmt.all());
        }
        return out;
      },
    },
  };
  return statements;
}

/** Names of the indexes defined on `table`. */
function indexNames(db, table) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?").all(table).map((row) => row.name);
}

module.exports = {
  DatabaseSync,
  createD1SqliteDatabase,
  installD1Binding,
  indexNames,
};
