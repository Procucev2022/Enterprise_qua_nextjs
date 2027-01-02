import type { ReactNode } from 'react';

export type UserRole = 'buyer' | 'category_manager' | 'vendor' | 'admin';

/** Collections the route loader keeps loaded, each with its own freshness record. */
export type RouteDataKey = 'rfqs' | 'bootstrap' | 'activeBuyerAccount' | 'aiFeed' | 'vendorCredits' | 'adminAccounts';

/** When a collection's last successful load started, and how many API writes had settled by then. */
export interface RouteDataLoad {
  startedAt: number;
  settledWrites: number;
}

export type SourcingMode = 'mode_0' | 'mode_1' | 'mode_2' | 'mode_3';

export type Mode3DispatchPolicy = 'direct_send_and_evaluate' | 'evaluate_and_send';

export type VendorSubscriptionPlan = 'premium' | 'connect' | 'select' | 'premium_network' | 'unlimited';

export interface SourcingModeDetail {
  id: SourcingMode;
  code: string;
  name: string;
  shortLabel: string;
  description: string;
  /**
   * One-line summary of the vendor reach a mode buys, plus which plan tiers it
   * includes. Shown alongside `description` on the mode cards: the description
   * explains how a mode routes an RFQ, this says what the buyer gets and makes
   * the cumulative nature of the tiers explicit.
   */
  featureSummary: string;
  badgeColor: string;
}

export interface ExtractedEntity {
  id: string;
  itemName: string;
  quantity: number;
  unit: string;
  targetDate: string;
  technicalSpecs: string;
  confidence: number;
  category: string;
  itemDescription?: string;
  rawText?: string;
  targetPrice?: number;
  remarks?: string | null;
  /**
   * Required rather than optional: every producer sets both. Extraction gets them
   * from the taxonomy classifier, and a row keyed by hand starts with empty
   * strings that the Step 3 gate refuses to dispatch. Leaving them optional meant
   * the RFQ header category had to carry an unreachable fallback to satisfy the
   * type, which hid the fact that the gate already guarantees a value.
   */
  majorCategory: string;
  minorCategory: string;
}

export interface LineItemBid {
  id: string;
  description: string;
  quantity: number;
  /** Unit of measure (e.g. "Nos", "Kg", "Rft") — the RFQ's own extracted unit, shown next to Qty in a bid comparison. */
  unit?: string;
  /** Read-only RFQ line-item specification text reused from ExtractedEntity.technicalSpecs (never sent in quote payload). */
  technicalSpecs?: string;
  /** Read-only RFQ line-item make/brand metadata when supplied separately (never sent in quote payload). */
  make?: string;
  unitPrice: number;
  leadTimeDays: number;
  uploadedDocument?: string;
  complianceDoc?: string;
  marketBandStatus: 'optimal' | 'warning' | 'high';
  paymentTerms: string;
}

export type CurrencyCode = 'INR' | 'USD' | 'EUR' | 'GBP' | 'AED' | (string & {});

export interface CurrencyConfig {
  code: CurrencyCode;
  name: string;
  symbol: string;
  locale: string;
  label: string;
  isCustom?: boolean;
}

export interface LineItemQuote {
  lineItemId?: string;
  itemName: string;
  quantity: number;
  unit?: string;
  unitPrice: number | null;
  totalPrice: number | null;
  isQuoted?: boolean;
  discountPercent?: number | null;
  discountAmount?: number | null;
  taxableAmount?: number | null;
  taxRate?: number | null;
  gstPercent?: number | null;
  taxAmount?: number | null;
  gstAmount?: number | null;
  leadTimeDays?: number | null;
  warrantyYears?: number | null;
  warranty?: number | null;
  remarks?: string;
  initialUnitPrice?: number | null;
  finalUnitPrice?: number | null;
  initialQuotedPrice?: number | null;
  finalNegotiatedPrice?: number | null;
}

export interface QuoteComparison {
  vendorId: string;
  vendorName: string;
  vendorEmail?: string;
  vendorPhone?: string;
  vendorCategory: 'Client List' | 'Procucev - AI Rec' | 'Procucev Network';
  currency?: CurrencyCode;
  currencyName?: string;
  unitPrice: number;
  totalPrice: number;
  subtotal?: number;
  discountPercent?: number;
  discountAmount?: number;
  taxableAmount?: number;
  leadTimeDays: number;
  aiMatchScore: number;
  isBestPrice?: boolean;
  isPreferred?: boolean;
  warrantyYears: number;
  complianceStatus: 'Fully Compliant' | 'Minor Exception' | 'Pending Review';
  paymentTerms: string;
  remarks: string;
  source?: 'email' | 'portal' | 'web_portal';
  submissionMethod?: 'email' | 'portal' | 'web_portal';
  submissionChannel?: 'email' | 'portal';
  isPartialQuote?: boolean;
  isFullQuote?: boolean;
  quotedLineItemCount?: number;
  totalLineItemCount?: number;
  unquotedLineItemCount?: number;
  submittedAt?: string;
  taxes?: number;
  taxRate?: number;
  gstPercent?: number;
  taxAmount?: number;
  gstAmount?: number;
  deliveryCharges?: number;
  deliveryDate?: string;
  lineItemQuotes?: LineItemQuote[];
  attachments?: RFQQuoteAttachment[];
  status?: string;
  awarded?: boolean;
  submissionCount?: number;
  hasResubmitted?: boolean;
  initialUnitPrice?: number;
  finalUnitPrice?: number | null;
  initialQuotedPrice?: number;
  finalNegotiatedPrice?: number | null;
  scoreBreakdown?: {
    price: { score: number; weighted: number; maxWeight: number };
    leadTime: { score: number; weighted: number; maxWeight: number };
    warranty: { score: number; weighted: number; maxWeight: number };
  };
}

export interface RFQQuoteAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  size: number;
  uploadedAt: string;
}

export type FollowUpChannel = 'call' | 'whatsapp' | 'sms';

export interface VendorChannelCall {
  status: 'completed' | 'connected' | 'in_progress' | 'voicemail' | 'no_answer' | 'busy' | 'ringing' | 'failed' | 'scheduled' | 'not_dispatched' | 'STOPPED (QUOTED)';
  lastAttempt: string;
  duration?: string;
  summary?: string;
  recordingUrl?: string;
  transcriptSnippet?: string;
}

export interface VendorChannelWhatsApp {
  status: 'sent' | 'read' | 'delivered' | 'replied' | 'pending' | 'failed' | 'not_dispatched' | 'STOPPED (QUOTED)';
  lastAttempt: string;
  messagePreview?: string;
  linkClicked?: boolean;
}

export interface VendorChannelSMS {
  status: 'delivered' | 'sent' | 'clicked' | 'failed' | 'pending' | 'not_dispatched' | 'STOPPED (QUOTED)';
  lastAttempt: string;
  deliveryReport?: string;
}

export interface VendorChannelEmail {
  status: 'sent' | 'delivered' | 'opened' | 'pending' | 'reminded_24h' | 'STOPPED (QUOTED)';
  lastAttempt: string;
  is24hReminderSent: boolean;
  subject?: string;
}

export interface VendorFollowUpRecord {
  id?: string;
  name?: string;
  companyName?: string | null;
  vendorId: string;
  vendorName: string;
  phone: string;
  vendorPhone?: string | null;
  vendorEmail?: string | null;
  contactPerson: string;
  isBuyerUploaded?: boolean | null;
  source?: string | null;
  buyerId?: string | null;
  buyerAccountId?: string | null;
  addedByBuyerCompany?: string | boolean | null;
  vendorCategory?: string | null;
  isProcucevNetwork?: boolean | null;
  call: VendorChannelCall;
  whatsapp: VendorChannelWhatsApp;
  sms: VendorChannelSMS;
  email?: string | VendorChannelEmail;
  email24h?: VendorChannelEmail;
  emailSent?: boolean;
  overallStatus: 'Responded' | 'Follow-up Active' | 'Awaiting Bid' | 'Escalated' | 'Pending';
  lastInteraction: string;
  /** Undefined when the server holds no outreach record for the vendor. It is never a substitute zero. */
  attemptsCount?: number;
  bidStatus: 'Submitted' | 'Quote Submitted' | 'Not Quoted' | 'In Progress' | 'Pending' | 'Declined';
  evaluationGateStatus?: string;
}

export interface RFQFollowUpBreakdown {
  rfqNumber: string;
  totalInvited: number;
  respondedCount: number;
  callStats: {
    total: number;
    connected: number;
    avgDuration: string;
  };
  whatsappStats: {
    total: number;
    sent?: number;
    delivered: number;
    read: number;
    replied: number;
  };
  smsStats: {
    total: number;
    sent?: number;
    delivered: number;
    clicked: number;
  };
  emailStats?: {
    total: number;
    sent24h: number;
    delivered?: number;
    opened: number;
  };
  vendors: VendorFollowUpRecord[];
  scheduledTimes?: RFQNextFollowUpTimes;
  nextScheduledChaser?: string;
  autoChasingEnabled: boolean;
}

export interface RFQFollowUpMetrics {
  hasFollowUp: boolean;
  totalVendors: number;
  totalInvited: number | undefined;
  responded: number;
  callConnected: number | undefined;
  callTotal: number | undefined;
  waRead: number | undefined;
  waDelivered: number | undefined;
  waReplied: number | undefined;
  waTotal: number | undefined;
  smsDelivered: number | undefined;
  smsTotal: number | undefined;
  emailEscalationsSent: number | undefined;
  emailDelivered: number | undefined;
  emailTotal: number | undefined;
}

/**
 * The next follow-up instant for each channel, as ISO-8601 text. Each value is null when the RFQ
 * creation time cannot be read. See computeRFQFollowUpTimes in followUpSchedule.ts.
 */
export interface RFQNextFollowUpTimes {
  call: string | null;
  whatsapp: string | null;
  sms: string | null;
  email: string | null;
}

/** Per-RFQ breakdown of total invited vendors into buyer-uploaded and Procucev network counts. */
export interface RfqVendorBreakdown {
  totalInvited: number;
  buyerVendors: number;
  procucevVendors: number;
}

/** The categories a category search matched. `shown` is capped at the result limit, and `total` counts every match. */
export interface CategorySearchResult {
  shown: string[];
  total: number;
}

/** Props for the category search field in the RFQ line item tables. */
export interface CategorySearchInputProps {
  /** Accessible name of the field, for example "Category". */
  label: string;
  /** Every category the field can choose from, in display order. */
  options: string[];
  /** The chosen category, or '' when none is chosen. */
  value: string;
  /** Called with the chosen category, or with '' when the choice is cleared. */
  onChange: (category: string) => void;
  /** Shown while the field is empty and no category is chosen. */
  placeholder: string;
  disabled?: boolean;
  required?: boolean;
  invalid?: boolean;
  /** Minimum characters to type before suggestions appear. Default is 0. */
  minChars?: number;
  /** Optional custom container CSS classes */
  className?: string;
  /** Optional custom dropdown CSS classes */
  dropdownClassName?: string;
}

export type RFQSource = 'email_gateway' | 'web_portal' | 'email_upload' | 'manual_entry' | 'ai_extraction';

// ==============================================================================
// MANUAL RFQ ENTRY
// ==============================================================================
// The buyer keys these fields directly, with no document and no AI extraction.
// Modelled separately from ExtractedEntity for one reason: an extracted row always
// arrives complete, because the server normalises the quantity and unit and
// classifies both categories before the wizard ever renders it. A manually keyed
// row starts genuinely blank and is filled in over time, so its in-progress
// fields have to be able to hold "not answered yet" without that being confused
// with a real answer.
//
// A quantity of `null` is the clearest case. ExtractedEntity types it `number`,
// which forced blank rows to carry 0 — indistinguishable from a buyer who really
// meant zero, and 0 is exactly the value that used to get dispatched to vendors
// unnoticed.

/** One line item on the manual entry form, before it is validated for dispatch. */
export interface ManualRFQLineItem {
  /** Client-side row key. The server never sees it. */
  id: string;
  itemName: string;
  technicalSpecs: string;
  /** `null` while unanswered, so a blank row is never mistaken for a real zero. */
  quantity: number | null;
  unit: string;
  targetDate: string;
  majorCategory: string;
  minorCategory: string;
}

/** The whole manual RFQ entry form. */
export interface ManualRFQForm {
  title: string;
  /** Header category, derived from the leading line item once one is classified. */
  majorCategory: string;
  minorCategory?: string;
  /** `null` while unanswered. Optional for dispatch: a buyer need not publish a ceiling. */
  estimatedBudget: number | null;
  currency?: CurrencyCode;
  currencyName?: string;
  targetDeliveryDate: string;
  deliveryLocation: string;
  deliveryPincode: string;
  lineItems: ManualRFQLineItem[];
  /** Stored server-side and downloadable. Never sent for AI extraction. */
  attachments: RFQAttachment[];
  /** `null` until the buyer chooses a sourcing mode. No mode is preselected. */
  sourcingMode: SourcingMode | null;
  /** Vendor notification timing mode for Mode 1/2/3 RFQs. Defaults to `'normal'`. */
  notificationMode?: 'normal' | 'fast';
  /** Mode 3 Procucev Network dispatch/evaluation policy. Defaults to `'direct_send_and_evaluate'`. */
  mode3ProcucevDispatchPolicy?: Mode3DispatchPolicy;
}

/**
 * Why one line item cannot be dispatched yet, keyed by field.
 * An empty object means the row is ready.
 */
export type ManualRFQLineItemErrors = Partial<Record<keyof ManualRFQLineItem, string>>;

/** Whether the form can be dispatched, and everything blocking it if not. */
export interface ManualRFQValidation {
  isValid: boolean;
  /** Errors against the header fields, keyed by field name. */
  formErrors: Partial<Record<keyof ManualRFQForm, string>>;
  /** Errors against each line item, keyed by the row's client-side id. */
  lineItemErrors: Record<string, ManualRFQLineItemErrors>;
}

/**
 * The payload POST /api/rfqs accepts.
 *
 * Deliberately carries no rfqNumber: the server allocates it, following the same
 * scheme the Java p2pservices application uses. The wizard used to mint one with
 * Math.random(), which could collide and bore no relation to that scheme.
 */
/**
 * What a caller supplies when raising an RFQ.
 *
 * Everything the server owns is omitted, so a caller cannot supply it and then be
 * surprised that the saved record differs. `rfqNumber` in particular used to be
 * minted on the client with Math.random(); the server allocates it under the same
 * scheme the Java p2pservices application uses.
 */
export type NewRFQInput = Omit<
  RFQItem,
  | 'id'
  | 'rfqId'
  | 'rfqNumber'
  | 'createdAt'
  | 'updatedAt'
  | 'quotes'
  | 'quotesCount'
  | 'status'
  | 'chasingActive'
  | 'aiSummary'
  | 'raisedByEmail'
>;

/** Why an RFQ read or write did not succeed. */
export type RFQTransportFailure =
  | 'NETWORK'
  | 'ABORTED'
  | 'UNAUTHORIZED'
  | 'NOT_FOUND'
  | 'VALIDATION'
  | 'SERVER';

/** Outcome of creating an RFQ. On success the server's record is authoritative. */
export type RFQMutationResult =
  | { success: true; rfq: RFQItem; remainingFreeRFQs?: number | null }
  | {
      success: false;
      reason: RFQTransportFailure;
      error: string;
      /** Per-field messages from the API's schema validation, when it supplied any. */
      fieldErrors?: Record<string, string>;
    };

/** Outcome of reading one RFQ. */
export type RFQFetchResult =
  | { success: true; rfq: RFQItem }
  | { success: false; reason: RFQTransportFailure; error: string };

/** Outcome of listing this organisation's RFQs. An empty list is a success. */
export type RFQListResult =
  | {
      success: true;
      rfqs: RFQItem[];
      total?: number;
      page?: number;
      limit?: number;
      totalPages?: number;
    }
  | { success: false; reason: RFQTransportFailure; error: string };

/** Outcome of listing an RFQ's category-matched vendor invite candidates. */
export type RFQVendorCandidatesResult =
  | { success: true; candidates: RFQVendorCandidate[] }
  | { success: false; reason: RFQTransportFailure; error: string };

/** Page metadata returned alongside a paginated vendor listing. */
export interface VendorPageMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

/** Category fields extracted from an RFQ line item or header for supplier matching. */
export interface RfqCategoryLineItemInput {
  majorCategory?: string | null;
  minorCategory?: string | null;
  category?: string | null;
}

/** RFQ header and line item category inputs consumed by Mode 3 supplier matching helpers. */
export interface RfqCategoryFormInput extends RfqCategoryLineItemInput {
  lineItems?: RfqCategoryLineItemInput[];
  extractedEntities?: RfqCategoryLineItemInput[];
  deliveryLocation?: string | null;
  deliveryPincode?: string | null;
}

/** Query options for fetching paginated vendor directory candidates via `/api/vendors`. */
export interface FetchAllVendorsOptions {
  page?: number;
  pageSize?: number;
  search?: string;
  category?: string;
  majors?: string[];
  minors?: string[];
  /** Paired (division, category) buckets for strict Mode 3 round-robin ranking. */
  buckets?: Array<{ division: string; category: string }>;
  publicOnly?: boolean;
  state?: string;
  city?: string;
  /** Pincode prefix, 3–6 digits ("560" = region, "560001" = exact). Other values are not sent. */
  pincode?: string;
  /** Soft proximity pincode (3–6 digits) used to prioritize local public suppliers before fallback. */
  preferredPincode?: string;
  /** Soft delivery location text (city/state) used for Mode 3 proximity ranking. */
  preferredLocation?: string;
  /** Request server-side Mode 3 4-tier Top-50 ranking with tier metadata flags. */
  mode3?: boolean;
  /** Filter to only subscription (paid/tier) vendors. */
  subscription?: boolean;
  subscriptionOnly?: boolean;
  /** Filter to only buyer-uploaded vendors (across all buyers for CM/Admin; scoped to own for buyer). */
  buyerUploadedOnly?: boolean;
  /** Filter by login linkage in Sellers Directory. */
  accountFilter?: 'all' | 'with_login' | 'catalog_only';
}

/** Outcome of fetching one page of the full (unfiltered-by-category) vendor directory. */
export type RFQVendorPageResult =
  | { success: true; candidates: RFQVendorCandidate[]; pagination: VendorPageMeta }
  | { success: false; reason: RFQTransportFailure; error: string };

/** Exclusion summary returned when one or more selected vendors could not be invited. */
export interface RFQExcludedVendor {
  id: string;
  name?: string;
  reason?: string;
}

