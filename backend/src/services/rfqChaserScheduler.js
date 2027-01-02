/**
 * RFQ Chaser Scheduler
 *
 * Schedules real multi-channel follow-up notifications for vendors when an RFQ
 * is created or a vendor is manually invited.  The dispatch sequence mirrors
 * the plan feature copy on the subscription-center page:
 *
 *   Channel     Delay    Purpose
 *   ---------   ------   -----------------------------------------------
 *   SMS         5 min    Within 5 minutes of RFQ → SMS reminder
 *   Call        6 h      After 6 hours → Call reminder (logic kept, telephony deferred)
 *   WhatsApp    12 h     After another 6 hours (total 12h) → WhatsApp reminder
 *   Email       24 h     After 24 hours → Email reminder
 *
 * All delays are configurable via CHASER_DELAYS in constants.js, which itself
 * reads from env vars (CHASER_*_DELAY_MS) so they can be shortened in staging
 * or tests without a code change.
 *
 * Design decisions
 * ─────────────────
 * • Node deployments use timers to wake the durable queue for low-latency
 *   dispatch. Cloudflare Workers dispatch due D1 jobs from a Cron Trigger,
 *   since request-scoped timers cannot reliably survive for hours.
 *
 * • Node timers are re-armed from the persisted queue on server boot. Workers
 *   claim due queue rows directly from the Cron Trigger instead.
 *
 * • Provider failures are recorded with bounded backoff retries; one bad vendor
 *   number never aborts the rest of the fan-out.
 *
 * • Timers are trackable via `pendingTimers` (Map rfqNumber → timer ids[])
 *   so the test suite can inspect or cancel them without going async.
 */

const {
  CHASER_DELAYS,
  FOLLOW_UP_BUSINESS_HOURS,
  RFQ_COMPARISON_NOTIFICATION_DELAY_MS,
  RFQ_COMPARISON_STALE_CLAIM_MS,
  RFQ_COMPARISON_QUEUE_MAX_LIMIT,
  RFQ_COMPARISON_MEMORY_DEDUPE_LIMIT,
  VENDOR_MAILBOX_CHANNELS,
} = require('../config/constants');
const smsService = require('./smsService');
const whatsAppService = require('./whatsAppService');
const mailerService = require('./mailerService');
const { logger } = require('./loggerService');
const domainQueries = require('../db/domainQueries');
const obdCallRules = require('./obdCallRules');
const pool = require('../db/pool');
const rfqComparisonQueueQueries = require('../db/rfqComparisonQueueQueries');
const d1Bridge = require('../db/d1Bridge');
const { getD1Binding, getWaitUntil } = d1Bridge;

const _ignoreError = (error) => logger.warn(
  'Best-effort chaser job persistence failed',
  { error },
  'RFQ_CHASER'
);

async function _recordChaserJobFired(jobId, followUpOptions = {}) {
  if (!jobId) return;
  if (Array.isArray(followUpOptions?.firedJobIds)) {
    followUpOptions.firedJobIds.push(jobId);
    return;
  }
  await domainQueries.markChaserJobFiredInDB(jobId).catch(_ignoreError);
}

// ── Timer registry ────────────────────────────────────────────────────────────
// Maps rfqNumber → array of NodeJS.Timeout handles.
// Only used by tests (clearScheduledChasers) and graceful shutdown.
const pendingTimers = new Map();

// Maps durable RFQ comparison job IDs to Node timer handles. Workers rely on
// Cron and never populate this registry.
const pendingComparisonTimers = new Map();
const completedMemoryComparisonJobs = new Set();

const FAST_MODE_CALL_DELAY_MS = 60 * 60 * 1000;
const FAST_MODE_WHATSAPP_DELAY_MS = 2 * 60 * 60 * 1000;

function _isChaserChannelEnabled(envName) {
  const raw = (globalThis.__CF_ENV__ && globalThis.__CF_ENV__[envName]) ?? process.env[envName];
  return String(raw ?? 'true').trim().toLowerCase() !== 'false';
}
// Maps `${dayKey}:${dailyVendorKey}` → { handle, fireAtMs, jobId, rfqNumber }
const dailyVendorCallTimers = new Map();
// Tracks `${dayKey}:${dailyVendorKey}` keys that already received today's automatic call.
const dailyVendorCallsSent = new Set();

// Maps `${rfqNumber}:${vendorKey}:${channel}` → NodeJS.Timeout handle.
// Ensures identical chaser timers are never scheduled twice for the same vendor & channel.
const activeScheduledTimers = new Map();

function _registerTimer(rfqNumber, handle) {
  if (!pendingTimers.has(rfqNumber)) pendingTimers.set(rfqNumber, []);
  pendingTimers.get(rfqNumber).push(handle);
}

function _comparisonJobId(rfqId) {
  const safeRfqId = String(rfqId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  return `comparison-${safeRfqId}`;
}

function buildBuyerComparisonJobIntent(rfq, delayMs = RFQ_COMPARISON_NOTIFICATION_DELAY_MS) {
  if (!rfq || !(rfq.id || rfq.rfqNumber) || !rfq.rfqNumber) return null;
  const fireAt = new Date(Date.now() + Math.max(0, Number(delayMs) || 0)).toISOString();
  return {
    id: _comparisonJobId(rfq.id || rfq.rfqNumber),
    rfqId: rfq.id || rfq.rfqNumber,
    rfqNumber: rfq.rfqNumber,
    fireAt,
  };
}

async function _persistBuyerComparisonJob(rfq, fireAt) {
  try {
    return await rfqComparisonQueueQueries.insertRFQComparisonJobInDB({
      id: _comparisonJobId(rfq.id || rfq.rfqNumber),
      rfqId: rfq.id || rfq.rfqNumber,
      rfqNumber: rfq.rfqNumber,
      fireAt,
    });
  } catch (error) {
    logger.error('Failed to persist durable RFQ comparison notification', {
      error,
      rfqId: rfq.id,
      rfqNumber: rfq.rfqNumber,
      fireAt,
    }, 'RFQ_COMPARISON_QUEUE');
    return null;
  }
}

function _scheduleComparisonTimer(job, fallbackRfq, persistPromise) {
  if (!job || !job.id || pendingComparisonTimers.has(job.id)) return false;
  const delay = Math.max(0, new Date(job.fire_at || job.fireAt).getTime() - Date.now());
  const handle = setTimeout(async () => {
    pendingComparisonTimers.delete(job.id);
    try {
      const persisted = await persistPromise;
      if (persisted) {
        await dispatchDueRFQComparisonJobs(1, job.id);
      } else {
        await _dispatchRFQComparisonNotification(job, fallbackRfq);
        if (completedMemoryComparisonJobs.size >= RFQ_COMPARISON_MEMORY_DEDUPE_LIMIT) {
          const oldestJobId = completedMemoryComparisonJobs.values().next().value;
          if (oldestJobId !== undefined) completedMemoryComparisonJobs.delete(oldestJobId);
        }
        completedMemoryComparisonJobs.add(job.id);
      }
    } catch (error) {
      logger.error('Node RFQ comparison notification timer failed', {
        error,
        jobId: job.id,
        rfqId: job.rfq_id || job.rfqId,
        rfqNumber: job.rfq_number || job.rfqNumber,
      }, 'RFQ_COMPARISON_QUEUE');
    }
  }, delay);
  if (handle && handle.unref) handle.unref();
  pendingComparisonTimers.set(job.id, handle);
  logger.info('Scheduled Node RFQ comparison notification', {
    jobId: job.id,
    rfqId: job.rfq_id || job.rfqId,
    rfqNumber: job.rfq_number || job.rfqNumber,
    delayMs: delay,
  }, 'RFQ_COMPARISON_QUEUE');
  return true;
}

/** Persist a buyer comparison notification and dispatch it through Cron on Workers. */
function scheduleBuyerComparison(rfq, delayMs = RFQ_COMPARISON_NOTIFICATION_DELAY_MS) {
  const intent = buildBuyerComparisonJobIntent(rfq, delayMs);
  if (!intent) {
    logger.warn('Skipped RFQ comparison scheduling because RFQ identifiers are incomplete', {
      rfqId: rfq && rfq.id,
      rfqNumber: rfq && rfq.rfqNumber,
    }, 'RFQ_COMPARISON_QUEUE');
    return null;
  }
  const job = {
    id: intent.id,
    rfq_id: intent.rfqId,
    rfq_number: intent.rfqNumber,
    fire_at: intent.fireAt,
  };
  if (completedMemoryComparisonJobs.has(job.id)) {
    logger.info('Skipped duplicate in-memory RFQ comparison notification', {
      jobId: job.id,
      rfqNumber: job.rfq_number,
    }, 'RFQ_COMPARISON_QUEUE');
    return job.id;
  }
  const persistPromise = _persistBuyerComparisonJob(rfq, intent.fireAt);

  if (d1Bridge.getD1Binding()) {
    const waitUntil = d1Bridge.getWaitUntil();
    if (waitUntil) waitUntil(persistPromise);
    logger.info('Queued durable Worker RFQ comparison notification for Cron dispatch', {
      jobId: job.id,
      rfqId: job.rfq_id,
      rfqNumber: job.rfq_number,
      fireAt: intent.fireAt,
    }, 'RFQ_COMPARISON_QUEUE');
    return job.id;
  }

  _scheduleComparisonTimer(job, rfq, persistPromise);
  return job.id;
}

function schedulePersistedBuyerComparison(rfq, intent) {
  if (!rfq || !intent || !intent.id || !intent.fireAt || !intent.rfqNumber) return null;
  const job = {
    id: intent.id,
    rfq_id: intent.rfqId,
    rfq_number: intent.rfqNumber,
    fire_at: intent.fireAt,
  };
  if (d1Bridge.getD1Binding()) {
    logger.info('Registered atomically persisted Worker RFQ comparison job for Cron dispatch', {
      jobId: job.id,
      rfqId: job.rfq_id,
      rfqNumber: job.rfq_number,
      fireAt: job.fire_at,
    }, 'RFQ_COMPARISON_QUEUE');
    return job.id;
  }
  _scheduleComparisonTimer(job, rfq, Promise.resolve(job));
  return job.id;
}

async function _dispatchRFQComparisonNotification(job, fallbackRfq = null) {
  const rfqId = job.rfq_id || job.rfqId;
  const rfqNumber = job.rfq_number || job.rfqNumber;
  let rfq = null;
  if (rfqId) rfq = await domainQueries.getRFQByIdFromDB(rfqId);
  if (!rfq && rfqNumber) rfq = await domainQueries.getRFQByNumberFromDB(rfqNumber);
  if (!rfq) rfq = fallbackRfq;
  if (!rfq) throw new Error(`RFQ ${rfqNumber || rfqId || 'unknown'} was not found for comparison notification`);

  // Lazy require avoids a module initialization cycle: storeService owns the
  // scheduler for enqueueing, while this dispatcher calls back after startup.
  const storeService = require('./storeService');
  const deliveryState = await storeService.dispatchBuyerComparisonNotification(rfq, {
    emailCompleted: Boolean(job.email_completed_at),
    smsCompleted: Boolean(job.sms_completed_at),
  });
  if (deliveryState.emailCompleted) {
    await rfqComparisonQueueQueries.markRFQComparisonChannelCompleteInDB(job.id, 'email');
  }
  if (deliveryState.smsCompleted) {
    await rfqComparisonQueueQueries.markRFQComparisonChannelCompleteInDB(job.id, 'sms');
  }
  if (!deliveryState.emailCompleted || !deliveryState.smsCompleted) {
    const failedChannels = [
      !deliveryState.emailCompleted ? 'email' : null,
      !deliveryState.smsCompleted ? 'sms' : null,
    ].filter(Boolean);
    throw new Error(`RFQ comparison delivery remains incomplete for ${failedChannels.join(', ')}`);
  }
}

/** Claim and deliver due comparison notifications from the durable queue. */
async function dispatchDueRFQComparisonJobs(limit = 25, jobId = null) {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - RFQ_COMPARISON_STALE_CLAIM_MS);
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), RFQ_COMPARISON_QUEUE_MAX_LIMIT);
  const jobs = await rfqComparisonQueueQueries.claimDueRFQComparisonJobsFromDB(
    now.toISOString(),
    staleBefore.toISOString(),
    safeLimit,
    jobId
  );
  let sent = 0;
  let failed = 0;
  for (const job of jobs) {
    try {
      await _dispatchRFQComparisonNotification(job);
      await rfqComparisonQueueQueries.markRFQComparisonJobCompleteInDB(job.id);
      sent++;
    } catch (error) {
      failed++;
      logger.error('Durable RFQ comparison notification dispatch failed', {
        error,
        jobId: job.id,
        rfqId: job.rfq_id,
        rfqNumber: job.rfq_number,
        attempts: job.attempts,
      }, 'RFQ_COMPARISON_QUEUE');
      try {
        await rfqComparisonQueueQueries.markRFQComparisonJobFailedInDB(job.id, error.message);
      } catch (stateError) {
        logger.error('Failed to update durable RFQ comparison job after dispatch failure', {
          error: stateError,
          jobId: job.id,
          rfqNumber: job.rfq_number,
        }, 'RFQ_COMPARISON_QUEUE');
      }
    }
  }

  logger.info('RFQ comparison Cron dispatch complete', {
    claimed: jobs.length,
    sent,
    failed,
    jobId,
  }, 'RFQ_COMPARISON_QUEUE');

  if (!getD1Binding() && failed > 0) {
    await recoverRFQComparisonJobsOnBoot();
  }
  return { claimed: jobs.length, sent, failed };
}

