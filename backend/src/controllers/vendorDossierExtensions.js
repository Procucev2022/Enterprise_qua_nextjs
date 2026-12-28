const crypto = require('crypto');
const storeService = require('../services/storeService');
const domainQueries = require('../db/domainQueries');
const pool = require('../db/pool');
const zohoReconciliationService = require('../services/zohoReconciliationService');
const { logger } = require('../services/loggerService');
const { VENDOR_FREE_CREDITS_LIMIT, PERSISTENCE_MESSAGES, DOSSIER_MESSAGES, formatMessage } = require('../config/constants');

const VENDOR_DOSSIER_ERRORS = Object.freeze({
  ACTOR_REQUIRED: 'Sign in with a staff account to record this vendor communication. No signed-in user was found on the request.',
});

/** Display name of the signed-in user, or null when the session carries no identity. */
function actorDisplayName(user) {
  return user?.fullName || user?.name || user?.email || null;
}

/**
 * Sends a retryable 503 when the store is unavailable, so the caller knows nothing was saved.
 * Every other error goes to next(err).
 */
function sendDossierError(res, next, err) {
  if (err?.code === 'PERSISTENCE_UNAVAILABLE') {
    return res.status(503).json({
      success: false,
      error: PERSISTENCE_MESSAGES.DATABASE_UNAVAILABLE,
      code: 'PERSISTENCE_UNAVAILABLE',
      retryable: true,
    });
  }
  return next(err);
}

function assertCategoryManagerOrAdmin(req, res) {
  const user = req.user;
  if (!user) {
    res.status(401).json({ success: false, error: 'Authentication required.' });
    return false;
  }
  if (user.role === 'category_manager' || user.role === 'admin') return true;
  res.status(403).json({ success: false, error: 'Unauthorized: Only category managers and admins can allocate quote credits.' });
  return false;
}

function assertCategoryManagerOrVendor(req, res, vendorOrEmail = null) {
  const user = req.user;
  if (!user) {
    res.status(401).json({ success: false, error: 'Authentication required.' });
    return false;
  }
  if (user.role === 'category_manager' || user.role === 'admin') return true;
  if (user.role === 'vendor') {
    if (!vendorOrEmail) return true;
    const vendorEmail = (typeof vendorOrEmail === 'string' && vendorOrEmail.includes('@') ? vendorOrEmail : vendorOrEmail?.email) || '';
    const vendorId = typeof vendorOrEmail === 'object' ? vendorOrEmail?.id : (typeof vendorOrEmail === 'string' && !vendorOrEmail.includes('@') ? vendorOrEmail : null);
    if (user.email && vendorEmail && vendorEmail.toLowerCase() === user.email.toLowerCase()) {
      return true;
    }
    if (vendorId && (user.vendorId === vendorId || user.id === vendorId || user.sub === vendorId)) {
      return true;
    }
  }
  res.status(403).json({ success: false, error: 'You do not have permission to access supplier dossier.' });
  return false;
}

async function resolveVendor(id, user) {
  let vendor = storeService.getVendorById(id, 'all');
  if (!vendor) {
    vendor = await storeService.getVendorByIdWithDBFallback(id, 'all');
  }
  if (!vendor && user?.role === 'vendor' && user.email) {
    vendor = storeService.getVendorById(user.email, 'all');
    if (!vendor) {
      vendor = await storeService.getVendorByIdWithDBFallback(user.email, 'all');
    }
  }
  return vendor;
}

/**
 * Id of a ledger row the credit history seeds for a vendor with none. It is derived from the whole
 * key: the former ids kept only the first characters of the vendor and RFQ ids, which vendors
 * created close together share ("v-179620…", "v-hist-1…"), so a second vendor's seed hit the
 * primary key ("UNIQUE constraint failed: vendor_credit_transactions.id", a 500 on its credit
 * history in production, 2026-12-02). 41 characters at most, within the 64 of the Postgres column.
 */
function seededLedgerTransactionId(kind, key) {
  return `vtx-${kind}-${crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 32)}`;
}

