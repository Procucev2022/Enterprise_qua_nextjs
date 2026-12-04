import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import SupplierDossierDrawer, { type SupplierDossierSeller } from '@/app/category-manager/components/SupplierDossierDrawer';
import * as supplierProfileClient from '@/lib/supplierProfileClient';
import { fetchDocuments } from '@/lib/documentVaultClient';
import { LOADING_INDICATOR_TEST_IDS, formatCurrency } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import type {
  DocumentVaultItem,
  SellerActiveRFQItem,
  SellerBuyerUploadItem,
  SupplierCommunicationItem,
  SupplierCreditSummary,
  SupplierCreditTransaction,
  SupplierPaymentSummary,
  SupplierPaymentTransaction,
} from '@/lib/types';

// Mirrors SupplierDossierDrawer.test.tsx.
jest.mock('@/lib/accountDocumentsClient', () => ({
  addSellerQuoteCredits: jest.fn().mockResolvedValue({ success: true, message: 'Added credits' }),
  createCreditApprovalIdempotencyKey: jest.fn(() => '00000000-0000-4000-8000-000000000002'),
  requestSellerQuoteCreditApproval: jest.fn().mockResolvedValue({ success: true, message: 'Request submitted' }),
  fetchAccountDocuments: jest.fn().mockResolvedValue([]),
  uploadAccountDocument: jest.fn().mockResolvedValue({ success: true }),
  deleteAccountDocument: jest.fn().mockResolvedValue({ success: true }),
}));

jest.mock('@/lib/buyerProfileClient', () => ({
  fetchCategoryTaxonomy: jest.fn().mockResolvedValue({
    success: true,
    data: [{ majorCategory: 'Engineering Spares - Electrical', minorCategories: [] }],
  }),
}));

jest.mock('@/lib/internalTaskClient', () => ({
  fetchInternalAssignees: jest.fn().mockResolvedValue({ assignees: [] }),
}));

jest.mock('@/lib/supplierProfileClient', () => ({
  fetchSupplierCreditHistory: jest.fn(),
  updateSupplierCategories: jest.fn(),
  fetchSupplierCommunications: jest.fn(),
  recordSupplierCommunication: jest.fn(),
  fetchSupplierPaymentHistory: jest.fn(),
  fetchSellerBuyerUploads: jest.fn(),
  fetchSellerActiveRFQs: jest.fn(),
}));

jest.mock('@/lib/documentVaultClient', () => ({
  fetchDocuments: jest.fn(),
}));

type CreditHistoryResult = Awaited<ReturnType<typeof supplierProfileClient.fetchSupplierCreditHistory>>;
type CommunicationsResult = Awaited<ReturnType<typeof supplierProfileClient.fetchSupplierCommunications>>;
type PaymentHistoryResult = Awaited<ReturnType<typeof supplierProfileClient.fetchSupplierPaymentHistory>>;
type BuyerUploadsResult = Awaited<ReturnType<typeof supplierProfileClient.fetchSellerBuyerUploads>>;
type ActiveRfqsResult = Awaited<ReturnType<typeof supplierProfileClient.fetchSellerActiveRFQs>>;

const mockCreditHistory = supplierProfileClient.fetchSupplierCreditHistory as jest.Mock;
const mockCommunications = supplierProfileClient.fetchSupplierCommunications as jest.Mock;
const mockRecordCommunication = supplierProfileClient.recordSupplierCommunication as jest.Mock;
const mockPaymentHistory = supplierProfileClient.fetchSupplierPaymentHistory as jest.Mock;
const mockBuyerUploads = supplierProfileClient.fetchSellerBuyerUploads as jest.Mock;
const mockActiveRfqs = supplierProfileClient.fetchSellerActiveRFQs as jest.Mock;
const mockFetchDocuments = fetchDocuments as jest.Mock;

const strings = UI_STRINGS.sellerDirectory.dossier;
const LOADING = UI_STRINGS.loadingStates;
const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;
const VAULT_LOADING_MESSAGE = formatString(LOADING.fetchingResource, { resource: UI_STRINGS.dataLoad.resources.documentVault });