/** Re-arm pending comparison jobs after Node process startup. */
async function recoverRFQComparisonJobsOnBoot() {
  if (process.env.NODE_ENV === 'test' || getD1Binding()) return;
  try {
    const pending = await rfqComparisonQueueQueries.getPendingRFQComparisonJobsFromDB(1000);
    if (!pending.length) {
      logger.info('RFQ comparison queue recovery found no pending jobs', {}, 'RFQ_COMPARISON_QUEUE');
      return;
    }
    let recovered = 0;
    for (const row of pending) {
      if (_scheduleComparisonTimer(row, null, Promise.resolve(row))) recovered++;
    }
    logger.info('Recovered pending Node RFQ comparison notification jobs', {
      pending: pending.length,
      recovered,
    }, 'RFQ_COMPARISON_QUEUE');
  } catch (error) {
    logger.error('Failed to recover Node RFQ comparison notification jobs', { error }, 'RFQ_COMPARISON_QUEUE');
  }
}

/**
 * Cancel all pending chaser timers for one RFQ.
 * Called when an RFQ is deleted or closed so stale dispatches never fire.
 */
function clearScheduledChasers(rfqNumber) {
  const handles = pendingTimers.get(rfqNumber) || [];
  handles.forEach((h) => clearTimeout(h));
  pendingTimers.delete(rfqNumber);

  for (const [key, handle] of activeScheduledTimers.entries()) {
    if (key.startsWith(`${rfqNumber}:`)) {
      clearTimeout(handle);
      activeScheduledTimers.delete(key);
    }
  }

  for (const [dailyKey, entry] of dailyVendorCallTimers.entries()) {
    if (!rfqNumber || entry.rfqNumber === rfqNumber) {
      clearTimeout(entry.handle);
      dailyVendorCallTimers.delete(dailyKey);
    }
  }
  if (!rfqNumber) {
    dailyVendorCallsSent.clear();
  }

  if (handles.length > 0) {
    logger.info(
      `Cleared ${handles.length} pending chaser timer(s) for ${rfqNumber}`,
      { rfqNumber },
      'RFQ_CHASER'
    );
  }
  // Cancel persisted jobs in D1 (best-effort — never throw)
  domainQueries.cancelChaserJobsForRFQInDB(rfqNumber).catch(_ignoreError);
}

// ── Per-vendor dispatch helpers ───────────────────────────────────────────────

/**
 * Fire-and-forget WhatsApp invite for one vendor.
 * Returns the Promise so tests can await it; storeService ignores the return.
 */
function _ensureFollowUpVendorRecord(fup, vendor) {
  if (!Array.isArray(fup.vendors) || !vendor) return null;
  const vendorEmailLower = String(vendor.email || '').trim().toLowerCase();
  const vendorNameLower = String(vendor.name || vendor.vendorName || '').trim().toLowerCase();
  let vRecord = fup.vendors.find(
    (v) =>
      v &&
      ((vendor.id && (v.vendorId === vendor.id || v.id === vendor.id)) ||
        (vendorNameLower &&
          (String(v.vendorName || '').trim().toLowerCase() === vendorNameLower ||
            String(v.name || '').trim().toLowerCase() === vendorNameLower)) ||
        (vendorEmailLower && String(v.email || '').trim().toLowerCase() === vendorEmailLower))
  );
  if (!vRecord) {
    vRecord = {
      id: vendor.id,
      vendorId: vendor.id,
      name: vendor.name || vendor.vendorName || '',
      vendorName: vendor.vendorName || vendor.name || '',
      overallStatus: 'Pending',
      bidStatus: 'Pending',
    };
    fup.vendors.push(vRecord);
  } else {
    if (!vRecord.vendorId && vRecord.id) vRecord.vendorId = vRecord.id;
    if (!vRecord.vendorName && (vRecord.name || vendor.name)) vRecord.vendorName = vRecord.name || vendor.name;
    if (!vRecord.name && vRecord.vendorName) vRecord.name = vRecord.vendorName;
    if (!vRecord.overallStatus) vRecord.overallStatus = vRecord.bidStatus === 'Submitted' ? 'Responded' : 'Pending';
    if (!vRecord.bidStatus) vRecord.bidStatus = 'Pending';
  }
  return vRecord;
}

/**
 * Updates in-memory RFQ follow-up stats upon successful chaser dispatch.
 */
function _updateLiveFollowUpStats(rfqNumber, channel, vendor, fallbackRfq = null, options = {}) {
  if (!rfqNumber) return;
  try {
    const storeService = require('./storeService');
    const liveRfq = options.preferFallback && fallbackRfq
      ? fallbackRfq
      : (storeService.getRFQById ? storeService.getRFQById(rfqNumber) : null) || fallbackRfq;
    if (!liveRfq) return;
    if (!liveRfq.followUpData) {
      liveRfq.followUpData = {
        totalInvited: Array.isArray(liveRfq.assignedVendors) ? liveRfq.assignedVendors.length : 0,
        vendors: Array.isArray(liveRfq.assignedVendors) ? [...liveRfq.assignedVendors] : [],
        smsStats: { total: (liveRfq.assignedVendors || []).length, delivered: 0, clicked: 0 },
        whatsappStats: { total: (liveRfq.assignedVendors || []).length, delivered: 0, read: 0, replied: 0 },
        emailStats: { total: (liveRfq.assignedVendors || []).length, delivered: 0, sent24h: 0, opened: 0 },
      };
    }
    const fup = liveRfq.followUpData;
    const timestamp = new Date().toISOString();
    const vRecord = _ensureFollowUpVendorRecord(fup, vendor);

    if (channel === 'whatsapp') {
      // A provider acceptance is counted as "sent". "delivered" needs a real delivery receipt, and none is recorded here.
      if (!fup.whatsappStats) fup.whatsappStats = { total: 0, sent: 0, delivered: 0, read: 0, replied: 0 };
      const prevWaStatus = vRecord?.whatsapp?.status;
      if (!['sent', 'delivered', 'read', 'replied'].includes(prevWaStatus || '')) {
        fup.whatsappStats.sent = (fup.whatsappStats.sent || 0) + 1;
      }
      if (fup.whatsappStats.sent > (fup.whatsappStats.total || 0)) {
        fup.whatsappStats.total = fup.whatsappStats.sent;
      }
      if (vRecord) {
        vRecord.whatsapp = { status: 'sent', lastAttempt: timestamp };
        vRecord.lastInteraction = timestamp;
      }
    } else if (channel === 'sms') {
      if (!fup.smsStats) fup.smsStats = { total: 0, sent: 0, delivered: 0, clicked: 0 };
      fup.smsStats.sent = (fup.smsStats.sent || 0) + 1;
      if (fup.smsStats.sent > (fup.smsStats.total || 0)) {
        fup.smsStats.total = fup.smsStats.sent;
      }
      if (vRecord) {
        vRecord.sms = { status: 'sent', lastAttempt: timestamp };
        vRecord.lastInteraction = timestamp;
      }
    } else if (channel === 'email') {
      if (!fup.emailStats) fup.emailStats = { total: 0, delivered: 0, sent24h: 0, opened: 0 };
      fup.emailStats.sent24h = (fup.emailStats.sent24h || 0) + 1;
      if (fup.emailStats.sent24h > (fup.emailStats.total || 0)) {
        fup.emailStats.total = fup.emailStats.sent24h;
      }
      if (vRecord) {
        vRecord.email = { status: 'sent', lastAttempt: timestamp };
        vRecord.emailSent = true;
        vRecord.email24h = { is24hReminderSent: true, status: 'sent', lastAttempt: timestamp };
        vRecord.lastInteraction = timestamp;
      }
    }

    if (options.updatedRfqNumbers instanceof Set) options.updatedRfqNumbers.add(rfqNumber);
    if (options.persist !== false) {
      if (typeof storeService._persistRFQ === 'function') {
        storeService._persistRFQ(liveRfq);
      } else if (typeof domainQueries.upsertRFQInDB === 'function') {
        domainQueries.upsertRFQInDB(liveRfq).catch((error) => {
          logger.warn('RFQ follow-up status persistence failed after chaser dispatch', {
            rfqNumber,
            channel,
            error,
          }, 'RFQ_CHASER');
        });
      }
    }
  } catch (error) {
    logger.warn('Could not update live RFQ follow-up statistics after chaser dispatch', {
      rfqNumber,
      channel,
      vendorId: vendor?.id || null,
      error,
    }, 'RFQ_CHASER');
  }
}

function _isMode3ScopedRfq(rfq) {
  if (!rfq || typeof rfq !== 'object') return false;
  const mode = String(rfq.sourcingMode || '').trim().toLowerCase();
  return (mode === 'mode_3' || mode === 'v3' || mode === 'version_3') &&
    typeof rfq.mode3ProcucevDispatchPolicy === 'string';
}

async function _isMode3FollowUpPaused(rfq, vendor) {
  if (!_isMode3ScopedRfq(rfq) || !vendor) return false;
  try {
    const storeService = require('./storeService');
    if (typeof storeService.evaluateMode3VendorAccessAsync === 'function') {
      const access = await storeService.evaluateMode3VendorAccessAsync(rfq, vendor);
      return Boolean(access && access.followUpPaused);
    }
    if (typeof storeService.evaluateMode3VendorAccess === 'function') {
      const access = storeService.evaluateMode3VendorAccess(rfq, vendor);
      return Boolean(access && access.followUpPaused);
    }
  } catch (err) {
    logger.warn(`[CHASER] Mode 3 policy check failed for ${vendor?.id || 'unknown'}: ${err.message}`, {}, 'RFQ_CHASER');
  }
  return false;
}

function _isMode3FollowUpPausedSync(rfq, vendor) {
  if (!rfq || !vendor) return false;
  const mode = String(rfq.sourcingMode || '').trim().toLowerCase();
  if (mode !== 'mode_3' && mode !== 'v3' && mode !== 'version_3') return false;
  if (typeof rfq.mode3ProcucevDispatchPolicy !== 'string') return false;
  try {
    const storeService = require('./storeService');
    if (typeof storeService.evaluateMode3VendorAccess === 'function') {
      const access = storeService.evaluateMode3VendorAccess(rfq, vendor);
      return Boolean(access && access.followUpPaused);
    }
  } catch (_err) {
    return false;
  }
  return false;
}