async function getCreditHistory(req, res, next) {
  try {
    const { id } = req.params;
    if (!assertCategoryManagerOrVendor(req, res)) return;
    const vendor = await resolveVendor(id, req.user);
    if (!vendor) {
      return res.status(404).json({ success: false, error: `Vendor ${id} not found.` });
    }
    if (!assertCategoryManagerOrVendor(req, res, vendor)) return;

    const creditInfo = storeService.getVendorRfqCredits(vendor.id);
    let transactions = [];
    try {
      transactions = (await domainQueries.getVendorCreditTransactionsFromDB(vendor.id, 1000)) || [];
    } catch (dbErr) {
      logger.warn('Failed to load vendor credit transactions from database', { vendorId: vendor.id, error: dbErr.message }, 'VENDOR_CONTROLLER');
      transactions = [];
    }

    // The seeded allocation is the vendor's recorded allocation. No recorded allocation seeds 0.
    const alloc = Number(creditInfo.freeCreditsAllocated ?? 0);
    if (!transactions || transactions.length === 0) {
      await domainQueries.recordCreditTransactionInDB({
        id: seededLedgerTransactionId('init', vendor.id),
        vendorId: vendor.id,
        rfqId: null,
        transactionType: 'INITIAL_ALLOCATION',
        amount: alloc,
        balanceAfter: alloc,
        idempotencyKey: `init-${vendor.id}`,
      });

      const unlockedIds = creditInfo.unlockedRfqIds || [];
      let runningBal = alloc;
      for (const rfqId of unlockedIds) {
        if (runningBal > 0) {
          runningBal = Math.max(0, runningBal - 1);
          try {
            await domainQueries.recordCreditTransactionInDB({
              id: seededLedgerTransactionId('rfq', `${vendor.id}:${rfqId}`),
              vendorId: vendor.id,
              rfqId: String(rfqId),
              transactionType: 'RFQ_UNLOCK',
              amount: -1,
              balanceAfter: runningBal,
              idempotencyKey: `unlock-${vendor.id}-${rfqId}`,
            });
          } catch (err) {
            logger.warn('Failed to record initial unlock transaction for vendor', { vendorId: vendor.id, rfqId, error: err.message }, 'VENDOR_DOSSIER');
          }
        }
      }

      transactions = await domainQueries.getVendorCreditTransactionsFromDB(vendor.id, 1000);
    }

    const {
      reconcileVendorCreditLedger,
      ensureInitialAllocationIfMissing,
      formatCreditHistoryEntries,
    } = require('../services/vendorCreditLedgerService');
    const isUnlimited = Boolean(
      creditInfo.hasUnlimitedDownloads ||
      String(creditInfo.subscriptionPlan || vendor.subscriptionPlan || '').trim().toLowerCase() === 'unlimited'
    );
    const isSubscribed = Boolean(
      creditInfo.isSubscribed ||
      isUnlimited ||
      vendor.subscriptionPlan === 'connect' ||
      vendor.subscriptionPlan === 'select'
    );
    transactions = await ensureInitialAllocationIfMissing(
      vendor.id,
      transactions,
      VENDOR_FREE_CREDITS_LIMIT,
      domainQueries,
      { isSubscribed, isUnlimited }
    );
    const ledger = reconcileVendorCreditLedger(transactions);
    const hasLedgerRows = Array.isArray(transactions) && transactions.length > 0;
    const snapshotUsed = Number(creditInfo.freeCreditsUsed || vendor.rfqDownloadsUsed || 0);
    const totalCreditsAllocated = hasLedgerRows
      ? ledger.totalCreditsAllocated
      : alloc;
    const totalCreditsConsumed = hasLedgerRows
      ? ledger.totalCreditsConsumed
      : snapshotUsed;
    const availableCredits = hasLedgerRows
      ? ledger.availableCredits
      : Math.max(0, totalCreditsAllocated - totalCreditsConsumed);

    const summary = {
      totalCreditsAllocated,
      totalCreditsConsumed,
      remainingFreeCredits: availableCredits,
      purchasedCredits: ledger.purchasedCredits,
      adjustedCredits: ledger.adjustedCredits,
      currentCreditBalance: availableCredits,
      isSubscribed,
      isUnlimited,
      subscriptionPlan: creditInfo.subscriptionPlan || vendor.subscriptionPlan || 'Free Tier',
    };

    const rfqNumberMap = new Map();
    const uniqueRfqIds = [...new Set(transactions.map((t) => t.rfq_id).filter(Boolean).map(String))];
    if (uniqueRfqIds.length > 0) {
      let unresolvedIds = uniqueRfqIds;
      if (pool.hasStorage()) {
        try {
          const CHUNK_SIZE = 45;
          for (let offset = 0; offset < uniqueRfqIds.length; offset += CHUNK_SIZE) {
            const chunk = uniqueRfqIds.slice(offset, offset + CHUNK_SIZE);
            const placeholders = chunk.map((_, i) => `$${i + 1}`).join(', ');
            const batchRes = await pool.query(
              `SELECT id, rfq_number FROM rfqs WHERE id IN (${placeholders}) OR rfq_number IN (${placeholders})`,
              chunk,
              { d1: true, useCache: true, tag: 'rfqs', ttlMs: 30000 }
            );
            (batchRes.rows || []).forEach((row) => {
              if (row && row.id && row.rfq_number) {
                const rfqNum = String(row.rfq_number);
                rfqNumberMap.set(String(row.id), rfqNum);
                rfqNumberMap.set(rfqNum, rfqNum);
              }
            });
          }
          unresolvedIds = uniqueRfqIds.filter((rid) => !rfqNumberMap.has(rid));
        } catch (_) {
          // Fall back to store lookups if batch query fails
        }
      }
      if (unresolvedIds.length > 0) {
        await Promise.all(
          unresolvedIds.map(async (rid) => {
            try {
              const rfq = (typeof storeService.getRFQByIdAsync === 'function'
                ? await storeService.getRFQByIdAsync(rid)
                : storeService.getRFQById(rid));
              if (rfq?.rfqNumber) {
                rfqNumberMap.set(rid, String(rfq.rfqNumber));
              }
            } catch (_) {
              // Keep raw rfq_id fallback if lookup fails
            }
          })
        );
      }
    }

    const formattedTransactions = formatCreditHistoryEntries(ledger, rfqNumberMap);

    return res.json({ success: true, summary, transactions: formattedTransactions });
  } catch (err) {
    logger.error('Error fetching vendor credit history', err, 'VENDOR_CONTROLLER');
    return sendDossierError(res, next, err);
  }
}

async function getVendorCommunications(req, res, next) {
  try {
    const { id } = req.params;
    if (!assertCategoryManagerOrVendor(req, res)) return;
    const vendor = await resolveVendor(id, req.user);
    if (!vendor) {
      return res.status(404).json({ success: false, error: `Vendor ${id} not found.` });
    }
    if (!assertCategoryManagerOrVendor(req, res, vendor)) return;

    const paymentDuesQueries = require('../db/paymentDuesQueries');
    const candidateIds = [
      vendor.id,
      vendor.userId,
      vendor.vendorId,
      id,
      req.params?.id,
    ].filter(Boolean);
    const emails = [vendor.email, vendor.contactEmail].filter(Boolean);
    const phones = [vendor.phone, vendor.mobile, vendor.mobileNumber].filter(Boolean);

    let comms = [];
    try {
      comms = (await paymentDuesQueries.getCommunicationHistory(candidateIds, { emails, phones })) || [];
    } catch (dbErr) {
      logger.warn('Failed to load vendor communication history from database', { vendorId: vendor.id, error: dbErr.message }, 'VENDOR_CONTROLLER');
      comms = [];
    }
    return res.json({ success: true, data: comms });
  } catch (err) {
    logger.error('Error fetching vendor communications', err, 'VENDOR_CONTROLLER');
    return sendDossierError(res, next, err);
  }
}