// Copy the drawer writes inline rather than reading from UI_STRINGS.
const CREDIT_HISTORY_LOADING = 'Loading credit transactions...';
const NO_CREDIT_TRANSACTIONS = 'No credit transactions found matching criteria.';
const COMMUNICATIONS_LOADING = 'Loading communication logs...';
const NO_COMMUNICATIONS_MESSAGE = 'No communication records found.';
const PAYMENTS_LOADING = 'Loading payments...';
const NO_PAYMENTS_MESSAGE = 'No payment transactions recorded for this supplier.';
const RECORD_COMMUNICATION = 'Record Communication';
const VAULT_PICKER_PROMPT = 'Select collateral from Document Vault...';
const SELLER_CREDIT_ADDITION = 'Seller Credit Addition';
const SELLER_CREDIT_DELETION = 'Seller Credit Deletion';

// The plan has no quota table entry, so the record balance is its free quotation credits (9).
const SELLER: SupplierDossierSeller = {
  id: 'v-loading-1',
  name: 'Sudheer Solutions pvt LTD',
  companyName: 'Sudheer Solutions pvt LTD',
  contactPerson: 'Sudheer Kangala',
  email: 'sudheer.loading@procucev.com',
  phone: '824 772 2944',
  location: 'Bengaluru',
  subscriptionPlan: 'Preferred Partner',
  source: 'buyer_uploaded',
  score360: 88,
  freeQuotationCredits: 9,
  createdAt: '2026-03-01T10:00:00.000Z',
};
const RECORD_BALANCE = '9';

// Distinct figures, so each card can be found by its value.
const CREDIT_SUMMARY: SupplierCreditSummary = {
  totalCreditsAllocated: 20,
  totalCreditsConsumed: 6,
  remainingFreeCredits: 14,
  purchasedCredits: 0,
  adjustedCredits: 0,
  currentCreditBalance: 13,
  isSubscribed: true,
  subscriptionPlan: 'Select Model',
};

const CREDIT_ROW: SupplierCreditTransaction = {
  id: 'vtx-load-1',
  transactionId: 'TX-CREDIT-LOAD-1',
  transactionDate: '2026-10-10T10:00:00.000Z',
  transactionType: 'INITIAL_ALLOCATION',
  creditSource: 'Free Tier Allocation',
  creditsAdded: 5,
  creditsConsumed: 0,
  previousBalance: 15,
  updatedBalance: 20,
  status: 'COMPLETED',
  description: 'Quota allocation',
};

const PAYMENT_SUMMARY: SupplierPaymentSummary = {
  totalAmountPaid: 7499,
  totalSuccessfulPayments: 3,
  pendingPayments: 2,
  failedPayments: 1,
  totalRefundedAmount: 0,
};

const PAYMENT: SupplierPaymentTransaction = {
  id: 'spay-load-1',
  paymentId: 'spay-load-1',
  invoiceNo: 'INV-SELLER-LOAD-1',
  transactionDate: '2026-10-12T10:00:00.000Z',
  description: 'Connect plan',
  subscriptionPlan: 'connect',
  amount: 7499,
  currency: 'INR',
  gateway: 'Zoho Payments',
  paymentMethod: 'UPI',
  status: 'PAID',
};

const communication = (id: string, subject: string): SupplierCommunicationItem => ({
  id,
  accountId: SELLER.id,
  channel: 'EMAIL',
  subject,
  recipient: 'sudheer.loading@procucev.com',
  message: `Message for ${subject}`,
  deliveryStatus: 'Delivered',
  sentAt: '2026-10-01T10:00:00.000Z',
  direction: 'OUTGOING',
});

const BUYER_UPLOAD: SellerBuyerUploadItem = {
  id: 'bu-load-1',
  name: 'Tata Projects Procurement',
  companyName: 'Tata Projects Ltd',
  contactPerson: 'Buyer Contact',
  email: 'buyer@tata.test',
  phone: '9876543210',
  uploadDate: '2026-10-05T10:00:00.000Z',
  status: 'ACTIVE',
};

const ACTIVE_RFQ: SellerActiveRFQItem = {
  id: 'arfq-load-1',
  rfqNumber: 'RFQ-ACTIVE-LOAD-1',
  title: 'Switchgear panel procurement',
  category: 'Engineering Spares - Electrical',
  buyerCompanyName: 'Tata Projects Ltd',
  location: 'Pune',
  publishedDate: '2026-10-08T10:00:00.000Z',
  status: 'OPEN',
};