async function _dispatchWhatsApp(rfq, vendor, jobId, attempt = 1, followUpOptions = {}) {
  if (process.env.NODE_ENV === 'test') return { channel: 'whatsapp', skipped: true };
  if (!_isChaserChannelEnabled('CHASER_WHATSAPP_ENABLED')) {
    logger.info(
      `[CHASER] WhatsApp disabled via CHASER_WHATSAPP_ENABLED for ${vendor.name} on ${rfq.rfqNumber}`,
      { rfqNumber: rfq.rfqNumber, vendorId: vendor.id },
      'RFQ_CHASER'
    );
    await _recordChaserJobFired(jobId, followUpOptions);
    return { channel: 'whatsapp', skipped: true, reason: 'disabled' };
  }
  const storeService = require('./storeService');
  const liveRfq = (!followUpOptions.preferFallback && (rfq?.id || rfq?.rfqNumber) && typeof storeService.getRFQById === 'function'
    ? storeService.getRFQById(rfq.id || rfq.rfqNumber)
    : null) || rfq;

  if (obdCallRules.isRfqStopped(liveRfq)) {
    logger.info(
      `[CHASER] WhatsApp skipped for ${vendor.name} on ${liveRfq?.rfqNumber || 'unknown'} — RFQ is ${liveRfq?.status || 'closed'}`,
      { rfqNumber: liveRfq?.rfqNumber || null, vendorId: vendor.id || null },
      'RFQ_CHASER'
    );
    await _recordChaserJobFired(jobId, followUpOptions);
    return { channel: 'whatsapp', skipped: true, reason: 'rfq_closed' };
  }

  if (obdCallRules.hasVendorQuoted(liveRfq, vendor)) {
    logger.info(
      `[CHASER] WhatsApp skipped for ${vendor.name} on ${liveRfq.rfqNumber} — vendor already submitted a quote`,
      { rfqNumber: liveRfq.rfqNumber, vendorId: vendor.id || null },
      'RFQ_CHASER'
    );
    await _recordChaserJobFired(jobId, followUpOptions);
    return { channel: 'whatsapp', skipped: true, reason: 'quote_submitted' };
  }

  if (_isMode3ScopedRfq(liveRfq) && await _isMode3FollowUpPaused(liveRfq, vendor)) {
    logger.info(
      `[CHASER] WhatsApp paused for ${vendor.name} on ${liveRfq.rfqNumber} — Mode 3 evaluation required`,
      { rfqNumber: liveRfq.rfqNumber, vendorId: vendor.id || null },
      'RFQ_CHASER'
    );
    return { channel: 'whatsapp', skipped: true, reason: 'mode3_evaluation_pending' };
  }

  const phone = vendor.phone || vendor.mobile || vendor.mobileNumber;
  if (!phone) {
    logger.debug(`[CHASER] WhatsApp skipped for ${vendor.name} — no phone`, {}, 'RFQ_CHASER');
    await _recordChaserJobFired(jobId, followUpOptions);
    return { channel: 'whatsapp', skipped: true };
  }
  try {
    const result = await whatsAppService.sendRFQInvitationWhatsApp({
      phone,
      vendorName: vendor.name,
      contactPerson: vendor.contactPerson,
      rfqNumber: rfq.rfqNumber,
      rfqTitle: rfq.title,
      vendorEmail: vendor.email,
      deliveryDate: rfq.targetDeliveryDate || rfq.deadline,
      deliveryLocation: rfq.deliveryLocation || rfq.deliveryCity,
    });
    const isConfirmedSent = Boolean(
      result &&
      result.success === true &&
      (!result.status || ['sent', 'delivered', 'received', 'accepted', 'ok'].includes(String(result.status).toLowerCase()))
    );
    logger.info(
      `[CHASER] WhatsApp → ${vendor.name} (${phone}) for ${rfq.rfqNumber}: ${isConfirmedSent ? `ok (${result.messageId})` : `failed — ${result?.error || 'unknown'}`}`,
      { rfqNumber: rfq.rfqNumber, vendorId: vendor.id, success: isConfirmedSent },
      'RFQ_CHASER'
    );
    if (jobId) {
      if (isConfirmedSent) await _recordChaserJobFired(jobId, followUpOptions);
      else await domainQueries.markChaserJobFailedInDB(jobId, result?.error || 'gateway error', attempt).catch(_ignoreError);
    }
    if (isConfirmedSent) _updateLiveFollowUpStats(rfq.rfqNumber, 'whatsapp', vendor, rfq, followUpOptions);
    return { channel: 'whatsapp', success: isConfirmedSent };
  } catch (err) {
    logger.error(`[CHASER] WhatsApp error for ${vendor.name}: ${err.message}`, err, 'RFQ_CHASER');
    if (jobId) await domainQueries.markChaserJobFailedInDB(jobId, err.message, attempt).catch(_ignoreError);
    return { channel: 'whatsapp', success: false, error: err.message };
  }
}

/**
 * Fire-and-forget SMS chaser for one vendor.
 */
async function _dispatchSms(rfq, vendor, jobId, attempt = 1, followUpOptions = {}) {
  if (process.env.NODE_ENV === 'test') return { channel: 'sms', skipped: true };
  if (!_isChaserChannelEnabled('CHASER_SMS_ENABLED')) {
    logger.info(
      `[CHASER] SMS disabled via CHASER_SMS_ENABLED for ${vendor.name} on ${rfq.rfqNumber}`,
      { rfqNumber: rfq.rfqNumber, vendorId: vendor.id },
      'RFQ_CHASER'
    );
    await _recordChaserJobFired(jobId, followUpOptions);
    return { channel: 'sms', skipped: true, reason: 'disabled' };
  }
  if (_isMode3ScopedRfq(rfq) && await _isMode3FollowUpPaused(rfq, vendor)) {
    logger.info(
      `[CHASER] SMS paused for ${vendor.name} on ${rfq.rfqNumber} — Mode 3 evaluation required`,
      { rfqNumber: rfq.rfqNumber, vendorId: vendor.id || null },
      'RFQ_CHASER'
    );
    return { channel: 'sms', skipped: true, reason: 'mode3_evaluation_pending' };
  }

  let phone = vendor.phone || vendor.mobile || vendor.mobileNumber;
  if (!phone && vendor.id) {
    try {
      const storeService = require('./storeService');
      let full = storeService.getVendorById ? storeService.getVendorById(vendor.id, 'all') : null;
      if (!full && !storeService.isHydratedFromDB && typeof storeService.getVendorByIdWithDBFallback === 'function') {
        full = await storeService.getVendorByIdWithDBFallback(vendor.id, 'all');
      }
      if (full) phone = full.phone || full.mobile || full.mobileNumber;
    } catch (error) {
      logger.warn(
        'Could not load vendor contact for SMS chaser; continuing with supplied contact fields',
        { vendorId: vendor.id, error },
        'RFQ_CHASER'
      );
    }
  }
  if (!phone) {
    logger.debug(`[CHASER] SMS skipped for ${vendor.name} — no phone`, {}, 'RFQ_CHASER');
    await _recordChaserJobFired(jobId, followUpOptions);
    return { channel: 'sms', skipped: true };
  }
  try {
    const bidUrl = whatsAppService.generateOneClickBidUrl(rfq.rfqNumber, vendor.email);
    const result = await smsService.sendRFQChaserSms({
      mobile: phone,
      vendorName: vendor.name,
      rfqNumber: rfq.rfqNumber,
      rfqTitle: rfq.title,
      bidLink: bidUrl,
    });
    logger.info(
      `[CHASER] SMS → ${vendor.name} (${phone}) for ${rfq.rfqNumber}: ${result.success ? `ok (${result.messageId})` : `failed — ${result.error || 'unknown'}`}`,
      { rfqNumber: rfq.rfqNumber, vendorId: vendor.id, success: result.success },
      'RFQ_CHASER'
    );
    if (jobId) {
      if (result.success) await _recordChaserJobFired(jobId, followUpOptions);
      else await domainQueries.markChaserJobFailedInDB(jobId, result.error || 'gateway error', attempt).catch(_ignoreError);
    }
    if (result.success) _updateLiveFollowUpStats(rfq.rfqNumber, 'sms', vendor, rfq, followUpOptions);
    return { channel: 'sms', success: result.success };
  } catch (err) {
    logger.error(`[CHASER] SMS error for ${vendor.name}: ${err.message}`, err, 'RFQ_CHASER');
    if (jobId) await domainQueries.markChaserJobFailedInDB(jobId, err.message, attempt).catch(_ignoreError);
    return { channel: 'sms', success: false, error: err.message };
  }
}

/**
 * Fire-and-forget 24h reminder email for one vendor who has not yet quoted.
 * Uses the same sendRfqInviteEmail used on creation — non-responding vendors
 * receive the full RFQ detail email again as a formal reminder, labelled as a
 * follow-up, always routed from the configured direct RFQ mailbox
 * (VENDOR_DIRECT_RFQ_EMAIL_ADDRESS) with From & Reply-To pointing there so
 * vendor replies with quotes are processed cleanly by the email gateway.
 */
async function _dispatchReminderEmail(rfq, vendor, creditInfo = {}, jobId, attempt = 1, followUpOptions = {}) {
  if (process.env.NODE_ENV === 'test') return { channel: 'email', skipped: true };
  if (!vendor.email) {
    logger.debug(`[CHASER] Reminder email skipped for ${vendor.name} — no email`, {}, 'RFQ_CHASER');
    await _recordChaserJobFired(jobId, followUpOptions);
    return { channel: 'email', skipped: true };
  }
  try {
    const storeService = require('./storeService');
    const liveRfq = (!followUpOptions.preferFallback && (rfq?.id || rfq?.rfqNumber) && typeof storeService.getRFQById === 'function'
      ? storeService.getRFQById(rfq.id || rfq.rfqNumber)
      : null) || rfq;

    if (obdCallRules.isRfqStopped(liveRfq)) {
      logger.info(
        `[CHASER] Reminder email skipped for ${vendor.email} on ${liveRfq?.rfqNumber || 'unknown'} — RFQ is ${liveRfq?.status || 'closed'}`,
        { rfqNumber: liveRfq?.rfqNumber || null, vendorId: vendor.id || null },
        'RFQ_CHASER'
      );
      await _recordChaserJobFired(jobId, followUpOptions);
      return { channel: 'email', skipped: true, reason: 'rfq_closed' };
    }

    if (obdCallRules.hasVendorQuoted(liveRfq, vendor)) {
      logger.info(
        `[CHASER] Reminder email skipped for ${vendor.email} on ${liveRfq.rfqNumber} — vendor already submitted a quote`,
        { rfqNumber: liveRfq.rfqNumber, vendorId: vendor.id || null },
        'RFQ_CHASER'
      );
      await _recordChaserJobFired(jobId, followUpOptions);
      return { channel: 'email', skipped: true, reason: 'quote_submitted' };
    }

    if (_isMode3ScopedRfq(liveRfq) && await _isMode3FollowUpPaused(liveRfq, vendor)) {
      logger.info(
        `[CHASER] Reminder email paused for ${vendor.email} on ${liveRfq.rfqNumber} — Mode 3 evaluation required`,
        { rfqNumber: liveRfq.rfqNumber, vendorId: vendor.id || null },
        'RFQ_CHASER'
      );
      return { channel: 'email', skipped: true, reason: 'mode3_evaluation_pending' };
    }

    const normEmail = String(vendor.email || '').trim().toLowerCase();
    const vendorIdStr = vendor.id ? String(vendor.id) : null;
    const assignedMatch = (Array.isArray(liveRfq.assignedVendors) ? liveRfq.assignedVendors : []).find((entry) =>
      entry && (
        (vendorIdStr && (String(entry.id || '') === vendorIdStr || String(entry.vendorId || '') === vendorIdStr)) ||
        (normEmail && String(entry.email || entry.corporateEmail || '').trim().toLowerCase() === normEmail)
      )
    ) || null;
    const followUpVendorMatch = (Array.isArray(liveRfq.followUpData?.vendors) ? liveRfq.followUpData.vendors : []).find((entry) =>
      entry && (
        (vendorIdStr && (String(entry.id || '') === vendorIdStr || String(entry.vendorId || '') === vendorIdStr)) ||
        (normEmail && String(entry.email || entry.vendorEmail || entry.corporateEmail || '').trim().toLowerCase() === normEmail)
      )
    ) || null;

    if (followUpVendorMatch?.email24h?.is24hReminderSent === true) {
      logger.info(
        `[CHASER] Reminder email skipped for ${vendor.email} on ${liveRfq.rfqNumber} — 24h reminder already sent`,
        { rfqNumber: liveRfq.rfqNumber, vendorId: vendor.id || null },
        'RFQ_CHASER'
      );
      await _recordChaserJobFired(jobId, followUpOptions);
      return { channel: 'email', skipped: true, reason: 'already_sent' };
    }

    let trackedInvite = null;
    if (
      pool.hasStorage() &&
      typeof domainQueries.findRfqVendorInvitesByRfqNumberFromDB === 'function' &&
      liveRfq.rfqNumber
    ) {
      const dbInvites = await domainQueries.findRfqVendorInvitesByRfqNumberFromDB(liveRfq.rfqNumber).catch(() => []);
      trackedInvite = (Array.isArray(dbInvites) ? dbInvites : []).find((row) =>
        row && (
          (vendorIdStr && String(row.vendor_id || '') === vendorIdStr) ||
          (normEmail && String(row.vendor_email || '').trim().toLowerCase() === normEmail)
        )
      ) || null;
    }

    const mergedVendor = { ...(assignedMatch || {}), ...(followUpVendorMatch || {}), ...vendor };
    const isBuyerUploaded = mailerService.isBuyerUploadedVendor
      ? mailerService.isBuyerUploadedVendor(mergedVendor, {}, liveRfq)
      : false;
    const inviteOrigin =
      trackedInvite?.invite_origin ||
      mergedVendor.inviteOrigin ||
      null;
    const directChannel = VENDOR_MAILBOX_CHANNELS.DIRECT;
    const directFrom = typeof mailerService.vendorFromAddress === 'function'
      ? mailerService.vendorFromAddress({ channel: directChannel })
      : undefined;
    const directReplyTo = typeof mailerService.vendorGatewayAddress === 'function'
      ? mailerService.vendorGatewayAddress({ channel: directChannel })
      : undefined;

    const inviteMessageId = liveRfq.rfqNumber && typeof mailerService.buildRfqInviteMessageId === 'function'
      ? mailerService.buildRfqInviteMessageId(liveRfq.rfqNumber, vendor.id || 'vendor')
      : undefined;
    const result = await mailerService.sendRfqInviteEmail(vendor.email, {
      rfq: liveRfq,
      recipientName: mergedVendor.contactPerson || mergedVendor.name,
      freeCreditsRemaining: creditInfo.freeCreditsRemaining ?? null,
      isSubscribed: creditInfo.isSubscribed ?? false,
      isReminder: true,
      vendor: mergedVendor,
      isBuyerUploaded,
      isCmAssigned: Boolean(mergedVendor.isCmAssigned || inviteOrigin === 'cm_assigned'),
      isCmCreated: Boolean(mergedVendor.isCmCreated || mergedVendor.createdByRole === 'category_manager' || inviteOrigin === 'cm_created'),
      inviteChannel: directChannel,
      mailboxChannel: directChannel,
      replyToQuoteAllowed: true,
      ...(inviteOrigin ? { inviteOrigin } : {}),
      ...(directFrom ? { from: directFrom } : {}),
      ...(directReplyTo ? { replyTo: directReplyTo, senderMailbox: directReplyTo } : {}),
      ...(inviteMessageId ? { messageId: inviteMessageId } : {}),
    });
    logger.info(
      `[CHASER] Reminder email → ${vendor.email} for ${liveRfq.rfqNumber}: ${result.sent ? 'sent' : `not sent — ${result.reason || 'unknown'}`}`,
      { rfqNumber: liveRfq.rfqNumber, vendorId: vendor.id, sent: result.sent, mailboxChannel: directChannel },
      'RFQ_CHASER'
    );
    if (jobId) {
      if (result.sent) await _recordChaserJobFired(jobId, followUpOptions);
      else await domainQueries.markChaserJobFailedInDB(jobId, result.reason || 'email delivery failed', attempt).catch(_ignoreError);
    }
    if (result.sent) {
      _updateLiveFollowUpStats(liveRfq.rfqNumber, 'email', vendor, liveRfq, followUpOptions);
    }
    return { channel: 'email', sent: result.sent };
  } catch (err) {
    logger.error(`[CHASER] Reminder email error for ${vendor.email}: ${err.message}`, err, 'RFQ_CHASER');
    if (jobId) await domainQueries.markChaserJobFailedInDB(jobId, err.message, attempt).catch(_ignoreError);
    return { channel: 'email', sent: false, error: err.message };
  }
}

