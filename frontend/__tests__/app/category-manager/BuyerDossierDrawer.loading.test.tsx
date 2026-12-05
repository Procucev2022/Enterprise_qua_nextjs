import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import BuyerDossierDrawer from '@/app/category-manager/components/BuyerDossierDrawer';
import * as buyerProfileClient from '@/lib/buyerProfileClient';
import { fetchDocuments } from '@/lib/documentVaultClient';
import { useOptionalApp } from '@/lib/store';
import { LOADING_INDICATOR_TEST_IDS, formatCurrency } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import type {
  BuyerAccount,
  BuyerCommunicationItem,
  BuyerCreditSummary,
  BuyerCreditTransaction,
  BuyerPaymentSummary,
  BuyerPaymentTransaction,
  BuyerUploadedVendorItem,
  DocumentVaultItem,
} from '@/lib/types';

// Mirrors BuyerDossierDrawer.test.tsx. The store is mocked as well, so a test can report the store's
// RFQ list as still loading.
jest.mock('@/lib/store', () => ({ useOptionalApp: jest.fn() }));

jest.mock('@/lib/accountDocumentsClient', () => ({
  createCreditApprovalIdempotencyKey: jest.fn(() => '00000000-0000-4000-8000-000000000001'),
  requestBuyerCreditApproval: jest.fn().mockResolvedValue({ success: true, message: 'Request submitted' }),
  fetchAccountDocuments: jest.fn().mockResolvedValue([]),
  uploadAccountDocument: jest.fn().mockResolvedValue({ success: true }),
  deleteAccountDocument: jest.fn().mockResolvedValue({ success: true }),
}));

jest.mock('@/lib/buyerProfileClient', () => ({
  fetchBuyerCreditHistory: jest.fn(),
  addBuyerCredit: jest.fn(),
  updateBuyerCategories: jest.fn(),
  fetchBuyerCommunications: jest.fn(),
  fetchBuyerPaymentHistory: jest.fn(),
  recordBuyerCommunication: jest.fn(),
  fetchBuyerUploadedVendors: jest.fn(),
  fetchCategoryTaxonomy: jest.fn().mockResolvedValue({
    success: true,
    data: [
      { majorCategory: 'General Procurement', minorCategories: [] },
      { majorCategory: 'Raw Materials', minorCategories: [] },
    ],
  }),
}));

jest.mock('@/lib/internalTaskClient', () => ({
  fetchInternalAssignees: jest.fn().mockResolvedValue({ assignees: [] }),
}));

jest.mock('@/lib/approvalClient', () => ({
  fetchApprovalUsers: jest.fn().mockResolvedValue({ users: [] }),
  fetchApprovalApprovers: jest.fn().mockResolvedValue({ approvers: [] }),
}));

jest.mock('@/lib/documentVaultClient', () => ({
  fetchDocuments: jest.fn(),
}));

type CreditHistoryResult = Awaited<ReturnType<typeof buyerProfileClient.fetchBuyerCreditHistory>>;
type CommunicationsResult = Awaited<ReturnType<typeof buyerProfileClient.fetchBuyerCommunications>>;
type PaymentHistoryResult = Awaited<ReturnType<typeof buyerProfileClient.fetchBuyerPaymentHistory>>;
type UploadedVendorsResult = Awaited<ReturnType<typeof buyerProfileClient.fetchBuyerUploadedVendors>>;

const mockCreditHistory = buyerProfileClient.fetchBuyerCreditHistory as jest.Mock;
const mockCommunications = buyerProfileClient.fetchBuyerCommunications as jest.Mock;
const mockPaymentHistory = buyerProfileClient.fetchBuyerPaymentHistory as jest.Mock;
const mockRecordCommunication = buyerProfileClient.recordBuyerCommunication as jest.Mock;
const mockUploadedVendors = buyerProfileClient.fetchBuyerUploadedVendors as jest.Mock;
const mockFetchDocuments = fetchDocuments as jest.Mock;
const mockUseOptionalApp = useOptionalApp as jest.Mock;

const strings = UI_STRINGS.buyerDirectory.dossier;
const LOADING = UI_STRINGS.loadingStates;
const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;
const VAULT_LOADING_MESSAGE = formatString(LOADING.fetchingResource, { resource: UI_STRINGS.dataLoad.resources.documentVault });

