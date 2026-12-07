#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const resultsPath = path.resolve(process.cwd(), 'test-results/playwright-results.json');

function collectSpecs(suite, parentTitle = '', acc = []) {
  const titlePrefix = parentTitle ? `${parentTitle} › ${suite.title}` : suite.title || '';
  for (const spec of suite.specs || []) {
    for (const testItem of spec.tests || []) {
      const lastResult = (testItem.results || [])[testItem.results.length - 1] || {};
      acc.push({
        feature: suite.file || titlePrefix || 'unknown',
        title: `${titlePrefix ? `${titlePrefix} › ` : ''}${spec.title}`,
        status: lastResult.status || (spec.ok ? 'passed' : 'failed'),
        durationMs: lastResult.duration || 0,
        error: lastResult.error?.message || lastResult.errors?.[0]?.message || null,
        attachments: (lastResult.attachments || []).map((a) => a.name || a.path).filter(Boolean),
      });
    }
  }
  for (const child of suite.suites || []) {
    collectSpecs(child, titlePrefix, acc);
  }
  return acc;
}

if (!fs.existsSync(resultsPath)) {
  console.log('## Playwright E2E Report\n\n> ⚠️ No `test-results/playwright-results.json` file was generated.');
  process.exit(0);
}

const raw = JSON.parse(fs.readFileSync(resultsPath, 'utf8'));
const allTests = [];
for (const rootSuite of raw.suites || []) {
  collectSpecs(rootSuite, '', allTests);
}

const passed = allTests.filter((t) => t.status === 'passed');
const failed = allTests.filter((t) => t.status === 'failed' || t.status === 'timedOut' || t.status === 'interrupted');
const skipped = allTests.filter((t) => t.status === 'skipped');

const overallIcon = failed.length === 0 ? '✅ PASSED' : '❌ FAILED';

const lines = [
  `## ${overallIcon} — Playwright Automated PR E2E Report`,
  '',
  `| Metric | Count |`,
  `| :--- | :--- |`,
  `| **Passed** | ${passed.length} |`,
  `| **Failed** | ${failed.length} |`,
  `| **Skipped** | ${skipped.length} |`,
  `| **Total** | ${allTests.length} |`,
  '',
];

if (passed.length > 0) {
  lines.push('### Passed Test Cases');
  for (const t of passed) {
    lines.push(`- ✅ \`${t.feature}\`: ${t.title} (${Math.round(t.durationMs)}ms)`);
  }
  lines.push('');
}

if (failed.length > 0) {
  lines.push('### Failed Test Cases & Debugging Info');
  for (const t of failed) {
    lines.push(`- ❌ **Feature:** \`${t.feature}\``);
    lines.push(`  - **Test:** ${t.title}`);
    if (t.error) {
      lines.push(`  - **Error:** \`${String(t.error).split('\n')[0].slice(0, 300)}\``);
    }
    if (t.attachments.length > 0) {
      lines.push(`  - **Artifacts (screenshots/traces):** ${t.attachments.join(', ')} (see \`playwright-report\` artifact)`);
    }
    lines.push(`  - **Suggested Debugging:** Download the \`playwright-report\` workflow artifact and run \`npx playwright show-trace <trace.zip>\` to inspect DOM snapshots, console logs, and network 5xx responses.`);
  }
  lines.push('');
}

console.log(lines.join('\n'));