/** Outcome of inviting vendors to an RFQ. */
export type RFQInviteVendorsResult =
  | {
      success: true;
      rfq: RFQItem;
      invitedCount: number;
      excludedCount?: number;
      excludedVendors?: RFQExcludedVendor[];
      provisionedCount?: number;
      provisioningErrors?: Array<{ id: string; email: string; error?: string }>;
    }
  | { success: false; reason: RFQTransportFailure; error: string };

/**
 * The editable commercial and delivery terms of an RFQ, as the edit dialog holds
 * them. `budget` is null when no ceiling is stated, which is a different answer
 * from a ceiling of zero.
 */
export interface RFQEditFormState {
  title: string;
  category: string;
  status: RFQItem['status'];
  budget: number | null;
  currency?: CurrencyCode;
  currencyName?: string;
  targetDeliveryDate: string;
  deliveryLocation: string;
  deliveryPincode: string;
  lineItems: RFQEditLineItem[];
  attachments: RFQAttachment[];
}

/**
 * One line item as the edit dialog holds it.
 *
 * `quantity` is nullable so a blank field reads as unanswered rather than as a
 * quantity of nothing, which is the value that otherwise reaches vendors unnoticed.
 * `confidence` is carried through unchanged: it records how the row was produced,
 * and correcting a description does not make the model more or less sure of what
 * it originally read.
 */
export interface RFQEditLineItem {
  id: string;
  itemName: string;
  technicalSpecs: string;
  quantity: number | null;
  unit: string;
  targetDate: string;
  majorCategory: string;
  minorCategory: string;
  confidence: number;
}

/** Validation messages for the edit dialog, keyed by the field that failed. */
export type RFQEditFormErrors = Partial<Record<keyof RFQEditFormState, string>>;

/** Outcome of deleting one RFQ. Carries the number so the caller can drop the row. */
export type RFQDeleteResult =
  | { success: true; rfqNumber: string }
  | { success: false; reason: RFQTransportFailure; error: string };

/**
 * Outcome of creating a Zoho payment link for a vendor subscription upgrade.
 * On success the browser is redirected to `paymentUrl` — Zoho hosts the actual
 * payment page, this app never collects card details itself.
 */
export type PaymentLinkCreateResult =
  | { success: true; paymentUrl: string; paymentLinkId: string; status: string }
  | { success: false; reason: RFQTransportFailure; error: string };

export interface RFQCreatePayload {
  title: string;
  category: string;
  majorCategory?: string;
  minorCategory?: string;
  sourcingMode: SourcingMode;
  notificationMode?: 'normal' | 'fast';
  mode3ProcucevDispatchPolicy?: Mode3DispatchPolicy;
  status: string;
  source: RFQSource;
  sourceFileName?: string;
  /**
   * Address the requisition arrived from, for an emailed RFQ.
   *
   * Read out of the message server-side rather than typed by the buyer, so the
   * recorded origin cannot be attributed to an address no mail was received from.
   * This was missing from the payload while the wizard was already collecting it,
   * which is why email provenance never reached the database.
   */
  sourceEmail?: string;
  /**
   * Target gateway mailbox (e.g. RFQ@procucev.com) for email notification dispatch.
   */
  targetGatewayEmail?: string;
  budget: number;
  currency?: CurrencyCode;
  currencyName?: string;
  targetDeliveryDate: string;
  deliveryLocation: string;
  deliveryPincode: string;
  extractedEntities: ExtractedEntity[];
  attachments: RFQAttachment[];
  inquiries?: RFQInquiry[];
  assignedVendors?: RFQAssignedVendor[];
}

/**
 * Fields an edit may change, all optional.
 *
 * An edit is a partial update: correcting only the delivery pincode must not blank
 * whatever the form did not resend. `source`, `sourceFileName`, the RFQ number and
 * the buyer identity are absent because they record how the RFQ arrived and who
 * owns it — the API whitelists writable columns and would ignore them anyway.
 */
export type RFQUpdatePayload = Partial<
  Pick<
    RFQCreatePayload,
    | 'title'
    | 'category'
    | 'sourcingMode'
    | 'status'
    | 'budget'
    | 'currency'
    | 'currencyName'
    | 'targetDeliveryDate'
    | 'deliveryLocation'
    | 'deliveryPincode'
    | 'extractedEntities'
    | 'attachments'
    | 'inquiries'
    | 'assignedVendors'
  >
>;

/**
 * A supporting document attached to an RFQ.
 *
 * Metadata only. The bytes live on the server and are fetched by `id`, because a
 * 10MB PDF is roughly 13MB of base64 and the bootstrap payload carries every RFQ.
 */
export interface RFQAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  /** Decoded size in bytes. */
  size: number;
  uploadedAt: string;
}

export type AttachmentPreviewKind = 'email' | 'pdf' | 'image' | 'text' | 'download';

export interface ParsedEmlPreview {
  from?: string;
  to?: string;
  cc?: string;
  subject?: string;
  date?: string;
  body: string;
  embeddedAttachments: string[];
  raw: string;
}

export interface AttachmentPreviewState {
  file: RFQAttachment;
  status: 'loading' | 'ready' | 'error';
  previewKind: AttachmentPreviewKind;
  resolvedMime: string;
  objectUrl: string | null;
  blob?: Blob | null;
  textContent: string | null;
  emailPreview: ParsedEmlPreview | null;
  errorMessage: string | null;
}

/**
 * The narrative summary stored against an RFQ.
 *
 * `generatedBy` matters: when the model was unavailable the server stores a
 * summary computed from the line items instead, and the screen has to say so
 * rather than passing arithmetic off as analysis.
 */
export interface RFQAiSummary {
  headline: string;
  scope: string;
  riskNotes: string[];
  itemCount: number;
  totalQuantity: number;
  categories: string[];
  generatedBy: 'ai' | 'derived';
  /** Why the model was not used, when it was not. */
  fallbackReason: string | null;
  model: string | null;
  generatedAt: string;
}

/**
 * Whether the signed-in vendor is on an RFQ's invite list, decided by the server. A vendor's copy
 * of an RFQ carries only its own assignedVendors entry, never the other invited suppliers, so the
 * vendor portal reads this instead of searching the list. Absent for buyers and category managers.
 */
export interface VendorRfqViewerAssignment {
  /** The RFQ has an invite list (assignedVendors, or followUpData.vendors when it has none). */
  hasAssignedVendors: boolean;
  /** The signed-in vendor is on that list, by id, email or name. */
  isAssigned: boolean;
  /** Assignment provenance for Mode 2 ('buyer_uploaded' vs 'procucev_network'). */
  source?: string;
  /** True when the vendor is on the buyer's own directory for this RFQ (Client Exclusive). */
  isDirectClient?: boolean;
}

export interface RFQItem {
  id: string;
  rfqNumber: string;
  title: string;
  category: string;
  sourcingMode: SourcingMode;
  notificationMode?: 'normal' | 'fast';
  mode3ProcucevDispatchPolicy?: Mode3DispatchPolicy;
  mode3EvaluationRequired?: boolean;
  canDownloadRfq?: boolean;
  status: 'Parsing' | 'In Evaluation' | 'AI Recommended' | 'PO Generated' | 'Quotes Pending' | 'Quotes Received' | 'Closed' | 'Expired';
  quotesCount: number;
  targetDeliveryDate: string;
  /**
   * Budget ceiling, optional. Zero means the buyer did not state one: a document
   * that prices nothing yields no figure, and forcing a number there would put a
   * fabricated ceiling in front of vendors.
   */
  budget: number;
  /** 3-letter currency code (INR, USD, EUR, GBP, AED) or custom currency code. Defaults to INR. */
  currency?: CurrencyCode;
  /** Custom currency name when non-preset currency is selected. */
  currencyName?: string;
  /** Where the goods must be delivered, used by vendors to price freight. */
  deliveryLocation?: string;
  /** Postal code for the delivery location. Indian PIN or an international zip. */
  deliveryPincode?: string;
  /** Optional RFQ-level commercial payment terms (e.g. Net 30, 50% advance). */
  paymentTerms?: string | null;
  /** Optional RFQ-level terms and conditions (warranty, freight, GST, LD). */
  termsAndConditions?: string | null;
  /** Optional RFQ-level general buyer remarks or special instructions. */
  remarks?: string | null;
  /** Optional additional RFQ-level commercial or compliance notes. */
  otherInformation?: string[] | string | null;
  /** Supporting documents the buyer attached. Never sent for AI extraction. */
  attachments?: RFQAttachment[];
  /**
   * The summary generated when the RFQ was created. Absent on records raised
   * before summaries existed.
   */
  aiSummary?: RFQAiSummary | null;
  /** Login email of the buyer who raised it, for display only. */
  raisedByEmail?: string;
  /** Server-side RFQ id. Same value as `rfqNumber`. */
  rfqId?: string;
  createdAt: string;
  /**
   * When the record last changed. Equal to `createdAt` until the RFQ is edited,
   * which is how the details page decides whether to show an "edited" timestamp.
   */
  updatedAt?: string;
  minorCategory?: string;
  minorCategories?: string[];
  extractedEntities: ExtractedEntity[];
  lineItems?: any[];
  quotes: QuoteComparison[];
  chasingActive: boolean;
  chaserMethod?: 'WhatsApp' | 'Email' | 'SMS' | 'Call' | 'Multi-Channel';
  aiScore?: number;
  source?: RFQSource;
  sourceEmail?: string;
  sourceFileName?: string;
  autoCirculated?: boolean;
  followUpData?: RFQFollowUpBreakdown;
  awardedVendorId?: string;
  awardedVendor?: string;
  awardedAmount?: number;
  /** The buyer account this RFQ was created under (the app's single globally "active" buyer account at creation time, not a per-request identity). */
  buyerAccountId?: string | null;
  buyerAccountName?: string | null;
  /**
   * Vendors a category manager has explicitly invited to this RFQ. Category
   * match alone no longer grants a vendor visibility — only being on this
   * list (or being a vendor the buyer directly added) does. See
   * category-manager/all-rfqs.tsx's "Invite Vendors" action.
   */
  assignedVendors?: RFQAssignedVendor[];
  /** Set on a vendor's copy of the RFQ. See VendorRfqViewerAssignment. */
  viewerAssignment?: VendorRfqViewerAssignment;
  /** Count of Procucev network vendors associated with this RFQ version */
  procucevVendorCount?: number;
  /** Whether RFQ is pending manual vendor assignment by a Category Manager */
  needsCategoryManagerAssignment?: boolean;
  inquiries?: RFQInquiry[];
  broadcasts?: RFQBroadcast[];
  quotesHidden?: boolean;
  quotesHiddenUntil?: string;
  quotesHiddenReason?: string;
  deadline?: string;
  closingDeadline?: string;
  isExtended?: boolean;
  /** Hours added by the one-time extension. Always a whole number of days times 24. */
  extensionHours?: number;
  extendedAt?: string;
  extendedByEmail?: string | null;
  buyerDetailsHidden?: boolean;
  buyerDetailsHiddenUntil?: string;
  buyerDetailsVisibleUntil?: string;
  buyerName?: string;
  buyerCompany?: string;
  buyerEmail?: string;
  buyerPhone?: string;
  buyerContact?: string;
  poFinalised?: boolean;
  poNumber?: string;
  poIssueDate?: string;
}

export interface RFQExtensionPayload {
  /** Whole days to extend the closing deadline by, between the allowed minimum and maximum. */
  days: number;
}

export type RFQExtensionResult =
  | { success: true; rfq: RFQItem }
  | { success: false; reason: RFQTransportFailure; error: string };

export interface RFQChatMessage {
  id: string;
  senderRole: 'vendor' | 'buyer';
  senderName: string;
  senderEmail?: string | null;
  message: string;
  timestamp: string;
}

export interface RFQInquiry {
  id: string;
  rfqNumber: string;
  rfqId?: string;
  vendorId?: string;
  vendorName: string;
  vendorEmail?: string | null;
  message: string;
  createdAt: string;
  status: 'open' | 'answered';
  reply?: string;
  repliedAt?: string;
  repliedBy?: string;
  messages?: RFQChatMessage[];
}

export interface RFQBroadcast {
  id: string;
  rfqId: string;
  rfqNumber: string;
  title?: string;
  message: string;
  attachments?: RFQAttachment[];
  authorName?: string;
  authorRole?: 'buyer' | 'category_manager' | 'admin' | string;
  authorEmail?: string | null;
  createdAt: string;
}

/** One entry on RFQItem.assignedVendors — a vendor invited to this RFQ. */
export interface RFQAssignedVendor {
  id?: string;
  name: string;
  companyName?: string | null;
  /** Ownership fields copied from the vendor record. isBuyerUploaded (vendor-summary) reads them. */
  isBuyerUploaded?: boolean | null;
  isProcucevNetwork?: boolean | null;
  source?: string | null;
  buyerId?: string | null;
  buyerAccountId?: string | null;
  addedByBuyerCompany?: string | null;
  email?: string | null;
  contactPerson?: string | null;
  phone?: string | null;
  city?: string | null;
  pincode?: string | null;
  /**
   * Classifies the vendor for the RFQ details confidentiality gate. A
   * 'Procucev Network' entry is double-blind — the details view shows its
   * company name, category, location, and match score, but never its email,
   * phone, or contact person.
   */
  vendorCategory?: 'Client List' | 'Procucev Network';
  /** Sourcing category — shown for a Procucev entry, which carries no contact. */
  majorCategory?: string | null;
  /** Minor categories the vendor covers. */
  minorCategories?: string[] | null;
  /** Delivery/service location — shown for a Procucev entry. */
  location?: string | null;
  /** 360° match score (0–100) — shown for a Procucev entry. */
  matchScore?: number | null;
}

/** A candidate vendor for RFQ invitation — a VendorEntry plus invite state. */
export interface RFQVendorCandidate extends VendorEntry {
  alreadyInvited: boolean;
}

export interface VendorPresenceInfo {
  identifier: string;
  isOnline: boolean;
  lastActive?: string;
}

export interface VendorPresenceResponse {
  success: boolean;
  onlineVendors: string[];
  details?: Record<string, { isOnline: boolean; lastActive?: string }>;
  thresholdMinutes?: number;
}

export interface VendorChatChannel {
  key: string;
  vendorId?: string;
  vendorName: string;
  vendorEmail?: string | null;
  inquiryId?: string;
  inquiry?: RFQInquiry;
  messages: Array<{
    id: string;
    senderRole: 'vendor' | 'buyer';
    senderName: string;
    senderEmail?: string | null;
    message: string;
    timestamp: string;
  }>;
  status: 'open' | 'answered' | 'no_messages';
  lastMessage?: {
    message: string;
    timestamp: string;
    senderRole: 'vendor' | 'buyer';
  };
  contactPerson?: string | null;
  phone?: string | null;
  isProcucev?: boolean;
  isOnline?: boolean;
}

export interface AIBotFeedItem {
  id: string;
  timestamp: string;
  timeAgo: string;
  type: 'call' | 'whatsapp' | 'sms' | 'email' | 'scoring' | 'ingestion' | 'escalation' | 'approval' | 'system' | 'invitation' | 'reminder';
  channel?: 'call' | 'whatsapp' | 'sms' | 'email' | 'system' | 'invitation' | 'reminder';
  title: string;
  message: string;
  recipient?: string;
  rfqNumber?: string;
  buyerAccountId?: string;
  status: 'delivered' | 'read' | 'completed' | 'processing' | 'answered' | 'connected' | 'failed';
  channelDetails?: {
    duration?: string;
    transcriptSummary?: string;
    deliveryTimestamp?: string;
    actionOutcome?: string;
  };
}

/**
 * One in-app notification, as served by GET /api/notifications. The list is
 * always scoped server-side to the signed-in recipient: a vendor sees
 * `rfq_category_match` alerts for RFQs in their category, a buyer sees
 * `quote_received` alerts for quotes on their own RFQs.
 */
export interface AppNotification {
  id: string;
  recipientType: 'vendor' | 'buyer';
  recipientId: string;
  kind: 'rfq_category_match' | 'quote_received' | 'rfq_final_comparison' | 'po_approved' | 'po_awarded' | 'rfq_closed';
  rfqId: string | null;
  rfqNumber: string | null;
  title: string;
  message: string;
  read: boolean;
  createdAt: string;
  meta?: Record<string, unknown>;
}

export interface VendorOpportunity {
  id: string;
  rfqNumber: string;
  title: string;
  buyer: string;
  deadline: string;
  daysRemaining: number;
  type: 'direct_invitation' | 'network_marketplace';
  estimatedValue?: string;
  currency?: CurrencyCode;
  currencyName?: string;
  deliveryLocation: string;
  deliveryPincode?: string;
  pincode?: string;
  status: 'pending_bid' | 'submitted' | 'under_review' | 'Closed' | 'Expired';
  lineItems: LineItemBid[];
  /** The RFQ's real category (RFQItem.category) — empty when the buyer never set one. */
  majorCategory: string;
  /** From the leading line item's real minorCategory — empty when none was classified. */
  minorCategory: string;
  /** The buyer account ID that owns this RFQ, used for buyer-specific vendor access verification. */
  buyerAccountId?: string | null;
  buyerDetailsHidden?: boolean;
  buyerDetailsHiddenUntil?: string;
  sourcingMode?: string;
  category?: string;
  assignedVendors?: RFQAssignedVendor[];
  /** Copied from the RFQ (RFQItem.viewerAssignment). */
  viewerAssignment?: VendorRfqViewerAssignment;
  mode3EvaluationRequired?: boolean;
  canDownloadRfq?: boolean;
  createdAt?: string;
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  user?: string;
  userEmail?: string;
  action: string;
  rfqNumber?: string;
  shaSignature: string;
  previousHash?: string;
  status?: 'VERIFIED' | 'TAMPER_CHECK_OK';
  ipAddress?: string;
}

export type EnterpriseInquiryStatus = 'NEW' | 'CONTACTED' | 'IN_DISCUSSION' | 'CONTRACT_SIGNED' | 'CLOSED';