// Copy the drawer writes inline rather than reading from UI_STRINGS.
const AVAILABLE_QUOTA_LABEL = 'Available Quota';
const NO_RFQS_MESSAGE = 'No RFQs created by this buyer yet.';
const CREDIT_HISTORY_LOADING = 'Loading complete credit history from database...';
const COMMUNICATIONS_LOADING = 'Loading communication records...';
const NO_COMMUNICATIONS_MESSAGE = 'No recorded communications found for this buyer.';
const PAYMENT_HISTORY_LOADING = 'Loading complete payment history...';
const VAULT_PICKER_PROMPT = 'Select collateral from Document Vault...';
const BUYER_CREDIT_ADDITION = 'Buyer Credit Addition';

const BUYER: BuyerAccount = {
  id: 'buyer-loading-1',
  organizationName: 'Loading Test Buyer Org',
  contactPerson: 'Test Contact',
  corporateEmail: 'buyer.loading@test.invalid',
  mobileNumber: '+91 00000 00000',
  city: 'Hyderabad',
  primaryPlantLocation: 'Telangana, India',
  gstin: '36AAAAA0000A1Z5',
  industrySector: 'Information Technology',
  accountSource: 'web_registration',
  sourcingMode: 'mode_1',
  subscriptionPlan: 'free_trial',
  remainingFreeRFQs: 5,
  totalSpend: '₹4,50,000',
  totalRFQsCreated: 0,
  status: 'ACTIVE_VERIFIED',
  createdDate: '2026-09-19T05:30:00.000Z',
  syncTimestamp: '2026-10-30 10:00 UTC',
  supportedMajorCategories: ['General Procurement'],
};

// Distinct figures, so each card can be found by its value. The balance differs from the buyer record's 5.
const CREDIT_SUMMARY: BuyerCreditSummary = {
  totalCreditsAllocated: 15,
  totalCreditsConsumed: 3,
  remainingFreeCredits: 7,
  purchasedCredits: 10,
  adjustedCredits: 0,
  currentEntitlementMode: 'mode_1',
  currentSubscriptionPlan: 'free_trial',
};

const CREDIT_ROW: BuyerCreditTransaction = {
  id: 'ctx-load-1',
  transactionId: 'CTX-LOAD-0001',
  transactionDate: '2026-09-19T00:00:00.000Z',
  transactionType: 'Free Credits Allocated',
  creditSource: 'Enterprise Free Trial',
  creditsAdded: 5,
  creditsConsumed: 0,
  previousBalance: 0,
  updatedBalance: 5,
  relatedRfqId: null,
  status: 'COMPLETED',
  description: 'Sign-up grant',
};

const PAYMENT_SUMMARY: BuyerPaymentSummary = {
  totalAmountPaid: 50000,
  totalSuccessfulPayments: 4,
  pendingPayments: 2,
  failedPayments: 1,
  totalRefundedAmount: 0,
};

const PAYMENT: BuyerPaymentTransaction = {
  id: 'pay-load-1',
  paymentId: 'pay-load-1',
  invoiceNo: 'INV-LOAD-0001',
  transactionDate: '2026-09-20T10:00:00.000Z',
  description: 'Annual plan',
  subscriptionPlan: 'version_3',
  amount: 50000,
  currency: 'INR',
  gateway: 'Zoho Payments',
  paymentMethod: 'UPI',
  status: 'PAID',
};

const communication = (id: string, subject: string): BuyerCommunicationItem => ({
  id,
  accountId: BUYER.id,
  channel: 'EMAIL',
  subject,
  recipient: BUYER.corporateEmail,
  message: `Message for ${subject}`,
  deliveryStatus: 'Delivered',
  sentAt: '2026-09-19T05:30:00.000Z',
});

const uploadedVendor = (id: string, name: string): BuyerUploadedVendorItem => ({
  id,
  name,
  companyName: `${name} Pvt Ltd`,
  contactPerson: 'Vendor Contact',
  email: `${id}@vendor.test`,
  phone: '9876543210',
  createdAt: '2026-11-10T10:00:00.000Z',
  status: 'ACTIVE',
});

