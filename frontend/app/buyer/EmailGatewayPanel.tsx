'use client';

import React, { useEffect, useState } from 'react';
import { useApp } from '@/lib/store';
import { createRFQ, extractLineItemsFromDocument } from '@/lib/rfqClient';
import { fetchEmailGatewayStatus } from '@/lib/emailGatewayClient';
import { UI_STRINGS, extractionReasonMessage } from '@/lib/uiStrings';
import { resolveBuyerSourcingMode, rfqVersionLabel } from '@/lib/constants';
import { logger } from '@/lib/logger';
import type { RFQItem } from '@/lib/types';
import { LoadingValue } from '@/app/components/LoadingIndicators';
import {
  Mail,
  RefreshCw,
  Send,
} from 'lucide-react';

const GATEWAY = UI_STRINGS.emailGateway;

interface EmailGatewayPanelProps {
  onRFQCreated?: (rfq: RFQItem) => void;
}

export default function EmailGatewayPanel({ onRFQCreated }: EmailGatewayPanelProps) {
  const { showToast, activeBuyerAccount, adoptCreatedRFQ, isLoadingActiveBuyerAccount } = useApp();
  // The sender and the target version come from the buyer account. Until its first load has finished, the
  // version is not known and the sender field stays locked, so neither shows a default as if it were real.
  const isAccountLoading = Boolean(isLoadingActiveBuyerAccount);

  // Sender starts as the buyer's corporate email on the active account, or blank when there is none.
  const [emailSender, setEmailSender] = useState<string>(activeBuyerAccount?.corporateEmail ?? '');
  // Intake address buyers send requisitions to. It comes from the gateway status, never from a constant.
  const [gatewayAddress, setGatewayAddress] = useState<string | null>(null);
  const [isGatewayLoading, setIsGatewayLoading] = useState(true);
  const [gatewayStatusError, setGatewayStatusError] = useState<string | null>(null);
  const [emailSubject, setEmailSubject] = useState<string>('');
  const [emailBody, setEmailBody] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Keep the sender in step with the active buyer account.
  useEffect(() => {
    setEmailSender(activeBuyerAccount?.corporateEmail ?? '');
  }, [activeBuyerAccount?.corporateEmail]);

  // Read the intake address once. A failed read is shown beside the field.
  useEffect(() => {
    let isActive = true;
    const loadGatewayStatus = async () => {
      const result = await fetchEmailGatewayStatus();
      if (!isActive) return;
      setGatewayAddress(result.success && result.data ? result.data.gatewayAddress : null);
      setGatewayStatusError(result.success ? null : result.error || GATEWAY.statusUnavailable);
      setIsGatewayLoading(false);
    };
    loadGatewayStatus();
    return () => {
      isActive = false;
    };
  }, []);

  const handleSubmitRequisition = async () => {
    if (!emailSubject.trim()) {
      showToast('Missing Subject', 'Please provide a requisition subject.', 'warning');
      return;
    }
    if (!emailBody.trim()) {
      showToast('Missing Requirement', 'Please provide email body and line-item specs.', 'warning');
      return;
    }
    setIsSubmitting(true);
    logger.info('Submitting requisition via email gateway UI', { sender: emailSender, subject: emailSubject }, 'EMAIL_GATEWAY');

    try {
      const extractRes = await extractLineItemsFromDocument({
        fileName: 'inbound-requisition.txt',
        documentText: emailBody,
        mimeType: 'text/plain',
      });

      // No extracted line items means no RFQ. Nothing is filled in with placeholder items.
      if (!extractRes.success || !extractRes.data || extractRes.data.extractedEntities.length === 0) {
        logger.warn('Requisition yielded no line items; no RFQ was created', { reason: extractRes.reason }, 'EMAIL_GATEWAY');
        showToast('Ingestion Failed', extractionReasonMessage(extractRes.reason, extractRes.error), 'warning');
        return;
      }

      const draft = extractRes.data;
      const saveRes = await createRFQ({
        title: emailSubject,
        category: draft.category,
        sourcingMode: resolveBuyerSourcingMode(activeBuyerAccount),
        status: 'Parsing',
        source: 'email_gateway',
        sourceFileName: 'inbound-email.eml',
        sourceEmail: emailSender,
        targetGatewayEmail: gatewayAddress ?? undefined,
        // Zero is how an RFQ records that the requisition stated no budget.
        budget: draft.estimatedBudget ?? 0,
        targetDeliveryDate: draft.targetDeliveryDate,
        // Destination comes from the buyer account. The server rejects an RFQ that has none.
        deliveryLocation: activeBuyerAccount?.primaryPlantLocation ?? '',
        deliveryPincode: activeBuyerAccount?.pincode || activeBuyerAccount?.zip_code || '',
        extractedEntities: draft.extractedEntities,
        attachments: [],
      });

      if (!saveRes.success) {
        showToast('Ingestion Error', saveRes.error || 'Failed to save RFQ to database.', 'warning');
        return;
      }

      adoptCreatedRFQ(saveRes.rfq, saveRes.remainingFreeRFQs);
      setEmailSubject('');
      setEmailBody('');
      showToast(
        'Requisition Ingested Successfully',
        `RFQ ${saveRes.rfq.rfqNumber} has been added to the database and is now on the Category Manager Kanban Board.`,
        'success'
      );
      if (onRFQCreated) {
        onRFQCreated(saveRes.rfq);
      }
    } catch (err: unknown) {
      const errMessage = err instanceof Error ? err.message : 'An unexpected error occurred.';
      showToast('Ingestion Failed', errMessage, 'warning');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      data-testid="gateway-panel"
      className="p-5 rounded-2xl bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800 space-y-4 text-xs"
    >
      {/* Header Banner */}
      <div className="flex items-center justify-between gap-3 border-b border-slate-200 dark:border-gray-800 pb-3 flex-wrap">
        <div className="flex items-center gap-2 text-amber-700 dark:text-amber-400 font-bold">
          <Mail size={16} /> {GATEWAY.title}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-slate-500 dark:text-gray-400">
            Target Version:
          </span>
          <span
            data-testid="assigned-version-badge"
            className="px-2 py-0.5 rounded text-[11px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200 dark:bg-indigo-950/50 dark:text-indigo-300 dark:border-indigo-800"
          >
            <LoadingValue loading={isAccountLoading} size={11} label={UI_STRINGS.loadingStates.messages.buyerAccount}>
              {rfqVersionLabel(resolveBuyerSourcingMode(activeBuyerAccount))}
            </LoadingValue>
          </span>
        </div>
      </div>

      <div className="text-[11px] text-slate-500 dark:text-gray-400 bg-slate-100/70 dark:bg-gray-900/60 p-2.5 rounded-lg border border-slate-200 dark:border-gray-800">
        Requisitions sent to the intake address below are assigned to <strong className="text-slate-700 dark:text-slate-200">V0 (Mode 0)</strong> by default. If your account holds an active subscription to V1, V2, or V3, the RFQ is automatically routed to that respective version.
      </div>

      {/* Requisition Composer Form */}
      <div className="p-4 rounded-xl bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400 block mb-1">
              {GATEWAY.fromPlantEngineerLabel}
            </label>
            <input
              type="text"
              value={emailSender}
              onChange={(e) => setEmailSender(e.target.value)}
              disabled={isAccountLoading}
              placeholder={isAccountLoading ? UI_STRINGS.loadingStates.messages.buyerAccount : 'name@company.com'}
              className="w-full text-xs font-mono px-3 py-2 rounded-lg border border-slate-200 dark:border-gray-800 bg-slate-50 dark:bg-gray-950 focus:outline-none focus:ring-1 focus:ring-indigo-500"
            />
          </div>
          <div>
            <label className="text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400 block mb-1">
              {GATEWAY.toGatewayLabel}
            </label>
            <input
              type="text"
              value={gatewayAddress ?? ''}
              readOnly
              placeholder={isGatewayLoading ? GATEWAY.checkingLabel : GATEWAY.notConfiguredLabel}
              className="w-full text-xs font-mono px-3 py-2 rounded-lg border border-slate-200 dark:border-gray-800 bg-slate-100 dark:bg-gray-950/80 text-slate-600 dark:text-gray-400 cursor-not-allowed"
            />
            {gatewayStatusError && (
              <p className="mt-1 text-[10px] text-rose-600 dark:text-rose-400">{gatewayStatusError}</p>
            )}
          </div>
        </div>

        <div>
          <label className="text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400 block mb-1">
            {GATEWAY.subjectInputLabel} <span className="text-rose-500 font-bold">*</span>
          </label>
          <input
            type="text"
            value={emailSubject}
            onChange={(e) => setEmailSubject(e.target.value)}
            placeholder="e.g. URGENT: Requisition for Centrifugal Pumps & Valves"
            className="w-full text-xs font-semibold px-3 py-2 rounded-lg border border-slate-200 dark:border-gray-800 bg-slate-50 dark:bg-gray-950 focus:outline-none focus:ring-1 focus:ring-indigo-500"
          />
        </div>

        <div>
          <label className="text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400 block mb-1">
            {GATEWAY.bodyInputLabel} <span className="text-rose-500 font-bold">*</span>
          </label>
          <textarea
            rows={5}
            value={emailBody}
            onChange={(e) => setEmailBody(e.target.value)}
            placeholder="Paste or write line items, quantities, delivery timeline, and technical specifications..."
            className="w-full text-xs font-mono px-3 py-2 rounded-lg border border-slate-200 dark:border-gray-800 bg-slate-50 dark:bg-gray-950 focus:outline-none focus:ring-1 focus:ring-indigo-500"
          />
        </div>

        <div className="pt-2 border-t border-slate-100 dark:border-gray-800 flex items-center justify-end flex-wrap gap-2">
          <button
            type="button"
            onClick={handleSubmitRequisition}
            disabled={isSubmitting}
            className="btn btn-primary btn-sm font-bold flex items-center gap-2 shadow-md shadow-indigo-600/20 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isSubmitting ? (
              <>
                <RefreshCw size={13} className="animate-spin" /> {GATEWAY.submittingAction}
              </>
            ) : (
              <>
                <Send size={13} /> {GATEWAY.submitAction}
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