async function recordVendorCommunication(req, res, next) {
  try {
    const { id } = req.params;
    if (!assertCategoryManagerOrVendor(req, res)) return;
    const vendor = await resolveVendor(id, req.user);
    if (!vendor) {
      return res.status(404).json({ success: false, error: `Vendor ${id} not found.` });
    }
    if (!assertCategoryManagerOrVendor(req, res, vendor)) return;

    const {
      channel,
      recipient,
      subject,
      message,
      notes,
      metadata,
      callOutcome,
      duration,
      nextFollowupDate,
      followupPriority,
      followupAssigneeId,
      followupAssigneeName,
      followupNotes,
    } = req.body || {};
    const paymentDuesQueries = require('../db/paymentDuesQueries');
    const internalTaskQueries = require('../db/internalTaskQueries');

    const actorName = actorDisplayName(req.user);
    if (!actorName) {
      return res.status(401).json({ success: false, error: VENDOR_DOSSIER_ERRORS.ACTOR_REQUIRED });
    }

    const normalizedChannel = (channel || 'EMAIL').toUpperCase();
    const commNotes = [
      callOutcome ? `Call Outcome: ${callOutcome}` : null,
      duration ? `Duration: ${duration}` : null,
      notes || null,
    ].filter(Boolean).join(' | ');

    const isStaff = !req.user || ['admin', 'category_manager', 'support'].includes(req.user?.role);
    const smsService = require('../services/smsService');
    const normalizedVendorPhone = smsService.formatMobileNumber(recipient);
    const emailTo = (recipient && recipient.includes('@')) ? recipient : vendor.email;
    const smsTo = (normalizedVendorPhone && normalizedVendorPhone.length === 10)
      ? normalizedVendorPhone
      : vendor.phone;
    const shouldDispatchEmail = isStaff && normalizedChannel === 'EMAIL' && Boolean(emailTo);
    const shouldDispatchSms = isStaff && normalizedChannel === 'SMS' && Boolean(smsTo);
    const deliveryPending = shouldDispatchEmail || shouldDispatchSms;

    const scenarioId = req.body?.scenarioId || req.body?.metadata?.scenarioId || req.body?.metadata?.templateType;
    const { resolveStandardizedCommunicationCategory } = require('../config/constants');
    const canonicalCategory = resolveStandardizedCommunicationCategory(scenarioId || req.body?.category || req.body?.metadata?.category);

    const record = await paymentDuesQueries.recordCommunication({
      accountId: vendor.id,
      accountType: 'vendor',
      channel: normalizedChannel,
      subject: subject || null,
      message: message || '',
      notificationStatus: deliveryPending ? 'Delivery Pending' : 'Delivered',
      deliveryStatus: deliveryPending ? 'Pending' : 'Delivered',
      acknowledgementStatus: deliveryPending ? 'Delivery Pending' : 'Acknowledgement Pending',
      communicatedBy: actorName,
      notes: commNotes || null,
      metadata: {
        ...(metadata || {}),
        category: canonicalCategory,
        templateType: scenarioId || canonicalCategory,
        scenarioId: scenarioId || 'followup_new',
        callOutcome: callOutcome || null,
        duration: duration || null,
        nextFollowupDate: nextFollowupDate || null,
        ...(shouldDispatchEmail ? {
          deliveryEmailSubject: `[Procucev] ${subject || 'Supplier Communication'}`,
          ...(req.user?.email ? { deliveryReplyTo: req.user.email } : {}),
        } : {}),
        ...(shouldDispatchSms ? {
          deliveryRecipientName: vendor.companyName || vendor.name || 'Supplier',
          deliveryEntityType: 'supplier_dossier',
        } : {}),
      },
      recipient: shouldDispatchEmail
        ? emailTo
        : shouldDispatchSms
          ? smsTo
          : recipient || vendor.email || vendor.phone || '',
    });

    let deliveryRecord = record;
    if (deliveryPending && pool.hasStorage()) {
      try {
        const eventOutboxService = require('../services/eventOutboxService');
        await eventOutboxService.dispatchDueEventOutboxJobs(1);
      } catch (dispatchError) {
        logger.error('Immediate supplier dossier delivery failed; durable recovery will retry', {
          error: dispatchError,
          vendorId: vendor.id,
          communicationId: record.id,
        }, 'VENDOR_CONTROLLER');
      }
      try {
        const current = await paymentDuesQueries.getCommunicationById(record.id);
        if (current) deliveryRecord = current;
        else logger.error('Supplier dossier communication disappeared after durable delivery was queued', {
          vendorId: vendor.id,
          communicationId: record.id,
        }, 'VENDOR_CONTROLLER');
      } catch (lookupError) {
        logger.error('Supplier dossier delivery state could not be reloaded after queueing', {
          error: lookupError,
          vendorId: vendor.id,
          communicationId: record.id,
        }, 'VENDOR_CONTROLLER');
      }
    } else {
      let deliveryError = null;
      if (shouldDispatchEmail) {
        try {
          const mailerService = require('../services/mailerService');
          if (typeof mailerService.deliver !== 'function') {
            throw new Error('Shared email delivery service is unavailable.');
          }
          const result = await mailerService.deliver({
            to: emailTo,
            subject: '[Procucev] ' + (subject || 'Supplier Communication'),
            text: message || commNotes || '',
            replyTo: req.user?.email || undefined,
          }, 'SUPPLIER_DOSSIER_COMM');
          if (!result?.sent) deliveryError = new Error(result?.reason || 'Email provider did not accept the message.');
        } catch (error) {
          deliveryError = error;
          logger.error('Supplier dossier email dispatch failed', { error, vendorId: vendor.id, communicationId: record.id }, 'VENDOR_CONTROLLER');
        }
      } else if (shouldDispatchSms) {
        try {
          const result = await smsService.sendActionCenterSms({
            mobile: smsTo,
            recipientName: vendor.companyName || vendor.name || 'Supplier',
            message: message || subject || 'Supplier notification',
            entityType: 'supplier_dossier',
          });
          if (!result?.success) deliveryError = new Error(result?.error || 'SMS provider did not accept the message.');
        } catch (error) {
          deliveryError = error;
          logger.error('Supplier dossier SMS dispatch failed', { error, vendorId: vendor.id, communicationId: record.id }, 'VENDOR_CONTROLLER');
        }
      }

      if (deliveryPending) {
        const delivered = !deliveryError;
        const status = delivered ? 'Delivered' : 'Failed';
        try {
          const updated = await paymentDuesQueries.updateCommunicationDeliveryStatus({
            communicationId: record.id,
            notificationStatus: delivered ? 'Notification Sent' : 'Failed',
            deliveryStatus: status,
            acknowledgementStatus: delivered ? 'Acknowledgement Pending' : 'Failed',
          });
          if (updated) {
            deliveryRecord = updated;
          } else {
            logger.error('Supplier dossier delivery result could not be matched to its persisted communication', {
              vendorId: vendor.id,
              communicationId: record.id,
              deliveryStatus: status,
            }, 'VENDOR_CONTROLLER');
          }
        } catch (statusError) {
          logger.error('Supplier dossier delivery result could not be saved; communication remains pending', {
            error: statusError,
            vendorId: vendor.id,
            communicationId: record.id,
            providerAccepted: delivered,
          }, 'VENDOR_CONTROLLER');
        }
      }
    }

    const vendorLabel = vendor.companyName || vendor.name || vendor.businessName || 'Supplier';

    let completedTask = null;
    try {
      const channelLabel = normalizedChannel === 'CALL' ? 'Call' : normalizedChannel === 'WHATSAPP' ? 'WhatsApp' : normalizedChannel === 'SMS' ? 'SMS' : 'Email';
      const actor = req.user;
      completedTask = await internalTaskQueries.createInternalTask({
        title: `[${channelLabel} Log / Completed] ${subject || vendorLabel}`,
        description: message || commNotes || 'Vendor communication activity recorded.',
        taskTypeId: 'itt_vendor_followup',
        priority: 'Medium',
        status: 'Completed',
        relatedEntityType: 'VENDOR',
        relatedEntityId: vendor.id,
        relatedEntityLabel: vendorLabel,
        assignedToUserId: actor.uuid || actor.id || null,
        assignedToName: actorName,
        dueDate: new Date().toISOString(),
        notes: commNotes || '',
      }, actor);
    } catch (taskErr) {
      logger.warn('Failed to create completed internal task for vendor communication', { error: taskErr.message }, 'VENDOR_CONTROLLER');
    }

    let followupTask = null;
    if (nextFollowupDate) {
      try {
        const actor = req.user;
        followupTask = await internalTaskQueries.createInternalTask({
          title: `[Follow-up] ${vendorLabel} - ${subject || 'Vendor Follow-up'}`,
          description: followupNotes || `Follow-up needed following ${normalizedChannel} outreach: ${message || ''}`,
          taskTypeId: 'itt_vendor_followup',
          priority: followupPriority || 'Medium',
          status: 'Pending',
          relatedEntityType: 'VENDOR',
          relatedEntityId: vendor.id,
          relatedEntityLabel: vendorLabel,
          assignedToUserId: followupAssigneeId || actor.uuid || actor.id || null,
          assignedToName: followupAssigneeName || actorName,
          dueDate: nextFollowupDate,
          notes: followupNotes || '',
        }, actor);
      } catch (followupErr) {
        logger.warn('Failed to create pending follow-up internal task for vendor communication', { error: followupErr.message }, 'VENDOR_CONTROLLER');
      }
    }

    if (scenarioId) {
      try {
        await internalTaskQueries.autoCompleteTasksForScenario('VENDOR', vendor.id, scenarioId, req.user);
      } catch (autoErr) {
        logger.warn('Failed to auto-complete tasks for vendor scenario', { error: autoErr.message }, 'VENDOR_CONTROLLER');
      }
    }

    return res.status(201).json({ success: true, data: deliveryRecord, completedTask, followupTask });
  } catch (err) {
    logger.error('Error recording vendor communication', err, 'VENDOR_CONTROLLER');
    return sendDossierError(res, next, err);
  }
}

