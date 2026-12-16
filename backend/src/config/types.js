/**
 * Centralized Backend Data Types & JSDoc Contracts
 * Single source of truth for domain entity shapes, payload structures, and resolver interfaces.
 */

/**
 * @typedef {Object} RFQItemEntity
 * @property {string} id
 * @property {string} rfqNumber
 * @property {string} title
 * @property {string} category
 * @property {string} intakeSource
 * @property {string} creationDate
 * @property {string} targetDeliveryDate
 * @property {number} budget optional ceiling; 0 means the buyer stated none
 * @property {string} [currency] 3-letter currency code (INR, USD, EUR, GBP, AED); defaults to INR
 * @property {string} [deliveryLocation] where the goods must be delivered
 * @property {string} [deliveryPincode] postal code for the delivery location
 * @property {number} quotesCount
 * @property {string} status
 * @property {boolean} chasingActive
 * @property {Array<Object>} quotes
 * @property {Array<Object>} lineItems
 * @property {number} [procucevVendorCount]
 */

/**
 * @typedef {Object} VendorEntity
 * @property {string} id
 * @property {string} name
 * @property {string} corporateEmail
 * @property {string} gstin
 * @property {string} majorCategory
 * @property {number} compositeRating
 * @property {string} status
 * @property {boolean} [isActive]
 * @property {boolean} [disabled]
 * @property {string|null} [disabledAt]
 * @property {string|null} [disabledBy]
 * @property {string|null} [previousStatus]
 * @property {boolean} [evaluationRequested]
 * @property {string} [evaluationRequestedAt]
 * @property {string} [evaluationRequestedBy]
 */

/**
 * @typedef {Object} EncryptedPayloadEntity
 * @property {string} ciphertext
 * @property {string} iv
 * @property {string} authTag
 * @property {string} [salt]
 * @property {string} algorithm
 * @property {string} version
 * @property {string} [encoded]
 */

/**
 * @typedef {Object} CryptoHealthStatusEntity
 * @property {string} status
 * @property {string} algorithm
 * @property {number} keyLengthBits
 * @property {boolean} roundtripVerified
 * @property {boolean} tamperDetectionVerified
 * @property {string} timestamp
 */

/**
 * @typedef {Object} ActionCenterCommunicationEntity
 * @property {string} id
 * @property {'internal_task'|'ticket'|'approval'|'buyer_dossier'|'supplier_dossier'|'payment_due'|'registration'|'general'} entityType
 * @property {string} entityId
 * @property {'EMAIL'|'SMS'|'BOTH'} channel
 * @property {string} recipient
 * @property {string} recipientName
 * @property {string} subject
 * @property {string} message
 * @property {'Pending'|'Dispatched'|'Delivered'|'Failed'|'Acknowledged'} deliveryStatus
 * @property {string} communicatedBy
 * @property {string} createdAt
 */

const DOMAIN_TYPES = {
  ACTION_CENTER_CHANNELS: ['EMAIL', 'SMS', 'BOTH'],
  ACTION_CENTER_ENTITY_TYPES: [
    'internal_task',
    'ticket',
    'approval',
    'buyer_dossier',
    'supplier_dossier',
    'payment_due',
    'registration',
    'general',
  ],
  RFQ_STATUSES: ['Ingested', 'Dispatched', 'In Evaluation', 'Quotes Pending', 'PO Awarded'],
  DEFAULT_CURRENCY: 'INR',
  SUPPORTED_CURRENCIES: ['INR', 'USD', 'EUR', 'GBP', 'AED'],
  VENDOR_ACTIVE_STATUSES: ['ACTIVE', 'INACTIVE'],
  SOURCING_MODES: ['mode_0', 'mode_1', 'mode_2', 'mode_3'],
  SEVERITY_LEVELS: ['INFO', 'WARN', 'ERROR', 'CRITICAL'],
  AUDIT_CATEGORIES: ['SECURITY', 'DATA_MUTATION', 'SYSTEM', 'AUTHENTICATION', 'PERFORMANCE', 'CRYPTOGRAPHY'],
  CIPHER_ALGORITHMS: ['aes-256-gcm', 'aes-256-cbc'],
  QUA_AI_EMAIL_TEMPLATE_KEYS: [
    'EMAIL_1_RFQ_CREATED_ACCOUNT_AUTO_CREATED',
    'EMAIL_2_RFQ_CREATED',
    'EMAIL_3_NEW_RFQ_INTIMATION',
    'EMAIL_4_NEW_RFQ_TO_QUOTE',
    'EMAIL_5_QUOTATIONS_READY_TO_COMPARE',
    'EMAIL_6_ACTIVATE_YOUR_ACCOUNT',
    'EMAIL_7_RFQ_NEEDS_MORE_INFORMATION',
    'EMAIL_8_NO_QUOTES_YET',
    'EMAIL_9_QUOTE_DEADLINE_REMINDER',
    'EMAIL_10_LOW_OR_ZERO_CREDITS',
    'EMAIL_11_QUOTE_SUBMITTED',
    'EMAIL_12_RFQ_REVISED_BUYER_QUESTION',
    'EMAIL_13_COMPLETE_YOUR_PROFILE',
  ],
};