export interface EnterpriseInquiry {
  id: string;
  companyName: string;
  email: string;
  mobile: string;
  buyerAccountId?: string | null;
  notes?: string;
  status: EnterpriseInquiryStatus;
  contactedBy?: string;
  contactedAt?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface EnterpriseInquiryFormData {
  companyName: string;
  email: string;
  mobile: string;
  notes: string;
}

export interface AuditVerificationIssue {
  id: string | null;
  index: number;
  reason: string;
}

export interface AuditVerificationReport {
  valid: boolean | null;
  complete: boolean;
  source: 'persisted' | 'in_memory';
  expectedCount: number | null;
  verifiedCount: number;
  compromisedEntries: AuditVerificationIssue[];
  timestamp?: string;
  chainRevision?: number;
  reason?: string;
}

export interface AzureServiceHealth {
  service: string;
  status: 'CHECKING' | 'ONLINE' | 'UNREACHABLE' | 'NOT_CONFIGURED';
  latency: string;
  uptime: string;
  details: string;
}

/** Read-only settings the server reports (GET /api/system-config). The server stores no editable setting. */
export interface SystemConfig {
  aiModel: string;
  aiTemperature: number;
}

export interface VendorModuleScore {
  score: number;
  maxScore: number;
  weight: number;
  weightedScore: number;
  remarks?: string;
}

export interface VendorEvaluationDocument {
  id: string;
  name: string;
  type: string;
  uploadDate: string;
  verified: boolean;
  status: 'Verified' | 'Rejected' | 'Pending Review' | 'Missing';
}

export type CriterionRemarkStatus = 'NONE' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';

export interface CriterionReviewRecord {
  id?: number | null;
  evaluation_id: string;
  ref_id: string;
  vendor_remarks: string;
  remark_status: CriterionRemarkStatus;
  reviewer_note: string | null;
  original_ai_raw_score: number | null;
  original_ai_weighted_score: number | null;
  manual_override_raw_score: number | null;
  manual_override_weighted_score: number | null;
  reviewed_by_user_id: string | null;
  reviewed_by_role: string | null;
  reviewed_by_name: string | null;
  reviewed_at: string | null;
}

export interface QuestionEvaluationItem {
  refId: string;
  pillarId: 'M1' | 'M2' | 'M3' | 'M4' | 'M5' | 'M6';
  pillarName: string;
  criteria: string;
  attachmentName: string;
  attachmentVerified: boolean;
  attachmentStatus?: 'Verified' | 'Rejected' | 'Pending Review' | string;
  score: number;
  weightedScore: number;
  is_not_applicable?: boolean;
  compliance_status?: 'NOT_APPLICABLE' | 'APPLICABLE' | string;
  effective_max_weight?: number;
  remarks: string;
  vendor_remarks?: string;
  remark_status?: CriterionRemarkStatus;
  reviewer_note?: string | null;
  original_ai_raw_score?: number | null;
  original_ai_weighted_score?: number | null;
  manual_override_raw_score?: number | null;
  manual_override_weighted_score?: number | null;
  reviewed_by_user_id?: string | null;
  reviewed_by_role?: string | null;
  reviewed_by_name?: string | null;
  reviewed_at?: string | null;
  document_id?: string | null;
  storage_available?: boolean;
}

/** Pillar code on a supplier evaluation: M1 to M6, as on QuestionEvaluationItem.pillarId. */
export type VendorEvaluationPillarId = QuestionEvaluationItem['pillarId'];

/** One qualification pillar as the buyer evaluation summary shows it. A null value means the evaluation holds none. */
export interface VendorEvaluationPillarView {
  pillarId: VendorEvaluationPillarId;
  name: string;
  weight: number;
  weightedScore: number | null;
  remarks: string | null;
}

/** The supplier evaluation the buyer summary screen renders. Each null field is shown as not recorded. */
export interface VendorEvaluationSummaryView {
  isBuyerUploaded: boolean;
  vendorId: string | null;
  vendorName: string | null;
  contactPerson: string | null;
  email: string | null;
  phone: string | null;
  category: string | null;
  submissionDate: string | null;
  status: VendorEvaluationRecord['status'] | null;
  overallScore: number | null;
  systemAction: string | null;
  pillars: VendorEvaluationPillarView[];
  questions: QuestionEvaluationItem[];
  documents: VendorEvaluationDocument[];
}

/** One supplier in the buyer summary's supplier picker. Null fields are not on record for that supplier. */
export interface VendorEvaluationSelectOption {
  id: string;
  name: string | null;
  category: string | null;
  contactPerson: string | null;
  email: string | null;
  phone: string | null;
  isBuyerUploaded: boolean;
  overallScore: number | null;
  buyerAttribution?: string | null;
  hasEvaluation?: boolean;
  latestSubmittedAt?: string | null;
  latestActivityAt?: string | null;
}

/** Props of the buyer evaluation summary screen. */
export interface VendorEvaluationSummaryProps {
  evaluationRecord?: VendorEvaluationRecord | null;
  vendorEvaluation?: VendorEvaluationRecord | null;
  onBack?: () => void;
  portalMode?: 'buyer' | 'management';
}

export interface VendorEvaluationRecord {
  id: string;
  vendorId: string;
  vendorName: string;
  contactPerson: string;
  email: string;
  phone: string;
  category: string;
  submissionDate: string;
  status: 'PREFERRED ENTERPRISE SUPPLIER' | 'CONDITIONAL / UNDER REVIEW' | 'DISQUALIFIED SUPPLIER';
  overallScore: number; // 0 - 100%
  original_overall_score?: number | null;
  criterionReviews?: Record<string, CriterionReviewRecord>;
  moduleScores: {
    commercial: VendorModuleScore; // 25%
    technical: VendorModuleScore; // 15%
    quality: VendorModuleScore; // 20%
    delivery: VendorModuleScore; // 20%
    financial: VendorModuleScore; // 10%
    governance: VendorModuleScore; // 10%
  };
  documents: VendorEvaluationDocument[];
  questionBreakdown?: QuestionEvaluationItem[];
  capaRequired?: boolean;
  capaNotes?: string;
  systemAction: string;
  responses?: Record<string, string | number>;
  analysisRun?: import('./evaluationRubric').EvaluationAnalysisRun | null;
  evidenceRun?: import('./evaluationRubric').EvaluationAnalysisRun | null;
  verifiedOverallScore?: number | null;
  indicatorScoreFoundOnly?: number | null;
  evidenceCoveragePct?: number | null;
  identityStatus?: 'MATCHED' | 'PARTIAL_MATCH' | 'MISMATCH' | 'NOT_FOUND_IN_DOC' | null;
  contradictionCount?: number;
  conflictCount?: number;
  securityFlags?: string[];
  manualReviewRequired?: boolean;
  rubricVersion?: string | null;
  promptVersion?: string | null;
  run_id?: string;
  run_ids?: string[];
  retained_ref_ids?: string[];
  removed_ref_ids?: string[];
  not_applicable_ref_ids?: string[];
  excluded_ref_ids?: string[];
  previous_evaluation_id?: string;
}

/** Server-enforced monthly vendor evaluation quota & subscription entitlement. */
export interface BuyerEvaluationQuota {
  buyerScopeId?: string;
  effectiveMode: 'mode_0' | 'mode_1' | 'mode_2' | 'mode_3';
  modeLabel?: string;
  subscriptionActive: boolean;
  monthlyLimit: number | null;
  used: number;
  usedThisPeriod?: number;
  remaining: number | null;
  periodKey?: string;
  periodStart?: string;
  periodEnd?: string;
  resetsAt?: string;
  canEvaluate: boolean;
  bypass?: boolean;
}

/** Outcome of asking the server for a vendor evaluation. */
export interface VendorEvaluationRequestResult {
  success: boolean;
  code?: string;
  message?: string;
  /** True when a saved evaluation already existed, so no request was sent to the vendor. */
  evaluationExists?: boolean;
  /** The saved evaluation to display in place of a new request. */
  evaluation?: VendorEvaluationRecord;
  /** Updated monthly quota entitlement returned by the server. */
  quota?: BuyerEvaluationQuota;
}

export interface MajorMinorCategory {
  majorCategory: string;
  minorCategories: string[];
}

/** Legal constitutions a buyer organisation can be registered under. */
export type OrganizationType =
  | 'Private Limited'
  | 'Public Limited'
  | 'Partnership'
  | 'Sole Proprietorship'
  | 'LLP';

/**
 * One selected procurement category, flattened to a major/minor pair.
 *
 * This is the wire format `/api/buyer-profile/me` speaks in both directions, and
 * it is one row of `org_division_category` in the shared schema. The screen holds
 * the same selection as a nested map because that is what the category tree
 * renders from; the pairs are the transport shape.
 */
export interface BuyerProfileCategory {
  major: string;
  minor: string;
}

/**
 * The signed-in buyer's organisation profile, as returned by
 * GET /api/buyer-profile/me.
 *
 * `contactEmail` and `contactPhone` come from the account's own `user` row rather
 * than the organisation, so they identify the signed-in buyer and are not
 * editable through this endpoint.
 */
export interface BuyerProfile {
  organizationId: string;
  userId: string;
  companyName: string;
  brandName: string;
  organizationType: OrganizationType | string;
  panNumber: string;
  gstNumber: string;
  cinNumber: string;
  website: string;
  annualTurnover: string;
  street: string;
  city: string;
  state: string;
  pincode: string;
  country: string;
  contactName: string;
  contactDesignation: string;
  contactEmail: string;
  contactPhone: string;
  categories: BuyerProfileCategory[];
}

/**
 * Fields a buyer may patch via PUT /api/buyer-profile/me.
 *
 * Every key is optional because the endpoint applies null-skip semantics: an
 * omitted field keeps its stored value. `companyName` is required by the server
 * whenever a save is attempted, and `categories` replaces the whole selection.
 */
export interface BuyerProfileUpdatePayload {
  companyName: string;
  brandName?: string;
  organizationType?: OrganizationType | string;
  panNumber?: string;
  gstNumber?: string;
  cinNumber?: string;
  website?: string;
  annualTurnover?: string;
  street?: string;
  city?: string;
  state?: string;
  pincode?: string;
  country?: string;
  contactName?: string;
  contactDesignation?: string;
  categories?: BuyerProfileCategory[];
}

/** Outcome of a buyer profile read. Never throws, so the screen can show why. */
export interface BuyerProfileResult {
  success: boolean;
  data?: BuyerProfile;
  error?: string;
  /** Per-field validation messages keyed by payload field name. */
  fieldErrors?: Record<string, string>;
  /** HTTP status, so the caller can distinguish auth from availability faults. */
  status?: number;
}

/** Outcome of a buyer profile save, carrying the re-read record on success. */
export interface BuyerProfileSaveResult extends BuyerProfileResult {
  message?: string;
  categoryCount?: number | null;
}

/** Outcome of a procurement category taxonomy read. */
export interface CategoryTaxonomyResult {
  success: boolean;
  data: MajorMinorCategory[];
  minorCategories?: string[];
  totalMinors?: number;
  error?: string;
}

export interface OrganizationProfile {
  companyName: string;
  brandName: string;
  organizationType: 'Private Limited' | 'Public Limited' | 'Partnership' | 'Sole Proprietorship' | 'LLP';
  panNumber: string;
  gstNumber: string;
  cinNumber: string;
  msmeNumber?: string;
  website: string;
  annualTurnover: string;
  registeredAddress: {
    street: string;
    city: string;
    state: string;
    pincode: string;
    country: string;
  };
  primaryContact: {
    name: string;
    designation: string;
    email: string;
    phone: string;
  };
  selectedMajorCategories: string[];
  selectedMinorCategories: Record<string, string[]>;
}

export interface VendorEntry {
  id: string;
  name: string;
  contactPerson: string;
  phone: string;
  email: string;
  majorCategory: string;
  minorCategories: string[];
  location: string;
  rating: number;
  source:
    | 'buyer_manual'
    | 'buyer_excel'
    | 'buyer_uploaded'
    | 'vendor_master_ingestion'
    | 'historical_purchase_dump'
    | 'procucev_network'
    | 'manual'
    | 'excel'
    | 'self_onboarded'
    | 'category_manager_upload'
    | string;
  status?:
    | 'PREFERRED ENTERPRISE SUPPLIER'
    | 'CONDITIONAL / UNDER REVIEW'
    | 'REGISTERED / NOT EVALUATED'
    | 'NOT EVALUATED'
    | 'DISQUALIFIED SUPPLIER'
    | 'INACTIVE'
    | 'ACTIVE'
    | 'PENDING EVALUATION';
  isActive?: boolean;
  disabled?: boolean;
  disabledAt?: string | null;
  disabledBy?: string | null;
  previousStatus?: string | null;
  reactivatedAt?: string | null;
  reactivatedBy?: string | null;
  masterRecordId?: string | null;
  score?: number | null;
  evaluated?: boolean;
  evaluationRequested?: boolean;
  evaluationRequestedAt?: string;
  evaluationRequestedBy?: string;
  hasRecord?: boolean;
  storeRecord?: VendorEvaluationRecord | null;
  matchReason?: string;
  proximity?: string;
  proximityMatch?: boolean;

  // Database Availability & Onboarding Credentials
  isExistingInDatabase?: boolean;
  onboardingEmailStatus?:
    | 'sent'
    | 'pending'
    | 'delivered'
    | 'failed'
    | 'account_exists'
    | 'skipped'
    | 'invitation_pending'
    | 'invitation_sent'
    | 'invitation_failed';
  onboardingEmailDispatchedAt?: string;
  firstLoginCompleted?: boolean;
  reminderCadence?: 'every_3_days';
  nextReminderDate?: string;
  remindersSentCount?: number;
  addedByBuyerCompany?: string;
  addedByBuyerName?: string;
  buyerId?: string;
  buyerAccountId?: string;
  buyerEmail?: string;
  canManage?: boolean;
  isProcucevNetwork?: boolean;
  profileCompletionStatus?: 'pending' | 'completed';

  // Dual-Stream Category Mapping & Reconciliation (Client-Mapped vs Vendor-Selected)
  clientMappedCategories?: string[]; // Categories assigned by buyer (from PO / vendor master upload)
  vendorSelectedCategories?: string[]; // Categories chosen by vendor from profile page (unlimited)
  poMajorCategory?: string; // Major category derived from historical PO records
  poMinorCategories?: string[]; // Minor categories derived from historical PO records
  itemsSupplied?: string[]; // Historical item descriptions supplied by vendor
  isCategoryAligned?: boolean; // True if vendor selected matches client mapped
  categoryMismatchDetails?: {
    clientOnly: string[];
    vendorOnly: string[];
    common: string[];
  };
  categoryMatchSource?: 'Aligned Buyer & Vendor Category Match' | 'Buyer Empanelled Category Match' | 'Vendor Profile Self-Declared Category Match';

  // Buyer Performance Ratings & Revisions
  latestRatingRevision?: VendorRatingRevisionRecord;
  ratingRevisionHistory?: VendorRatingRevisionRecord[];

  // Marketplace subscription & the download quota it grants — persisted
  // server-side and enforced there (see PUT /api/vendors/:id/subscription
  // and GET /api/rfqs/:id/email-preview's quota check), not just local state.
  subscriptionPlan?: VendorSubscriptionPlan;
  rfqDownloadsUsed?: number;
  freeQuotationCredits?: number;
  quotedRfqIds?: string[];
  unlimitedQuoteSubmissions?: boolean;
  unlimitedRfqDownloads?: boolean;
  unlimitedAccess?: boolean;