/**
 * Call reminder step for one vendor, placed through the OBD voice gateway.
 *
 * Which vendors are called, when, with which recorded message, and whether a
 * missed call is retried come from OBD_CALL_RULES (see obdCallRules.js). The
 * rules are checked again here, when the call is due, so a vendor who has
 * quoted since the job was queued is never called.
 *
 * The job is closed as skipped without calling when automatic calls are off
 * (OBD_AUTO_REMINDER_CALLS), the gateway or the rules are not usable, the
 * vendor has no phone, the RFQ is closed, the vendor has quoted, or no rule
 * matches. It is moved to a later time when the rule's delay has not passed
 * yet or the time is outside OBD_CALL_HOURS.
 *
 * @param {object} [jobMeta] { createdAt } of the queued job, when known
 */
async function _dispatchCall(rfq, vendor, jobId, followUpOptions = {}, attempt = 1, jobMeta = {}) {
  const step = await _prepareCall(rfq, vendor, jobId, followUpOptions, attempt, jobMeta);
  if (!step.prepared) return step.result;
  const [result] = await _placePreparedCalls([step.prepared]);
  return result;
}

/**
 * First half of a call step: checks the rules for one due call job. Returns
 * { result } when the job is finished without calling (skipped or moved to a
 * later time), or { prepared } when the vendor should be called now.
 */
async function _prepareCall(rfq, vendor, jobId, followUpOptions = {}, attempt = 1, jobMeta = {}) {
  if (process.env.NODE_ENV === 'test' && !process.env.OBD_TEST_LIVE) return { result: { channel: 'call', skipped: true } };
  const obdVoiceService = require('./obdVoiceService');
  const phone = vendor.phone || vendor.mobile || vendor.mobileNumber;
  const skip = async (reason, extra = {}) => {
    logger.info(
      `[CHASER] Call reminder for ${vendor.name} on ${rfq.rfqNumber} skipped (${reason})`,
      { rfqNumber: rfq.rfqNumber, vendorId: vendor.id, reason, ...extra },
      'RFQ_CHASER'
    );
    await _recordChaserJobFired(jobId, followUpOptions);
    return { result: { channel: 'call', skipped: true, reason } };
  };

  if (!obdVoiceService.isConfigured() || !obdVoiceService.OBD_CONFIG.AUTO_REMINDER_CALLS_ENABLED || !phone) {
    return skip(!phone ? 'no_phone' : 'calling_not_configured');
  }

  const { rules, error: rulesError } = obdCallRules.getRules();
  if (rulesError) {
    logger.error(`[CHASER] Automatic calls are stopped: ${rulesError}`, { rfqNumber: rfq.rfqNumber }, 'RFQ_CHASER');
    return skip('call_rules_invalid');
  }
  const { window: callWindow, error: hoursError } = obdCallRules.getCallHours();
  if (hoursError) {
    logger.error(`[CHASER] Automatic calls are stopped: ${hoursError}`, { rfqNumber: rfq.rfqNumber }, 'RFQ_CHASER');
    return skip('call_hours_invalid');
  }

  const callVendor = obdCallRules.mergeVendorWithRfq(rfq, vendor);
  const vendorType = obdCallRules.classifyVendor(rfq, vendor);
  const quoted = obdCallRules.hasVendorQuoted(rfq, vendor);
  if (!quoted && _isMode3ScopedRfq(rfq) && await _isMode3FollowUpPaused(rfq, vendor)) {
    logger.info(
      `[CHASER] Call reminder paused for ${vendor.name} on ${rfq.rfqNumber} — Mode 3 evaluation required`,
      { rfqNumber: rfq.rfqNumber, vendorId: vendor.id || null },
      'RFQ_CHASER'
    );
    return { result: { channel: 'call', skipped: true, reason: 'mode3_evaluation_pending' } };
  }
  const retryNumber = obdCallRules.retryNumberFromJobId(jobId);
  const stage = obdCallRules.callStageFromJobId(jobId);

  let downloaded = false;
  const needsDownloadState = !quoted && stage === obdCallRules.STAGE_REMINDER && obdCallRules.needsDownloadState(rules, vendorType);
  if (needsDownloadState && vendor.id) {
    downloaded = await domainQueries.hasVendorUnlockedRfqInDB(vendor.id, [rfq.id, rfq.rfqNumber]).catch((err) => {
      logger.warn(`[CHASER] Could not read whether ${vendor.name} downloaded ${rfq.rfqNumber}; treating it as not downloaded: ${err.message}`, {}, 'RFQ_CHASER');
      return false;
    });
  }

  let lastCallStatus = null;
  if (retryNumber > 0 && vendor.id) {
    lastCallStatus = await obdVoiceService.getLatestCallStatus(rfq.rfqNumber, vendor.id).catch(() => null);
  }

  const isDailyJob = _isDailyAggregatedJobId(jobId);
  const isExpressJob = _isExpressCallJobId(jobId);
  const isAggregatedCallJob = isDailyJob || isExpressJob;
  const createdAt = _parseQueueTimestamp(jobMeta && jobMeta.createdAt);
  const decision = obdCallRules.decideCall({
    rules,
    rfq,
    vendorType,
    quoted,
    downloaded,
    retryNumber,
    lastCallStatus,
    scheduledFrom: isAggregatedCallJob ? null : createdAt,
    callWindow,
    stage,
  });

  if (decision.action === 'skip' && !(isAggregatedCallJob && decision.reason === 'no_matching_rule')) {
    return skip(decision.reason, { vendorType, stage, rule: decision.rule ? decision.rule.name : null, retryNumber });
  }
  if (decision.action === 'defer') {
    const moved = jobId ? await domainQueries.rescheduleChaserJobInDB(jobId, decision.fireAt.toISOString()).catch(() => false) : false;
    if (moved) {
      logger.info(
        `[CHASER] Call reminder for ${vendor.name} on ${rfq.rfqNumber} moved to ${decision.fireAt.toISOString()} (${decision.reason})`,
        { rfqNumber: rfq.rfqNumber, vendorId: vendor.id, reason: decision.reason, fireAt: decision.fireAt.toISOString() },
        'RFQ_CHASER'
      );
      return { result: { channel: 'call', skipped: true, deferred: true, reason: decision.reason } };
    }
    return skip(`${decision.reason}_not_rescheduled`);
  }

  // Daily aggregated automatic call (Normal Mode: 1 call/vendor/IST day) or
  // Express Mode call (bypasses 1-call-per-day limit), both using the 11 scripts.
  const now = new Date();
  const dayStart = obdCallRules.startOfCallDay(now);
  const dayStartIso = dayStart.toISOString();
  const dayKey = obdCallRules.formatIstDayKey(now);
  const dailyKey = `${dayKey}:${_dailyVendorKey(vendor)}`;

  if (isAggregatedCallJob) {
    const allowed = obdCallRules.nextAllowedCallTime(now, callWindow);
    if (allowed.getTime() > now.getTime()) {
      const moved = jobId ? await domainQueries.rescheduleChaserJobInDB(jobId, allowed.toISOString()).catch(() => false) : false;
      if (moved) return { result: { channel: 'call', skipped: true, deferred: true, reason: 'outside_call_hours' } };
      return skip('outside_call_hours_not_rescheduled');
    }
    if (isDailyJob) {
      if (dailyVendorCallsSent.has(dailyKey)) {
        return skip('daily_limit', { dailyKey });
      }
      let callsToday = [];
      try {
        callsToday = await obdVoiceService.getCallsToPhoneSince(phone, dayStartIso);
      } catch (err) {
        logger.warn(`[CHASER] Could not read today's calls to ${vendor.name}; trying again later: ${err.message}`, {}, 'RFQ_CHASER');
        const fireAt = obdCallRules.nextAllowedCallTime(new Date(now.getTime() + 30 * 60000), callWindow);
        const moved = jobId ? await domainQueries.rescheduleChaserJobInDB(jobId, fireAt.toISOString()).catch(() => false) : false;
        if (moved) return { result: { channel: 'call', skipped: true, deferred: true, reason: 'daily_calls_unreadable' } };
        return skip('daily_calls_unreadable_not_rescheduled');
      }
      if (callsToday.length >= 1) {
        return skip('daily_limit', { dailyKey, callsToday: callsToday.length });
      }
    }
    const dayEndIso = new Date(dayStart.getTime() + 86400000 - 1).toISOString();
    const eligible = await _countEligibleDailyRfqsForVendor(vendor, dayStartIso, dayEndIso, rfq);
    const voiceFile = obdCallRules.resolveAggregatedRfqVoiceFile(eligible.count);
    if (!voiceFile) {
      return skip('no_eligible_rfqs', { dailyKey });
    }
    const aggregatedRule = {
      ...decision.rule,
      promptId: voiceFile.fileId,
      voiceFileName: voiceFile.fileName,
      maxRetries: 0,
    };
    return {
      prepared: {
        rfq,
        vendor,
        callVendor,
        jobId,
        followUpOptions,
        attempt,
        rule: aggregatedRule,
        vendorType,
        retryNumber: 0,
        callWindow,
        dailyKey,
        eligibleRfqCount: eligible.count,
        eligibleRfqs: eligible.rfqs,
      },
    };
  }

  // Legacy per-RFQ call path: one automatic call per vendor per day across all RFQs.
  let daily;
  try {
    daily = obdCallRules.decideDailyVendorCall(await obdVoiceService.getCallsToPhoneSince(phone, dayStartIso), { now });
  } catch (err) {
    logger.warn(`[CHASER] Could not read today's calls to ${vendor.name}; trying again later: ${err.message}`, {}, 'RFQ_CHASER');
    daily = { action: 'defer', reason: 'daily_calls_unreadable', fireAt: new Date(now.getTime() + 30 * 60000) };
  }
  if (daily.action === 'defer') {
    const fireAt = obdCallRules.nextAllowedCallTime(daily.fireAt, callWindow);
    const moved = jobId ? await domainQueries.rescheduleChaserJobInDB(jobId, fireAt.toISOString()).catch(() => false) : false;
    if (moved) {
      logger.info(
        `[CHASER] Call reminder for ${vendor.name} on ${rfq.rfqNumber} moved to ${fireAt.toISOString()} (${daily.reason})`,
        { rfqNumber: rfq.rfqNumber, vendorId: vendor.id, reason: daily.reason, fireAt: fireAt.toISOString() },
        'RFQ_CHASER'
      );
      return { result: { channel: 'call', skipped: true, deferred: true, reason: daily.reason } };
    }
    return skip(`${daily.reason}_not_rescheduled`);
  }

  return {
    prepared: { rfq, vendor, callVendor, jobId, followUpOptions, attempt, rule: decision.rule, vendorType, retryNumber, callWindow },
  };
}