async function getVendorPaymentHistory(req, res, next) {
  try {
    const { id } = req.params;
    if (!assertCategoryManagerOrVendor(req, res)) return;
    const vendor = await resolveVendor(id, req.user);
    if (!vendor) {
      return res.status(404).json({ success: false, error: `Vendor ${id} not found.` });
    }
    if (!assertCategoryManagerOrVendor(req, res, vendor)) return;

    let links = await storeService.getPaymentLinksForVendor(vendor.id);
    const reconciled = await zohoReconciliationService.reconcilePendingLinks(links);
    if (reconciled > 0) {
      links = await storeService.getPaymentLinksForVendor(vendor.id);
    }

    const payments = [];
    // Subscription state is not proof of a payment; only provider records count. A field the
    // provider record does not hold is returned as null, never as a made-up value.
    for (const link of links) {
      const linkDate = link.createdAt || null;
      const invoiceNumber = link.invoiceNumber || null;
      payments.push({
        id: link.id,
        paymentId: link.id,
        invoiceNo: invoiceNumber,
        invoiceNumber,
        description: link.planId ? `Subscription payment: ${link.planId}` : 'Subscription payment',
        subscriptionPlan: link.planId || null,
        amount: link.amount === undefined || link.amount === null ? null : Number(link.amount),
        currency: link.currency || null,
        gateway: 'Zoho Payments',
        paymentMethod: null,
        status: String(link.status || 'CREATED').toUpperCase(),
        gatewayRef: link.zohoPaymentLinkId || link.id,
        date: linkDate,
        transactionDate: linkDate,
        receiptUrl: `/api/vendors/${vendor.id}/payment-links/${link.id}/invoice`,
      });
    }

    try {
      const internalTaskQueries = require('../db/internalTaskQueries');
      const { resolveSellerOfflinePaymentPlan } = require('../config/constants');
      const offlineTasks = await internalTaskQueries.getOfflinePaymentTasksForAccount('SELLER', [vendor.id, id].filter(Boolean));
      for (const task of offlineTasks) {
        payments.push(
          internalTaskQueries.mapOfflinePaymentTaskToHistoryItem(task, {
            resolvePlan: resolveSellerOfflinePaymentPlan,
          })
        );
      }
    } catch (offlineErr) {
      logger.warn('Failed to load vendor offline payment history', { vendorId: vendor.id, error: offlineErr?.message || offlineErr }, 'VENDOR_CONTROLLER');
    }

    payments.sort((a, b) => new Date(b.transactionDate || b.date || 0).getTime() - new Date(a.transactionDate || a.date || 0).getTime());

    let totalPaid = 0;
    let totalSuccessful = 0;
    let pending = 0;
    let failed = 0;
    let refunded = 0;

    for (const p of payments) {
      const st = String(p.status || '').toUpperCase();
      if (st === 'PAID' || st === 'SUCCESS' || st === 'COMPLETED') {
        totalPaid += p.amount || 0;
        totalSuccessful += 1;
      } else if (st === 'PENDING' || st === 'CREATED' || st === 'IN_PROGRESS') {
        pending += 1;
      } else if (st === 'FAILED' || st === 'EXPIRED') {
        failed += 1;
      } else if (st === 'REFUNDED') {
        refunded += p.amount || 0;
      }
    }

    const summary = {
      totalAmountPaid: totalPaid,
      totalSuccessfulPayments: totalSuccessful,
      pendingPayments: pending,
      failedPayments: failed,
      totalRefundedAmount: refunded,
    };

    return res.json({ success: true, summary, payments });
  } catch (err) {
    logger.error('Error fetching vendor payment history', err, 'VENDOR_CONTROLLER');
    return sendDossierError(res, next, err);
  }
}


/**
 * POST /api/vendors/:id/add-quote-credits
 * Category Manager / Admin allows adding quote credits strictly in range 1 to 5.
 */
