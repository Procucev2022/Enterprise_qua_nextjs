#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';

const SMOKE_SUITE = 'e2e/suites/smoke.spec.ts';

const ALL_SUITES = [
  SMOKE_SUITE,
  'e2e/suites/auth.spec.ts',
  'e2e/suites/buyer-portal.spec.ts',
  'e2e/suites/vendor-portal.spec.ts',
  'e2e/suites/vendor-upload-ai.spec.ts',
  'e2e/suites/rfq-management.spec.ts',
  'e2e/suites/quotation-management.spec.ts',
  'e2e/suites/subscription-billing.spec.ts',
  'e2e/suites/credit-management.spec.ts',
  'e2e/suites/dashboard.spec.ts',
];

const CORE_FULL_REGRESSION_PATTERNS = [
  /^playwright\.config\.ts$/,
  /^e2e\/helpers\//,
  /^\.github\/workflows\/pr-playwright\.yml$/,
  /^package\.json$/,
  /^frontend\/package\.json$/,
  /^backend\/package\.json$/,
  /^backend\/src\/(app|server)\.js$/,
  /^backend\/src\/services\/storeService\.js$/,
  /^backend\/src\/config\/constants\.js$/,
  /^backend\/src\/db\/pool\.js$/,
  /^frontend\/lib\/store\.tsx$/,
  /^frontend\/app\/layout\.tsx$/,
  /^frontend\/next\.config\.mjs$/,
];

const FEATURE_RULES = [
  {
    suite: 'e2e/suites/auth.spec.ts',
    patterns: [
      /^frontend\/app\/(login|buyer-first-login|vendor-first-login)\//,
      /^frontend\/lib\/authClient\.ts$/,
      /^backend\/src\/(routes|controllers|services|middleware)\/.*auth/i,
      /^e2e\/suites\/auth\.spec\.ts$/,
    ],
  },
  {
    suite: 'e2e/suites/buyer-portal.spec.ts',
    patterns: [
      /^frontend\/app\/buyer\/(buyer-directory|profile|buyer-profile|buyer-account-table|vendor-summary)/,
      /^backend\/src\/(routes|controllers)\/buyerAccount/,
      /^e2e\/suites\/buyer-portal\.spec\.ts$/,
    ],
  },
  {
    suite: 'e2e/suites/vendor-portal.spec.ts',
    patterns: [
      /^frontend\/app\/vendor\/(vendor-profile|vendor_profile|opportunity-feed|item-catalogue|qualification-form)/,
      /^frontend\/app\/vendors\//,
      /^backend\/src\/(routes|controllers)\/vendor(Controller|DossierExtensions|s)/,
      /^e2e\/suites\/vendor-portal\.spec\.ts$/,
    ],
  },
  {
    suite: 'e2e/suites/vendor-upload-ai.spec.ts',
    patterns: [
      /^frontend\/app\/buyer\/ingestion-wizard/,
      /^frontend\/app\/category-manager\/VendorUploadModal\.tsx$/,
      /^frontend\/lib\/vendorUpload/,
      /^backend\/src\/services\/largeFileIngestionService\.js$/,
      /^e2e\/suites\/vendor-upload-ai\.spec\.ts$/,
    ],
  },
  {
    suite: 'e2e/suites/rfq-management.spec.ts',
    patterns: [
      /^frontend\/app\/(buyer|vendor)\/.*rfq/i,
      /^backend\/src\/(routes|controllers|services)\/.*rfq/i,
      /^e2e\/suites\/rfq-management\.spec\.ts$/,
    ],
  },
  {
    suite: 'e2e/suites/quotation-management.spec.ts',
    patterns: [
      /^frontend\/app\/vendor\/quotation-form/,
      /^frontend\/app\/buyer\/quote-matrix/,
      /^frontend\/app\/components\/SharedBidComparisonMatrix\.tsx$/,
      /^backend\/src\/db\/vendorQuote/,
      /^e2e\/suites\/quotation-management\.spec\.ts$/,
    ],
  },
  {
    suite: 'e2e/suites/subscription-billing.spec.ts',
    patterns: [
      /^frontend\/app\/vendor\/(vendor-subscription|billing-history|vendorPlanPricing)/,
      /^frontend\/app\/buyer\/(subscription-center|billing-history)/,
      /^frontend\/lib\/subscriptionPaymentClient\.ts$/,
      /^backend\/src\/(routes\/subscriptions|services\/zoho|db\/paymentActivation)/,
      /^e2e\/suites\/subscription-billing\.spec\.ts$/,
    ],
  },
  {
    suite: 'e2e/suites/credit-management.spec.ts',
    patterns: [
      /^backend\/src\/services\/vendorCreditLedgerService\.js$/,
      /^backend\/src\/db\/(buyerCreditQueries|vendorQuoteCreditQueries|vendorRfqUnlockQueries)\.js$/,
      /^e2e\/suites\/credit-management\.spec\.ts$/,
    ],
  },
  {
    suite: 'e2e/suites/dashboard.spec.ts',
    patterns: [
      /^frontend\/app\/buyer\/(dashboard|command-center)/,
      /^frontend\/app\/category-manager\/dashboard/,
      /^backend\/src\/controllers\/categoryManagerDashboardController\.js$/,
      /^e2e\/suites\/dashboard\.spec\.ts$/,
    ],
  },
];