const VAULT_DOC = {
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
const CREDIT_CARD_LABELS = [
  strings.credit.totalAllocated,
  strings.credit.totalConsumed,
  strings.credit.remainingFree,
  strings.credit.currentBalance,
];
const PAYMENT_CARD_LABELS = [
  strings.payments.totalPaid,
  strings.payments.successful,
  strings.payments.pending,
  strings.payments.failed,
];

function renderDrawer(props: Partial<React.ComponentProps<typeof SupplierDossierDrawer>> = {}) {
  return render(<SupplierDossierDrawer seller={SELLER} onClose={jest.fn()} {...props} />);
}

function chooseRequestType(type: string) {
  fireEvent.click(screen.getByTestId('request-type-dropdown-btn'));
  fireEvent.click(screen.getByRole('menuitem', { name: type }));
}

describe('SupplierDossierDrawer loading states', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFetchDocuments.mockResolvedValue([VAULT_DOC]);
    mockBuyerUploads.mockResolvedValue({ success: true, count: 0, data: [] });
    mockActiveRfqs.mockResolvedValue({ success: true, count: 0, data: [] });
    mockCreditHistory.mockResolvedValue({ success: true, summary: CREDIT_SUMMARY, transactions: [CREDIT_ROW] });
    mockCommunications.mockResolvedValue({ success: true, data: [communication('scomm-1', 'Onboarding confirmation')] });
    mockPaymentHistory.mockResolvedValue({ success: true, summary: PAYMENT_SUMMARY, payments: [PAYMENT] });
    mockRecordCommunication.mockResolvedValue({ success: true, message: 'Communication recorded' });
  });

  describe('buyer uploads and active RFQs', () => {
    it('shows spinners for both counts and lists until they load, then the real empty states', async () => {
      const uploads = createDeferred<BuyerUploadsResult>();
      const activeRfqs = createDeferred<ActiveRfqsResult>();
      mockBuyerUploads.mockReturnValueOnce(uploads.promise);
      mockActiveRfqs.mockReturnValueOnce(activeRfqs.promise);

      renderDrawer({ initialTab: 'buyer-uploads' });

      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.buyers);
      expect(spinnerIn(tabButton(strings.buyerUploadsTab))).toBeInTheDocument();
      expect(spinnerIn(tabButton(strings.activeRfqsTab))).toBeInTheDocument();
      expect(screen.queryByText(strings.buyerUploads.emptyMessage)).not.toBeInTheDocument();

      await act(async () => {
        uploads.resolve({ success: true, count: 0, data: [] });
      });

      expect(screen.getByText(strings.buyerUploads.emptyMessage)).toBeInTheDocument();
      expect(tabButton(strings.buyerUploadsTab)).toHaveTextContent(`${strings.buyerUploadsTab} (0)`);
      expect(spinnerIn(tabButton(strings.activeRfqsTab))).toBeInTheDocument();

      fireEvent.click(tabButton(strings.activeRfqsTab));
      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.rfqs);
      expect(screen.queryByText(strings.activeRfqs.emptyMessage)).not.toBeInTheDocument();

      await act(async () => {
        activeRfqs.resolve({ success: true, count: 0, data: [] });
      });

      expect(screen.getByText(strings.activeRfqs.emptyMessage)).toBeInTheDocument();
      expect(tabButton(strings.activeRfqsTab)).toHaveTextContent(`${strings.activeRfqsTab} (0)`);
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    });

    it('keeps both tables on screen while their refresh buttons reload them', async () => {
      mockBuyerUploads.mockResolvedValueOnce({ success: true, count: 1, data: [BUYER_UPLOAD] });
      mockActiveRfqs.mockResolvedValueOnce({ success: true, count: 1, data: [ACTIVE_RFQ] });
      renderDrawer({ initialTab: 'buyer-uploads' });
      expect(await screen.findByText(BUYER_UPLOAD.name)).toBeInTheDocument();

      const uploadsRefresh = createDeferred<BuyerUploadsResult>();
      mockBuyerUploads.mockReturnValueOnce(uploadsRefresh.promise);
      fireEvent.click(screen.getByRole('button', { name: strings.buyerUploads.retry }));

      expect(screen.getByText(BUYER_UPLOAD.name)).toBeInTheDocument();
      expect(tabButton(strings.buyerUploadsTab)).toHaveTextContent(`${strings.buyerUploadsTab} (1)`);
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
      await act(async () => {
        uploadsRefresh.resolve({ success: true, count: 1, data: [BUYER_UPLOAD] });
      });

      fireEvent.click(tabButton(strings.activeRfqsTab));
      expect(screen.getByText(ACTIVE_RFQ.title)).toBeInTheDocument();
      const rfqsRefresh = createDeferred<ActiveRfqsResult>();
      mockActiveRfqs.mockReturnValueOnce(rfqsRefresh.promise);
      fireEvent.click(screen.getByRole('button', { name: strings.activeRfqs.retry }));

      expect(screen.getByText(ACTIVE_RFQ.title)).toBeInTheDocument();
      expect(tabButton(strings.activeRfqsTab)).toHaveTextContent(`${strings.activeRfqsTab} (1)`);
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
      await act(async () => {
        rfqsRefresh.resolve({ success: true, count: 0, data: [] });
      });
      expect(tabButton(strings.activeRfqsTab)).toHaveTextContent(`${strings.activeRfqsTab} (0)`);
    });

    it('shows the load errors, not spinners, when both requests fail', async () => {
      mockBuyerUploads.mockResolvedValueOnce({ success: false, count: 0, data: [], error: strings.buyerUploads.loadError });
      mockActiveRfqs.mockRejectedValueOnce(new Error(strings.activeRfqs.loadError));
      renderDrawer({ initialTab: 'buyer-uploads' });

      expect(await screen.findByText(strings.buyerUploads.loadError)).toBeInTheDocument();
      fireEvent.click(tabButton(strings.activeRfqsTab));
      expect(await screen.findByText(strings.activeRfqs.loadError)).toBeInTheDocument();
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
      expect(spinnerIn(tabButton(strings.buyerUploadsTab))).not.toBeInTheDocument();
      expect(spinnerIn(tabButton(strings.activeRfqsTab))).not.toBeInTheDocument();
    });
  });

  describe('credit history', () => {
    it('shows spinners for the figures, the plan, the ledger and the request form balances until the first load', async () => {
      const history = createDeferred<CreditHistoryResult>();
      mockCreditHistory.mockReturnValueOnce(history.promise);

      renderDrawer({ initialTab: 'credit' });

      CREDIT_CARD_LABELS.forEach((label) => {
        expect(spinnerIn(valueBelow(label))).toBeInTheDocument();
        expect(valueBelow(label)).not.toHaveTextContent(EMPTY_VALUE);
        expect(valueBelow(label)).not.toHaveTextContent(RECORD_BALANCE);
      });
      const planCaption = valueBelow(strings.credit.currentBalance).nextElementSibling as HTMLElement;
      expect(spinnerIn(planCaption)).toBeInTheDocument();
      expect(screen.getByText(CREDIT_HISTORY_LOADING)).toBeInTheDocument();
      expect(screen.queryByText(NO_CREDIT_TRANSACTIONS)).not.toBeInTheDocument();
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();

      chooseRequestType(SELLER_CREDIT_ADDITION);
      expect(spinnerIn(valueBelow(strings.sellerQuoteCredits.currentCreditsLabel))).toBeInTheDocument();
      chooseRequestType(SELLER_CREDIT_DELETION);
      expect(spinnerIn(valueBelow(strings.sellerQuoteCredits.currentCreditsLabel))).toBeInTheDocument();

      await act(async () => {
        history.resolve({ success: true, summary: CREDIT_SUMMARY, transactions: [CREDIT_ROW] });
      });

      expect(valueBelow(strings.credit.totalAllocated)).toHaveTextContent('20');
      expect(valueBelow(strings.credit.totalConsumed)).toHaveTextContent('6');
      expect(valueBelow(strings.credit.remainingFree)).toHaveTextContent('14');
      expect(valueBelow(strings.credit.currentBalance)).toHaveTextContent('13');
      expect(planCaption).toHaveTextContent(CREDIT_SUMMARY.subscriptionPlan);
      expect(valueBelow(strings.sellerQuoteCredits.currentCreditsLabel)).toHaveTextContent('14');
      expect(screen.getByText(CREDIT_ROW.transactionId)).toBeInTheDocument();
      expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
    });

    it('keeps the figures and the ledger on screen with a syncing badge when the tab is opened again', async () => {
      renderDrawer({ initialTab: 'credit' });
      expect(await screen.findByText(CREDIT_ROW.transactionId)).toBeInTheDocument();

      const reload = createDeferred<CreditHistoryResult>();
      mockCreditHistory.mockReturnValueOnce(reload.promise);
      fireEvent.click(screen.getByRole('button', { name: strings.profileTab }));
      fireEvent.click(screen.getByRole('button', { name: strings.creditTab }));

      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toBeInTheDocument();
      expect(screen.getByText(CREDIT_ROW.transactionId)).toBeInTheDocument();
      expect(valueBelow(strings.credit.totalAllocated)).toHaveTextContent('20');
      expect(screen.queryByText(CREDIT_HISTORY_LOADING)).not.toBeInTheDocument();
      expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);

      await act(async () => {
        reload.resolve({ success: true, summary: { ...CREDIT_SUMMARY, totalCreditsAllocated: 25 }, transactions: [CREDIT_ROW] });
      });
      expect(valueBelow(strings.credit.totalAllocated)).toHaveTextContent('25');
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
    });

    it('shows dashes and the record balance, not spinners, once the credit history request has failed', async () => {
      mockCreditHistory.mockResolvedValueOnce({ success: false });
      renderDrawer({ initialTab: 'credit' });

      expect(await screen.findByText(strings.credit.loadFailure)).toBeInTheDocument();
      expect(valueBelow(strings.credit.totalAllocated)).toHaveTextContent(EMPTY_VALUE);
      expect(valueBelow(strings.credit.totalConsumed)).toHaveTextContent(EMPTY_VALUE);
      expect(valueBelow(strings.credit.remainingFree)).toHaveTextContent(RECORD_BALANCE);
      expect(valueBelow(strings.credit.currentBalance)).toHaveTextContent(RECORD_BALANCE);
      expect(screen.getByText(NO_CREDIT_TRANSACTIONS)).toBeInTheDocument();
      CREDIT_CARD_LABELS.forEach((label) => expect(spinnerIn(valueBelow(label))).not.toBeInTheDocument());
    });

    it('keeps the dash in the deletion form when neither the summary nor the record has a balance', async () => {
      mockCreditHistory.mockResolvedValueOnce({ success: false });
      renderDrawer({ initialTab: 'credit', seller: { ...SELLER, freeQuotationCredits: undefined } });
      expect(await screen.findByText(strings.credit.loadFailure)).toBeInTheDocument();

      chooseRequestType(SELLER_CREDIT_DELETION);

      const balance = valueBelow(strings.sellerQuoteCredits.currentCreditsLabel);
      expect(balance).toHaveTextContent(EMPTY_VALUE);
      expect(spinnerIn(balance)).not.toBeInTheDocument();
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
      expect(spinnerIn(tabButton(strings.communicationsTab))).not.toBeInTheDocument();
    });

    it('keeps the log on screen with a syncing badge while it reloads after a communication is recorded', async () => {
      renderDrawer({ initialTab: 'communications' });
      expect(await screen.findByText('Onboarding confirmation')).toBeInTheDocument();

      const reload = createDeferred<CommunicationsResult>();
      mockCommunications.mockReturnValueOnce(reload.promise);
      fireEvent.click(screen.getByRole('button', { name: RECORD_COMMUNICATION }));
      fireEvent.change(screen.getByPlaceholderText(strings.compose.messagePlaceholder), {
        target: { value: 'Discussed the quotation timeline.' },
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
          data: [communication('scomm-1', 'Onboarding confirmation'), communication('scomm-2', 'Quotation follow-up')],
        });
      });
      expect(tabButton(strings.communicationsTab)).toHaveTextContent(`${strings.communicationsTab} (2)`);
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
    });
  });

  describe('payments', () => {
    it('shows spinners for the figures, the count and the table until the payment history loads', async () => {
      const history = createDeferred<PaymentHistoryResult>();
      mockPaymentHistory.mockReturnValueOnce(history.promise);

      renderDrawer({ initialTab: 'payments' });

      PAYMENT_CARD_LABELS.forEach((label) => {
        expect(spinnerIn(valueBelow(label))).toBeInTheDocument();
        expect(valueBelow(label)).not.toHaveTextContent(EMPTY_VALUE);
      });
      expect(spinnerIn(tabButton(strings.paymentsTab))).toBeInTheDocument();
      expect(screen.getByText(PAYMENTS_LOADING)).toBeInTheDocument();
      expect(screen.queryByText(NO_PAYMENTS_MESSAGE)).not.toBeInTheDocument();

      await act(async () => {
        history.resolve({ success: true, summary: PAYMENT_SUMMARY, payments: [PAYMENT] });
      });

      expect(valueBelow(strings.payments.totalPaid)).toHaveTextContent(formatCurrency(PAYMENT_SUMMARY.totalAmountPaid));
      expect(valueBelow(strings.payments.successful)).toHaveTextContent('3');
      expect(valueBelow(strings.payments.pending)).toHaveTextContent('2');
      expect(valueBelow(strings.payments.failed)).toHaveTextContent('1');
      expect(tabButton(strings.paymentsTab)).toHaveTextContent(`${strings.paymentsTab} (1)`);
      expect(screen.getByText(PAYMENT.invoiceNo)).toBeInTheDocument();
    });

    it('keeps the figures and payments on screen with a syncing badge when the tab is opened again', async () => {
      renderDrawer({ initialTab: 'payments' });
      expect(await screen.findByText(PAYMENT.invoiceNo)).toBeInTheDocument();

      const reload = createDeferred<PaymentHistoryResult>();
      mockPaymentHistory.mockReturnValueOnce(reload.promise);
      fireEvent.click(screen.getByRole('button', { name: strings.profileTab }));
      fireEvent.click(tabButton(strings.paymentsTab));

      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toBeInTheDocument();
      expect(screen.getByText(PAYMENT.invoiceNo)).toBeInTheDocument();
      expect(valueBelow(strings.payments.successful)).toHaveTextContent('3');
      expect(tabButton(strings.paymentsTab)).toHaveTextContent(`${strings.paymentsTab} (1)`);
      expect(screen.queryByText(PAYMENTS_LOADING)).not.toBeInTheDocument();

      await act(async () => {
        reload.resolve({ success: true, summary: PAYMENT_SUMMARY, payments: [PAYMENT] });
      });
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
    });

    it('shows dashes, not spinners, once the payment history request has failed', async () => {
      mockPaymentHistory.mockResolvedValueOnce({ success: false });
      renderDrawer({ initialTab: 'payments' });

      expect(await screen.findByText(strings.payments.loadFailure)).toBeInTheDocument();
      PAYMENT_CARD_LABELS.forEach((label) => {
        expect(valueBelow(label)).toHaveTextContent(EMPTY_VALUE);
        expect(spinnerIn(valueBelow(label))).not.toBeInTheDocument();
      });
      expect(screen.getByText(NO_PAYMENTS_MESSAGE)).toBeInTheDocument();
    });
  });

  describe('document vault picker', () => {
    async function openVaultPicker() {
      renderDrawer({ initialTab: 'communications' });
      expect(await screen.findByText('Onboarding confirmation')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: RECORD_COMMUNICATION }));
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

    it('clears the picker loading state when the vault request fails', async () => {
      const vault = createDeferred<DocumentVaultItem[]>();
      mockFetchDocuments.mockReturnValueOnce(vault.promise);
      await openVaultPicker();
      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toBeInTheDocument();

      await act(async () => {
        vault.reject(new Error('Vault offline'));
      });

      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
      expect(screen.queryByText(VAULT_DOC.documentName)).not.toBeInTheDocument();
    });

    it('ignores a vault response that arrives after the drawer has closed', async () => {
      const vault = createDeferred<DocumentVaultItem[]>();
      mockFetchDocuments.mockReturnValueOnce(vault.promise);
      const { unmount } = renderDrawer();
      unmount();

      await act(async () => {
        vault.resolve([VAULT_DOC]);
      });

      expect(screen.queryByText(VAULT_DOC.documentName)).not.toBeInTheDocument();
    });
  });
});