  // Statutory/location fields a category manager's bulk vendor upload
  // collects (mirrors the real p2pservices Vendor Master sheet — see
  // POST /api/vendors/bulk-import). Not part of the vendor's own
  // self-service profile edit; optional everywhere else.
  gstin?: string;
  gst?: string;
  vendorCode?: string;
  pan?: string;
  msme?: string;
  annualTurnover?: string;
  brandName?: string;
  contactDesignation?: string;
  country?: string;
  website?: string;
  orgType?: string;
  factoryAddress?: string;
  city?: string;
  state?: string;
  pincode?: string;
  products?: string;
}

/** One row of a category manager's parsed vendor-upload Excel file, after
 * client-side field-format validation but before it's sent to the backend.
 * `vendor` carries only the fields the bulk-import endpoint accepts —
 * see VALIDATION_SCHEMAS.vendorBulkImportRow on the backend for the
 * matching server-side re-validation.
 */
export interface VendorUploadRow {
  rowNumber: number;
  vendor: {
    vendorCode?: string;
    name: string;
    email: string;
    phone: string;
    contactPerson?: string;
    gstin?: string;
    city?: string;
    state?: string;
    pincode?: string;
    majorCategory?: string;
    minorCategories?: string[];
    products?: string;
  };
  isValid: boolean;
  errors: string[];
  isDuplicate?: boolean;
  matchedAgainst?: 'FILE' | 'EXISTING_VENDOR';
  duplicateReason?: string;
  /**
   * True when the row has no email at all. Not treated as invalid — the row
   * still uploads (email is nullable in Postgres, never fabricated) — but
   * surfaced distinctly so a buyer/CM reviewing a large import can see and
   * export exactly which rows need a manual follow-up.
   */
  missingEmail: boolean;
}

/** One row's outcome as reported back by POST /api/vendors/bulk-import. */
export interface VendorUploadRowResult {
  rowNumber: number;
  status: 'imported' | 'duplicate' | 'failed';
  vendorId?: string;
  email?: string;
  errors?: string[];
  reason?: string;
  missingEmail?: boolean;
  onboardingEmailStatus?: VendorEntry['onboardingEmailStatus'];
  onboardingError?: string;
}

export interface VendorBulkInvitationResult {
  vendorId: string;
  status:
    | 'sent'
    | 'queued'
    | 'already_sent'
    | 'not_found'
    | 'not_eligible'
    | 'missing_email'
    | 'identity_missing'
    | 'failed';
}

export interface VendorBulkInvitationResponse {
  sentCount: number;
  queuedCount: number;
  failedCount: number;
  results: VendorBulkInvitationResult[];
}

/** Aggregate response from one bulk-import chunk request. */
export interface VendorUploadImportResponse {
  /** Ties every chunk of one upload run together — see bulkImportVendorRows. */
  sessionId?: string;
  /** Raw uploaded rows before duplicate removal (optional when client auto-deduped). */
  uploadedTotal?: number;
  total: number;
  imported: number;
  /** Successfully imported rows that carried no email. */
  missingEmail: number;
  duplicates: number;
  failed: number;
  onboardingFailed?: number;
  onboardingSkipped?: number;
  results: VendorUploadRowResult[];
}

export interface VendorRatingRevisionRecord {
  id: string;
  vendorId: string;
  vendorName: string;
  buyerCompany: string;
  buyerName: string;
  buyerEmail: string;
  timestamp: string;
  qualityScore: number; // 0-100
  costScore: number; // 0-100
  deliveryScore: number; // 0-100
  buyerAverage: number; // (Q + C + D) / 3
  previousScore: number;
  newCompositeScore: number; // Math.round((previousScore + buyerAverage) / 2)
  previousRating: number;
  newRating: number; // newCompositeScore / 20
  remarks: string;
  emailDispatched: boolean;
  shaSignature: string;
}

export interface VendorRatingRevisionEmailPayload {
  vendorName: string;
  vendorEmail: string;
  vendorContactPerson: string;
  buyerCompany: string;
  buyerContactName: string;
  buyerContactEmail: string;
  dispatchedAt: string;
  qualityScore: number;
  costScore: number;
  deliveryScore: number;
  buyerAverage: number;
  previousScore: number;
  newCompositeScore: number;
  newRating: number;
  remarks: string;
  shaSignature: string;
}

export interface VendorMasterUploadRecord {
  id: string;
  vendorCode?: string;
  companyName: string;
  contactPerson: string;
  email: string;
  phone: string;
  address: string;
  city?: string;
  state?: string;
  pincode?: string;
  gstNumber: string;
  vendorRatingScore?: number; // 0 to 100 (Optional)
}

export interface VendorDuplicatePartitionCandidate {
  vendor: VendorMasterUploadRecord;
  rowNumber: number;
  explicitVendorCode?: string;
}

export interface ExistingVendorDedupeCandidate {
  vendorCode?: string | null;
  companyName?: string | null;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  gstNumber?: string | null;
  gstin?: string | null;
}

export interface SkippedDuplicateVendorRecord {
  rowNumber: number;
  vendorCode?: string;
  companyName: string;
  email: string;
  phone?: string;
  gstNumber?: string;
  reason: string;
  matchedAgainst: 'FILE' | 'EXISTING_VENDOR';
}

export interface VendorDuplicatePartitionResult {
  uniqueRecords: VendorMasterUploadRecord[];
  skippedDuplicates: SkippedDuplicateVendorRecord[];
}

export interface ExistingPoDedupeCandidate {
  poNumber?: string | null;
  poDate?: string | null;
  vendorCode?: string | null;
  vendorName?: string | null;
  vendorIdentifier?: string | null;
  itemDescription?: string | null;
  itemName?: string | null;
  specification?: string | null;
  specs?: string | null;
  quantity?: number | null;
  spend?: number | null;
  totalSpend?: number | null;
}

export interface PoDuplicatePartitionCandidate {
  record: PurchaseOrderLineItemRecord;
  rowNumber: number;
}

export interface SkippedDuplicatePoRecord {
  rowNumber: number;
  poNumber?: string;
  poDate?: string;
  vendorName: string;
  itemDescription: string;
  specification?: string;
  quantity?: number;
  spend?: number;
  reason: string;
  matchedAgainst: 'FILE' | 'EXISTING_PO';
}

export interface PoDuplicatePartitionResult {
  uniqueRecords: PurchaseOrderLineItemRecord[];
  skippedDuplicates: SkippedDuplicatePoRecord[];
}

export interface IngestionJobErrorDetail {
  rowNumber?: number;
  vendorCode?: string;
  companyName?: string;
  vendorName?: string;
  email?: string;
  phone?: string;
  gstNumber?: string;
  poNumber?: string;
  poDate?: string;
  itemDescription?: string;
  specification?: string;
  quantity?: number;
  spend?: number;
  status?: string;
  reason?: string;
  matchedAgainst?: 'FILE' | 'EXISTING_VENDOR' | 'EXISTING_PO';
}

export interface IngestionJobState {
  id: string;
  jobType: 'VENDOR_MASTER' | 'PO_DUMP' | 'AI_CATEGORY';
  fileName: string;
  status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'PARTIAL_FAILURE' | 'FAILED';
  totalRecords: number;
  uploadedRecords?: number;
  processedRecords: number;
  importedRecords: number;
  skippedRecords: number;
  failedRecords: number;
  errorMessage?: string | null;
  errorDetails?: IngestionJobErrorDetail[];
}

export interface VendorDedupeSummary {
  fileName: string;
  totalCount: number;
  skippedCount: number;
  isExcelOnly: boolean;
  allSkippedClientSide: boolean;
}

export interface PurchaseOrderLineItemRecord {
  id: string;
  poNumber: string;
  poDate: string;
  vendorIdentifier: string; // Matches vendor code, company name or email
  vendorName?: string;
  itemName: string;
  itemDescription?: string;
  specs?: string;
  specification?: string;
  quantity: number;
  unit: string;
  uom?: string;
  unitPrice: number;
  totalSpend: number;
  spend?: number;
  department?: string;
  category?: string;
  minorCategory?: string;
  categoryStatus?: 'MAPPED' | 'UNMAPPED';
}

export interface HistoricalPurchaseVendorRecord {
  id: string;
  vendorCode?: string;
  companyName: string;
  email: string;
  contactPerson?: string;
  phone: string;
  address: string;
  city?: string;
  state?: string;
  pincode?: string;
  gstNumber: string;
  vendorRatingScore?: number; // 0 to 100 (Optional)
  hasPoHistory: boolean; // True if PO line items were found in PO dump
  categoriesMappedByBuyer: boolean; // True if buyer mapped 1st & 2nd set categories from POs
  itemsSupplied: string[]; // List of items purchased in the past
  pastPoSpend?: string;
  poCount?: number;
  firstSetMajorCategory: string; // 1st Set: Primary Major Category
  secondSetMinorCategories: string[]; // 2nd Set: Minor Categories
  secondSetSecondaryMajors?: string[]; // 2nd Set: Secondary Major Categories
  isExistingInDatabase?: boolean;
}

export interface VendorUploadHistoryBatch {
  id?: string | number;
  fileName?: string;
  uploadedAt?: string;
  timestamp?: string;
  createdAt?: string;
  total?: number;
  imported?: number;
  duplicates?: number;
  failed?: number;
  onboardingFailed?: number;
  onboardingSkipped?: number;
  status?: string;
  role?: string;
  buyerId?: string;
  buyerEmail?: string;
  records?: Array<Record<string, unknown>> | null;
}

export interface VendorOwnershipShape {
  id?: string | null;
  isBuyerUploaded?: boolean | null;
  vendorCategory?: string | null;
  source?: string | null;
  buyerId?: string | null;
  buyerAccountId?: string | null;
  addedByBuyerCompany?: string | boolean | null;
  buyerEmail?: string | null;
  isProcucevNetwork?: boolean | null;
}

export interface IngestionFailedEmail {
  vendorId?: string;
  vendorName: string;
  email: string;
  template: string;
  reason: string;
}

export interface IngestionSummary {
  importedCount: number;
  totalProcessed: number;
  mappedCount: number;
  mappedEmailsSent: number;
  mappedEmailsQueued: number;
  unmappedCount: number;
  unmappedEmailsSent: number;
  unmappedEmailsQueued: number;
  failedEmailCount: number;
  failedEmails: IngestionFailedEmail[];
  skippedCount?: number;
  skipped?: Array<{ row: number; reason: string }>;
  period?: string;
  totalVendors?: number;
  overallStatus: 'COMPLETED' | 'COMPLETED_WITH_FAILURES' | 'FAILED';
}

// ==============================================================================
// VENDOR MASTER & PO DATA INGESTION (buyer module)
// ==============================================================================
// Contracts for /api/vendor-ingestion/*. Deliberately separate from the
// VendorMasterUploadRecord / PurchaseOrderLineItemRecord types above, which back
// the older client-side-only initial setup modal: those default every missing
// field to a plausible-looking value, whereas everything below is what the
// server actually stored and validated.

export type VendorIngestionHorizonType = 'LAST_1_YEAR' | 'LAST_2_YEARS' | 'LAST_3_YEARS' | 'CUSTOM';

export type VendorIngestionSessionStatus =
  | 'DRAFT'
  | 'VENDOR_MASTER_STORED'
  | 'PO_STORED'
  | 'JOINED'
  | 'AI_COMPLETED'
  | 'DISPATCHED';

export type VendorIngestionAiStatus = 'IDLE' | 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED';

export type VendorMappingStatus =
  | 'PENDING_REVIEW'
  | 'AI_MAPPED'
  | 'BUYER_APPROVED'
  | 'SELF_MAP_REQUIRED'
  | 'SELF_MAPPED'
  | 'REJECTED'
  | 'NEW_CATEGORY_SUGGESTION'
  | 'FAILED';

export type VendorMappingSource = 'AI' | 'BUYER' | 'SELF_MAPPED';

export type VendorAiProcessingStatus = 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED';

/** High >= 90, Medium >= 70, anything lower (or unstated) needs buyer review. */
export type VendorConfidenceBand = 'HIGH' | 'MEDIUM' | 'NEEDS_REVIEW';

export type VendorDispatchTemplate = 'CATEGORY_MAPPED' | 'SELF_MAP_REQUIRED' | 'GENERAL_ONBOARDING';

export type VendorEmailStatus = 'PENDING' | 'QUEUED' | 'SENT' | 'FAILED' | 'DELIVERED' | 'BOUNCED';

export type VendorCategoryReviewAction = 'APPROVE' | 'EDIT' | 'REJECT';

/** One ingestion run. `currentStep` and `status` are the server's authority. */
export interface VendorIngestionSession {
  id: string;
  organizationId: string;
  createdByUserId: string | null;
  createdByEmail: string | null;
  status: VendorIngestionSessionStatus;
  currentStep: number;
  horizonType: VendorIngestionHorizonType | null;
  horizonStart: string | null;
  horizonEnd: string | null;
  vendorMasterFileName: string | null;
  vendorMasterRowCount: number;
  poFileName: string | null;
  poRowCount: number;
  poInHorizonCount: number;
  poOutsideHorizonCount: number;
  matchedVendorCount: number;
  unmatchedVendorCount: number;
  aiStatus: VendorIngestionAiStatus;
  aiProcessedCount: number;
  aiTotalCount: number;
  aiFailedCount: number;
  aiStartedAt: string | null;
  aiCompletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A stored vendor-master row, as the server holds it. */
export interface VendorIngestionMasterRecord {
  id: string;
  sessionId: string;
  sourceRowNumber: number | null;
  vendorCode: string;
  companyName: string;
  normalizedName: string;
  contactPerson: string;
  email: string;
  phone: string;
  address: string;
  gstin: string;
  rating: number | null;
}

/** A row the server refused, with every reason it refused it. */
export interface VendorIngestionRejectedRow {
  rowNumber: number;
  errors: string[];
}

/** Result of one upload chunk. Invalid rows are reported, never dropped. */
export interface VendorMasterUploadResult {
  session: VendorIngestionSession;
  totalRows: number;
  validRows: number;
  storedRows: number;
  invalidRows: number;
  duplicateRows: number;
  totalStored: number;
  rejected: VendorIngestionRejectedRow[];
}

/** Result of one PO chunk, including the inside/outside-period split. */
export interface PoDumpUploadResult {
  session: VendorIngestionSession;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  insidePeriod: number;
  outsidePeriod: number;
  totalStored: number;
  rejected: VendorIngestionRejectedRow[];
}

/** How PO lines were attributed, by strategy. */
export interface VendorMatchCounts {
  byVendorCode: number;
  byGstin: number;
  byName: number;
  unmatched: number;
}

export interface VendorJoinMatchedVendor {
  vendorRecordId: string;
  vendorCode: string;
  companyName: string;
  poCount: number;
  poLineCount: number;
  totalSpend: number;
  purchasedItems: string[];
}

export interface VendorJoinSelfMapVendor {
  vendorRecordId: string;
  vendorCode: string;
  companyName: string;
  email: string;
  status: VendorMappingStatus;
}

/** PO spend for a vendor that is not in the vendor master at all. */
export interface UnmatchedPoVendor {
  vendorLabel: string;
  vendorCode: string;
  poLineCount: number;
  totalSpend: number;
}

export interface VendorPoJoinResult {
  session: VendorIngestionSession;
  totalVendors: number;
  matchedVendorCount: number;
  unmatchedVendorCount: number;
  matchCounts: VendorMatchCounts;
  unmatchedPoVendors: UnmatchedPoVendor[];
  matchedVendors: VendorJoinMatchedVendor[];
  selfMapVendors: VendorJoinSelfMapVendor[];
}

/** What the model proposed. Kept separate from the buyer's decision. */
export interface VendorAiSuggestion {
  majorCategory: string;
  minorCategories: string[];
  relevantProducts: string[];
  confidence: number | null;
  reason: string;
  model: string;
}

/**
 * One supplier's mapping row.
 *
 * `aiSuggestion` and `buyerMajorCategory`/`buyerMinorCategories` are both
 * present at once by design: approving or editing never overwrites the
 * recommendation, so the review trail stays readable. `finalMajorCategory` is the
 * one actually in force, computed by the server so the UI cannot pick differently.
 */
export interface VendorCategoryMapping {
  id: string;
  sessionId: string;
  vendorRecordId: string;
  vendorCode: string;
  companyName: string;
  email: string;
  vendorId: string | null;
  aiSuggestion: VendorAiSuggestion;
  buyerMajorCategory: string;
  buyerMinorCategories: string[];
  source: VendorMappingSource | null;
  status: VendorMappingStatus;
  processingStatus: VendorAiProcessingStatus;
  processingError: string;
  attemptCount: number;
  poCount: number;
  totalSpend: number;
  hasPoHistory: boolean;
  isNewCategorySuggestion: boolean;
  suggestedNewCategory: string;
  reviewedBy: string;
  reviewedAt: string | null;
  reviewAction: string | null;
  createdAt: string;
  updatedAt: string;
  confidenceBand: VendorConfidenceBand;
  finalMajorCategory: string;
  finalMinorCategories: string[];
}

export interface VendorMappingSummary {
  total: number;
  mapped: number;
  approved: number;
  pendingReview: number;
  selfMapRequired: number;
  selfMapped: number;
  rejected: number;
  newCategorySuggestions: number;
  failed: number;
  queued: number;
  processing: number;
  completed: number;
  highConfidence: number;
  mediumConfidence: number;
  lowConfidence: number;
}

export interface VendorMappingListResult {
  vendors: VendorCategoryMapping[];
  total: number;
  limit: number;
  offset: number;
  summary: VendorMappingSummary;
  confidenceBands: { HIGH_MIN: number; MEDIUM_MIN: number; REVIEW_THRESHOLD: number };
}

export interface VendorCategorizationOutcome {
  vendorRecordId: string;
  companyName: string;
  status: string;
  error: string | null;
}

/** One poll of the batched AI job. `done` is true once nothing is queued. */
export interface VendorCategorizationBatchResult {
  session: VendorIngestionSession;
  done: boolean;
  processedInBatch: number;
  outcomes: VendorCategorizationOutcome[];
  summary: VendorMappingSummary;
}

export interface VendorCategorySegment {
  majorCategory: string;
  vendorCount: number;
  totalSpend: number;
  companies: string[];
}

export interface VendorCategorySegmentation {
  categories: VendorCategorySegment[];
  selfMappingRequired: string[];
}

export interface VendorDispatchRecipient {
  vendorRecordId: string;
  mappingId: string;
  companyName: string;
  email: string;
  vendorCode: string;
  majorCategory: string;
  minorCategories: string[];
  status: VendorMappingStatus;
}

/** Preview separates who will be mailed from who is skipped as already sent. */
export interface VendorDispatchPreview {
  template: VendorDispatchTemplate;
  majorCategory: string;
  recipients: VendorDispatchRecipient[];
  sendable: VendorDispatchRecipient[];
  alreadySent: VendorDispatchRecipient[];
  warning: string | null;
}

export interface VendorEmailSummary {
  total: number;
  pending: number;
  queued: number;
  sent: number;
  failed: number;
  delivered: number;
  bounced: number;
}

export interface VendorDispatchRecord {
  id: string;
  sessionId: string;
  template: VendorDispatchTemplate;
  majorCategory: string;
  recipientCount: number;
  sentCount: number;
  failedCount: number;
  skippedCount: number;
  status: 'QUEUED' | 'COMPLETED' | 'PARTIAL' | 'FAILED';
  dispatchedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface VendorEmailLogEntry {
  id: string;
  dispatchId: string | null;
  vendorRecordId: string | null;
  recipientEmail: string;
  recipientName: string;
  template: VendorDispatchTemplate;
  majorCategory: string;
  status: VendorEmailStatus;
  attemptCount: number;
  messageId: string;
  detail: string;
  sentAt: string | null;
  createdAt: string;
}

export interface VendorDispatchSendResult {
  session: VendorIngestionSession;
  sent: number;
  failed: number;
  skipped: number;
  perRecipient: Array<{ email: string; companyName: string; status: string; detail?: string | null }>;
  emailSummary: VendorEmailSummary;
}

export interface VendorDispatchRetryResult {
  attempted: number;
  sent: number;
  failed: number;
  skipped: number;
  emailSummary: VendorEmailSummary;
}

export interface VendorDispatchStatusResult {
  dispatches: VendorDispatchRecord[];
  logs: VendorEmailLogEntry[];
  summary: VendorEmailSummary;
}

/** Module audit entry. old/new value is what makes a change reviewable. */
export interface VendorIngestionAuditEntry {
  id: string;
  sequence: number;
  sessionId: string | null;
  userEmail: string;
  action: string;
  entityType: string;
  entityId: string;
  oldValue: Record<string, unknown> | null;
  newValue: Record<string, unknown> | null;
  createdAt: string;
}

/** One AI attempt, including failures. The prompt is never returned. */
export interface VendorAiClassificationLogEntry {
  id: string;
  vendorRecordId: string | null;
  vendorCode: string;
  model: string;
  status: string;
  attempt: number;
  promptChars: number;
  poCount: number;
  durationMs: number;
  error: string;
  createdAt: string;
}

export interface VendorIngestionCategoryMaster {
  categories: MajorMinorCategory[];
  total: number;
  /** ORGANIZATION when the buyer's own master is used, PLATFORM_DEFAULT when the platform taxonomy is. */
  source: 'ORGANIZATION' | 'PLATFORM_DEFAULT';
}

/** Everything the wizard needs to rehydrate. `session` is null on first visit. */
export interface VendorIngestionResumeState {
  session: VendorIngestionSession | null;
  categoryMaster: MajorMinorCategory[];
  mappingSummary?: VendorMappingSummary;
  emailSummary?: VendorEmailSummary;
  poCounts?: { total: number; inHorizon: number; outsideHorizon: number };
  unlockedStep?: number;
}

/**
 * An approved mapping, read across every session.
 *
 * Consumed by the Vendor Summary screen so it can show the category a supplier is
 * genuinely empanelled under instead of guessing one from the company name.
 */
export interface ApprovedVendorMapping {
  vendorId: string | null;
  vendorRecordId: string;
  vendorCode: string;
  companyName: string;
  email: string;
  majorCategory: string;
  minorCategories: string[];
  source: VendorMappingSource | null;
  status: VendorMappingStatus;
  aiConfidence: number | null;
  confidenceBand: VendorConfidenceBand;
  aiReason: string;
  poCount: number;
  totalSpend: number;
  reviewedBy: string;
  reviewedAt: string | null;
}

// --- Client-side spreadsheet parsing -----------------------------------------

/** A parsed-and-validated Vendor Master row, before it is submitted. */
export interface ParsedVendorMasterRow {
  rowNumber: number;
  vendor: {
    vendorCode: string;
    companyName: string;
    contactPerson: string;
    email: string;
    phone: string;
    address: string;
    gstin: string;
    rating?: number;
  };
  isValid: boolean;
  errors: string[];
}

/** A parsed-and-validated PO line item, before it is submitted. */
export interface ParsedPoRow {
  rowNumber: number;
  line: {
    poNumber: string;
    poDate: string;
    vendorCode: string;
    vendorName: string;
    vendorGstin: string;
    itemDescription: string;
    specification: string;
    quantity: number;
    uom: string;
    spend: number;
    currency: string;
    department: string;
    materialCode: string;
    existingCategory: string;
    existingSubcategory: string;
  };
  isValid: boolean;
  errors: string[];
}

/** Outcome of reading a spreadsheet in the browser. Never throws. */
export interface ParseIngestionFileResult<TRow> {
  success: boolean;
  rows: TRow[];
  blankRowCount: number;
  missingColumns: string[];
  error?: string;
}

/** Progress of a chunked upload, reported after every chunk. */
export interface IngestionUploadProgress {
  chunksSent: number;
  totalChunks: number;
  rowsSubmitted: number;
  rowsStored: number;
  rowsRejected: number;
}

export interface VendorOnboardingEmailPayload {
  emailId: string;
  vendorId: string;
  vendorName: string;
  recipientEmail: string;
  contactPerson: string;
  buyerCompanyName: string;
  buyerContactName: string;
  buyerContactEmail: string;
  isExistingInDatabase: boolean;
  subject: string;
  username: string;
  authInstructions: string;
  profileUpdateInstructions: string;
  categoryUpdateInstructions: string;
  