module.exports = {
  DOMAIN_TYPES,
};




/**
 * @typedef {Object} InternalTaskEntity
 * @property {string} id
 * @property {string} task_number
 * @property {string} [task_category]
 * @property {string} [task_type]
 * @property {string} [task_type_id]
 * @property {string} title
 * @property {string} [description]
 * @property {string} priority
 * @property {string} status
 * @property {string} [assigned_to_user_id]
 * @property {string} [assigned_to_name]
 * @property {string} [created_by_user_id]
 * @property {string} [created_by_name]
 * @property {string} [due_date]
 * @property {string} [due_time]
 * @property {string} [completed_at]
 * @property {string} [completed_by_user_id]
 * @property {string} [completed_by_name]
 * @property {string} [completion_remarks]
 * @property {string} [related_entity_type]
 * @property {string} [related_entity_id]
 * @property {string} [related_entity_label]
 * @property {string} [notes]
 * @property {Array<Object>} [attachments]
 * @property {string} [approval_status]
 * @property {string} [approver_id]
 * @property {string} [approver_name]
 * @property {string} [approved_at]
 * @property {string} [approval_remarks]
 * @property {string} [demo_date]
 * @property {string} [demo_time]
 * @property {string} [demo_status]
 * @property {string} [credit_account_type]
 * @property {string} [credit_account_id]
 * @property {string} [credit_account_name]
 * @property {number} [credit_quantity]
 * @property {string} [credit_reason]
 * @property {Object} [raw]
 * @property {string} created_at
 * @property {string} updated_at
 */

/**
 * @typedef {Object} InternalTaskActivityEntity
 * @property {string} id
 * @property {string} task_id
 * @property {string} action_type
 * @property {string} [actor_id]
 * @property {string} [actor_name]
 * @property {string} [from_value]
 * @property {string} [to_value]
 * @property {string} [comment]
 * @property {Object} [metadata]
 * @property {string} created_at
 */

/**
 * @typedef {Object} BuyerUploadedVendorEntity
 * @property {string} id
 * @property {string} name
 * @property {string} companyName
 * @property {string} contactPerson
 * @property {string} email
 * @property {string} phone
 * @property {string} createdAt
 * @property {string} status
 * @property {string} [majorCategory]
 * @property {string[]} [minorCategories]
 * @property {string} [location]
 */

/**
 * @typedef {Object} SellerBuyerUploadEntity
 * @property {string} id
 * @property {string} name
 * @property {string} companyName
 * @property {string} contactPerson
 * @property {string} email
 * @property {string} phone
 * @property {string} uploadDate
 * @property {string} status
 * @property {string} [sourcingMode]
 * @property {string} [subscriptionPlan]
 */

/**
 * @typedef {Object} SellerActiveRFQEntity
 * @property {string} id
 * @property {string} rfqNumber
 * @property {string} title
 * @property {string} category
 * @property {string} procurementCategory
 * @property {string} buyerCompanyName
 * @property {string} location
 * @property {string} publishedDate
 * @property {string} closingDate
 * @property {string} status
 */
