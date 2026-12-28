-- 0067_purchase_requisitions.d1.sql
--
-- Forward migration (leaves 0066 intact).
-- Introduces Purchase Requisitions (PR), line items, multi-level approval history,
-- and idempotent PR-to-RFQ conversion tracking.

CREATE TABLE IF NOT EXISTS purchase_requisitions (
  id TEXT PRIMARY KEY,
  pr_number TEXT UNIQUE NOT NULL,
  buyer_account_id TEXT NOT NULL,
  requester_name TEXT NOT NULL,
  requester_email TEXT NOT NULL,
  department TEXT NOT NULL,
  plant_location TEXT NOT NULL,
  cost_centre TEXT NOT NULL,
  purchase_category TEXT NOT NULL,
  required_delivery_date TEXT NOT NULL,
  justification TEXT NOT NULL,
  estimated_total REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'Draft',
  current_level INTEGER NOT NULL DEFAULT 0,
  approval_route_json TEXT NOT NULL DEFAULT '[]',
  submitted_at TEXT,
  approved_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  raw TEXT
);

CREATE INDEX IF NOT EXISTS idx_pr_buyer_status_created
  ON purchase_requisitions (buyer_account_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pr_requester_created
  ON purchase_requisitions (requester_email, created_at DESC);

CREATE TABLE IF NOT EXISTS purchase_requisition_items (
  id TEXT PRIMARY KEY,
  pr_id TEXT NOT NULL,
  line_number INTEGER NOT NULL,
  item_code TEXT,
  item_description TEXT NOT NULL,
  specification TEXT NOT NULL DEFAULT '',
  quantity REAL NOT NULL,
  unit TEXT NOT NULL,
  estimated_unit_price REAL NOT NULL DEFAULT 0,
  estimated_line_total REAL NOT NULL DEFAULT 0,
  converted_quantity REAL NOT NULL DEFAULT 0,
  major_category TEXT,
  minor_category TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_pr_items_pr_id_line
  ON purchase_requisition_items (pr_id, line_number);

CREATE TABLE IF NOT EXISTS purchase_requisition_approvals (
  id TEXT PRIMARY KEY,
  pr_id TEXT NOT NULL,
  level_no INTEGER NOT NULL,
  level_name TEXT NOT NULL,
  approver_role TEXT NOT NULL,
  approver_email TEXT,
  approver_name TEXT,
  status TEXT NOT NULL DEFAULT 'Pending',
  comments TEXT,
  acted_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_pr_approvals_pr_level
  ON purchase_requisition_approvals (pr_id, level_no);

CREATE TABLE IF NOT EXISTS pr_rfq_conversions (
  id TEXT PRIMARY KEY,
  pr_id TEXT NOT NULL,
  pr_item_id TEXT NOT NULL,
  rfq_id TEXT NOT NULL,
  rfq_number TEXT NOT NULL,
  converted_quantity REAL NOT NULL,
  idempotency_key TEXT UNIQUE,
  converted_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_pr_rfq_conv_pr_id
  ON pr_rfq_conversions (pr_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pr_rfq_conv_rfq_id
  ON pr_rfq_conversions (rfq_id);