  // Categorization status
  hasPoHistory: boolean;
  categoriesMappedByBuyer: boolean;
  unmappedSelfServiceMessage?: string;
  
  // Highlighted Assigned Categories by Buyer (1st Set Major & 2nd Set Minor Categories)
  assignedMajorCategory: string;
  assignedMinorCategories: string[];
  assignedSecondaryMajors?: string[];
  
  reminderScheduleNote: string;
  dispatchedAt: string;
  nextReminderDate: string;
  portalLoginUrl: string;
  shaSignature: string;
  reminderCount: number;
}

export interface VendorProfileReminderPayload {
  reminderId: string;
  vendorId: string;
  vendorName: string;
  recipientEmail: string;
  buyerCompanyName: string;
  buyerContactName: string;
  dayNumber: number; // 3, 6, 9, etc.
  subject: string;
  message: string;
  username: string;
  dispatchedAt: string;
  nextReminderDate: string;
  shaSignature: string;
}

export interface StandardRFQEmailPayload {
  emailId: string;
  rfqNumber: string;
  rfqTitle: string;
  sourcingMode: SourcingMode;
  sourcingModeName: string;
  sourcingModeCode: string;
  buyerCompany: string;
  buyerContactName: string;
  buyerContactEmail: string;
  buyerContactPhone: string;
  recipientVendorName: string;
  recipientContactPerson: string;
  recipientEmail: string;
  subject: string;
  matchedMajorCategory: string;
  matchedMinorCategories: string[];
  requisitionDate: string;
  submissionDeadline: string;
  targetDeliveryDate: string;
  deliveryLocation: string;
  paymentTerms: string;
  lineItems: Array<{
    itemNumber: number;
    itemName: string;
    technicalSpecs: string;
    quantity: number;
    unit: string;
    minorCategory: string;
    targetDate: string;
  }>;
  specialInstructions: string;
  complianceChecklist: string[];
  replyInstructions: string;
  replyToEmail: string;
  shaSignature: string;
  dispatchedAt: string;
}

export interface BuyerAccount {
  id: string;
  userId?: string;
  organizationId?: string | null;
  organizationName: string;
  brandName?: string;
  corporateEmail: string;
  contactPerson: string;
  contactDesignation?: string;
  mobileNumber: string;
  gstin: string;
  gstNumber?: string;
  gst?: string;
  panNumber?: string;
  cinNumber?: string;
  industrySector: string;
  sourcingMode: SourcingMode;
  subscriptionPlan: 'free_trial' | 'version_1' | 'version_2' | 'version_3' | 'unlimited';
  mode?: string | null;
  subscriptionMode?: string | null;
  billingDuration?: '6_months' | '12_months' | string | null;
  subscriptionTier?: string;
  remainingFreeRFQs: number;
  creditBalance?: number;
  available_credits?: number;
  trialActive?: boolean | number | string;
  trialDays?: number;
  trialStartDate?: string;
  trialEndDate?: string;
  trialMode?: string; trialTier?: string; trialModes?: string[];
  subscriptionStatus?: string; subscriptionExpiry?: string; expiresAt?: string;
  unlimitedRfqAccess?: boolean;
  unlimitedAccess?: boolean;
  accountSource: 'public_system' | 'web_registration' | 'enterprise_sso';
  sourceType?: 'Web App' | 'WhatsApp' | 'Email' | string;
  status: 'ACTIVE_VERIFIED' | 'PENDING_ALIGNMENT' | 'SYNCED_LEGACY' | 'PENDING_VERIFICATION' | 'PENDING_ONBOARDING' | 'PENDING' | 'REJECTED' | string;
  verificationStatus?: string;
  primaryPlantLocation: string;
  street?: string;
  streetAddress?: string;
  address1?: string;
  address?: string;
  registeredAddress?: string;
  city?: string;
  state?: string;
  pincode?: string;
  zip_code?: string;
  zipCode?: string;
  country?: string;
  pan?: string;
  supportedMajorCategories: string[];
  supportedMinorCategories?: string[];
  totalRFQsCreated: number;
  totalSpend: string;
  syncTimestamp: string;
  createdDate: string;
  