const VAULT_DOC: DocumentVaultItem = {
  id: 'doc-vault-load-1',
  documentName: 'Enterprise SLA Contract',
  fileName: 'sla_contract.pdf',
  fileSize: 102400,
  mimeType: 'application/pdf',
  category: 'CONTRACT',
  isActive: true,
} as DocumentVaultItem;

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A dossier tab button whose label carries a count, such as "Payments (3)". */
const tabButton = (label: string) => screen.getByRole('button', { name: new RegExp(`^${escapeRegExp(label)} \\(`) });
/** The value shown under a summary card or form label. */
const valueBelow = (label: string) => screen.getByText(label).nextElementSibling as HTMLElement;
const spinnerIn = (element: HTMLElement) => within(element).queryByTestId(LOADING_INDICATOR_TEST_IDS.value);

function renderDrawer(props: Partial<React.ComponentProps<typeof BuyerDossierDrawer>> = {}) {
  return render(<BuyerDossierDrawer buyer={BUYER} onClose={jest.fn()} {...props} />);
}

/** Lets the requests the drawer sends on open settle, so their updates land inside act. */
async function flushMountRequests() {
  await act(async () => {});
}

function openBuyerCreditAdditionForm() {
  fireEvent.click(screen.getByTestId('request-type-dropdown-btn'));
  fireEvent.click(screen.getByRole('menuitem', { name: BUYER_CREDIT_ADDITION }));
}