/**
 * Second half of a call step: places the calls that are due now with as few
 * ICS campaigns as possible. ICS limits how many campaigns an account may
 * create per hour, so the calls that share a voice file go out as one campaign
 * (at most OBD_MAX_CONTACTS_PER_CAMPAIGN numbers each), and campaigns over
 * OBD_MAX_CAMPAIGNS_PER_HOUR wait until the budget frees up.
 * @param {object[]} prepared from _prepareCall
 * @returns {Promise<object[]>} one step result per prepared call, in order
 */
async function _placePreparedCalls(prepared) {
  const obdVoiceService = require('./obdVoiceService');
  const results = prepared.map(() => null);
  const groups = new Map();
  const phonesInBatch = new Set();
  for (let index = 0; index < prepared.length; index += 1) {
    const p = prepared[index];
    // A vendor with several RFQs due now gets one call, not one per RFQ; the
    // others wait for the next day, like any call over the daily limit.
    const phone = obdVoiceService.cleanPhoneNumber(p.callVendor.phone || p.callVendor.mobile || p.callVendor.mobileNumber);
    if (phone && phonesInBatch.has(phone)) {
      const reason = 'vendor_called_in_this_batch';
      const fireAt = obdCallRules.nextAllowedCallTime(
        new Date(obdCallRules.startOfCallDay(new Date()).getTime() + 86400000),
        p.callWindow || null
      );
      const moved = p.jobId ? await domainQueries.rescheduleChaserJobInDB(p.jobId, fireAt.toISOString()).catch(() => false) : false;
      if (!moved) await _recordChaserJobFired(p.jobId, p.followUpOptions);
      logger.info(
        `[CHASER] Call reminder for ${p.vendor.name} on ${p.rfq.rfqNumber} ${moved ? `moved to ${fireAt.toISOString()}` : 'skipped'} (${reason})`,
        { rfqNumber: p.rfq.rfqNumber, vendorId: p.vendor.id, reason },
        'RFQ_CHASER'
      );
      results[index] = { channel: 'call', skipped: true, deferred: moved, reason };
      continue;
    }
    if (phone) phonesInBatch.add(phone);
    const voice = p.rule.promptId || '';
    if (!groups.has(voice)) groups.set(voice, []);
    groups.get(voice).push(index);
  }
  const max = obdVoiceService.OBD_CONFIG.MAX_CONTACTS_PER_CAMPAIGN;
  const campaigns = [];
  for (const [voice, indexes] of groups) {
    for (let start = 0; start < indexes.length; start += max) campaigns.push({ voice, chunk: indexes.slice(start, start + max) });
  }
  // Fullest campaigns first, so the hourly budget reaches the most vendors.
  campaigns.sort((a, b) => b.chunk.length - a.chunk.length);
  const allowed = await _campaignBudget(campaigns.length);
  for (const { chunk } of campaigns.slice(allowed.count)) {
    for (const i of chunk) results[i] = await _holdForCampaignBudget(prepared[i], allowed.nextAt);
  }
  for (const { voice, chunk } of campaigns.slice(0, allowed.count)) {
    const voiceFileName = prepared[chunk[0]]?.rule?.voiceFileName || undefined;
    let callResults;
    try {
      callResults = chunk.length === 1
        ? [await obdVoiceService.dispatchVendorCall({ rfq: prepared[chunk[0]].rfq, vendor: prepared[chunk[0]].callVendor, source: 'scheduler', promptId: voice, voiceFileName })]
        : await obdVoiceService.dispatchVendorCalls(
          chunk.map((i) => ({ rfq: prepared[i].rfq, vendor: prepared[i].callVendor })),
          { source: 'scheduler', promptId: voice, voiceFileName }
        );
      chunk.forEach((i, k) => {
        if (prepared[i].dailyKey && callResults[k]?.success) {
          dailyVendorCallsSent.add(prepared[i].dailyKey);
        }
      });
    } catch (err) {
      callResults = chunk.map(() => ({ thrown: err }));
    }
    // One outcome per vendor whatever came back, and each finished on its own, so a
    // malformed result or one failing record cannot skip the calls already placed.
    const outcomes = obdVoiceService.normalizeCallResults(callResults, chunk.length, 'no result');
    for (let k = 0; k < chunk.length; k += 1) {
      try {
        results[chunk[k]] = await _finishCall(prepared[chunk[k]], outcomes[k]);
      } catch (finishErr) {
        logger.error(
          `[CHASER] Could not record the call to ${prepared[chunk[k]].vendor.name} on ${prepared[chunk[k]].rfq.rfqNumber}: ${finishErr.message}`,
          finishErr,
          'RFQ_CHASER'
        );
        results[chunk[k]] = { channel: 'call', success: false, error: finishErr.message };
      }
    }
  }
  return results;
}

/**
 * How many of the campaigns wanted now may be created without going over
 * OBD_MAX_CAMPAIGNS_PER_HOUR in the last 60 minutes, and when the next one may
 * be created once the budget is used up. If the count cannot be read, every
 * campaign goes ahead (ICS still refuses past its own limit, see _finishCall).
 * @returns {Promise<{ count: number, nextAt: Date }>}
 */
async function _campaignBudget(wanted) {
  const obdVoiceService = require('./obdVoiceService');
  const now = Date.now();
  const hour = 60 * 60000;
  const limit = obdVoiceService.OBD_CONFIG.MAX_CAMPAIGNS_PER_HOUR;
  let recent;
  try {
    recent = await obdVoiceService.getCampaignsCreatedSince(new Date(now - hour).toISOString());
  } catch (err) {
    logger.warn(`[CHASER] Could not count the campaigns of the last hour; placing the calls anyway: ${err.message}`, {}, 'RFQ_CHASER');
    return { count: wanted, nextAt: new Date(now) };
  }
  const count = Math.max(0, Math.min(wanted, limit - recent.count));
  // A slot frees when the oldest campaign of the window is an hour old.
  const freesAt = recent.oldestAt ? recent.oldestAt.getTime() + hour + 60000 : now + 10 * 60000;
  const nextAt = new Date(Math.max(freesAt, now + 5 * 60000));
  if (count < wanted) {
    logger.warn(
      `[CHASER] ${recent.count} call campaigns in the last hour (limit ${limit}); ${wanted - count} campaign(s) held until ${nextAt.toISOString()}`,
      { recent: recent.count, limit, wanted, held: wanted - count, nextAt: nextAt.toISOString() },
      'RFQ_CHASER'
    );
  }
  return { count, nextAt };
}

/** Moves a call that did not fit in this hour's campaign budget to when a campaign may be created again. */
async function _holdForCampaignBudget(p, nextAt) {
  const reason = 'campaign_hourly_budget';
  const fireAt = obdCallRules.nextAllowedCallTime(nextAt, p.callWindow || null);
  const moved = p.jobId ? await domainQueries.rescheduleChaserJobInDB(p.jobId, fireAt.toISOString()).catch(() => false) : false;
  if (!moved) {
    if (p.jobId) await domainQueries.markChaserJobFailedInDB(p.jobId, 'Call held: hourly campaign limit reached', p.attempt).catch(_ignoreError);
    return { channel: 'call', success: false, error: 'Call held: hourly campaign limit reached' };
  }
  logger.info(
    `[CHASER] Call reminder for ${p.vendor.name} on ${p.rfq.rfqNumber} moved to ${fireAt.toISOString()} (${reason})`,
    { rfqNumber: p.rfq.rfqNumber, vendorId: p.vendor.id, reason, fireAt: fireAt.toISOString() },
    'RFQ_CHASER'
  );
  return { channel: 'call', skipped: true, deferred: true, reason };
}

async function _recordAttemptOnRfq(targetRfq, targetVendor, result, followUpOptions) {
  const obdVoiceService = require('./obdVoiceService');
  if (followUpOptions.updatedRfqNumbers instanceof Set) {
    // Cron batch: the cached RFQ is saved once at the end of the batch, so the
    // attempt is written onto it (a separate save would be overwritten).
    obdVoiceService.recordCallAttempt(targetRfq, targetVendor, result);
    if (followUpOptions.rfqCache instanceof Map && !followUpOptions.rfqCache.has(targetRfq.rfqNumber)) {
      followUpOptions.rfqCache.set(targetRfq.rfqNumber, targetRfq);
    }
    followUpOptions.updatedRfqNumbers.add(targetRfq.rfqNumber);
    return;
  }
  const storeService = require('./storeService');
  await storeService.applyRfqCallUpdate(targetRfq.id || targetRfq.rfqNumber, (stored) => {
    obdVoiceService.recordCallAttempt(stored, targetVendor, result);
  }).catch((err) => logger.error(`[CHASER] Call result for ${targetRfq.rfqNumber} not recorded on the RFQ: ${err.message}`, err, 'RFQ_CHASER'));
}

/** Closes one call job after the gateway answered: marks it, queues the retry, records the attempt. */
async function _finishCall(p, result) {
  const { rfq, vendor, jobId, followUpOptions, attempt, rule, vendorType, retryNumber, callWindow } = p;
  const obdVoiceService = require('./obdVoiceService');
  if (result && result.thrown) {
    const err = result.thrown;
    logger.error(`[CHASER] Call error for ${vendor.name} on ${rfq.rfqNumber}: ${err.message}`, err, 'RFQ_CHASER');
    if (jobId) await domainQueries.markChaserJobFailedInDB(jobId, err.message, attempt).catch(_ignoreError);
    return { channel: 'call', success: false, error: err.message };
  }
  try {
    logger.info(
      `[CHASER] Call → ${vendor.name} for ${rfq.rfqNumber} (rule ${rule.name}${retryNumber ? `, retry ${retryNumber}` : ''}): ${result.success ? `queued (${result.campaignId})` : `not placed — ${result.error || result.status}`}`,
      { rfqNumber: rfq.rfqNumber, vendorId: vendor.id, success: result.success, campaignId: result.campaignId, rule: rule.name, vendorType, retryNumber, promptId: rule.promptId || null },
      'RFQ_CHASER'
    );
    // ICS refused the campaign because the account reached its hourly campaign
    // limit: try again in an hour (within calling hours) instead of failing.
    if (result.status === 'rate_limited' && jobId) {
      const fireAt = obdCallRules.nextAllowedCallTime(new Date(Date.now() + 60 * 60000), callWindow || null);
      const moved = await domainQueries.rescheduleChaserJobInDB(jobId, fireAt.toISOString()).catch(() => false);
      if (moved) {
        logger.warn(
          `[CHASER] ICS hourly campaign limit reached; call to ${vendor.name} on ${rfq.rfqNumber} moved to ${fireAt.toISOString()}`,
          { rfqNumber: rfq.rfqNumber, vendorId: vendor.id, fireAt: fireAt.toISOString() },
          'RFQ_CHASER'
        );
        return { channel: 'call', skipped: true, deferred: true, reason: 'ics_hourly_limit' };
      }
    }
    if (jobId) {
      if (result.success || result.status === 'skipped') await _recordChaserJobFired(jobId, followUpOptions);
      else await domainQueries.markChaserJobFailedInDB(jobId, result.error || 'voice gateway error', attempt).catch(_ignoreError);
    }
    if (result.success && jobId && retryNumber < rule.maxRetries) {
      const retryJob = _buildChaserJobRecord(obdCallRules.nextRetryJobId(jobId), rfq, vendor, 'call', rule.retryAfterMinutes * 60000);
      await domainQueries.insertChaserJobInDB(retryJob).catch((err) => logger.warn(
        `[CHASER] Retry call for ${vendor.name} on ${rfq.rfqNumber} could not be queued: ${err.message}`, {}, 'RFQ_CHASER'
      ));
    }
    if (result.status !== 'skipped') {
      await _recordAttemptOnRfq(rfq, vendor, result, followUpOptions);
      if (Array.isArray(p.eligibleRfqs)) {
        for (const otherRfq of p.eligibleRfqs) {
          if (otherRfq.rfqNumber === rfq.rfqNumber) continue;
          await _recordAttemptOnRfq(otherRfq, _findMatchingAssignedVendor(otherRfq, vendor) || vendor, result, followUpOptions);
        }
      }
    }
    return { channel: 'call', success: result.success, campaignId: result.campaignId, rule: rule.name, ...(result.success ? {} : { error: result.error }) };
  } catch (err) {
    logger.error(`[CHASER] Call error for ${vendor.name} on ${rfq.rfqNumber}: ${err.message}`, err, 'RFQ_CHASER');
    if (jobId) await domainQueries.markChaserJobFailedInDB(jobId, err.message, attempt).catch(_ignoreError);
    return { channel: 'call', success: false, error: err.message };
  }
}