  // Historical purchase data ingestion & initial setup tracking
  initialSetupCompleted?: boolean;
  historicalDataPeriod?: '1_year' | '2_years' | '3_years';
  historicalVendorsCount?: number;
}

/** Database connection health, read from the top level of GET /api/db/status. */
export interface DBHealthStatus {
  isConfigured: boolean;
  isConnected: boolean;
  provider?: string;
  providerLabel?: string;
  poolStatus?: string;
  database?: string;
  latencyMs?: number;
  userCount?: number;
  vendorCount?: number;
  rfqCount?: number;
  errorMessage?: string;
  timestamp?: string;
  /** Records this server process holds in memory. It is a cache, not a separate count of the database. */
  loadedRecords?: {
    isLoadedFromDatabase?: boolean;
    buyerAccounts?: number;
    vendors?: number;
    rfqs?: number;
  };
}

/** Body of GET /api/db/status on success, or the error body when the request fails. */
export interface DBStatusResponse extends DBHealthStatus {
  success?: boolean;
  error?: string;
}

/** One line in the support chat widget. `notice` is text from the app itself, not from support. */
export interface SupportChatMessage {
  id: string;
  sender: 'user' | 'support' | 'notice';
  text: string;
  timestamp: string;
}

/** Body of POST /api/support-chat. `reply` is set only when the support service answered. */
export interface SupportChatResponse {
  success: boolean;
  status?: string;
  reply?: string | null;
  error?: string;
}

export interface EncryptedPayload {
  ciphertext: string;
  iv: string;
  authTag: string;
  salt?: string;
  algorithm: string;
  version: string;
  encoded?: string;
}

export interface AESEncryptionOptions {
  secretKey?: string;
  salt?: string;
  additionalData?: string;
  encoding?: 'hex' | 'base64';
}

export interface DecryptionResult<T = string> {
  success: boolean;
  data?: T;
  error?: string;
}

export interface CryptoHealthStatus {
  status: 'HEALTHY' | 'DEGRADED' | 'FAILED';
  algorithm: string;
  keyLengthBits: number;
  roundtripVerified: boolean;
  tamperDetectionVerified: boolean;
  timestamp: string;
}

// Authentication & Session Types
export interface UserSession {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  orgId: string;
  orgName: string;
  mobile?: string;
  passwordChangeRequired?: boolean;
  onboardingRequired?: boolean;
  /**
   * Buyers only. True once the buyer's organization has stored its vendor master.
   * The sign-in page opens the initial setup popup only while this is false.
   */
  vendorMasterUploaded?: boolean;
  authMethod?: 'PASSWORD' | 'EMAIL_OTP' | 'TEMP_PASSWORD' | 'INSTANT_DEMO';
  emailVerified?: boolean;
  verificationStatus?: string | null;
  mode?: string | null;
  subscriptionMode?: string | null;
}

export interface BuyerOnboardingPayload {
  emailOtp: string;
  mobile: string;
  mobileOtp: string;
  currentPassword: string;
  newPassword: string;
  companyName: string;
  contactName?: string;
  city?: string;
  state?: string;
  pincode?: string;
  address?: string;
  street?: string;
  gstin?: string;
  gstNumber?: string;
  pan?: string;
  panNumber?: string;
}

// ═══════════════════════════════════════════════════════════════════════
// RFQ Ingestion & Portfolio Summary Types
// ═══════════════════════════════════════════════════════════════════════

/** Why an ingested line item landed in its category, surfaced in the review grid. */
export type RFQClassificationStatus = 'AI_EXTRACTED' | 'DOMAIN_KEYWORD_MATCHED' | 'AI_CLASSIFIED' | 'DEFAULT';

/** Per-ingest breakdown returned by POST /api/rfqs/ingest. */
export interface RFQIngestionClassification {
  totalExtracted: number;
  accepted: number;
  duplicatesRemoved: number;
  needsReview: number;
  autoClassified: number;
}

/** Draft RFQ header + classified line items returned by POST /api/rfqs/ingest. */
export interface RFQIngestionDraft {
  title: string;
  category: string;
  majorCategory?: string;
  minorCategory?: string;
  targetDeliveryDate: string;
  /**
   * Overall value read off the document: a stated grand total, else the sum of
   * the priced line items. Null when the document carried no pricing at all, in
   * which case the buyer supplies the figure on the review step.
   */
  estimatedBudget: number | null;
  currency?: CurrencyCode;
  currencyName?: string;
  extractedEntities: ExtractedEntity[];
  source: RFQSource;
  sourceFileName?: string;
  sourceEmail?: string;
  deliveryLocation?: string;
  deliveryPincode?: string;
}

/** Why an AI extraction attempt did not yield line items. */
export type RFQExtractionReason =
  | 'NOT_CONFIGURED'
  | 'NO_CONTENT'
  | 'DOCUMENT_TOO_LARGE'
  | 'UNSUPPORTED_TYPE'
  | 'AI_FAILED'
  | 'QUOTA_EXCEEDED'
  | 'NO_ITEMS_FOUND'
  | 'NETWORK';

/** Outcome recorded against one message the autonomous gateway considered. */
export type EmailGatewayOutcome =
  | 'INGESTED'
  | 'SENDER_NOT_ALLOWED'
  | 'NO_LINE_ITEMS'
  | 'UNREADABLE'
  | 'FAILED';

/** One row of the gateway's ingestion ledger. */
export interface EmailGatewayLogEntry {
  message_id: string;
  rfq_id: string | null;
  rfq_number: string | null;
  from_address: string | null;
  subject: string | null;
  status: EmailGatewayOutcome;
  detail: string | null;
  processed_at: string;
}

/**
 * State of the autonomous mailbox watcher.
 *
 * Carries no credentials — only the account being watched, which the buyer needs
 * in order to know where to send requisitions.
 */
/** Gateway connection state, as reported by the server. */
export type EmailGatewayConnectionState =
  | 'ACTIVE_LISTENING'
  | 'CONNECTION_ERROR'
  | 'SWITCHED_OFF'
  | 'NOT_CONFIGURED';

export interface EmailGatewayStatus {
  enabled: boolean;
  configured: boolean;
  watching: boolean;
  connectionState: EmailGatewayConnectionState;
  /** The Procucev intake address buyers send their requisition TO. */
  gatewayAddress: string | null;
  /** IMAP account the backend collects from. Operational detail, not a destination. */
  mailboxUser: string | null;
  /** Mail older than this is never considered, so an existing backlog is left alone. */
  watchingSince: string;
  mailbox: string;
  host: string | null;
  pollIntervalMs: number;
  /** Empty means any sender that maps to a registered buyer account. */
  allowedSenders: string[];
  allowedDomains: string[];
  lastPollAt: string | null;
  lastPollDurationMs: number | null;
  lastConnectedAt: string | null;
  lastError: string | null;
  isPolling: boolean;
  counts: Partial<Record<EmailGatewayOutcome, number>>;
  recent: EmailGatewayLogEntry[];
  /** Status an ingested RFQ is parked in for review. */
  ingestedStatus: string;
}

/** Result of one mailbox check. */
export interface EmailGatewayPollResult {
  considered: number;
  ingested: number;
  pending: number;
}

export interface RFQEmailMetadata {
  messageId: string;
  subject: string;
  fromAddress: string;
  fromName: string;
  toAddress: string;
  sentAt: string | null;
  attachmentNames: string[];
}

/** Lossless 2D sheet grid parsed from an uploaded Excel/CSV workbook. */
export interface StructuredSpreadsheetSheet {
  name: string;
  rows: string[][];
  /** 0-based row indices within `rows` that were wide merged banner rows. */
  bannerRows?: number[];
  totalRows: number;
}

/** Structured workbook payload posted alongside documentText on Excel uploads. */
export interface StructuredSpreadsheetPayload {
  sheets: StructuredSpreadsheetSheet[];
  skippedHiddenSheets?: number;
}

/**
 * Document posted to POST /api/rfqs/extract. Spreadsheets are parsed into a
 * lossless 2D grid plus flattened text in the browser; PDFs and images travel
 * via R2 staging (`fileKey`) or base64 with their MIME type.
 */
export interface RFQExtractionRequest {
  fileName: string;
  documentText?: string;
  spreadsheetData?: StructuredSpreadsheetPayload;
  inlineData?: string;
  /** Preferred over inlineData for a binary document — see stageDocumentForExtraction. */
  fileKey?: string;
  mimeType?: string;
}

/** Which model produced the extraction, for display in the review step. */
export interface RFQExtractionMeta {
  model: string;
  extractionMethod?: string;
  durationMs?: number;
  deliveryDate?: string | null;
  majorCategory?: string | null;
  minorCategory?: string | null;
}

export interface RFQExtractionResult {
  success: boolean;
  data?: RFQIngestionDraft;
  classification?: RFQIngestionClassification;
  extraction?: RFQExtractionMeta;
  reason?: RFQExtractionReason;
  error?: string;
  /**
   * The actual underlying failure cause (model/key/parse error) when extraction
   * fails. Surfaced for debugging beneath the friendly `error` message; not every
   * failure carries one.
   */
  detail?: string;
}

/** Outcome of storing one supporting document. */
export interface RFQAttachmentResult {
  success: boolean;
  data?: RFQAttachment;
  error?: string;
}

export interface RFQIngestionResponse {
  success: boolean;
  data?: RFQIngestionDraft;
  classification?: RFQIngestionClassification;
  error?: string;
}

/** Multi-channel follow-up roll-up across the whole RFQ portfolio. */
export interface RFQPortfolioFollowUps {
  vendorsInvited: number;
  vendorsResponded: number;
  calls: number;
  callsConnected: number;
  whatsapp: number;
  whatsappRead: number;
  sms: number;
}

/** Aggregated portfolio metrics backing the buyer RFQ Summary screen. */
export interface RFQPortfolioSummary {
  totalRFQs: number;
  activeRFQs: number;
  awaitingQuotes: number;
  quotedRFQs?: number;
  readyRFQs?: number;
  firstQuoteRFQs?: number;
  multipleQuotesRFQs?: number;
  totalQuotesReceived: number;
  yourQuotesReceived?: number;
  procucevQuotesSourced?: number;
  totalLineItems?: number;
  totalBudget: number;
  averageQuotesPerRFQ: number;
  byStatus: Record<string, number>;
  bySourcingMode: Record<string, number>;
  bySource: Record<string, number>;
  followUps: RFQPortfolioFollowUps;
}

/** Result of one OTP channel as the server reports it. Only "sent" means a provider accepted the message. */
export type OtpChannelStatus = 'sent' | 'pending' | 'failed';

/** Per-channel outcome of an OTP request. */
export interface OtpDeliveryReport {
  email?: OtpChannelStatus;
  sms?: OtpChannelStatus;
}

export interface AuthResponse {
  success: boolean;
  message?: string;
  token?: string;
  user?: UserSession;
  error?: string;
  code?: string;
  requiresVerification?: boolean;
  expiresInSeconds?: number;
  passwordChangeRequired?: boolean;
  /** Present on a successful OTP request: the email and SMS channel outcomes. */
  delivery?: OtpDeliveryReport;
}

export interface LoginCredentials {
  email: string;
  /** Registered mobile number, verified alongside the password at sign-in. */
  mobile?: string;
  password?: string;
  code?: string;
  role?: UserRole;
}

export interface OtpRequestPayload {
  email: string;
  /** Registered mobile number the code is issued against. */
  mobile: string;
  roleHint?: UserRole;
  isRegistration?: boolean;
}

export interface OtpVerifyPayload {
  email: string;
  code: string;
  /** Must match the mobile number the code was requested with. */
  mobile: string;
}

export interface RegisterPayload {
  name: string;
  email: string;
  password?: string;
  mobile?: string;
  role?: UserRole;
  orgName?: string;
  street?: string;
  streetAddress?: string;
  address?: string;
  registeredAddress?: string;
  city?: string;
  state?: string;
  pincode?: string;
  country?: string;
  gstin?: string;
  gstNumber?: string;
  pan?: string;
  panNumber?: string;
  emailOtp?: string;
  mobileOtp?: string;
  code?: string;
}


// ═══════════════════════════════════════════════════════════════════════
// Sidebar Dashboard Navigation Types (Role Workspace Shell)
// ═══════════════════════════════════════════════════════════════════════

export type SidebarIconKey =
  | 'Building2'
  | 'LayoutDashboard'
  | 'SlidersHorizontal'
  | 'Truck'
  | 'Cpu'
  | 'Layers'
  | 'Sparkles'
  | 'Kanban'
  | 'TrendingUp'
  | 'FileSpreadsheet'
  | 'FileCheck'
  | 'ShieldCheck'
  | 'Server'
  | 'Award'
  | 'ClipboardList'
  | 'Database'
  | 'Receipt'
  | 'Mail'
  | 'MessageSquare';

export interface SidebarNavItem {
  /** Active screen key consumed by the screen switchboard */
  id: string;
  /** Full screen reference used for accessible names (e.g. "Screen 1.1") */
  screenTag?: string;
  /** Compact screen reference rendered as a sidebar badge (e.g. "1.1") */
  shortTag?: string;
  label: string;
  description: string;
  icon: SidebarIconKey;
  /** Section heading key the item is grouped under */
  group: string;
  /** Render directly at the top of the sidebar outside collapsible sections */
  standalone?: boolean;
  /** Application URL this module is served at, e.g. "/buyer/command-center" */
  route: string;
}

export interface RoleWorkspaceMeta {
  accentText: string;
  accentActive: string;
  accentRing: string;
}

export interface RoleNavigationProps {
  /** Optional sign-out handler rendered in the rail footer. */
  onLogout?: () => void;
}

// ── Public Vendor Directory ────────────────────────────────────────────────────

/**
 * Publicly visible vendor profile.
 * Excludes sensitive internal credentials; all industrial & compliance fields
 * are present. PAN is partially masked by the backend before delivery.
 */
export interface PublicVendor {
  id: string | null;
  name: string;
  brandName?: string | null;
  email?: string | null;
  phone?: string | null;
  contactPerson?: string | null;
  contactDesignation?: string | null;
  website?: string | null;
  majorCategory: string;
  minorCategories: string[];
  products?: string[];
  location?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
  country?: string | null;
  factoryAddress?: string | null;
  gstin?: string | null;
  pan?: string | null;
  msme?: string | null;
  orgType?: string | null;
  annualTurnover?: string | null;
  status?: string | null;
  rating?: number | null;
  isVerified?: boolean;
  isProcucevNetwork?: boolean;
  createdAt?: string | null;
}

/** Paginated public vendor API response */
export interface PublicVendorPageResult {
  success: boolean;
  data: PublicVendor[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  error?: string;
  sessionExpired?: boolean;
}

/** Search & filter state for the Public Vendor Directory page */
export interface PublicVendorFilterState {
  search: string;
  category: string;
  state: string;
  minRating: number;
  verifiedOnly: boolean;
  page: number;
  pageSize: number;
}

/** Dynamic filter options returned from the public vendor directory API */
export interface PublicVendorFilterOptions {
  categories: string[];
  states: string[];
}

/** Session record stored in client storage for authorized vendor directory access */
/** Authorized user details for a Vendor Directory session */
export interface VendorDirectoryUser {
  id?: string;
  uuid?: string;
  email: string;
  name?: string;
  role: string;
}

/** Session record stored in client storage for authorized vendor directory access */
export interface VendorDirectoryAuthSession {
  token: string;
  sessionId?: string;
  expiresAt: number;
  lastActivityAt?: number;
  authenticated: boolean;
  user?: VendorDirectoryUser;
}

/** Result returned by the vendor directory authentication client */
export interface VendorDirectoryAuthResult {
  success: boolean;
  error?: string;
  message?: string;
  token?: string;
  sessionId?: string;
  expiresAt?: number | string;
  user?: VendorDirectoryUser;
}



// ==============================================================================
// ACTION CENTER: TICKETS, APPROVALS, SCORECARD TYPES
// ==============================================================================

export type ActionCenterTabKey =
  | 'tasks'
  | 'tickets'
  | 'approvals'
  | 'scorecard'
  | 'buyers'
  | 'sellers'
  | 'registrations'
  | 'payment_dues'
  | 'document_vault'
  | 'vendor_evaluation_360'
  | 'login_logs';

export interface VendorEvaluation360Document {
  id: string;
  documentName: string;
  fileName: string;
  fileSize?: number | null;
  mimeType?: string | null;
  category?: string | null;
  fileUrl?: string | null;
  description?: string | null;
  uploadedBy?: string | null;
  uploadedAt?: string | null;
  source: 'seller_dossier' | 'buyer_upload' | 'evaluation' | 'vendor_upload_history';
  verified?: boolean;
  records?: Record<string, unknown>[];
}

export interface VendorEvaluation360Record {
  id: string;
  vendorId: string | null;
  vendorCode: string | null;
  vendorName: string;
  contactPerson: string | null;
  vendorEmail: string | null;
  vendorPhone: string | null;
  majorCategory: string | null;
  minorCategories: string[];
  gstin: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
  location: string | null;
  rating: number | null;
  vendorSource: string | null;
  vendorStatus: string | null;
  buyerId: string | null;
  buyerName: string | null;
  buyerCompanyName: string | null;
  buyerEmail: string | null;
  buyerPhone: string | null;
  evaluationNotes: string | null;
  hasEvaluation: boolean;
  evaluationStatus: 'COMPLETED' | 'PENDING';
  evaluationGradeStatus: string | null;
  overallScore: number | null;
  evaluation: VendorEvaluationRecord | null;
  documents: VendorEvaluation360Document[];
  documentsCount: number;
  requestedAt: string | null;
  evaluatedAt: string | null;
  vendorCreatedAt: string | null;
  latestActivityAt: string | null;
  evidenceRun?: import('./evaluationRubric').EvaluationAnalysisRun | null;
  verifiedOverallScore?: number | null;
  indicatorScoreFoundOnly?: number | null;
  evidenceCoveragePct?: number | null;
  identityStatus?: 'MATCHED' | 'PARTIAL_MATCH' | 'MISMATCH' | 'NOT_FOUND_IN_DOC' | null;
  contradictionCount?: number;
  conflictCount?: number;
  securityFlags?: string[];
  manualReviewRequired?: boolean;
  rubricVersion?: string | null;
  promptVersion?: string | null;
  run_id?: string;
  run_ids?: string[];
}

export interface VendorEvaluation360Summary {
  total: number;
  completed: number;
  pending: number;
  pendingReview?: number;
  withDocuments: number;
  avgScore: number | null;
}

export interface VendorEvaluation360FilterParams {
  search?: string;
  status?: 'all' | 'completed' | 'pending';
  startDate?: string;
  endDate?: string;
  limit?: number;
}

export type LoginLogUserType = 'buyer' | 'vendor' | 'category_manager';
export type LoginLogStatus = 'ACTIVE' | 'LOGGED_OUT' | 'TIMED_OUT';

export interface LoginLogEntry {
  id: string;
  userId?: string;
  userName: string;
  email: string;
  phoneNumber: string;
  companyName: string;
  userType: LoginLogUserType;
  loginAt: string;
  logoutAt?: string | null;
  durationSeconds?: number;
  status: LoginLogStatus;
  ipAddress?: string;
  deviceInfo?: string;
  location?: string;
  userAgent?: string;
  createdAt: string;
}

export interface LoginLogsSummary {
  totalToday: number;
  activeNow: number;
  buyerLogins: number;
  sellerLogins: number;
  avgDurationMinutes: number;
  todayPeakHour?: string;
}

export interface LoginLogsFilterParams {
  userType?: 'all' | 'buyer' | 'vendor' | 'category_manager';
  status?: 'all' | 'ACTIVE' | 'LOGGED_OUT' | 'TIMED_OUT';
  search?: string;
  startDate?: string;
  endDate?: string;
  dateRangePreset?: 'all' | 'today' | 'yesterday' | 'last7' | 'last30' | 'custom';
  page?: number;
  limit?: number;
}

export type ActionCenterCommChannel = 'EMAIL' | 'SMS' | 'BOTH';

export interface ActionCenterAttachment {
  id: string;
  documentName: string;
  fileName: string;
  fileSize?: number;
  fileUrl?: string;
  mimeType?: string;
  category?: string;
}

export interface DocumentVaultItem {
  id: string;
  documentName: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  category: string;
  fileUrl?: string;
  description?: string;
  uploadedBy?: string;
  isActive: boolean;
  createdAt: string;
  updatedAt?: string;
  accountType?: 'buyer' | 'seller' | 'vault';
  accountId?: string;
}

export interface DocumentVaultSummary {
  totalDocuments: number;
  activeDocuments: number;
  totalSizeBytes: number;
  categoriesCount: number;
}

export type ActionCenterEntityType =
  | 'internal_task'
  | 'ticket'
  | 'approval'
  | 'buyer_dossier'
  | 'supplier_dossier'
  | 'payment_due'
  | 'registration'
  | 'general';

export type ActionCenterDeliveryStatus =
  | 'Pending'
  | 'Dispatched'
  | 'Delivered'
  | 'Failed'
  | 'Acknowledged';

export interface ActionCenterCommunicationPayload {
  entityType: ActionCenterEntityType;
  entityId: string;
  channel: ActionCenterCommChannel;
  recipientEmail?: string;
  recipientPhone?: string;
  recipientName?: string;
  subject?: string;
  message: string;
  linkUrl?: string;
  notes?: string;
  scenarioId?: string;
  attachments?: ActionCenterAttachment[];
  scheduleFollowup?: {
    dueDate: string;
    priority: 'Critical' | 'High' | 'Medium' | 'Low';
    assigneeId?: string;
    assigneeName?: string;
    notes?: string;
  };
}

export interface ActionCenterCommunicationRecord {
  id: string;
  accountId: string;
  accountType: string;
  channel: string;
  recipient: string;
  subject: string;
  message: string;
  notificationStatus: string;
  deliveryStatus: ActionCenterDeliveryStatus;
  acknowledgementStatus: string;
  communicatedBy: string;
  sentAt?: string;
  acknowledgedAt?: string | null;
  acknowledgedBy?: string | null;
  notes?: string;
  metadata?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
}

export interface ActionCenterCommunicationResult {
  success: boolean;
  queued?: boolean;
  message?: string;
  error?: string;
  communication?: ActionCenterCommunicationRecord;
  emailResult?: { success: boolean; queued?: boolean; recipient?: string; error?: string };
  smsResult?: { success: boolean; queued?: boolean; messageId?: string; recipient?: string; throttled?: boolean; error?: string };
  completedTask?: { id: string; [key: string]: unknown } | null;
  followupTask?: { id: string; [key: string]: unknown } | null;
  followupError?: string | null;
}

export type TicketPriority = 'Critical' | 'High' | 'Medium' | 'Low';
export type TicketStatus = 'Pending' | 'In Progress' | 'Escalated' | 'Completed';

export interface TicketActivity {
  id: string;
  ticket_id: string;
  action_type: string;
  actor_id?: string | null;
  actor_name?: string | null;
  from_value?: string | null;
  to_value?: string | null;
  comment?: string | null;
  metadata?: Record<string, unknown>;
  created_at: string;
}

export interface Ticket {
  id: string;
  ticket_number: string;
  subject: string;
  description?: string;
  status: TicketStatus;
  priority: TicketPriority;
  category: string;
  project?: string;
  customer_id?: string;
  customer_name?: string;
  customer_email?: string;
  customer_phone?: string;
  assigned_to_user_id?: string;
  assigned_to_name?: string;
  assigned_team?: string;
  created_by_user_id?: string;
  created_by_name?: string;
  last_edited_by_name?: string;
  resolved_by_name?: string;
  sla_hours?: number;
  due_date?: string;
  resolved_at?: string;
  resolution_notes?: string;
  escalation_level?: number;
  escalated_to?: string;
  escalation_reason?: string;
  attachments?: Array<{ name: string; url?: string; size?: number }>;
  activities?: TicketActivity[];
  created_at: string;
  updated_at: string;
}

export interface TicketSummary {
  total: number;
  pending: number;
  inProgress: number;
  escalated: number;
  completed: number;
  criticalCount: number;
}

export interface TicketFilterParams {
  search?: string;
  status?: string;
  priority?: string;
  category?: string;
  project?: string;
  assignedTo?: string;
  dateFrom?: string;
  dateTo?: string;
  limit?: number;
  offset?: number;
}

export interface ApprovalHistoryItem {
  action: string;
  actor_name: string;
  actor_role?: string;
  timestamp: string;
  remarks?: string;
}

export interface ApprovalAttachmentItem {
  name: string;
  url?: string;
  size?: number;
}

export interface ApprovalRequest {
  id: string;
  request_number: string;
  module: string;
  request_type?: string;
  project: string;
  applicant_name: string;
  applicant_email: string;
  value_impact: string;
  amount?: number;
  quantity?: number;
  available_balance?: number;
  maker_name: string;
  maker_role: string;
  assigned_approver?: string;
  status: 'Pending' | 'Approved' | 'Rejected';
  details?: string;
  approver_name?: string;
  approver_remarks?: string;
  history?: ApprovalHistoryItem[];
  attachments?: ApprovalAttachmentItem[];
  internal_task_id?: string;
  buyer_id?: string;
  seller_id?: string;
  raw?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export type ApprovalTableColumnKey =
  | 'request_id'
  | 'request_type'
  | 'requested_by'
  | 'project_account'
  | 'amount_quantity'
  | 'request_date'
  | 'assigned_approver'
  | 'status'
  | 'actions';

export interface ApprovalTableColumnConfig {
  key: ApprovalTableColumnKey;
  label: string;
  visible: boolean;
  locked?: boolean;
  order: number;
}

export type ApprovalTabKey = 'all' | 'pending' | 'approved' | 'rejected' | 'my_approvals';

export interface ApprovalSummary {
  pending: number;
  approved: number;
  rejected: number;
  total: number;
}

export interface ScorecardOperationsPillar {
  tasksCompleted: number | null;
  tasksAssigned: number | null;
  taskCompletionRate: number | null;
  ticketsCompleted: number | null;
  ticketsAssigned: number | null;
  ticketResolutionRate: number | null;
  registrations: number | null;
  registrationsTarget: number | null;
  registrationRate: number | null;
  siteVisits: number | null;
  siteVisitsPlanned: number | null;
  siteVisitRate: number | null;
}

export interface ScorecardRevenuePillar {
  duesCollected: number | null;
  totalDues: number | null;
  pendingDues: number | null;
  collectionPercentage: number | null;
  loansDisbursed: number | null;
  loansTarget: number | null;
  loanDisbursementRate: number | null;
  loanRealized: number | null;
  loanRealizedTarget: number | null;
  loanRealizationRate: number | null;
}

export interface ScorecardSalesPillar {
  leadsContacted: number | null;
  leadsTarget: number | null;
  leadContactRate: number | null;
  leadToVisitRate: number | null;
  visitToDealRate: number | null;
  dealsClosed: number | null;
  dealsTarget: number | null;
  dealAchievementRate: number | null;
}

export interface ScorecardCandidate {
  id: string;
  name: string;
  role: string | null;
  email: string | null;
  removedDefault?: boolean;
}

export interface ScorecardRosterMeta {
  defaultCount: number;
  hiddenCount: number;
  addedCount: number;
}

export interface TeamScorecardRow {
  rank: number | null;
  id: string;
  name: string;
  role: string | null;
  email: string | null;
  project: string | null;
  source?: 'default' | 'added';
  operations: {
    tasksCompleted: number | null;
    tasksAssigned: number | null;
    taskCompletionRate: number | null;
    ticketsResolved: number | null;
    ticketsAssigned: number | null;
    ticketResolutionRate: number | null;
    registrationsCompleted: number | null;
    registrationsTarget: number | null;
    registrationAchievementRate: number | null;
    siteVisitsCompleted: number | null;
    siteVisitsPlanned: number | null;
    siteVisitAchievementRate: number | null;
  };
  revenue: {
    totalDues: number | null;
    duesCollected: number | null;
    pendingDues: number | null;
    collectionPercentage: number | null;
    loansDisbursed: number | null;
    loansTarget: number | null;
    loanDisbursementRate: number | null;
    loanAmountRealized: number | null;
    loanRealizedTarget: number | null;
    loanRealizationRate: number | null;
  };
  sales: {
    leadsContacted: number | null;
    leadsTarget: number | null;
    leadContactRate: number | null;
    leadToVisitRate: number | null;
    visitToDealRate: number | null;
    dealsClosed: number | null;
    dealsTarget: number | null;
    dealAchievementRate: number | null;
  };
  score: number | null;
  performanceStatus: 'On Track' | 'Average' | 'Needs Focus' | null;
}

export interface ScorecardData {
  dateRange: { startDate: string; endDate: string; label: string };
  period: string;
  project: string;
  pillar: string;
  executiveId?: string | null;
  pillarSummary: {
    operations: ScorecardOperationsPillar;
    revenue: ScorecardRevenuePillar;
    sales: ScorecardSalesPillar;
  };
  teamScores: TeamScorecardRow[];
  availableCandidates?: ScorecardCandidate[];
  rosterMeta?: ScorecardRosterMeta;
}


// ==============================================================================
// ACTION CENTER: PAYMENT DUES (LOW CREDIT MONITORING)
// ==============================================================================

export type PaymentDuesAccountType = 'buyer' | 'seller';

export type PaymentDuesAcknowledgementStatus =
  | 'Not Notified'
  | 'Notification Sent'
  | 'Delivery Pending'
  | 'Delivered'
  | 'Acknowledgement Pending'
  | 'Acknowledged'
  | 'Failed';

export type PaymentDuesChannel = 'email' | 'message' | 'whatsapp';

export interface PaymentDuesCommunication {
  id: string;
  accountId: string;
  accountType: PaymentDuesAccountType;
  channel: PaymentDuesChannel;
  recipient: string;
  subject?: string;
  message: string;
  notificationStatus: string;
  deliveryStatus: string;
  acknowledgementStatus: PaymentDuesAcknowledgementStatus;
  communicatedBy: string;
  sentAt: string;
  acknowledgedAt?: string | null;
  acknowledgedBy?: string | null;
  notes?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentDuesAccount {
  accountId: string;
  accountType: PaymentDuesAccountType;
  companyName: string;
  contactPerson: string;
  email: string;
  phoneNumber: string;
  availableCredits: number;
  totalCredits: number;
  creditsUsed: number;
  accountStatus: string;
  registrationDate: string;
  lastActivity: string;
  assignedExecutive: string;
  lastNotification?: string | null;
  notificationChannel?: string;
  acknowledgementStatus: PaymentDuesAcknowledgementStatus;
  deliveryStatus?: string;
  notificationStatus?: string;
  rawRecord?: Record<string, unknown>;
}

export interface PaymentDuesSummary {
  totalLowCreditAccounts: number;
  totalBuyers: number;
  totalSellers: number;
  zeroCredits: number;
  oneToTwoCredits: number;
  acknowledgementPending: number;
}

export type PaymentDuesColumnKey =
  | 'accountId'
  | 'accountType'
  | 'companyName'
  | 'contactPerson'
  | 'email'
  | 'phoneNumber'
  | 'availableCredits'
  | 'totalCredits'
  | 'creditsUsed'
  | 'accountStatus'
  | 'registrationDate'
  | 'lastActivity'
  | 'assignedExecutive'
  | 'lastNotification'
  | 'notificationChannel'
  | 'acknowledgementStatus'
  | 'actions';

export interface PaymentDuesColumnConfig {
  key: PaymentDuesColumnKey;
  label: string;
  visible: boolean;
  required?: boolean;
}

export interface PaymentDuesFilterParams {
  search?: string;
  accountType?: 'all' | 'buyer' | 'seller';
  credits?: 'all' | '0' | '1-2';
  acknowledgementStatus?: string;
  accountStatus?: string;
  assignedExecutive?: string;
  notificationChannel?: string;
  sortBy?: PaymentDuesColumnKey;
  sortOrder?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}


export type BuyerDirectoryColumnKey =
  | 'organizationName'
  | 'contactPerson'
  | 'corporateEmail'
  | 'mobileNumber'
  | 'location'
  | 'sourcingMode'
  | 'subscriptionPlan'
  | 'totalRFQsCreated'
  | 'remainingFreeRFQs'
  | 'totalSpend'
  | 'status'
  | 'createdDate'
  | 'sourceType'
  | 'actions';

export interface BuyerDirectoryColumnConfig {
  key: BuyerDirectoryColumnKey;
  label: string;
  visible: boolean;
  required?: boolean;
}


// --- Buyer Profile 360° Dossier Types ------------------------------------------

export interface BuyerCreditSummary {
  totalCreditsAllocated: number;
  totalCreditsConsumed: number;
  remainingFreeCredits: number;
  purchasedCredits: number;
  adjustedCredits: number;
  currentEntitlementMode: string;
  currentSubscriptionPlan: string;
  trialActive?: boolean | number | string;
  trialDays?: number;
  trialStartDate?: string;
  trialEndDate?: string;
  trialMode?: string; trialTier?: string; trialModes?: string[];
  subscriptionStatus?: string; subscriptionExpiry?: string; expiresAt?: string;
}

export interface BuyerCreditTransaction {
  id: string;
  transactionId: string;
  transactionDate: string;
  transactionType: string;
  creditSource: string;
  creditsAdded: number;
  creditsConsumed: number;
  previousBalance: number;
  updatedBalance: number;
  relatedRfqId?: string | null;
  paymentReference?: string | null;
  status: string;
  description: string;
  notes?: string;
}

export interface BuyerCommunicationItem {
  id: string;
  accountId: string;
  accountType?: string;
  channel: 'EMAIL' | 'SMS' | 'WHATSAPP' | 'CALL' | 'SYSTEM_NOTIFICATION';
  subject?: string | null;
  sender?: string | null;
  recipient: string;
  message: string;
  preview?: string;
  deliveryStatus: string;
  notificationStatus?: string;
  acknowledgementStatus?: string;
  sentAt: string;
  direction?: 'INCOMING' | 'OUTGOING';
  attachments?: Array<{ name: string; url: string; size?: number }>;
  duration?: string;
  notes?: string;
  callOutcome?: string;
  nextFollowupDate?: string;
  followupPriority?: string;
  followupNotes?: string;
}

export interface RecordCommunicationPayload {
  channel: 'EMAIL' | 'SMS' | 'WHATSAPP' | 'CALL' | string;
  recipient?: string;
  subject?: string;
  message: string;
  notes?: string;
  metadata?: Record<string, unknown>;
  callOutcome?: string;
  duration?: string;
  nextFollowupDate?: string;
  followupPriority?: 'Low' | 'Medium' | 'High' | 'Critical';
  followupAssigneeId?: string;
  followupAssigneeName?: string;
  followupNotes?: string;
  scenarioId?: string;
  attachments?: ActionCenterAttachment[];
}

export interface BuyerPaymentSummary {
  totalAmountPaid: number;
  totalSuccessfulPayments: number;
  pendingPayments: number;
  failedPayments: number;
  totalRefundedAmount: number;
}

export interface BuyerPaymentTransaction {
  id: string;
  paymentId: string;
  invoiceNo: string;
  invoiceNumber?: string;
  transactionDate: string;
  date?: string;
  description: string;
  subscriptionPlan: string;
  sourcingMode?: string | null;
  approvalStatus?: string;
  amount: number;
  currency: string;
  gateway: string;
  paymentMethod: string;
  status: string;
  gatewayRef?: string;
  receiptUrl?: string;
  proofFileName?: string | null;
  initiatedBy?: string | null;
  approvedBy?: string | null;
  remarks?: string | null;
}

export interface AccountDocument {
  id: string;
  accountType: 'buyer' | 'seller';
  accountId: string;
  documentName: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  category: string;
  fileUrl: string;
  description?: string;
  uploadedBy: string;
  uploadDate: string;
  createdAt?: string;
  updatedAt?: string;
  isActive?: boolean;
  sourceWorkflow?: string;
}

// --- Seller Directory & Supplier 360° Dossier Types -----------------------------

export type SellerDirectoryColumnKey =
  | 'supplierName'
  | 'contactPerson'
  | 'email'
  | 'phone'
  | 'location'
  | 'deliveryLocation'
  | 'category'
  | 'lastLogin'
  | 'rating'
  | 'score360'
  | 'credits'
  | 'status'
  | 'registrationDate'
  | 'actions';

export interface SellerDirectoryColumnConfig {
  key: SellerDirectoryColumnKey;
  label: string;
  visible: boolean;
  required?: boolean;
}

export interface SupplierCreditSummary {
  totalCreditsAllocated: number;
  totalCreditsConsumed: number;
  remainingFreeCredits: number;
  purchasedCredits: number;
  adjustedCredits: number;
  currentCreditBalance: number;
  isSubscribed: boolean;
  isUnlimited?: boolean;
  subscriptionPlan: string;
}

export interface SupplierCreditTransaction {
  id: string;
  transactionId: string;
  transactionDate: string;
  transactionType: string;
  creditSource: string;
  creditsAdded: number;
  creditsConsumed: number;
  previousBalance: number;
  updatedBalance: number;
  relatedRfqId?: string | null;
  paymentReference?: string | null;
  status: string;
  description: string;
  notes?: string;
}

export interface SupplierCommunicationItem {
  id: string;
  accountId: string;
  accountType?: string;
  channel: 'EMAIL' | 'SMS' | 'WHATSAPP' | 'CALL' | 'SYSTEM_NOTIFICATION';
  subject?: string | null;
  sender?: string | null;
  recipient: string;
  message: string;
  preview?: string;
  deliveryStatus: string;
  notificationStatus?: string;
  acknowledgementStatus?: string;
  sentAt: string;
  direction?: 'INCOMING' | 'OUTGOING';
  attachments?: Array<{ name: string; url: string; size?: number }>;
  duration?: string;
  notes?: string;
  callOutcome?: string;
  nextFollowupDate?: string;
  followupPriority?: string;
  followupNotes?: string;
}

export interface SupplierPaymentSummary {
  totalAmountPaid: number;
  totalSuccessfulPayments: number;
  pendingPayments: number;
  failedPayments: number;
  totalRefundedAmount: number;
}

export interface SupplierPaymentTransaction {
  id: string;
  paymentId: string;
  invoiceNo: string;
  invoiceNumber?: string;
  transactionDate: string;
  date?: string;
  description: string;
  subscriptionPlan: string;
  sourcingMode?: string | null;
  approvalStatus?: string;
  amount: number;
  currency: string;
  gateway: string;
  paymentMethod: string;
  status: string;
  gatewayRef?: string;
  receiptUrl?: string;
  proofFileName?: string | null;
  initiatedBy?: string | null;
  approvedBy?: string | null;
  remarks?: string | null;
}

export interface BuyerUploadedVendorItem {
  id: string;
  name: string;
  companyName: string;
  contactPerson: string;
  email: string;
  phone: string;
  createdAt: string;
  status: string;
  majorCategory?: string;
  minorCategories?: string[];
  location?: string;
  city?: string;
  state?: string;
  pincode?: string;
  source?: string;
  rating?: number;
  score?: number;
  gstin?: string;
  pan?: string;
  [key: string]: unknown;
}

export interface SellerBuyerUploadItem {
  id: string;
  name: string;
  companyName: string;
  contactPerson: string;
  email: string;
  phone: string;
  uploadDate: string;
  status: string;
  sourcingMode?: string;
  subscriptionPlan?: string;
  location?: string;
  [key: string]: unknown;
}

export interface SellerActiveRFQItem {
  id: string;
  rfqNumber: string;
  title: string;
  category: string;
  procurementCategory?: string;
  buyerCompanyName: string;
  buyerCompany?: string;
  buyerName?: string;
  location: string;
  publishedDate: string;
  closingDate?: string;
  status: string;
  budget?: number;
  sourcingMode?: string;
  extractedEntities?: ExtractedEntity[];
  lineItems?: unknown[];
  description?: string;
  [key: string]: unknown;
}



export type RegistrationColumnKey =
  | 'userName'
  | 'clientType'
  | 'companyName'
  | 'phoneNumber'
  | 'userEmail'
  | 'regDate'
  | 'status'
  | 'sourceType'
  | 'actions';

export interface RegistrationColumnConfig {
  key: RegistrationColumnKey;
  label: string;
  visible: boolean;
  required?: boolean;
}

export interface RegisteredClient {
  id: string;
  userName: string;
  companyName: string;
  phoneNumber: string;
  userEmail: string;
  regDate: string;
  status: 'Accepted' | 'New' | 'Rejected' | 'Pending';
  sourceType: 'Web App' | 'WhatsApp' | 'Email';
  isApproved?: boolean;
  remarks?: string;
  clientType?: 'Buyer' | 'Seller';
}


export interface InternalTeamMember {
  id: string;
  name: string;
  role: string;
  email: string;
  project?: string;
}


// ==============================================================================
// ACTION CENTER: INTERNAL TASKS MODULE TYPES
// ==============================================================================

export type InternalTaskCategory =
  | 'CALL_TASK'
  | 'EMAIL_TASK'
  | 'SMS_TASK'
  | 'DEMO_SCHEDULE'
  | 'CREDIT_MANAGEMENT'
  | 'SITE_VISITING_MEETING_CLIENTS'
  | 'INTERNAL_OPERATIONS'
  | 'COMMUNICATION'
  | 'DEMO_SCHEDULING'
  | 'BUSINESS_DEVELOPMENT'
  | 'ONBOARDING';

export type InternalTaskStatus =
  | 'Open'
  | 'Pending'
  | 'Closed'
  | 'open'
  | 'pending'
  | 'closed'
  | 'New'
  | 'Assigned'
  | 'In Progress'
  | 'Pending Approval'
  | 'Completed'
  | 'Rejected'
  | 'Cancelled'
  | 'Blocked'
  | 'Escalated';

export type InternalTaskPriority = 'Low' | 'Medium' | 'High' | 'Critical';

export type DemoStatus = 'Scheduled' | 'Completed' | 'Rescheduled' | 'Cancelled';

export type CreditAccountType = 'BUYER' | 'SELLER';

export interface InternalTaskAttachment {
  name: string;
  url?: string;
  size?: number;
  uploadedAt?: string;
}

export interface InternalTaskActivity {
  id: string;
  task_id: string;
  action_type: string;
  actor_id?: string;
  actor_name?: string;
  from_value?: string;
  to_value?: string;
  comment?: string;
  metadata?: Record<string, unknown>;
  created_at: string;
}

export interface InternalTask {
  id: string;
  task_number: string;
  task_category?: InternalTaskCategory;
  task_type?: string;
  task_type_id?: string;
  task_type_name?: string;
  task_type_code?: string;
  title: string;
  description?: string;
  priority: InternalTaskPriority;
  status: InternalTaskStatus;
  assigned_to_user_id?: string;
  assigned_to_name?: string;
  assigned_team?: string;
  created_by_user_id?: string;
  created_by_name?: string;
  due_date?: string;
  due_time?: string;
  completed_at?: string;
  completed_by_user_id?: string;
  completed_by_name?: string;
  completion_remarks?: string;
  related_entity_type?: string;
  related_entity_id?: string;
  related_entity_label?: string;
  notes?: string;
  attachments?: InternalTaskAttachment[];
  approval_status?: 'PENDING' | 'APPROVED' | 'REJECTED' | null;
  approver_id?: string;
  approver_name?: string;
  approved_at?: string;
  approval_remarks?: string;
  demo_date?: string;
  demo_time?: string;
  demo_status?: DemoStatus;
  credit_account_type?: CreditAccountType;
  credit_account_id?: string;
  credit_account_name?: string;
  credit_quantity?: number;
  credit_reason?: string;
  current_account_credits?: number;
  approval_previous_balance?: number | null;
  approval_updated_balance?: number | null;
  onboarding_stage?: number;
  proposal_value?: number;
  proposal_url?: string;
  proposal_status?: string;
  call_outcome?: string;
  recipient_phone?: string;
  recipient_email?: string;
  raw?: Record<string, unknown>;
  activities?: InternalTaskActivity[];
  created_at: string;
  updated_at: string;
}

export interface TaskSummary {
  total: number;
  newTasks?: number;
  assigned?: number;
  inProgress: number;
  pendingApproval?: number;
  completed: number;
  rejected?: number;
  cancelled?: number;
  overdueCount?: number;
  criticalCount: number;
  pending?: number;
  blocked?: number;
  escalated?: number;
}


export interface ActionCenterSummaryPopupColumn<T = Record<string, unknown>> {
  key: string;
  label: string;
  render?: (item: T) => ReactNode;
  sortable?: boolean;
}

export interface ActionCenterSummaryPopupModalProps<T = Record<string, unknown>> {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  totalCount?: number;
  columns: ActionCenterSummaryPopupColumn<T>[];
  records: T[];
  searchPlaceholder?: string;
  searchKeys?: string[];
  initialPageSize?: number;
  isLoading?: boolean;
  error?: string | null;
}

/** Category properties present on a resolved assigned/invited supplier entry. */
export interface SupplierFilterableCategory {
  majorCategory?: string | null;
  minorCategory?: string | null;
}

/** One dropdown option in the Category Manager supplier category filter. */
export interface SupplierCategoryOption {
  value: string;
  count: number;
}

/** Computed cascading Division (major) & Minor Category filter state for supplier lists. */
export interface SupplierCategoryFilterResult<T> {
  majorOptions: SupplierCategoryOption[];
  minorOptions: SupplierCategoryOption[];
  effectiveMajor: string;
  effectiveMinor: string;
  filteredSuppliers: T[];
}

/** Category Manager Dashboard KPI counters */
export interface CategoryManagerDashboardKPI {
  totalRfqs: number;
  openRfqs: number;
  rfqsWithoutQuotes: number;
  buyerSubscriptions: number;
  vendorSubscriptions: number;
  totalBuyers: number;
  totalVendors: number;
  vendorLogins?: number;
  buyerRegistration: number;
  vendorRegistration: number;
  totalLogins: number;
}

/** Trend data point for 3 monthly line graphs */
export interface CategoryManagerDashboardCharts {
  months: string[];
  totalRfqsAndSubs: { month: string; rfqs: number; buyerSubs: number; vendorSubs: number }[];
  newRegistrations: { month: string; newBuyers: number; newVendors: number }[];
  activityRfqsVsQuotes: { month: string; rfqsRaised: number; vendorQuotes: number }[];
}

/** API response payload for Category Manager Dashboard metrics */
export interface CategoryManagerDashboardMetricsResponse {
  success: boolean;
  kpi: CategoryManagerDashboardKPI;
  charts: CategoryManagerDashboardCharts;
  error?: string;
}

export type CategoryManagerDashboardRecordType =
  | 'total_rfqs'
  | 'open_rfqs'
  | 'rfqs_without_quotes'
  | 'buyer_subscriptions'
  | 'vendor_subscriptions'
  | 'total_buyers'
  | 'total_vendors'
  | 'buyer_registration'
  | 'vendor_registration'
  | 'total_logins';

export interface CategoryManagerDashboardPopupRecord {
  id: string;
  title?: string;
  name?: string;
  email?: string;
  userName?: string;
  organizationName?: string;
  companyName?: string;
  rfqNumber?: string;
  category?: string;
  majorCategory?: string;
  status?: string;
  targetBudget?: number;
  quotesCount?: number;
  subscriptionPlan?: string;
  contactPerson?: string;
  loginAt?: string;
  logoutAt?: string;
  durationSeconds?: number;
  ipAddress?: string;
  deviceInfo?: string;
  location?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface CategoryManagerDashboardRecordsResponse {
  success: boolean;
  type: CategoryManagerDashboardRecordType;
  total: number;
  records: CategoryManagerDashboardPopupRecord[];
  error?: string;
}

/** Portal context driving Bid Comparison / Quote Matrix permissions and routes. */
export type BidComparisonPortal = 'category_manager' | 'buyer';

/** Props for the unified Bid Comparison / Quote Matrix component shared across portals. */
export interface SharedBidComparisonMatrixProps {
  portal?: BidComparisonPortal;
  backHref?: string;
  backLabel?: string;
  onBackToDashboard?: () => void;
  onSelectVendor?: (quote: QuoteComparison, rfq: RFQItem) => void;
  /**
   * True only for the buyer's own quote-matrix route: restricts the RFQ
   * switcher and fallback selection to the logged-in buyer's own company.
   */
  scopeToOwnBuyerAccount?: boolean;
  /** Optional direct RFQ override for embedded previews or unit tests. */
  rfq?: RFQItem;
}

/** Computed commercial rank entry for one supplier quote. */
export interface BidComparisonVendorRank {
  rank: number | null;
  label: string;
  badgeText: string;
  comparableTotal: number;
  isPartialQuote?: boolean;
  quotedLineItemCount?: number;
  totalLineItemCount?: number;
  warningLabel?: string | null;
  hasMissingGst?: boolean;
}

/** Resolved rate & amount for one RFQ line item and one vendor quote. */
export interface BidComparisonLineItemPricing {
  rate: number | null;
  amount: number | null;
  matched: LineItemQuote | undefined;
}

/** Computed commercial summary values for one vendor quote column. */
export interface BidComparisonQuoteSummary {
  basicAmount: number | null;
  discountAmount: number | null;
  gstAmount: number | null;
  totalAmount: number | null;
  deliveryCharges: number;
}

/** Configuration options for the shared Indian PIN code lookup and auto-fill hook. */
export interface UsePincodeAutoFillOptions {
  /** Initial PIN code value (defaults to empty string). */
  initialPincode?: string;
  /** True to overwrite City and State on verified 6-digit lookup (Add forms); false to fill empty fields only (Edit forms). */
  initialFillLocationOnMatch?: boolean;
  /** Current city text, read when deciding whether to fill empty fields in non-overwrite mode. */
  city?: string;
  /** Current state text, read when deciding whether to fill empty fields in non-overwrite mode. */
  state?: string;
  /** Callback invoked when postal lookup resolves a City and/or State to apply. */
  onLocationResolved: (resolved: { city?: string; state?: string }) => void;
  /** Debounce duration in milliseconds before calling the postal lookup API (default 350). */
  debounceMs?: number;
}

/** Reactive state and handlers returned by usePincodeAutoFill. */
export interface UsePincodeAutoFillResult {
  pincode: string;
  setPincode: (next: string) => void;
  handlePincodeChange: (rawInput: string) => void;
  resetPincode: (initialValue?: string, fillLocationOnMatch?: boolean) => void;
  pincodeError: string | null;
  pincodeValidating: boolean;
  pincodePostOffices: Array<{
    Name: string;
    Description?: string | null;
    BranchType?: string;
    DeliveryStatus?: string;
    Circle?: string;
    District: string;
    Division?: string;
    Region?: string;
    State: string;
    Country?: string;
    Pincode?: string;
  }>;
  pincodeNotice: string | null;
  isPincodeVerified: boolean;
}

/** Props for the shared PincodeAutoFillField component. */
export interface PincodeAutoFillFieldProps {
  inputId: string;
  label?: string;
  required?: boolean;
  placeholder?: string;
  uppercaseLabel?: boolean;
  labelClassName?: string;
  inputClassName?: string;
  value: string;
  onChange: (rawInput: string) => void;
  validating: boolean;
  verified: boolean;
  error: string | null;
  notice: string | null;
}

/** Props for PincodeNotice, the note shown when the postal records service could not check a PIN code. */
export interface PincodeNoticeProps {
  /** The notice text; nothing is rendered when it is empty. */
  message?: string | null;
}

/** One post office in a bundled PIN directory file: [office name, district index, state index]. */
export type PincodeDirectoryOfficeEntry = [string, number, number];

/**
 * One file of the India Post PIN directory bundled with the frontend (public/pincodes): every PIN that
 * starts with the same three digits. Built by scripts/generate-pincode-directory.cjs.
 */
export interface PincodeDirectoryShard {
  /** File layout version; a reader ignores a file in a layout it does not know. */
  format: number;
  /** Date of the India Post data snapshot (YYYY.MM.DD). */
  dataVersion: string;
  /** District names, referenced by index from the office entries. */
  districts: string[];
  /** State names, referenced by index from the office entries. */
  states: string[];
  /** PIN -> its post offices. An index of -1 marks a district or state the source data does not give. */
  pins: Record<string, PincodeDirectoryOfficeEntry[]>;
}

/** The parts of a live postal service record (api.postalpincode.in answers with an array of them) the PIN check reads. */
export interface PostalServiceRecord {
  Status?: string;
  PostOffice?: unknown[] | null;
}

/** A PIN code lookup source that answered; its result goes to the form. */
export interface PincodeLookupSourceAnswered<TResult> {
  answered: true;
  result: TResult;
}

/** A PIN code lookup source that could not answer, and why (for the logs). */
export interface PincodeLookupSourceFailure {
  answered: false;
  reason: string;
  details?: Record<string, unknown>;
}

/** How one PIN code lookup source (the live postal service or the bundled directory) answered. */
export type PincodeLookupSourceAnswer<TResult> = PincodeLookupSourceAnswered<TResult> | PincodeLookupSourceFailure;

/** Props for the shared Division multi-select and 3-character Category search selector component. */
export interface VendorDivisionCategorySelectorProps {
  idPrefix: string;
  availableDivisions: string[];
  selectedDivisions: string[];
  onAddDivision: (division: string) => void;
  onRemoveDivision: (division: string) => void;
  categoryGroups: MajorMinorCategory[];
  selectedCategories: string[];
  onAddCategory: (category: string) => void;
  onRemoveCategory: (category: string) => void;
  categoryInputValue: string;
  onCategoryInputChange: (value: string) => void;
  divisionLabel?: string;
  categoryLabel?: string;
  divisionRequired?: boolean;
  categoryRequired?: boolean;
  /** When true, prompts/disables Category search until at least one Division is chosen. */
  requireDivisionBeforeCategorySearch?: boolean;
  /** Controls the <select> controlled value: 'empty-prompt' keeps value="" (Buyer tags), 'primary' keeps value=selectedDivisions[0] (CM modal). */
  divisionSelectValueMode?: 'empty-prompt' | 'primary';
  categoryPlaceholder?: string;
  uppercaseLabels?: boolean;
  labelClassName?: string;
  selectClassName?: string;
  inputClassName?: string;
}

/** Route prefix for internal oversight portals sharing the Category Manager views. */
export type WorkspaceBasePath = '/admin' | '/category-manager';

/** Shared props for route-prefix-aware oversight view adapters. */
export interface WorkspaceViewProps {
  basePath?: WorkspaceBasePath;
}

export type AdminAccountRole = 'buyer' | 'vendor';

export type AdminAccountRoleFilter = 'all' | AdminAccountRole;

export type AdminAccountSortField =
  | 'companyName'
  | 'name'
  | 'email'
  | 'phone'
  | 'password'
  | 'address'
  | 'registerDate'
  | 'role'
  | 'status';

export interface AdminAccountRecord {
  id: string;
  companyName: string;
  name: string;
  email: string;
  phone: string;
  password?: string;
  address: string;
  registerDate: string;
  role: AdminAccountRole;
  status: string;
  organizationId?: string | null;
}

export interface AdminAccountsCounts {
  allAccountsCount: number;
  buyersCount: number;
  vendorsCount: number;
  rfqsCount: number;
}

export interface AdminAccountsResponse {
  success: boolean;
  accounts: AdminAccountRecord[];
  counts: AdminAccountsCounts;
  totalMatching?: number;
  hasMore?: boolean;
  buyerAccounts?: BuyerAccount[];
  vendors?: VendorEntry[];
  error?: string;
  aborted?: boolean;
}

export interface AdminAccountCreatePayload {
  role: AdminAccountRole;
  email: string;
  phone: string;
  companyName?: string;
  name?: string;
  address?: string;
  password?: string;
}

export interface AdminAccountMutationResponse {
  success: boolean;
  account?: AdminAccountRecord;
  accounts?: AdminAccountRecord[];
  counts?: AdminAccountsCounts;
  buyerAccounts?: BuyerAccount[];
  vendors?: VendorEntry[];
  removedId?: string;
  removedEmail?: string;
  message?: string;
  error?: string;
  details?: Record<string, string>;
}

/** Result of resolving and validating submitted division and category tags on buyer vendor forms. */
export type VendorSubmittedCategoriesResult =
  | {
      ok: true;
      majorCategory: string;
      minorCategories: string[];
      majorCategories: string[];
    }
  | {
      ok: false;
      title: string;
      message: string;
    };

/** Props for the shared AddVendorButton component (trigger button + Add Vendor modal). */
export interface AddVendorButtonProps {
  /** Optional callback invoked after the backend confirms creating a vendor. */
  onVendorAdded?: (vendor: VendorEntry) => void | Promise<void>;
  /** Optional callback invoked after the backend confirms creating or inviting a vendor. */
  onSuccess?: (vendor: VendorEntry) => void | Promise<void>;
  /** Optional RFQ ID or RFQ number when adding/inviting a vendor directly from an RFQ Details page. */
  rfqId?: string;
  /** Optional list of vendors already assigned to the RFQ, used to mark them in the existing-vendor selector. */
  assignedVendors?: Array<{ id?: string | null; vendorId?: string | null; email?: string | null; vendorEmail?: string | null; name?: string | null }>;
  /** Optional CSS class override for the trigger button. */
  buttonClassName?: string;
  /** Optional icon size in pixels for the `+` icon inside the trigger button (default 14). */
  iconSize?: number;
  /** Optional `data-testid` attribute for the trigger button (default `'open-add-vendor-modal'`). */
  testId?: string;
  /** Optional disabled state for the trigger button (e.g. when the RFQ is closed). */
  disabled?: boolean;
  /** Optional tooltip title shown when the trigger button is disabled. */
  disabledTitle?: string;
}

/**
 * Props for `LoadingValue`: an inline spinner shown in place of a count, amount or
 * badge value whose data is still being fetched, so the screen never shows a zero
 * or a dash that is not real.
 */
export interface LoadingValueProps {
  /** True while the value is still being fetched. When false, `children` render unchanged. */
  loading: boolean;
  /** The real value, rendered once loading has finished. */
  children?: ReactNode;
  /** Accessible name and tooltip for the spinner. Defaults to `UI_STRINGS.loadingStates.value`. */
  label?: string;
  /** Icon size in pixels. Defaults to `LOADING_INDICATOR_SIZES.value`. */
  size?: number;
  /** Extra classes for the spinner wrapper, e.g. a text colour matching the value it replaces. */
  className?: string;
  /** `data-testid` for the spinner wrapper. Defaults to `LOADING_INDICATOR_TEST_IDS.value`. */
  testId?: string;
}

/**
 * Props for `LoadingState`: a block placeholder (spinner plus message) for a list,
 * table body, chart or panel whose data is still being fetched.
 */
export interface LoadingStateProps {
  /** Message under the spinner. Defaults to `UI_STRINGS.loadingStates.fetching`. */
  message?: string;
  /** Icon size in pixels. Defaults to `LOADING_INDICATOR_SIZES.block` (or `.compact` when `compact`). */
  size?: number;
  /** Uses less vertical padding, for table rows, dropdowns and small cards. */
  compact?: boolean;
  /** Extra classes for the wrapper. */
  className?: string;
  /** `data-testid` for the wrapper. Defaults to `LOADING_INDICATOR_TEST_IDS.state`. */
  testId?: string;
}

/** Props for `LoadingTableRow`: a full-width table row holding a `LoadingState`. */
export interface LoadingTableRowProps {
  /** Number of columns the row spans. */
  colSpan: number;
  /** Message under the spinner. Defaults to `UI_STRINGS.loadingStates.fetching`. */
  message?: string;
  /** `data-testid` for the row. Defaults to `LOADING_INDICATOR_TEST_IDS.tableRow`. */
  testId?: string;
}

/**
 * Props for `SyncingIndicator`: a small "Syncing…" badge shown while data that is
 * already on screen is being refreshed in the background.
 */
export interface SyncingIndicatorProps {
  /** True while the refresh is in flight. Nothing renders when false. */
  active: boolean;
  /** Badge text. Defaults to `UI_STRINGS.loadingStates.syncing`. */
  label?: string;
  /** Extra classes for the badge. */
  className?: string;
  /** `data-testid` for the badge. Defaults to `LOADING_INDICATOR_TEST_IDS.syncing`. */
  testId?: string;
}


export interface CategorySummaryMinorCategory {
  name: string;
  rfqsCount: number;
  quotesCount: number;
  availableVendorsCount: number;
}

export type CategoryDemandStatus = 'High Demand' | 'Optimal' | 'Growing' | 'Emerging' | 'No Activity';

export interface CategorySummaryDivision {
  division: string;
  categoriesCount: number;
  rfqsCount: number;
  quotesCount: number;
  growthPercentage: number | null;
  demandStatus: CategoryDemandStatus;
  activeBuyers: string[];
  availableVendorsCount: number;
  minorCategories: CategorySummaryMinorCategory[];
}

export interface CategorySummaryAllCategory {
  categoryName: string;
  division: string;
  rfqsCount: number;
  quotesCount: number;
  activeBuyersCount: number;
  availableVendorsCount: number;
}

export interface CategorySummaryTopCategory extends CategorySummaryAllCategory {
  rank: number;
}

export interface CategorySummaryRfqRecord {
  id: string;
  rfqNumber: string;
  title: string;
  category: string;
  division: string;
  buyerAccountName: string;
  status: string;
  quotesCount: number;
  createdAt: string;
}

export interface CategorySummaryQuoteRecord {
  rfqId: string;
  rfqNumber: string;
  category: string;
  division: string;
  vendorName: string;
  vendorId?: string;
  unitPrice: number | null;
  totalPrice: number | null;
  leadTimeDays: number | null;
  complianceStatus: string;
  createdAt: string;
}

export interface CategorySummaryKPI {
  totalDivisions: number;
  totalCategories: number;
  topRfqCategory: {
    name: string;
    division: string;
    rfqsCount: number;
    quotesCount: number;
  } | null;
  totalRfqs: number;
  rfqsGrowth: number | null;
  totalQuotes: number;
  responseRate: number;
}

export interface CategorySummaryResponse {
  success: boolean;
  kpi: CategorySummaryKPI;
  divisions: CategorySummaryDivision[];
  allCategories: CategorySummaryAllCategory[];
  topCategories: CategorySummaryTopCategory[];
  rfqRecords: CategorySummaryRfqRecord[];
  quoteRecords: CategorySummaryQuoteRecord[];
}

export type BuyerDashboardTab = 'overview' | 'quote_intelligence' | 'suppliers' | 'rfqs' | 'ai_activity';

export type BuyerDashboardDateRange = '7d' | '30d' | '90d' | 'all';

export type BuyerDashboardActionBadge = 'COMPARE' | 'STEP IN' | 'FOLLOWUP' | 'EXPIRING';

export interface BuyerDashboardFunnelStage {
  id: string;
  label: string;
  count: number;
  barClassName: string;
}

export interface BuyerDashboardActionItem {
  id: string;
  badge: BuyerDashboardActionBadge;
  title: string;
  subtitle: string;
  count: number;
  targetTab: BuyerDashboardTab;
}

export interface BuyerDashboardPriceSpreadRow {
  id: string;
  rfqTitle: string;
  rfqNumber: string;
  createdDate: string;
  quotesCount: number;
  l1Quote: number;
  highestQuote: number;
  spreadAmount: number;
  spreadPercent: number;
  category: string;
}

export interface BuyerDashboardVendorComparison {
  yourVendorsResponseRate: number;
  procucevNetworkResponseRate: number;
  quotesReceivedOwn: number;
  quotesReceivedNetwork: number;
  timesL1Own: number;
  timesL1Network: number;
  newVendorsDiscovered: number;
  networkLowestSharePercent: number;
}

export interface BuyerDashboardCategoryRow {
  id: string;
  name: string;
  count: number;
  quotedValueLakhs: number;
}

export interface BuyerDashboardAgingBucket {
  id: string;
  label: string;
  count: number;
  tone: 'emerald' | 'slate' | 'amber' | 'rose';
}

export interface BuyerDashboardAnalyticsSnapshot {
  activeRfqs: number;
  awaitingCount: number;
  quotedCount: number;
  readyCount: number;
  totalSpendLakhs: number;
  totalQuotations: number;
  supplierResponseRate: number;
  responseRateDeltaPts: number;
  avgQuotesPerRfq: number;
  timeToFirstQuoteHours: number;
  timeToFirstQuoteFasterHours: number;
  avgCycleTimeDays: number;
  needsActionCount: number;
  funnelCreatedTotal: number;
  funnelStages: BuyerDashboardFunnelStage[];
  biggestDropLabel: string;
  biggestDropPercent: number;
  noResponseYetCount: number;
  actionQueue: BuyerDashboardActionItem[];
  totalSpreadLakhs: number;
  spreadAcrossRfqsCount: number;
  priceSpreadRows: BuyerDashboardPriceSpreadRow[];
  vendorComparison: BuyerDashboardVendorComparison;
  categories: BuyerDashboardCategoryRow[];
  agingBuckets: BuyerDashboardAgingBucket[];
  deadlinesNext48h: number;
  singleSourceRfqs: number;
  sameVendorL1Count: number;
  aiContactedVendors: number;
  aiSavedHours: number;
}

export interface BuyerDashboardSuppliersRfqMetrics {
  activeRfqsCount: number;
  yourQuotesReceived: number;
  procucevQuotesSourced: number;
  yourVendorsInvited: number;
  procucevVendorsInvited: number;
  rfqInvitedBreakdown: BuyerDashboardSupplierRfqBreakdownRow[];
  rfqCategoryCounts: Record<string, number>;
  invitedCategoryCounts: Record<string, number>;
}

export interface BuyerDashboardVendorSummaryResponse {
  yourVendorsCount: number;
  yourVendorsActiveCount?: number;
  yourVendorsInactiveCount?: number;
  procucevNetworkVendorsCount: number;
  networkCategoryCounts: Record<string, number>;
  snapshotCutoffDate: string | null;
  suppliersRfqMetrics?: BuyerDashboardSuppliersRfqMetrics | null;
  evaluationQuota?: BuyerEvaluationQuota | null;
}

export interface BuyerDashboardOverviewResponse {
  snapshot: BuyerDashboardAnalyticsSnapshot;
  categoryOptions: string[];
}

export interface BuyerDashboardSupplierRfqBreakdownRow {
  rfqId: string;
  rfqNumber: string;
  title: string;
  category: string;
  yourVendorsInvited: number;
  procucevVendorsInvited: number;
}

export interface BuyerDashboardCategoryPieSlice {
  id: string;
  name: string;
  count: number;
  percent: number;
  color: string;
}

export interface BuyerDashboardSuppliersMetrics {
  yourVendorsCount: number;
  procucevNetworkVendorsCount: number;
  yourQuotesReceived: number;
  procucevQuotesSourced: number;
  yourVendorsInvited: number;
  procucevVendorsInvited: number;
  activeRfqsCount: number;
  rfqInvitedBreakdown: BuyerDashboardSupplierRfqBreakdownRow[];
  rfqCategoryBreakdown: BuyerDashboardCategoryPieSlice[];
  availableVendorCategories: BuyerDashboardCategoryPieSlice[];
  invitedVendorCategories: BuyerDashboardCategoryPieSlice[];
}

/** A request that the database overload experiment answers with a mocked reply (see lib/mockDbOverload.ts). */
export type MockDbOverloadOperationId =
  | 'ADMIN_ACCOUNT_CREATE'
  | 'ADMIN_ACCOUNT_CONVERT_ROLE'
  | 'ADMIN_ACCOUNT_DELETE'
  | 'BUYER_OFFLINE_PAYMENT_SUBMIT'
  | 'SELLER_OFFLINE_PAYMENT_SUBMIT';

export interface MockDbOverloadOperation {
  id: MockDbOverloadOperationId;
  method: 'POST' | 'PATCH' | 'DELETE';
  /** Tested against the request path without its query string. */
  pathPattern: RegExp;
  /** When set, only requests whose JSON body carries this `requestType` match. */
  requestType?: string;
}

/** Body of the mocked reply: the shape the backend sends when Cloudflare D1 is overloaded. */
export interface MockDbOverloadResponseBody {
  success: false;
  error: string;
  retryable: true;
}

/** Per-entry options for the frontend logger. */
export interface FrontendLogOptions {
  /** Keep the entry in the browser console and log buffer; never send it to the backend. */
  localOnly?: boolean;
}
