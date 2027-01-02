const express = require('express');
const cors = require('cors');
const path = require('path');
const dotenv = require('dotenv');

// Load environment variables (from working directory and backend directory)
dotenv.config();
try {
  const fs = require('fs');
  const targetEnv = process.env.APP_ENV || (process.env.NODE_ENV === 'production' ? 'prod' : 'dev');
  const envSpecificPath = path.resolve(__dirname, `../.env.${targetEnv}`);
  if (fs.existsSync(envSpecificPath)) {
    dotenv.config({ path: envSpecificPath });
  }
  dotenv.config({ path: path.resolve(__dirname, '../.env') });
} catch {
  // Environment files are optional; Worker bindings and process configuration remain authoritative.
}

const apiRoutes = require('./routes');
const graphqlRoutes = require('./routes/graphql');
const requestLogger = require('./middleware/logger');
const errorHandler = require('./middleware/errorHandler');
const storeService = require('./services/storeService');
const pool = require('./db/pool');
const d1Bridge = require('./db/d1Bridge');
const { createStoreHydrationGate } = require('./middleware/storeHydrationGate');
const { logger } = require('./services/loggerService');
const { GRAPHQL_CONFIG, STORE_HYDRATION_CONFIG, API_NO_STORE_HEADERS } = require('./config/constants');

const app = express();
app.set('etag', false);

const LOCAL_DEV_ORIGINS = ['http://localhost:3000', 'http://localhost:3001', 'http://localhost:4000'];

function buildAllowedOrigins() {
  const configured = String(process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return configured.length > 0 ? Array.from(new Set([...LOCAL_DEV_ORIGINS, ...configured])) : null;
}

const corsOptions = {
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    const allowlist = buildAllowedOrigins();
    if (!allowlist || allowlist.includes(origin)) return callback(null, true);
    return callback(null, false);
  },
};

// Baseline security headers, request logging, and CORS preflight run before any hydration work.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(requestLogger);

// Prevent browser/CDN/proxy caching of dynamic API and GraphQL payloads so every
// browser and PC reads consistent live database state.
const disableApiCaching = (req, res, next) => {
  res.setHeader('Cache-Control', API_NO_STORE_HEADERS.CACHE_CONTROL);
  res.setHeader('Pragma', API_NO_STORE_HEADERS.PRAGMA);
  res.setHeader('Expires', API_NO_STORE_HEADERS.EXPIRES);
  next();
};
app.use('/api', disableApiCaching);
app.use('/graphql', disableApiCaching);
// GraphQL accepts only bounded JSON bodies even though selected file-ingestion
// APIs need the larger workspace upload limit below.
app.use('/graphql', express.json({ limit: GRAPHQL_CONFIG.MAX_REQUEST_BODY_BYTES }));
app.use('/api/graphql', express.json({ limit: GRAPHQL_CONFIG.MAX_REQUEST_BODY_BYTES }));
app.use('/graphql', express.urlencoded({ extended: true, limit: GRAPHQL_CONFIG.MAX_REQUEST_BODY_BYTES }));
app.use('/api/graphql', express.urlencoded({ extended: true, limit: GRAPHQL_CONFIG.MAX_REQUEST_BODY_BYTES }));
// Large upload/base64 routes keep the 50mb limit; standard JSON routes use 2mb.
const LARGE_BODY_PREFIXES = [
  '/api/rfqs/extract',
  '/api/rfqs/ingest',
  '/api/rfqs/attachments',
  '/api/vendors/bulk-import',
  '/api/vendor-ingestion',
  '/api/evaluations',
  '/api/document-vault',
  '/api/buyer-accounts',
  '/api/vendors',
  '/api/rfqs',
];
const captureRawBody = (req, _res, buf) => {
  req.rawBody = buf.toString('utf8');
};
const largeJsonParser = express.json({ limit: '50mb', verify: captureRawBody });
const defaultJsonParser = express.json({ limit: '2mb', verify: captureRawBody });
const largeUrlencodedParser = express.urlencoded({ extended: true, limit: '50mb' });
const defaultUrlencodedParser = express.urlencoded({ extended: true, limit: '2mb' });
app.use((req, res, next) => {
  const reqPath = String(req.path || '');
  const useLarge =
    LARGE_BODY_PREFIXES.some((prefix) => reqPath === prefix || reqPath.startsWith(`${prefix}/`)) ||
    reqPath.includes('/documents') ||
    reqPath.includes('/quote-attachments') ||
    reqPath.includes('/attachments');
  return (useLarge ? largeJsonParser : defaultJsonParser)(req, res, next);
});
app.use((req, res, next) => {
  const reqPath = String(req.path || '');
  const useLarge =
    LARGE_BODY_PREFIXES.some((prefix) => reqPath === prefix || reqPath.startsWith(`${prefix}/`)) ||
    reqPath.includes('/documents') ||
    reqPath.includes('/quote-attachments') ||
    reqPath.includes('/attachments');
  return (useLarge ? largeUrlencodedParser : defaultUrlencodedParser)(req, res, next);
});

function pathMatchesPrefix(requestPath, prefix) {
  return requestPath === prefix || requestPath.startsWith(`${prefix}/`);
}

function shouldSkipStoreHydration(requestPath = '/') {
  const normalized = String(requestPath || '/');
  if (
    !STORE_HYDRATION_CONFIG.HYDRATED_PREFIXES.some((prefix) => pathMatchesPrefix(normalized, prefix))
  ) {
    return true;
  }
  return STORE_HYDRATION_CONFIG.SKIP_PATHS.some((prefix) => pathMatchesPrefix(normalized, prefix));
}

// Worker isolates may need storeService's legacy in-memory projection for a
// subset of domain routes. Do not pay the multi-table hydration cost for
// database-only APIs, health checks, or external integrations. Failed hydration
// is a retryable outage for legacy routes; never continue with stale seed state.
// The gate also stops a failing load from repeating on every request, and it
// keeps frontend log ingestion off the store path (see middleware/storeHydrationGate.js).
app.use(createStoreHydrationGate({
  storeService,
  hasStorage: () => pool.hasStorage(),
  isOverloaded: d1Bridge.isD1Overloaded,
  shouldSkipPath: shouldSkipStoreHydration,
  logger,
}));

// API Health & Root Endpoints
app.get('/health', (req, res) => {
  res.json({
    status: 'UP',
    version: '2.0.0',
    platform: 'Procucev Enterprise (QUA AI 2.0) Node.js Backend API',
    timestamp: new Date().toISOString(),
  });
});

app.get('/', (req, res) => {
  res.json({
    name: 'Procucev Enterprise Procurement Backend API',
    version: '2.0.0',
    status: 'ONLINE',
    endpoints: {
      health: '/health',
      apiBase: '/api',
      graphql: '/graphql',
      rfqs: '/api/rfqs',
      vendors: '/api/vendors',
      evaluations: '/api/evaluations',
      buyerAccounts: '/api/buyer-accounts',
      auditLogs: '/api/audit',
      systemConfig: '/api/system-config',
      catalogue: '/api/catalogue',
      supportChat: '/api/support-chat',
      logs: '/api/logs',
      internalTasks: '/api/internal-tasks',
      tickets: '/api/tickets',
      approvals: '/api/approvals',
      scorecard: '/api/scorecard',
    },
  });
});

// Mount GraphQL root route
app.use('/graphql', graphqlRoutes);

// Mount Main API Routes
app.use('/api', apiRoutes);

// 404 Handler for Unknown Routes
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: 'Endpoint not found',
    path: req.originalUrl,
  });
});

// Global Error Handler
app.use(errorHandler);

module.exports = app;