/** Reads a chaser_queue timestamp ("2026-12-03 06:30:00" is UTC, as D1 writes it). */
function _parseQueueTimestamp(value) {
  if (!value) return null;
  const text = String(value).trim();
  const iso = text.includes('T') ? text : text.replace(' ', 'T');
  const date = new Date(/[zZ]$|[+-]dd:?dd$/.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Milliseconds before the first call to this vendor: the shortest delay of the
 * OBD_CALL_RULES rules for its vendor type. null when no rule calls this kind
 * of vendor. When the rules are broken, the old fixed delay is kept (the call
 * is then skipped when due, and the problem logged).
 */
function _callDelayMsFor(rfq, vendor, fallbackMs) {
  const { rules, error } = obdCallRules.getRules();
  if (error) return fallbackMs;
  const minutes = obdCallRules.firstCallDelayMinutes(rules, obdCallRules.classifyVendor(rfq, vendor));
  return minutes === null ? null : Math.round(minutes * 60000);
}

/**
 * Resolves a stable string key for a vendor to deduplicate timers and job IDs.
 * @param {object} vendor
 * @returns {string}
 */
function _vendorKey(vendor) {
  if (!vendor) return 'unknown';
  if (vendor.id) return String(vendor.id).trim();
  const phone = vendor.phone || vendor.mobile || vendor.mobileNumber;
  if (phone) return String(phone).replace(/\D/g, '').slice(-10);
  if (vendor.email) return String(vendor.email).toLowerCase().trim();
  return String(vendor.name || 'unknown').toLowerCase().trim();
}

/**
 * Generates a deterministic chaser job ID.
 * @param {string} rfqNumber
 * @param {string} vendorIdOrKey
 * @param {string} channel
 * @returns {string}
 */
function _chaserJobId(rfqNumber, vendorIdOrKey, channel) {
  const safeVendorKey = String(vendorIdOrKey || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
  return `chaser-${rfqNumber}-${safeVendorKey}-${channel}`;
}

const MS_PER_MINUTE = 60 * 1000;
const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE;
const IST_OFFSET_MS = FOLLOW_UP_BUSINESS_HOURS.IST_UTC_OFFSET_MINUTES * MS_PER_MINUTE;
const BUSINESS_OPEN_MS = FOLLOW_UP_BUSINESS_HOURS.OPEN_MINUTE_OF_DAY * MS_PER_MINUTE;
const BUSINESS_CLOSE_MS = FOLLOW_UP_BUSINESS_HOURS.CLOSE_MINUTE_OF_DAY * MS_PER_MINUTE;
const BUSINESS_WINDOW_MS = BUSINESS_CLOSE_MS - BUSINESS_OPEN_MS;

function _istDayStart(istMs) {
  return Math.floor(istMs / MS_PER_DAY) * MS_PER_DAY;
}

function _businessWindowStart(istMs) {
  const dayStart = _istDayStart(istMs);
  if (istMs < dayStart + BUSINESS_OPEN_MS) return dayStart + BUSINESS_OPEN_MS;
  if (istMs >= dayStart + BUSINESS_CLOSE_MS) return dayStart + MS_PER_DAY + BUSINESS_OPEN_MS;
  return istMs;
}

/**
 * Adds `minutes` counted strictly within the 09:00 AM - 09:00 PM IST window.
 * Time outside 09:00-21:00 IST pauses and resumes at 09:00 AM IST the next day.
 */
function addIstBusinessMinutes(startMs, minutes) {
  let cursor = _businessWindowStart(startMs + IST_OFFSET_MS);
  let remaining = Math.max(0, Number(minutes) || 0) * MS_PER_MINUTE;
  let available = _istDayStart(cursor) + BUSINESS_CLOSE_MS - cursor;
  while (remaining > available) {
    remaining -= available;
    cursor = _istDayStart(cursor) + MS_PER_DAY + BUSINESS_OPEN_MS;
    available = BUSINESS_WINDOW_MS;
  }
  return cursor + remaining - IST_OFFSET_MS;
}

/**
 * Parses an RFQ creation timestamp into epoch ms, or null if invalid.
 */
function _parseRfqCreatedMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  let normalized = trimmed;
  if (/(\s+|_)UTC$/i.test(normalized)) {
    normalized = `${normalized.replace(/(\s+|_)UTC$/i, '').trim().replace(' ', 'T')}Z`;
  } else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(normalized)) {
    normalized = `${normalized.replace(' ', 'T')}Z`;
  }
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Computes the 4-step IST follow-up schedule from RFQ `createdAt`:
 * - SMS: +5 min (24x7)
 * - Call: +6 hrs (09:00 AM - 09:00 PM IST only)
 * - WhatsApp: +12 hrs (09:00 AM - 09:00 PM IST only)
 * - Email: +24 hrs (24x7)
 */
function computeRFQFollowUpTimes(createdAt) {
  const createdMs = _parseRfqCreatedMs(createdAt);
  if (createdMs === null) {
    return { sms: null, call: null, whatsapp: null, email: null };
  }
  const smsMs = Number(CHASER_DELAYS?.SMS_MS) || 5 * MS_PER_MINUTE;
  const callMinutes = (Number(CHASER_DELAYS?.CALL_MS) || 6 * 60 * MS_PER_MINUTE) / MS_PER_MINUTE;
  const waMinutes = (Number(CHASER_DELAYS?.WHATSAPP_MS) || 12 * 60 * MS_PER_MINUTE) / MS_PER_MINUTE;
  const emailMs = Number(CHASER_DELAYS?.EMAIL_MS) || 24 * 60 * MS_PER_MINUTE;
  return {
    sms: new Date(createdMs + smsMs).toISOString(),
    call: new Date(addIstBusinessMinutes(createdMs, callMinutes)).toISOString(),
    whatsapp: new Date(addIstBusinessMinutes(createdMs, waMinutes)).toISOString(),
    email: new Date(createdMs + emailMs).toISOString(),
  };
}

/**
 * For production-scale delays (>= 1h) on Call/WhatsApp, projects the delay through
 * the 09:00 AM - 09:00 PM IST window so D1 `fire_at` matches the UI schedule.
 */
function computeBusinessWindowDelayMs(startMs, delayMs) {
  const safeDelay = Math.max(0, Number(delayMs) || 0);
  if (safeDelay < 60 * MS_PER_MINUTE) return safeDelay;
  return Math.max(0, addIstBusinessMinutes(startMs, safeDelay / MS_PER_MINUTE) - startMs);
}

/** One chaser job row, ready for domainQueries.insertChaserJobInDB or insertChaserJobsInDB. */
function _buildChaserJobRecord(jobId, rfq, vendor, channel, delayMs) {
  const nowMs = Date.now();
  const effectiveDelayMs = (channel === 'call' || channel === 'whatsapp')
    ? computeBusinessWindowDelayMs(nowMs, delayMs)
    : Math.max(0, Number(delayMs) || 0);
  return {
    id: jobId,
    rfqNumber: rfq.rfqNumber,
    rfqId: rfq.id || rfq.rfqNumber,
    vendorId: vendor.id,
    vendorName: vendor.name,
    vendorPhone: vendor.phone || null,
    vendorEmail: vendor.email || null,
    vendorContactPerson: vendor.contactPerson || null,
    rfqTitle: rfq.title || null,
    channel,
    fireAt: new Date(nowMs + effectiveDelayMs).toISOString(),
  };
}

/**
 * Persist a chaser job to D1 (fire-and-forget — never blocks scheduling).
 */
async function _persistChaserJob(jobId, rfq, vendor, channel, delayMs) {
  try {
    const saved = await domainQueries.insertChaserJobInDB(_buildChaserJobRecord(jobId, rfq, vendor, channel, delayMs));
    return Boolean(saved);
  } catch (err) {
    // Never block scheduling — chaser DB persistence is best-effort
    logger.warn(`[CHASER] Failed to persist ${channel} job for ${rfq.rfqNumber}: ${err.message}`, {}, 'RFQ_CHASER');
    return false;
  }
}

/**
 * Whether this process may send reminders (calls, SMS, WhatsApp, email) from the
 * chaser queue.
 *
 * - The Cloudflare Worker (it has the D1 binding) always may: its Cron Trigger
 *   owns the queue.
 * - A Node backend (server.js, e.g. `npm run dev` on a laptop) that reaches the
 *   shared Cloudflare D1 over the REST API must not. It polls the queue every
 *   minute and would claim the server's due jobs, then send them, or skip them,
 *   with its own local settings (for example OBD_AUTO_REMINDER_CALLS=false closes
 *   every call job without calling). It still writes new jobs, which the server
 *   then sends.
 * - A Node backend on its own database (no Cloudflare D1 REST credentials) keeps
 *   sending its own reminders, as before.
 *
 * CHASER_DISPATCH_ENABLED=true|false overrides the Node default.
 */
function isChaserDispatchEnabled() {
  if (getD1Binding()) return true;
  const flag = String(process.env.CHASER_DISPATCH_ENABLED || '').trim().toLowerCase();
  if (flag === 'true') return true;
  if (flag === 'false') return false;
  return !d1Bridge.getD1HttpClient();
}

let _dispatchDisabledLogged = false;
function _logDispatchDisabledOnce() {
  if (_dispatchDisabledLogged) return;
  _dispatchDisabledLogged = true;
  logger.info(
    '[CHASER] This backend does not send reminders from the shared Cloudflare D1 queue; the Cloudflare server does. Set CHASER_DISPATCH_ENABLED=true to change this.',
    {},
    'RFQ_CHASER'
  );
}

async function _dispatchPersistedChaserOrFallback(persistPromise, fallbackDispatch) {
  const persisted = await persistPromise;
  if (!isChaserDispatchEnabled()) {
    _logDispatchDisabledOnce();
    return;
  }
  if (persisted) {
    await dispatchDueChaserJobs();
    return;
  }
  await fallbackDispatch();
}

/** True when the RFQ runs in V0 (free starter trial) mode. V0 only ever gets the SMS chaser. */
function _isV0Rfq(rfq) {
  return rfq.sourcingMode === 'mode_0' || rfq.sourcingMode === 'v0' || rfq.sourcingMode === 'version_0';
}

/** True when a non-Mode-0 RFQ was created with Fast Mode timing (1h AI call, 2h WhatsApp). */
function _isFastModeRfq(rfq) {
  if (!rfq || _isV0Rfq(rfq)) return false;
  return String(rfq.notificationMode || '').trim().toLowerCase() === 'fast';
}

function _waDelayMsFor(rfq, waDelay) {
  return _isFastModeRfq(rfq) ? FAST_MODE_WHATSAPP_DELAY_MS : waDelay;
}

function _dailyCallDelayMsFor(rfq, vendor, callDelay) {
  if (_isFastModeRfq(rfq)) return FAST_MODE_CALL_DELAY_MS;
  return _callDelayMsFor(rfq, vendor, callDelay);
}

function _dailyVendorKey(vendor) {
  const obdVoiceService = require('./obdVoiceService');
  const phone = obdVoiceService.cleanPhoneNumber(vendor?.phone || vendor?.mobile || vendor?.mobileNumber);
  return phone || _vendorKey(vendor);
}

function _dailyCallJobId(dayKey, vendorKey) {
  const safeVendor = String(vendorKey || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
  return `daily-call-${dayKey}-${safeVendor}`;
}

function _isDailyAggregatedJobId(jobId) {
  return String(jobId || '').startsWith('daily-call-');
}

function _expressCallJobId(rfqNumber, vendorKey) {
  const safeRfq = String(rfqNumber).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
  const safeVendor = String(vendorKey).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
  return `express-call-${safeRfq}-${safeVendor}`;
}

function _isExpressCallJobId(jobId) {
  return String(jobId || '').startsWith('express-call-');
}

function _parseEventMs(rawValue) {
  if (!rawValue) return null;
  if (rawValue instanceof Date) return Number.isNaN(rawValue.getTime()) ? null : rawValue.getTime();
  const str = String(rawValue).trim();
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(str) && !str.includes('T')
    ? str.replace(' ', 'T').replace(/\s*UTC$/i, 'Z')
    : str;
  const ms = new Date(normalized).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function _findMatchingAssignedVendor(rfq, targetVendor) {
  const list = Array.isArray(rfq?.assignedVendors) ? rfq.assignedVendors : [];
  if (list.length === 0) return null;
  const obdVoiceService = require('./obdVoiceService');
  const targetId = targetVendor?.id ? String(targetVendor.id) : '';
  const targetPhone = obdVoiceService.cleanPhoneNumber(targetVendor?.phone || targetVendor?.mobile || targetVendor?.mobileNumber);
  const targetEmail = targetVendor?.email ? String(targetVendor.email).trim().toLowerCase() : '';
  for (const v of list) {
    if (!v || typeof v !== 'object') continue;
    if (targetId && v.id && String(v.id) === targetId) return v;
    const vPhone = obdVoiceService.cleanPhoneNumber(v.phone || v.mobile || v.mobileNumber);
    if (targetPhone && vPhone && vPhone === targetPhone) return v;
    const vEmail = v.email ? String(v.email).trim().toLowerCase() : '';
    if (targetEmail && vEmail && vEmail === targetEmail) return v;
  }
  return null;
}

async function _countEligibleDailyRfqsForVendor(vendor, dayStartIso, dayEndIso, fallbackRfq = null) {
  const dayStartMs = new Date(dayStartIso).getTime();
  const dayEndMs = new Date(dayEndIso).getTime();
  const pool = require('../db/pool');
  const storeService = require('./storeService');

  const candidates = new Map();
  const addCandidate = (r) => {
    if (!r || typeof r !== 'object') return;
    const key = String(r.rfqNumber || r.id || '');
    if (key && !candidates.has(key)) candidates.set(key, r);
  };

  if (pool.hasStorage()) {
    const dbRfqs = await domainQueries.getRFQsFromDB(null, 1000).catch(() => []);
    dbRfqs.forEach(addCandidate);
  }
  if (Array.isArray(storeService.rfqs)) {
    storeService.rfqs.forEach(addCandidate);
  }
  if (fallbackRfq) addCandidate(fallbackRfq);

  const eligible = [];
  for (const r of candidates.values()) {
    if (_isV0Rfq(r) || obdCallRules.isRfqStopped(r)) continue;
    const matchedVendor = _findMatchingAssignedVendor(r, vendor);
    if (!matchedVendor) continue;
    if (obdCallRules.hasVendorQuoted(r, matchedVendor)) continue;
    const tsMs = _parseEventMs(matchedVendor.invitedAt || matchedVendor.assignedAt || r.createdAt);
    if (tsMs !== null && (tsMs < dayStartMs || tsMs > dayEndMs)) continue;
    eligible.push(r);
  }
  if (eligible.length === 0 && fallbackRfq && !_isV0Rfq(fallbackRfq) && !obdCallRules.isRfqStopped(fallbackRfq)) {
    eligible.push(fallbackRfq);
  }
  return { count: eligible.length, rfqs: eligible };
}

/** Delay before each chaser channel fires, in milliseconds. Test runs use the shorter defaults. */
function _chaserDelays() {
  return {
    smsDelay: process.env.NODE_ENV === 'test'
      ? (CHASER_DELAYS.SMS_MS ?? 5 * 60 * 1000)
      : (CHASER_DELAYS.SMS_MS !== undefined && !isNaN(Number(CHASER_DELAYS.SMS_MS))
          ? Math.max(0, Number(CHASER_DELAYS.SMS_MS))
          : (5 * 60 * 1000)),
    callDelay: CHASER_DELAYS.CALL_MS,
    waDelay: process.env.NODE_ENV === 'test'
      ? (CHASER_DELAYS.WHATSAPP_MS ?? 12 * 60 * 60 * 1000)
      : Math.max(0, Number(CHASER_DELAYS.WHATSAPP_MS) || (12 * 60 * 60 * 1000)),
    emailDelay: process.env.NODE_ENV === 'test'
      ? (CHASER_DELAYS.EMAIL_MS ?? 24 * 60 * 60 * 1000)
      : Math.max(0, Number(CHASER_DELAYS.EMAIL_MS) || (24 * 60 * 60 * 1000)),
  };
}

/** Chaser job rows for one vendor. V0 gets the SMS only. Other modes get SMS, 1 daily aggregated call, WhatsApp and email steps. */
function _buildVendorChaserRows(rfq, vendor, { isV0, smsDelay, callDelay, waDelay, emailDelay }) {
  const vendorKey = _vendorKey(vendor);
  const dailyCallDelay = isV0 ? null : _dailyCallDelayMsFor(rfq, vendor, callDelay);
  const effectiveWaDelay = _waDelayMsFor(rfq, waDelay);
  const dayKey = obdCallRules.formatIstDayKey(new Date());
  const dailyVendor = _dailyVendorKey(vendor);
  const callJobId = _isFastModeRfq(rfq)
    ? _expressCallJobId(rfq.rfqNumber, dailyVendor)
    : _dailyCallJobId(dayKey, dailyVendor);
  const rows = [
    _buildChaserJobRecord(_chaserJobId(rfq.rfqNumber, vendorKey, 'sms'), rfq, vendor, 'sms', smsDelay),
  ];
  if (!isV0) {
    if (dailyCallDelay !== null) {
      rows.push(_buildChaserJobRecord(callJobId, rfq, vendor, 'call', dailyCallDelay));
    }
    rows.push(_buildChaserJobRecord(_chaserJobId(rfq.rfqNumber, vendorKey, 'whatsapp'), rfq, vendor, 'whatsapp', effectiveWaDelay));
    rows.push(_buildChaserJobRecord(_chaserJobId(rfq.rfqNumber, vendorKey, 'email'), rfq, vendor, 'email', emailDelay));
  }
  return rows;
}

/**
 * Writes chaser rows in one D1 batch on the Worker's waitUntil. Best-effort: a failure is logged
 * and never blocks scheduling.
 */
function _persistChaserRowsInBackground(rows, rfqNumber) {
  const waitUntil = d1Bridge.getWaitUntil();
  const persistPromise = domainQueries.insertChaserJobsInDB(rows).catch((err) => {
    logger.warn(
      `[CHASER] Failed to persist ${rows.length} chaser job(s) for ${rfqNumber}: ${err.message}`,
      {},
      'RFQ_CHASER'
    );
    return [];
  });
  if (waitUntil) waitUntil(persistPromise);
  return persistPromise;
}

function _scheduleInMemoryCallTimer({ rfq, vendor, jobId, timerKey, delayMs, dailyKey, waitUntil }) {
  const persistPromise = _persistChaserJob(jobId, rfq, vendor, 'call', delayMs);
  const callScheduledAt = new Date().toISOString();
  let callPromiseResolve;
  const callPromise = new Promise((resolve) => { callPromiseResolve = resolve; });
  const callHandle = setTimeout(async () => {
    try {
      await _dispatchPersistedChaserOrFallback(
        persistPromise,
        () => _dispatchCall(rfq, vendor, jobId, {}, 1, { createdAt: callScheduledAt })
      ).catch(_ignoreError);
    } finally {
      if (dailyKey) dailyVendorCallTimers.delete(dailyKey);
      activeScheduledTimers.delete(timerKey);
      callPromiseResolve();
    }
  }, delayMs);
  activeScheduledTimers.set(timerKey, callHandle);
  _registerTimer(rfq.rfqNumber, callHandle);
  if (waitUntil) waitUntil(callPromise);
  return { callHandle, persistPromise };
}

/**
 * Schedule the full multi-channel chaser sequence for one vendor on one RFQ:
 * 1. Within 5 minutes of RFQ → SMS reminder
 * 2. After 6 hours → Call reminder (logic kept, telephony deferred)
 * 3. After another 6 hours (12h total) → WhatsApp reminder
 * 4. After 24 hours → Email reminder
 *
 * Persists each job to D1 so they can be recovered on server restart.
 *
 * @param {object} rfq    — RFQ object (needs rfqNumber, id, title, sourcingMode)
 * @param {object} vendor — Vendor stub (needs name, email, phone, contactPerson, id)
 * @param {object} [creditInfo] — { freeCreditsRemaining, isSubscribed } for the email
 */
function scheduleVendorChaser(rfq, vendor, creditInfo = {}) {
  if (!rfq || !vendor) return;
  if (_isMode3FollowUpPausedSync(rfq, vendor)) {
    logger.info(
      `[CHASER] Skipped scheduling follow-ups for ${vendor.name || vendor.id} on ${rfq.rfqNumber} — Mode 3 evaluation required`,
      { rfqNumber: rfq.rfqNumber, vendorId: vendor.id || null },
      'RFQ_CHASER'
    );
    return;
  }

  const { rfqNumber } = rfq;
  const isV0 = _isV0Rfq(rfq);

  const vendorKey = _vendorKey(vendor);

  const delays = _chaserDelays();
  const { smsDelay, callDelay, waDelay, emailDelay } = delays;
  const effectiveWaDelay = _waDelayMsFor(rfq, waDelay);
  const dailyCallDelay = isV0 ? null : _dailyCallDelayMsFor(rfq, vendor, callDelay);
  const dayKey = obdCallRules.formatIstDayKey(new Date());
  const dailyVendor = _dailyVendorKey(vendor);
  const dailyKey = `${dayKey}:${dailyVendor}`;
  const dailyCallJobId = _dailyCallJobId(dayKey, dailyVendor);
  const waitUntil = d1Bridge.getWaitUntil();

  if (d1Bridge.getD1Binding()) {
    const rows = _buildVendorChaserRows(rfq, vendor, { isV0, ...delays });
    _persistChaserRowsInBackground(rows, rfqNumber);
    logger.info(
      `[CHASER] Persisted Worker schedule for ${vendor.name} on ${rfqNumber} (isV0=${isV0}, fast=${_isFastModeRfq(rfq)}); dispatch is handled by Cron Trigger`,
      { rfqNumber, vendorId: vendor.id, isV0, fastMode: _isFastModeRfq(rfq) },
      'RFQ_CHASER'
    );
    return;
  }

  // 1. SMS reminder — within 5 minutes of RFQ (reusing approved RFQ chaser SMS template)
  const smsKey = `${rfqNumber}:${vendorKey}:sms`;
  if (!activeScheduledTimers.has(smsKey)) {
    const smsJobId = _chaserJobId(rfqNumber, vendorKey, 'sms');
    const persistPromise = _persistChaserJob(smsJobId, rfq, vendor, 'sms', smsDelay);
    let smsPromiseResolve;
    const smsPromise = new Promise((resolve) => { smsPromiseResolve = resolve; });
    const smsHandle = setTimeout(async () => {
      try {
        await _dispatchPersistedChaserOrFallback(
          persistPromise,
          () => _dispatchSms(rfq, vendor, smsJobId)
        ).catch(_ignoreError);
      } finally {
        activeScheduledTimers.delete(smsKey);
        smsPromiseResolve();
      }
    }, smsDelay);
    activeScheduledTimers.set(smsKey, smsHandle);
    _registerTimer(rfqNumber, smsHandle);
    if (waitUntil) waitUntil(smsPromise);
  }

  // For V0 (Free Starter Trial): Only SMS notification is sent after 5 minutes. No follow-up notifications (Call, WhatsApp, Email).
  if (isV0) {
    logger.info(
      `[CHASER] V0 RFQ: Scheduled SMS alert for ${vendor.name} on ${rfqNumber} with delay +${smsDelay}ms (no follow-up reminders)`,
      { rfqNumber, vendorId: vendor.id, smsDelay },
      'RFQ_CHASER'
    );
    return;
  }

  // 2. AI voice call:
  //    - Express Mode: per-RFQ call after 1h (bypasses 1-call-per-day limit).
  //    - Normal Mode: 1 daily aggregated call per vendor per IST day after 6h.
  if (dailyCallDelay !== null) {
    if (_isFastModeRfq(rfq)) {
      const expressJobId = _expressCallJobId(rfqNumber, dailyVendor);
      const expressTimerKey = `${rfqNumber}:${vendorKey}:express-call`;
      if (!activeScheduledTimers.has(expressTimerKey)) {
        _scheduleInMemoryCallTimer({ rfq, vendor, jobId: expressJobId, timerKey: expressTimerKey, delayMs: dailyCallDelay, waitUntil });
      }
    } else if (!dailyVendorCallsSent.has(dailyKey) && !dailyVendorCallTimers.has(dailyKey)) {
      const newFireAtMs = Date.now() + Math.max(0, dailyCallDelay);
      const dailyTimerKey = `${rfqNumber}:${vendorKey}:call`;
      const { callHandle } = _scheduleInMemoryCallTimer({
        rfq, vendor, jobId: dailyCallJobId, timerKey: dailyTimerKey, delayMs: dailyCallDelay, dailyKey, waitUntil,
      });
      dailyVendorCallTimers.set(dailyKey, {
        handle: callHandle,
        fireAtMs: newFireAtMs,
        jobId: dailyCallJobId,
        rfqNumber,
        timerKey: dailyTimerKey,
      });
    }
  }

  // 3. WhatsApp reminder — 2h in Fast Mode, 12h in Normal Mode
  const waKey = `${rfqNumber}:${vendorKey}:whatsapp`;
  if (!activeScheduledTimers.has(waKey)) {
    const waJobId = _chaserJobId(rfqNumber, vendorKey, 'whatsapp');
    const persistPromise = _persistChaserJob(waJobId, rfq, vendor, 'whatsapp', effectiveWaDelay);
    let waPromiseResolve;
    const waPromise = new Promise((resolve) => { waPromiseResolve = resolve; });
    const waHandle = setTimeout(async () => {
      try {
        await _dispatchPersistedChaserOrFallback(
          persistPromise,
          () => _dispatchWhatsApp(rfq, vendor, waJobId)
        ).catch(_ignoreError);
      } finally {
        activeScheduledTimers.delete(waKey);
        waPromiseResolve();
      }
    }, effectiveWaDelay);
    activeScheduledTimers.set(waKey, waHandle);
    _registerTimer(rfqNumber, waHandle);
    if (waitUntil) waitUntil(waPromise);
  }

  // 4. Reminder email — after 24 hours
  const emailKey = `${rfqNumber}:${vendorKey}:email`;
  if (!activeScheduledTimers.has(emailKey)) {
    const emailJobId = _chaserJobId(rfqNumber, vendorKey, 'email');
    const persistPromise = _persistChaserJob(emailJobId, rfq, vendor, 'email', emailDelay);
    const emailHandle = setTimeout(async () => {
      try {
        await _dispatchPersistedChaserOrFallback(
          persistPromise,
          () => _dispatchReminderEmail(rfq, vendor, creditInfo, emailJobId)
        ).catch(_ignoreError);
      } finally {
        activeScheduledTimers.delete(emailKey);
      }
    }, emailDelay);
    activeScheduledTimers.set(emailKey, emailHandle);
    _registerTimer(rfqNumber, emailHandle);
  }

  logger.info(
    `[CHASER] Scheduled for ${vendor.name} on ${rfqNumber}: SMS +${smsDelay}ms, Call +${callDelay}ms, WhatsApp +${waDelay}ms, Email +${emailDelay}ms`,
    { rfqNumber, vendorId: vendor.id, smsDelay, callDelay, waDelay, emailDelay },
    'RFQ_CHASER'
  );
}

/**
 * Dispatch due D1-backed jobs from a Cloudflare Cron Trigger.
 * Jobs are atomically claimed, and an expired claim can be recovered on a
 * later run if the Worker invocation ended before dispatch completed.
 */
async function dispatchDueChaserJobs(limit = 25) {
  if (!isChaserDispatchEnabled()) {
    _logDispatchDisabledOnce();
    return { claimed: 0, sent: 0, failed: 0, skipped: 0, disabled: true };
  }
  const now = new Date();
  const staleBefore = new Date(now.getTime() - 15 * 60 * 1000);
  const jobs = await domainQueries.claimDueChaserJobsFromDB(
    now.toISOString(),
    staleBefore.toISOString(),
    limit
  );
  const rfqCache = new Map();
  const updatedRfqNumbers = new Set();
  const firedJobIds = [];
  const followUpOptions = {
    persist: false,
    preferFallback: true,
    updatedRfqNumbers,
    rfqCache,
    firedJobIds,
  };
  let sent = 0;
  let failed = 0;
  let skipped = 0;
  const dueCalls = [];

  for (const job of jobs) {
    try {
      let rfq = rfqCache.get(job.rfq_number);
      if (!rfqCache.has(job.rfq_number)) {
        rfq = await domainQueries.getRFQByNumberFromDB(job.rfq_number);
        rfqCache.set(job.rfq_number, rfq);
      }
      if (!rfq) {
        throw new Error(`RFQ ${job.rfq_number} was not found for scheduled ${job.channel} chaser`);
      }

      const vendor = {
        id: job.vendor_id,
        name: job.vendor_name,
        phone: job.vendor_phone || null,
        email: job.vendor_email || null,
        contactPerson: job.vendor_contact_person || null,
      };
      let result = job.channel === 'email'
        ? await _dispatchReminderEmail(rfq, vendor, {}, job.id, job.attempts, followUpOptions)
        : job.channel === 'whatsapp'
          ? await _dispatchWhatsApp(rfq, vendor, job.id, job.attempts, followUpOptions)
          : job.channel === 'sms'
            ? await _dispatchSms(rfq, vendor, job.id, job.attempts, followUpOptions)
            : job.channel === 'call'
              ? await _prepareCall(rfq, vendor, job.id, followUpOptions, job.attempts, { createdAt: job.created_at })
              : null;

      if (result && result.prepared) {
        // Placed after the loop, together with the other calls due now (one ICS campaign per voice file).
        dueCalls.push(result.prepared);
        continue;
      }
      if (result && job.channel === 'call') result = result.result;
      if (!result) {
        throw new Error(`Unsupported chaser channel: ${job.channel}`);
      }
      if (result.skipped) skipped++;
      else if (result.sent === false || result.success === false || result.error) failed++;
      else sent++;
    } catch (err) {
      failed++;
      logger.error(`[CHASER] Scheduled dispatch failed for job ${job.id}: ${err.message}`, err, 'RFQ_CHASER');
      await domainQueries.markChaserJobFailedInDB(job.id, err.message, job.attempts);
    }
  }

  if (dueCalls.length > 0) {
    const callResults = await _placePreparedCalls(dueCalls);
    for (const result of callResults) {
      if (!result || result.skipped) skipped++;
      else if (result.success === false || result.error) failed++;
      else sent++;
    }
  }

  if (firedJobIds.length === 1) {
    await domainQueries.markChaserJobFiredInDB(firedJobIds[0]).catch(_ignoreError);
  } else if (firedJobIds.length > 1) {
    try {
      if (typeof domainQueries.markChaserJobsFiredInDB === 'function') {
        await domainQueries.markChaserJobsFiredInDB(firedJobIds);
      } else {
        await Promise.all(firedJobIds.map((id) => domainQueries.markChaserJobFiredInDB(id).catch(_ignoreError)));
      }
    } catch (error) {
      _ignoreError(error);
    }
  }

  const storeService = require('./storeService');
  for (const rfqNumber of updatedRfqNumbers) {
    const updatedRfq = rfqCache.get(rfqNumber);
    if (!updatedRfq) continue;
    try {
      await domainQueries.upsertRFQInDB(updatedRfq);
      if (Array.isArray(storeService.rfqs)) {
        const idx = storeService.rfqs.findIndex((item) => item.rfqNumber === rfqNumber || item.id === updatedRfq.id);
        if (idx >= 0) {
          storeService.rfqs[idx] = { ...storeService.rfqs[idx], followUpData: updatedRfq.followUpData };
        }
      }
    } catch (error) {
      logger.error('Could not persist RFQ follow-up status after scheduled chaser batch', {
        rfqNumber,
        error,
      }, 'RFQ_CHASER');
    }
  }

  logger.info(
    `[CHASER] Cron dispatch complete: ${jobs.length} claimed, ${sent} sent, ${failed} failed, ${skipped} skipped`,
    { claimed: jobs.length, sent, failed, skipped },
    'RFQ_CHASER'
  );
  return { claimed: jobs.length, sent, failed, skipped };
}

/** Dispatch compiled V0 quotations to buyers whose 48-hour window elapsed. */
async function dispatchDueV0BuyerQuotationJobs(limit = 25, options = {}) {
  const storeService = require('./storeService');
  return storeService.dispatchDueV0BuyerQuotations(limit, options);
}

/** Dispatch scheduled Mode 0 quote summaries to buyers via VENDOR_DIRECT_RFQ_EMAIL_ADDRESS. */
async function dispatchScheduledMode0QuoteEmailJobs(limit = 10, options = {}) {
  const storeService = require('./storeService');
  return storeService.dispatchScheduledMode0QuoteEmails(limit, options);
}

/**
 * Schedule chasers for every vendor assigned to an RFQ in one call.
 * Convenience wrapper used by storeService.createRFQ.
 *
 * @param {object}   rfq         — RFQ object
 * @param {object[]} vendors     — Array of vendor stubs
 * @param {Function} [getCreditInfo] — Optional fn(vendor) → { freeCreditsRemaining, isSubscribed }
 */
function scheduleRFQChasers(rfq, vendors, getCreditInfo = () => ({})) {
  if (!rfq || !Array.isArray(vendors) || vendors.length === 0) return;

  // Deduplicate vendors by ID / phone / email so duplicate vendor records are not passed
  const seenVendorKeys = new Set();
  const dedupedVendors = [];
  vendors.forEach((vendor) => {
    if (!vendor) return;
    const key = vendor.id
      ? `id:${String(vendor.id).trim()}`
      : vendor.phone
        ? `phone:${String(vendor.phone).replace(/\D/g, '').slice(-10)}`
        : vendor.email
          ? `email:${String(vendor.email).toLowerCase().trim()}`
          : vendor.name
            ? `name:${String(vendor.name).toLowerCase().trim()}`
            : null;

    if (key && seenVendorKeys.has(key)) return;
    if (_isMode3FollowUpPausedSync(rfq, vendor)) return;
    if (key) seenVendorKeys.add(key);
    dedupedVendors.push(vendor);
  });

  if (dedupedVendors.length === 0) return;

  if (d1Bridge.getD1Binding()) {
    // One D1 batch for every vendor on this RFQ, instead of one write per vendor channel.
    const isV0 = _isV0Rfq(rfq);
    const delays = _chaserDelays();
    const rows = dedupedVendors.flatMap((vendor) => _buildVendorChaserRows(rfq, vendor, { isV0, ...delays }));
    _persistChaserRowsInBackground(rows, rfq.rfqNumber);
  } else {
    dedupedVendors.forEach((vendor) => {
      const credit = typeof getCreditInfo === 'function' ? getCreditInfo(vendor) : (getCreditInfo || {});
      scheduleVendorChaser(rfq, vendor, credit);
    });
  }
  logger.info(
    `[CHASER] Queued chaser sequence for ${dedupedVendors.length} vendor(s) on ${rfq.rfqNumber}`,
    { rfqNumber: rfq.rfqNumber, vendorCount: dedupedVendors.length },
    'RFQ_CHASER'
  );
}

/**
 * Recover pending chaser jobs from D1 on server boot.
 *
 * Reads all waiting rows (status 'queued', or 'pending' from older code) from chaser_queue.
 * - Jobs whose fire_at is in the past → dispatch immediately.
 * - Jobs with future fire_at → re-arm setTimeout for the remaining time.
 *
 * Called once from server.js after the store hydrates.
 */
async function recoverChasersOnBoot() {
  if (process.env.NODE_ENV === 'test') return;
  if (!isChaserDispatchEnabled()) {
    _logDispatchDisabledOnce();
    return;
  }
  try {
    const pending = await domainQueries.getPendingChaserJobsFromDB();
    if (!pending.length) {
      logger.info('[CHASER] Boot recovery: no pending chasers in D1.', {}, 'RFQ_CHASER');
      return;
    }
    logger.info(`[CHASER] Boot recovery: found ${pending.length} pending job(s) — re-scheduling.`, {}, 'RFQ_CHASER');

    const now = Date.now();
    let recovered = 0;

    for (const row of pending) {
      const jobKey = `${row.rfq_number}:${row.vendor_id || 'unknown'}:${row.channel}`;
      if (activeScheduledTimers.has(jobKey)) {
        continue;
      }

      const fireAt = new Date(row.fire_at).getTime();
      const delay = Math.max(0, fireAt - now);
      const jobId = row.id;
      const handle = setTimeout(async () => {
        try {
          await dispatchDueChaserJobs();
        } finally {
          activeScheduledTimers.delete(jobKey);
        }
      }, delay);
      activeScheduledTimers.set(jobKey, handle);
      _registerTimer(row.rfq_number, handle);
      recovered++;

      logger.info(
        `[CHASER] Boot recovery: ${row.channel} for ${row.vendor_name} on ${row.rfq_number} in ${delay}ms`,
        { jobId, delay, channel: row.channel, rfqNumber: row.rfq_number },
        'RFQ_CHASER'
      );
    }

    logger.info(`[CHASER] Boot recovery complete: ${recovered} job(s) re-armed.`, {}, 'RFQ_CHASER');
  } catch (err) {
    // Never crash the server on recovery failure
    logger.error(`[CHASER] Boot recovery failed: ${err.message}`, err, 'RFQ_CHASER');
  }
}

module.exports = {
  isChaserDispatchEnabled,
  addIstBusinessMinutes,
  computeRFQFollowUpTimes,
  scheduleVendorChaser,
  scheduleRFQChasers,
  clearScheduledChasers,
  recoverChasersOnBoot,
  dispatchDueChaserJobs,
  dispatchDueV0BuyerQuotationJobs,
  dispatchScheduledMode0QuoteEmailJobs,
  buildBuyerComparisonJobIntent,
  scheduleBuyerComparison,
  schedulePersistedBuyerComparison,
  recoverRFQComparisonJobsOnBoot,
  dispatchDueRFQComparisonJobs,
  pendingTimers,
  pendingComparisonTimers,
  completedMemoryComparisonJobs,
  activeScheduledTimers,
  dailyVendorCallTimers,
  dailyVendorCallsSent,
  FAST_MODE_CALL_DELAY_MS,
  FAST_MODE_WHATSAPP_DELAY_MS,
  // Exported for unit tests only — not part of the public contract
  _isFastModeRfq,
  _waDelayMsFor,
  _dailyCallDelayMsFor,
  _dailyCallJobId,
  _isDailyAggregatedJobId,
  _countEligibleDailyRfqsForVendor,
  _prepareCall,
  _placePreparedCalls,
  _dispatchWhatsApp,
  _dispatchSms,
  _dispatchCall,
  _dispatchPersistedChaserOrFallback,
  _dispatchReminderEmail,
  _updateLiveFollowUpStats,
  _chaserJobId,
  _vendorKey,
};