async function addQuoteCredits(req, res, next) {
  try {
    if (!assertCategoryManagerOrAdmin(req, res)) return;
    const { id } = req.params;
    const vendor = await resolveVendor(id, req.user);
    if (!vendor) {
      return res.status(404).json({ success: false, error: `Seller "${id}" not found.` });
    }

    const { validatePayload, VALIDATION_SCHEMAS } = require('../config/validationSchemas');
    const pool = require('../db/pool');
    const crypto = require('crypto');

    const validation = validatePayload(VALIDATION_SCHEMAS.sellerAddQuoteCredits, req.body);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        error: validation.errors.amount || 'Quote credits must be an integer between 1 and 5.',
        details: validation.errors,
      });
    }

    const amount = Number(validation.sanitizedData.amount);
    const actor = actorDisplayName(req.user) || 'signed-in user';
    const reason = validation.sanitizedData.reason || `Manual quote credit addition by ${actor}`;

    const { VENDOR_PLAN_RFQ_QUOTA } = require('../config/constants');
    const { reconcileCreditsSnapshotWithLedger } = require('../services/vendorCreditLedgerService');
    const creditInfo = await reconcileCreditsSnapshotWithLedger(
      vendor.id,
      storeService.getVendorRfqCredits(vendor.id, vendor),
      { domainQueries, pool, logger }
    );
    const planKey = String(vendor.subscriptionPlan || '').toLowerCase();
    const isSubscribed = Boolean(VENDOR_PLAN_RFQ_QUOTA[planKey] !== undefined || creditInfo.isSubscribed);
    const currentBalance = isSubscribed
      ? (creditInfo.freeCreditsRemaining ?? (vendor.freeQuotationCredits !== undefined ? Number(vendor.freeQuotationCredits) : (vendor.credits !== undefined ? Number(vendor.credits) : VENDOR_FREE_CREDITS_LIMIT)))
      : (vendor.freeQuotationCredits !== undefined
        ? Number(vendor.freeQuotationCredits)
        : (vendor.credits !== undefined ? Number(vendor.credits) : (creditInfo.freeCreditsRemaining ?? VENDOR_FREE_CREDITS_LIMIT)));

    const updatedBalance = currentBalance + amount;

    const txId = `vtx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const tx = {
      id: txId,
      vendorId: vendor.id,
      rfqId: null,
      transactionType: 'Quote Credit Addition',
      amount,
      balanceAfter: updatedBalance,
      idempotencyKey: `quote-credit-${txId}`,
      description: reason,
      createdAt: new Date().toISOString(),
    };

    // Authoritative database update and audit trail within an atomic transaction block
    if (pool.hasStorage()) {
      const client = (pool.pool && typeof pool.pool.connect === 'function')
        ? await pool.pool.connect()
        : (typeof pool.connect === 'function' ? await pool.connect() : pool);
      let inTx = false;
      try {
        if (typeof client.query === 'function') {
          await client.query('BEGIN');
          inTx = true;
          await client.query(
            "UPDATE vendors SET raw = jsonb_set(COALESCE(raw, '{}'::jsonb), '{freeQuotationCredits}', $1) WHERE id = $2",
            [JSON.stringify(updatedBalance), vendor.id]
          );
          await client.query(
            `INSERT INTO vendor_credit_transactions (id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
             ON CONFLICT (idempotency_key) DO NOTHING`,
            [tx.id, tx.vendorId, tx.rfqId, tx.transactionType, tx.amount, tx.balanceAfter, tx.idempotencyKey]
          );
          await client.query('COMMIT');
          inTx = false;
        }
      } catch (dbErr) {
        if (inTx && typeof client.query === 'function') {
          try {
            await client.query('ROLLBACK');
          } catch (rollbackError) {
            logger.error('Vendor quote-credit transaction rollback failed', {
              error: rollbackError,
              operation: 'rollback-vendor-quote-credit-transaction',
              vendorId: vendor.id,
              transactionId: tx.id,
            }, 'VENDOR_CONTROLLER');
          }
        }
        logger.error('Failed to update vendor credits atomically in PostgreSQL transaction', dbErr, 'VENDOR_CONTROLLER');
        return res.status(500).json({
          success: false,
          error: 'Failed to update vendor quote credits due to a database error.',
        });
      } finally {
        if (client && typeof client.release === 'function') {
          client.release();
        }
      }
    }

    try {
      const { queryCache } = require('../db/queryCache');
      if (queryCache && typeof queryCache.invalidate === 'function') {
        queryCache.invalidate('vendor_credits');
        queryCache.invalidate('vendors');
      }
    } catch (cacheError) {
      logger.warn('Vendor quote-credit write committed but local query-cache invalidation failed', {
        error: cacheError,
        operation: 'invalidate-vendor-quote-credit-cache',
        vendorId: vendor.id,
        cacheTags: ['vendor_credits', 'vendors'],
      }, 'VENDOR_CONTROLLER');
    }

    // Update in-memory vendor balance only after database transaction succeeds
    storeService.updateVendor(vendor.id, {
      freeQuotationCredits: updatedBalance,
      freeRfqDownloadCredits: updatedBalance,
      credits: updatedBalance,
    });

    logger.info(`Quote credits added to vendor ${vendor.id}: +${amount} (New Balance: ${updatedBalance}) by ${actor}`, { vendorId: vendor.id, amount }, 'VENDOR_CONTROLLER');

    return res.json({
      success: true,
      message: `Successfully allocated ${amount} quote credits to ${vendor.name || vendor.id}.`,
      previousBalance: currentBalance,
      updatedBalance,
      transaction: tx,
    });
  } catch (err) {
    logger.error('Error adding vendor quote credits', err, 'VENDOR_CONTROLLER');
    return sendDossierError(res, next, err);
  }
}

/**
 * POST /api/vendors/:id/request-credit-approval
 * Submits quote credit allocation request for senior approver authorization.
 * Creates an internal task in CREDIT_MANAGEMENT and links to the approvals module.
 */
async function requestCreditApproval(req, res, next) {
  try {
    if (!assertCategoryManagerOrAdmin(req, res)) return;
    const { id } = req.params;
    const vendor = await resolveVendor(id, req.user);
    if (!vendor) {
      return res.status(404).json({ success: false, error: `Seller "${id}" not found.` });
    }

    const { validatePayload, VALIDATION_SCHEMAS } = require('../config/validationSchemas');
    const internalTaskQueries = require('../db/internalTaskQueries');

    const validation = validatePayload(VALIDATION_SCHEMAS.buyerCreditApprovalRequest, req.body);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        error: 'Validation failed on quote credit approval request.',
        details: validation.errors,
      });
    }

    const {
      amount,
      reason,
      approverName,
      approverId,
      initiatorName,
      initiatorId,
      startDate,
      endDate,
      paymentDate,
      paymentType,
      transactionId,
      buyerSourceMode,
      sellerSourceMode,
      targetMode,
      subscriptionMode,
      mode,
      paymentAmount,
      proofFileName,
      proofFileUrl,
      proofFileType,
      proofFileSize,
      idempotencyKey,
      requestType = 'Seller Credit Addition',
      discountPercentage,
      durationDays,
      paymentReference,
      selectedMode,
      billingDuration,
      originalPrice,
      discountAmount,
      remainingAmount,
      gstAmount,
      finalPayableAmount,
    } = validation.sanitizedData;

    const { parseCanonicalSubscriptionMode, formatCurrencyAmount } = require('../config/constants');
    const resolvedOfflineMode =
      requestType === 'Offline Payments'
        ? parseCanonicalSubscriptionMode(
            targetMode || subscriptionMode || sellerSourceMode || selectedMode || buyerSourceMode || mode
          )
        : null;
    if (requestType === 'Offline Payments' && !resolvedOfflineMode) {
      return res.status(400).json({
        success: false,
        error: 'Validation failed on quote credit approval request.',
        details: {
          targetMode: 'Select a valid target subscription mode (Mode 1, Mode 2, Mode 3, Connect Model, or Select Model).',
        },
      });
    }

    // The maker is the signed-in user. The request body does not set who submitted the approval.
    const makerName = actorDisplayName(req.user);
    if (!makerName) {
      return res.status(401).json({ success: false, error: VENDOR_DOSSIER_ERRORS.ACTOR_REQUIRED });
    }
    const makerEmail = req.user?.email || null;
    const makerRole = req.user?.role || null;
    const makerId = req.user?.uuid || req.user?.id || null;

    const vendorLabel = vendor.name || vendor.id;
    const { VENDOR_PLAN_RFQ_QUOTA } = require('../config/constants');
    const { reconcileCreditsSnapshotWithLedger } = require('../services/vendorCreditLedgerService');
    const creditInfo = await reconcileCreditsSnapshotWithLedger(
      vendor.id,
      storeService.getVendorRfqCredits(vendor.id, vendor),
      { domainQueries, pool, logger }
    );
    const planKey = String(vendor.subscriptionPlan || '').toLowerCase();
    const isSubscribed = Boolean(VENDOR_PLAN_RFQ_QUOTA[planKey] !== undefined || creditInfo.isSubscribed);
    const balance = isSubscribed
      ? (creditInfo.freeCreditsRemaining ?? (vendor.freeQuotationCredits ?? vendor.freeRfqDownloadCredits ?? vendor.credits ?? 0))
      : (vendor.freeQuotationCredits ?? vendor.freeRfqDownloadCredits ?? vendor.credits ?? creditInfo.freeCreditsRemaining ?? 0);
    const numAmount = typeof amount === 'number' && Number.isFinite(amount) ? amount : 0;

    if (requestType === 'Seller Credit Deletion') {
      if (balance !== null && numAmount > balance) {
        return res.status(400).json({
          success: false,
          error: `Cannot delete ${numAmount} credits: ${vendorLabel} only has ${balance} credits available.`,
        });
      }
    }

    let taskCategory = 'CREDIT_MANAGEMENT';
    let taskType = 'Add Credits';
    let title = `Quote Credit Allocation Request: ${numAmount} Credits for ${vendorLabel}`;
    let description = reason || `Requested quote credit top-up for ${vendorLabel}`;
    let valueImpact = `${numAmount} Quote Credits (${vendorLabel})`;
    let quantity = numAmount || 1;
    let effectiveAmount = numAmount;

    if (requestType === 'Seller Credit Deletion') {
      taskCategory = 'CREDIT_MANAGEMENT';
      taskType = 'Credit Deletion';
      title = `Quote Credit Deduction Request: ${numAmount} Credits from ${vendorLabel}`;
      description = reason || `Requested credit deduction for ${vendorLabel}`;
      valueImpact = `-${numAmount} Quote Credits (${vendorLabel})`;
      quantity = numAmount;
      effectiveAmount = numAmount;
    } else if (requestType === 'Discounts' || requestType === 'Discount') {
      taskCategory = 'CREDIT_MANAGEMENT';
      taskType = 'Discounts';
      const pct = discountPercentage !== undefined ? discountPercentage : (amount || 0);
      title = `Discount Approval Request: ${pct}% for ${vendorLabel}`;
      description = reason || `Requested ${pct}% discount for ${vendorLabel}`;
      valueImpact = `${pct}% Subscription Discount (${vendorLabel})`;
      effectiveAmount = pct;
      quantity = 1;
    } else if (requestType === 'Trial Periods' || requestType === 'Trial Period') {
      taskCategory = 'ONBOARDING';
      taskType = 'Trial Periods';
      const days = durationDays || amount || 30;
      title = `Trial Period Request: ${days} Days for ${vendorLabel}`;
      description = reason || `Requested ${days} days trial extension for ${vendorLabel}`;
      valueImpact = `${days} Days Free Trial (${vendorLabel})`;
      effectiveAmount = days;
      quantity = 1;
    } else if (requestType === 'Offline Payments') {
      taskCategory = 'PAYMENT';
      taskType = 'Offline Payments';
      const safeAmount = Math.round((Number(paymentAmount !== undefined ? paymentAmount : numAmount) || 0) * 100) / 100;
      effectiveAmount = safeAmount;
      const ref = transactionId || paymentReference || (paymentType === 'Cash' ? 'Cash' : '');
      const formattedAmount = formatCurrencyAmount(safeAmount);
      title = `Offline Payment Verification: ₹${formattedAmount} for ${vendorLabel}`;
      description = reason || `Offline payment verification (${paymentReference ? `Ref: ${paymentReference}` : (ref ? `Ref: ${ref}` : 'Offline')}) for ${vendorLabel}`;
      valueImpact = `₹${formattedAmount} (${paymentReference ? `Ref: ${paymentReference}` : (paymentType ? `${paymentType}${ref && paymentType !== 'Cash' ? ` • ${ref}` : ''}` : 'Offline Payment')})`;
      quantity = 1;
    }

    const discountPct = discountPercentage !== undefined ? discountPercentage : (requestType === 'Discounts' || requestType === 'Discount' ? (amount || 0) : undefined);

    const taskAttachments = [];
    if (proofFileName) {
      taskAttachments.push({
        name: proofFileName,
        url: proofFileUrl || '',
        size: proofFileSize || 0,
        type: proofFileType || 'image/jpeg',
      });
    }

    const isCreditRequest = ['ADD_CREDIT', 'DELETE_CREDIT'].includes(taskType) ||
      ['Add Credits', 'Delete Credits', 'Seller Credit Addition', 'Seller Credit Deletion'].includes(taskCategory) ||
      ['Seller Credit Addition', 'Seller Credit Deletion'].includes(requestType) ||
      String(requestType || '').toLowerCase().includes('credit');

    const taskAssignedUserId = isCreditRequest ? (makerId || null) : (approverId || null);
    const taskAssignedName = isCreditRequest ? (makerName || 'Requester') : approverName;
    const taskAssignedTeam = isCreditRequest ? 'Requester Tracking' : 'Management Approvers';

    const task = await internalTaskQueries.createInternalTaskWithApproval(
      {
        taskCategory,
        taskType,
        title,
        description,
        priority: 'High',
        status: 'Pending Approval',
        approvalStatus: 'PENDING',
        assignedToUserId: taskAssignedUserId,
        assignedToName: taskAssignedName,
        assignedTeam: taskAssignedTeam,
        createdByName: makerName,
        createdByUserId: makerId,
        creditAccountType: 'seller',
        creditAccountId: vendor.id,
        creditAccountName: vendorLabel,
        creditQuantity: effectiveAmount,
        creditReason: reason,
        notes: isCreditRequest
          ? `Initiated By: ${makerName}. Routed to Admin (${approverName}) for review and approval.`
          : `Initiated By: ${makerName}. Requires review and approval by ${approverName}.`,
        relatedEntityType: 'SELLER',
        relatedEntityId: vendor.id,
        relatedEntityLabel: vendorLabel,
        attachments: taskAttachments,
        raw: {
          request_type: requestType,
          discount_percentage: discountPct,
          duration_days: durationDays,
          trial_days: durationDays,
          start_date: startDate,
          end_date: endDate,
          payment_reference: paymentReference || transactionId,
          payment_date: paymentDate,
          payment_type: paymentType,
          transaction_id: transactionId || paymentReference,
          seller_source_mode: resolvedOfflineMode ? resolvedOfflineMode.mode : (sellerSourceMode || selectedMode || buyerSourceMode),
          target_mode: resolvedOfflineMode ? resolvedOfflineMode.mode : (targetMode || sellerSourceMode || selectedMode || buyerSourceMode),
          subscription_mode: resolvedOfflineMode ? resolvedOfflineMode.subscriptionMode : subscriptionMode,
          ...(requestType === 'Offline Payments' ? { require_mode_activation: true } : {}),
          payment_amount: effectiveAmount,
          proof_file_name: proofFileName,
          proof_file_url: proofFileUrl,
          proof_file_type: proofFileType,
          proof_file_size: proofFileSize,
          selected_mode: selectedMode || (resolvedOfflineMode ? resolvedOfflineMode.mode : undefined),
          billing_duration: billingDuration,
          original_price: originalPrice,
          discount_amount: discountAmount,
          remaining_amount: remainingAmount,
          gst_amount: gstAmount,
          final_payable_amount: finalPayableAmount,
          initiator_name: makerName,
          initiator_id: makerId,
          assigned_approver: approverName,
          assigned_approver_id: approverId,
        },
      },
      {
        uuid: makerId,
        fullName: makerName,
        name: makerName,
        email: makerEmail,
        role: makerRole,
      },
      {
        module: requestType,
        idempotencyKey,
        request_type: requestType,
        project: vendorLabel,
        applicant_name: vendorLabel,
        applicant_email: vendor.email || '',
        value_impact: valueImpact,
        amount: effectiveAmount,
        quantity,
        available_balance: balance,
        maker_name: makerName,
        maker_role: makerRole,
        assigned_approver: approverName,
        status: 'Pending',
        details: requestType === 'Offline Payments'
          ? [
              reason,
              `[${resolvedOfflineMode ? resolvedOfflineMode.mode : (sellerSourceMode || selectedMode || 'Connect Model')} • ${paymentType || 'Offline'}${paymentType !== 'Cash' && (transactionId || paymentReference) ? ` • Txn ID: ${transactionId || paymentReference}` : ''}${paymentDate ? ` • Date: ${paymentDate}` : ''}${proofFileName ? ` • Proof: ${proofFileName}` : ''}]`,
            ].filter(Boolean).join(' ')
          : description,
        seller_id: vendor.id,
        raw: {
          proof_file_name: proofFileName,
          proof_file_url: proofFileUrl,
          proof_file_type: proofFileType,
          proof_file_size: proofFileSize,
          payment_date: paymentDate,
          payment_type: paymentType,
          transaction_id: transactionId || paymentReference,
          payment_amount: effectiveAmount,
          seller_source_mode: resolvedOfflineMode ? resolvedOfflineMode.mode : (sellerSourceMode || selectedMode || buyerSourceMode),
          target_mode: resolvedOfflineMode ? resolvedOfflineMode.mode : (targetMode || sellerSourceMode || selectedMode || buyerSourceMode),
          subscription_mode: resolvedOfflineMode ? resolvedOfflineMode.subscriptionMode : subscriptionMode,
          ...(requestType === 'Offline Payments' ? { require_mode_activation: true } : {}),
          selected_mode: selectedMode || (resolvedOfflineMode ? resolvedOfflineMode.mode : undefined),
          billing_duration: billingDuration,
          original_price: originalPrice,
          discount_amount: discountAmount,
          remaining_amount: remainingAmount,
          gst_amount: gstAmount,
          final_payable_amount: finalPayableAmount,
          discount_percentage: discountPct,
          duration_days: durationDays,
          start_date: startDate,
          end_date: endDate,
        },
        history: [
          {
            action: 'SUBMITTED',
            actor_name: makerName,
            actor_role: makerRole,
            timestamp: new Date().toISOString(),
            remarks: reason || `Submitted ${requestType} for approval (${approverName}).`,
          },
        ],
      }
    );

    logger.info(
      `Quote credit approval request created: ${task.task_number} (${amount} credits for ${vendor.name || vendor.id}) assigned to ${approverName}`,
      { sellerId: id, amount, approverName },
      'VENDOR_DOSSIER_EXTENSIONS'
    );

    return res.status(201).json({
      success: true,
      message: `Quote credit request submitted for approval by ${approverName}. Status: Pending Approval.`,
      task,
    });
  } catch (err) {
    logger.error('Error requesting quote credit approval for seller', err, 'VENDOR_DOSSIER_EXTENSIONS');
    return sendDossierError(res, next, err);
  }
}

function matchesVendorBuyer(vendor, buyer) {
  if (!buyer) return false;
  const bId = String(buyer.id || '').toLowerCase();
  const bEmail = String(buyer.corporateEmail || '').toLowerCase();
  const bOrg = String(buyer.organizationName || '').toLowerCase();

  const vBuyerId = String(vendor.buyerId || '').toLowerCase();
  const vBuyerAccountId = String(vendor.buyerAccountId || '').toLowerCase();
  const vBuyerEmail = String(vendor.buyerEmail || '').toLowerCase();
  const vAddedBy = String(vendor.addedByBuyerCompany || '').toLowerCase();

  if (vBuyerId && vBuyerId === bId) return true;
  if (vBuyerAccountId && vBuyerAccountId === bId) return true;
  if (vBuyerEmail && bEmail && vBuyerEmail === bEmail) return true;
  if (vAddedBy && bOrg && vAddedBy === bOrg) return true;
  return false;
}

async function getSellerBuyerUploads(req, res, next) {
  try {
    if (!assertCategoryManagerOrVendor(req, res)) return;
    const { id } = req.params;
    const vendor = await resolveVendor(id, req.user);
    if (!vendor) {
      return res.status(404).json({ success: false, error: formatMessage(DOSSIER_MESSAGES.SELLER_NOT_FOUND, { id }) });
    }
    if (!assertCategoryManagerOrVendor(req, res, vendor)) return;

    let dbBuyers = [];
    if (pool.hasStorage()) {
      dbBuyers = await domainQueries.getAssociatedBuyersForVendorFromDB(vendor, 100);
    }

    const inMemBuyers = (storeService.getBuyerAccounts() || []).filter((b) => matchesVendorBuyer(vendor, b)).map((b) => {
      const company = b.organizationName || b.companyName || b.name || 'Enterprise Buyer';
      const contact = b.contactPerson || b.name || 'Primary Contact';
      const email = b.corporateEmail || b.email || '';
      const phone = b.mobileNumber || b.phone || '';
      const uploadDate = vendor.createdAt || vendor.created_at || b.createdAt;
      return {
        id: b.id,
        name: company,
        companyName: company,
        contactPerson: contact,
        email,
        phone,
        uploadDate,
        status: b.status || 'ACTIVE_VERIFIED',
        sourcingMode: b.sourcingMode || 'Mode 1',
        subscriptionPlan: b.subscriptionPlan || b.subscriptionTier || 'Version_3',
        location: b.location || b.city || '',
      };
    });

    const buyerMap = new Map();
    for (const b of [...dbBuyers, ...inMemBuyers]) {
      const key = String(b.id || b.email).toLowerCase();
      if (key && !buyerMap.has(key)) {
        buyerMap.set(key, b);
      }
    }

    if (buyerMap.size === 0 && (vendor.addedByBuyerCompany || vendor.buyerId || vendor.buyerEmail)) {
      const clientName = vendor.addedByBuyerCompany || vendor.buyerEmail || 'Enterprise Client';
      const key = String(vendor.buyerId || vendor.buyerEmail || clientName).toLowerCase();
      buyerMap.set(key, {
        id: vendor.buyerId || `buyer-ext-${key.slice(0, 10)}`,
        name: clientName,
        companyName: clientName,
        contactPerson: vendor.buyerEmail ? vendor.buyerEmail.split('@')[0] : 'Procurement Contact',
        email: vendor.buyerEmail || '',
        phone: '',
        uploadDate: vendor.createdAt || new Date().toISOString(),
        status: 'ACTIVE_VERIFIED',
        sourcingMode: 'Mode 1',
        subscriptionPlan: 'Enterprise',
        location: vendor.city ? `${vendor.city}${vendor.state ? ', ' + vendor.state : ''}` : '',
      });
    }

    const buyers = Array.from(buyerMap.values());
    return res.status(200).json({
      success: true,
      count: buyers.length,
      data: buyers,
    });
  } catch (err) {
    logger.error('Error fetching seller buyer uploads', err, 'VENDOR_DOSSIER_EXTENSIONS');
    return sendDossierError(res, next, err);
  }
}

async function getSellerActiveRFQs(req, res, next) {
  try {
    if (!assertCategoryManagerOrVendor(req, res)) return;
    const { id } = req.params;
    const vendor = await resolveVendor(id, req.user);
    if (!vendor) {
      return res.status(404).json({ success: false, error: formatMessage(DOSSIER_MESSAGES.SELLER_NOT_FOUND, { id }) });
    }
    if (!assertCategoryManagerOrVendor(req, res, vendor)) return;

    let dbMatchedRFQs = [];
    if (pool.hasStorage()) {
      dbMatchedRFQs = await domainQueries.getActiveCategoryMatchedRFQsForVendorFromDB(vendor, 100);
    }

    const now = Date.now();
    const inMemRFQs = (storeService.rfqs || []).filter((rfq) => {
      if (!rfq) return false;
      const status = String(rfq.status || '').toLowerCase();
      if (status.includes('close') || status.includes('cancel') || status.includes('expire') || status.includes('complet')) {
        return false;
      }
      const closingDate = rfq.closingDate || rfq.deadline || rfq.bidClosingDate;
      if (closingDate) {
        const time = new Date(closingDate).getTime();
        if (!isNaN(time) && time < now) return false;
      }
      const rfqCat = rfq.category || rfq.procurementCategory || rfq.majorCategory;
      if (storeService.vendorCoversCategory(vendor, rfqCat)) return true;
      if (typeof storeService._vendorCoversRFQCategories === 'function' && storeService._vendorCoversRFQCategories(vendor, rfq)) return true;
      if (Array.isArray(rfq.extractedEntities)) {
        return rfq.extractedEntities.some((item) => storeService.vendorCoversCategory(vendor, item.majorCategory || item.category));
      }
      return false;
    }).map((rfq) => {
      const cat = rfq.category || 'General';
      const buyerName = rfq.buyerAccountName || 'Buyer Enterprise';
      return {
        id: rfq.id,
        rfqNumber: rfq.rfqNumber || rfq.id,
        title: rfq.title || `RFQ ${rfq.rfqNumber || rfq.id}`,
        category: cat,
        procurementCategory: cat,
        buyerCompanyName: buyerName,
        buyerCompany: buyerName,
        buyerName,
        location: rfq.deliveryLocation || '—',
        publishedDate: rfq.publishedDate || rfq.createdAt || new Date().toISOString(),
        closingDate: rfq.closingDate || null,
        status: rfq.status || 'Quotes Pending',
        budget: rfq.budget ?? 0,
        sourcingMode: rfq.sourcingMode || 'Mode 1',
        extractedEntities: Array.isArray(rfq.extractedEntities) ? rfq.extractedEntities : [],
        lineItems: Array.isArray(rfq.lineItems) ? rfq.lineItems : [],
        description: rfq.description || '',
        ...rfq,
      };
    });

    const rfqMap = new Map();
    for (const rfq of [...dbMatchedRFQs, ...inMemRFQs]) {
      if (rfq?.id && !rfqMap.has(rfq.id)) {
        rfqMap.set(rfq.id, rfq);
      }
    }

    const activeRfqs = Array.from(rfqMap.values());
    return res.status(200).json({
      success: true,
      count: activeRfqs.length,
      data: activeRfqs,
    });
  } catch (err) {
    logger.error('Error fetching seller active RFQs', err, 'VENDOR_DOSSIER_EXTENSIONS');
    return sendDossierError(res, next, err);
  }
}

async function getSellerDirectoryKPIStats(req, res, next) {
  try {
    if (!assertCategoryManagerOrAdmin(req, res)) return;
    const directoryKPIQueries = require('../db/directoryKPIQueries');
    const stats = await directoryKPIQueries.getSellerDirectoryKPIStatsFromDB();
    res.json({ success: true, ...stats });
  } catch (err) {
    logger.error('Error fetching seller directory KPI stats', err, 'VENDOR_DOSSIER_EXTENSIONS');
    return sendDossierError(res, next, err);
  }
}

async function getSubscriptionVendorsModal(req, res, next) {
  try {
    if (!assertCategoryManagerOrAdmin(req, res)) return;
    const directoryKPIQueries = require('../db/directoryKPIQueries');
    const { search = '', limit = 10, offset = 0 } = req.query || {};
    const result = await directoryKPIQueries.getSubscriptionVendorsPageFromDB({
      search: String(search || ''),
      limit: Number(limit) || 10,
      offset: Number(offset) || 0,
    });
    res.json({ success: true, data: result.rows, totalCount: result.totalCount });
  } catch (err) {
    logger.error('Error fetching subscription vendors modal page', err, 'VENDOR_DOSSIER_EXTENSIONS');
    return sendDossierError(res, next, err);
  }
}

module.exports = {
  assertCategoryManagerOrAdmin,
  assertCategoryManagerOrVendor,
  resolveVendor,
  getCreditHistory,
  getVendorCommunications,
  recordVendorCommunication,
  getVendorPaymentHistory,
  addQuoteCredits,
  requestCreditApproval,
  getSellerBuyerUploads,
  getSellerActiveRFQs,
  getSellerDirectoryKPIStats,
  getSubscriptionVendorsModal,
};