function getChangedFiles() {
  if (process.env.CHANGED_FILES) {
    return process.env.CHANGED_FILES.split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean);
  }
  const baseRef = process.env.GITHUB_BASE_REF;
  const targets = baseRef ? [`origin/${baseRef}...HEAD`, 'HEAD~1...HEAD'] : ['HEAD~1...HEAD'];
  for (const range of targets) {
    try {
      const out = execFileSync('git', ['diff', '--name-only', range], { encoding: 'utf8' });
      const files = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (files.length > 0) return files;
    } catch {
      // Try next diff range
    }
  }
  return [];
}

export function selectPlaywrightSuites(changedFiles) {
  if (!changedFiles || changedFiles.length === 0) {
    return { mode: 'full-regression', reason: 'No changed-file diff available; running full regression.', suites: ALL_SUITES };
  }

  for (const file of changedFiles) {
    if (CORE_FULL_REGRESSION_PATTERNS.some((re) => re.test(file))) {
      return { mode: 'full-regression', reason: `Core file changed (${file}); running full regression.`, suites: ALL_SUITES };
    }
  }

  const selected = new Set([SMOKE_SUITE]);
  let hasUnmappedFile = false;

  for (const file of changedFiles) {
    if (/^(docs\/|.*\.md$|\.cursor|\.agents\/)/.test(file)) continue;
    let matched = false;
    for (const rule of FEATURE_RULES) {
      if (rule.patterns.some((re) => re.test(file))) {
        selected.add(rule.suite);
        matched = true;
      }
    }
    if (!matched) {
      hasUnmappedFile = true;
    }
  }

  if (hasUnmappedFile) {
    return {
      mode: 'full-regression',
      reason: 'Unmapped application files changed; running full regression for safety.',
      suites: ALL_SUITES,
    };
  }

  return {
    mode: 'targeted-plus-smoke',
    reason: `Matched ${selected.size - 1} feature suite(s) plus mandatory smoke suite.`,
    suites: Array.from(selected),
  };
}

const changedFiles = getChangedFiles();
const selection = selectPlaywrightSuites(changedFiles);

if (process.argv.includes('--print-json')) {
  console.log(JSON.stringify({ changedFiles, ...selection }, null, 2));
  process.exit(0);
}

console.log(`[Playwright Selector] Mode: ${selection.mode} — ${selection.reason}`);
console.log(`[Playwright Selector] Suites: ${selection.suites.join(', ')}`);

const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const run = spawnSync(npxCmd, ['playwright', 'test', ...selection.suites], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
process.exit(run.status ?? 1);