describe('BuyerDossierDrawer loading states', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseOptionalApp.mockReturnValue(null);
    mockFetchDocuments.mockResolvedValue([VAULT_DOC]);
    mockUploadedVendors.mockResolvedValue({ success: true, data: [] });
    mockCreditHistory.mockResolvedValue({ success: true, summary: CREDIT_SUMMARY, transactions: [CREDIT_ROW] });
    mockCommunications.mockResolvedValue({ success: true, data: [communication('comm-1', 'Onboarding confirmation')] });
    mockPaymentHistory.mockResolvedValue({ success: true, summary: PAYMENT_SUMMARY, payments: [PAYMENT] });
    mockRecordCommunication.mockResolvedValue({ success: true, message: 'Communication recorded' });
  });

  describe('buyer uploaded vendors', () => {
    it('shows a spinner for the count and the list until they load, then the real empty state', async () => {
      const uploads = createDeferred<UploadedVendorsResult>();
      mockUploadedVendors.mockReturnValueOnce(uploads.promise);

      renderDrawer({ initialTab: 'uploaded-vendors' });

      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.vendors);
      expect(spinnerIn(tabButton(strings.uploadedVendorsTab))).toBeInTheDocument();
      expect(screen.queryByText(strings.uploadedVendors.emptyMessage)).not.toBeInTheDocument();

      await act(async () => {
        uploads.resolve({ success: true, data: [] });
      });

      expect(screen.getByText(strings.uploadedVendors.emptyMessage)).toBeInTheDocument();
      expect(tabButton(strings.uploadedVendorsTab)).toHaveTextContent(`${strings.uploadedVendorsTab} (0)`);
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
      expect(spinnerIn(tabButton(strings.uploadedVendorsTab))).not.toBeInTheDocument();
    });

    it('keeps the table and the count on screen while the refresh button reloads them', async () => {
      mockUploadedVendors.mockResolvedValueOnce({
        success: true,
        data: [uploadedVendor('v-up-1', 'GKS Enterprises'), uploadedVendor('v-up-2', 'Apex Tools Ltd')],
      });
      renderDrawer({ initialTab: 'uploaded-vendors' });
      expect(await screen.findByText('GKS Enterprises')).toBeInTheDocument();

      const refresh = createDeferred<UploadedVendorsResult>();
      mockUploadedVendors.mockReturnValueOnce(refresh.promise);
      fireEvent.click(screen.getByRole('button', { name: strings.uploadedVendors.retry }));

      expect(screen.getByText('GKS Enterprises')).toBeInTheDocument();
      expect(tabButton(strings.uploadedVendorsTab)).toHaveTextContent(`${strings.uploadedVendorsTab} (2)`);
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();

      await act(async () => {
        refresh.resolve({ success: true, data: [uploadedVendor('v-up-1', 'GKS Enterprises')] });
      });
      expect(tabButton(strings.uploadedVendorsTab)).toHaveTextContent(`${strings.uploadedVendorsTab} (1)`);
    });

    it('shows the load error, not a spinner, when the request fails', async () => {
      mockUploadedVendors.mockResolvedValueOnce({ success: false, error: strings.uploadedVendors.loadError });
      renderDrawer({ initialTab: 'uploaded-vendors' });

      expect(await screen.findByText(strings.uploadedVendors.loadError)).toBeInTheDocument();
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
      expect(spinnerIn(tabButton(strings.uploadedVendorsTab))).not.toBeInTheDocument();
    });
  });

  describe('credit history', () => {
    it('shows spinners for the summary figures and the ledger until the first load finishes', async () => {
      const history = createDeferred<CreditHistoryResult>();
      mockCreditHistory.mockReturnValueOnce(history.promise);

      renderDrawer({ initialTab: 'credits' });

      [strings.credit.totalAllocated, strings.credit.totalConsumed, strings.credit.remainingFree].forEach((label) => {
        expect(spinnerIn(valueBelow(label))).toBeInTheDocument();
        expect(valueBelow(label)).not.toHaveTextContent(EMPTY_VALUE);
      });
      expect(valueBelow(strings.credit.remainingFree)).not.toHaveTextContent(String(BUYER.remainingFreeRFQs));
      expect(screen.getByText(CREDIT_HISTORY_LOADING)).toBeInTheDocument();
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();

      await act(async () => {
        history.resolve({ success: true, summary: CREDIT_SUMMARY, transactions: [CREDIT_ROW] });
      });

      expect(valueBelow(strings.credit.totalAllocated)).toHaveTextContent('15');
      expect(valueBelow(strings.credit.totalConsumed)).toHaveTextContent('3');
      expect(valueBelow(strings.credit.remainingFree)).toHaveTextContent('7');
      expect(screen.getByText(CREDIT_ROW.transactionId)).toBeInTheDocument();
      expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
    });

    it('keeps the figures and the ledger on screen with a syncing badge while the request form reloads them', async () => {
      renderDrawer({ initialTab: 'credits' });
      expect(await screen.findByText(CREDIT_ROW.transactionId)).toBeInTheDocument();

      const reload = createDeferred<CreditHistoryResult>();
      mockCreditHistory.mockReturnValueOnce(reload.promise);
      openBuyerCreditAdditionForm();

      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toBeInTheDocument();
      expect(screen.getByText(CREDIT_ROW.transactionId)).toBeInTheDocument();
      expect(valueBelow(strings.credit.totalAllocated)).toHaveTextContent('15');
      expect(valueBelow(strings.creditApproval.availableCreditsLabel)).toHaveTextContent('7 Credits');
      expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);

      await act(async () => {
        reload.resolve({ success: true, summary: { ...CREDIT_SUMMARY, remainingFreeCredits: 6 }, transactions: [CREDIT_ROW] });
      });
      expect(valueBelow(strings.creditApproval.availableCreditsLabel)).toHaveTextContent('6 Credits');
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
    });

    it('shows dashes, not spinners, once the credit history request has failed', async () => {
      mockCreditHistory.mockResolvedValueOnce({ success: false });
      renderDrawer({ initialTab: 'credits' });

      expect(await screen.findByText(strings.credit.loadFailure)).toBeInTheDocument();
      expect(valueBelow(strings.credit.totalAllocated)).toHaveTextContent(EMPTY_VALUE);
      expect(valueBelow(strings.credit.totalConsumed)).toHaveTextContent(EMPTY_VALUE);
      // The balance falls back to the buyer record once the summary is known to be unavailable.
      expect(valueBelow(strings.credit.remainingFree)).toHaveTextContent(String(BUYER.remainingFreeRFQs));
      expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
    });

    it('shows spinners for the profile quota and the form balance while the request form loads the summary', async () => {
      const history = createDeferred<CreditHistoryResult>();
      mockCreditHistory.mockReturnValueOnce(history.promise);
      renderDrawer({ initialTab: 'profile' });
      expect(valueBelow(AVAILABLE_QUOTA_LABEL)).toHaveTextContent(String(BUYER.remainingFreeRFQs));

      openBuyerCreditAdditionForm();

      expect(spinnerIn(valueBelow(AVAILABLE_QUOTA_LABEL))).toBeInTheDocument();
      expect(spinnerIn(valueBelow(strings.creditApproval.availableCreditsLabel))).toBeInTheDocument();
      expect(screen.queryByText(`${BUYER.remainingFreeRFQs} Credits`)).not.toBeInTheDocument();

      await act(async () => {
        history.resolve({ success: true, summary: CREDIT_SUMMARY, transactions: [] });
      });

      expect(valueBelow(strings.creditApproval.availableCreditsLabel)).toHaveTextContent('7 Credits');
      expect(valueBelow(AVAILABLE_QUOTA_LABEL)).toHaveTextContent('7');
      expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
    });
  });

  describe('RFQs from the store', () => {
    it('shows spinners for the RFQ figures, the tab count and the list while the store RFQ list is loading', async () => {
      mockUseOptionalApp.mockReturnValue({ isLoadingRFQs: true });
      const { rerender } = renderDrawer({ buyerRfqs: [] });
      await flushMountRequests();

      expect(spinnerIn(valueBelow(strings.totalSpendLabel))).toBeInTheDocument();
      expect(spinnerIn(valueBelow(strings.totalRfqLabel))).toBeInTheDocument();
      expect(valueBelow(strings.totalRfqLabel)).not.toHaveTextContent('0');
      expect(spinnerIn(tabButton(strings.rfqsTab))).toBeInTheDocument();

      fireEvent.click(tabButton(strings.rfqsTab));
      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.rfqs);
      expect(screen.queryByText(NO_RFQS_MESSAGE)).not.toBeInTheDocument();

      mockUseOptionalApp.mockReturnValue({ isLoadingRFQs: false });
      rerender(<BuyerDossierDrawer buyer={BUYER} onClose={jest.fn()} buyerRfqs={[]} />);

      expect(screen.getByText(NO_RFQS_MESSAGE)).toBeInTheDocument();
      expect(tabButton(strings.rfqsTab)).toHaveTextContent(`${strings.rfqsTab} (0)`);
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    });

    it('shows the loaded figures without spinners once the store has its RFQs', async () => {
      mockUseOptionalApp.mockReturnValue({ isLoadingRFQs: false });
      renderDrawer({ buyerRfqs: [] });
      await flushMountRequests();

      expect(valueBelow(strings.totalSpendLabel)).toHaveTextContent(BUYER.totalSpend as string);
      expect(valueBelow(strings.totalRfqLabel)).toHaveTextContent('0');
      expect(spinnerIn(valueBelow(strings.totalSpendLabel))).not.toBeInTheDocument();
      expect(spinnerIn(valueBelow(strings.totalRfqLabel))).not.toBeInTheDocument();
      expect(tabButton(strings.rfqsTab)).toHaveTextContent(`${strings.rfqsTab} (0)`);
      expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
    });
  });

  describe('communications', () => {
    it('shows a spinner for the count and the log until the first load, then the real empty message', async () => {
      const comms = createDeferred<CommunicationsResult>();
      mockCommunications.mockReturnValueOnce(comms.promise);

      renderDrawer({ initialTab: 'communications' });

      expect(spinnerIn(tabButton(strings.communicationsTab))).toBeInTheDocument();
      expect(screen.getByText(COMMUNICATIONS_LOADING)).toBeInTheDocument();
      expect(screen.queryByText(NO_COMMUNICATIONS_MESSAGE)).not.toBeInTheDocument();

      await act(async () => {
        comms.resolve({ success: true, data: [] });
      });

      expect(screen.getByText(NO_COMMUNICATIONS_MESSAGE)).toBeInTheDocument();
      expect(tabButton(strings.communicationsTab)).toHaveTextContent(`${strings.communicationsTab} (0)`);
      expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
    });

    it('keeps the log on screen with a syncing badge while it reloads after a communication is recorded', async () => {
      renderDrawer({ initialTab: 'communications' });
      expect(await screen.findByText('Onboarding confirmation')).toBeInTheDocument();

      const reload = createDeferred<CommunicationsResult>();
      mockCommunications.mockReturnValueOnce(reload.promise);
      fireEvent.click(screen.getByRole('button', { name: strings.compose.title }));
      fireEvent.change(screen.getByPlaceholderText(strings.compose.messagePlaceholder), {
        target: { value: 'Discussed the renewal timeline.' },
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: strings.compose.sendBtn }));
      });

      expect(mockRecordCommunication).toHaveBeenCalled();
      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toBeInTheDocument();
      expect(screen.getByText('Onboarding confirmation')).toBeInTheDocument();
      expect(screen.queryByText(COMMUNICATIONS_LOADING)).not.toBeInTheDocument();
      expect(tabButton(strings.communicationsTab)).toHaveTextContent(`${strings.communicationsTab} (1)`);

      await act(async () => {
        reload.resolve({
          success: true,
          data: [communication('comm-1', 'Onboarding confirmation'), communication('comm-2', 'Renewal call')],
        });
      });
      expect(tabButton(strings.communicationsTab)).toHaveTextContent(`${strings.communicationsTab} (2)`);
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
    });
  });

  describe('payments', () => {
    it('shows spinners for the summary figures and the count until the payment history loads', async () => {
      const history = createDeferred<PaymentHistoryResult>();
      mockPaymentHistory.mockReturnValueOnce(history.promise);

      renderDrawer({ initialTab: 'payments' });

      [strings.payments.totalPaid, strings.payments.successful, strings.payments.pending, strings.payments.failed].forEach(
        (label) => {
          expect(spinnerIn(valueBelow(label))).toBeInTheDocument();
          expect(valueBelow(label)).not.toHaveTextContent(EMPTY_VALUE);
        }
      );
      expect(spinnerIn(tabButton(strings.paymentsTab))).toBeInTheDocument();
      expect(screen.getByText(PAYMENT_HISTORY_LOADING)).toBeInTheDocument();
      expect(screen.queryByText(strings.payments.noRecords)).not.toBeInTheDocument();

      await act(async () => {
        history.resolve({ success: true, summary: PAYMENT_SUMMARY, payments: [PAYMENT] });
      });

      expect(valueBelow(strings.payments.totalPaid)).toHaveTextContent(formatCurrency(PAYMENT_SUMMARY.totalAmountPaid));
      expect(valueBelow(strings.payments.successful)).toHaveTextContent('4');
      expect(valueBelow(strings.payments.pending)).toHaveTextContent('2');
      expect(valueBelow(strings.payments.failed)).toHaveTextContent('1');
      expect(tabButton(strings.paymentsTab)).toHaveTextContent(`${strings.paymentsTab} (1)`);
      expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
    });

    it('shows dashes and the retry message, not spinners, once the payment history request has failed', async () => {
      mockPaymentHistory.mockResolvedValueOnce({ success: false });
      renderDrawer({ initialTab: 'payments' });

      expect(await screen.findByText(strings.payments.loadFailure)).toBeInTheDocument();
      [strings.payments.totalPaid, strings.payments.successful, strings.payments.pending, strings.payments.failed].forEach(
        (label) => expect(valueBelow(label)).toHaveTextContent(EMPTY_VALUE)
      );
      expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
    });
  });

  describe('document vault picker', () => {
    async function openVaultPicker() {
      renderDrawer({ initialTab: 'communications' });
      expect(await screen.findByText('Onboarding confirmation')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: strings.compose.title }));
      fireEvent.click(screen.getByText(VAULT_PICKER_PROMPT));
    }

    it('shows a loading state in the picker until the vault documents arrive', async () => {
      const vault = createDeferred<DocumentVaultItem[]>();
      mockFetchDocuments.mockReturnValueOnce(vault.promise);
      await openVaultPicker();

      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(VAULT_LOADING_MESSAGE);

      await act(async () => {
        vault.resolve([VAULT_DOC]);
      });

      expect(screen.getByText(VAULT_DOC.documentName)).toBeInTheDocument();
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    });

    it('shows the vault error, not a loading state, when the vault request fails', async () => {
      const vault = createDeferred<DocumentVaultItem[]>();
      mockFetchDocuments.mockReturnValueOnce(vault.promise);
      await openVaultPicker();

      await act(async () => {
        vault.reject(new Error('Vault offline'));
      });

      expect(screen.getByText(strings.vaultLoadFailed)).toBeInTheDocument();
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    });
  });
});
