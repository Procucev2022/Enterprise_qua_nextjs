-- 0067_purchase_requisitions.pg.sql
--
-- PostgreSQL counterpart of 0067_purchase_requisitions.d1.sql.

CREATE TABLE IF NOT EXISTS purchase_requisitions (
  id VARCHAR(128) PRIMARY KEY,
  pr_number VARCHAR(64) UNIQUE NOT NULL,
  buyer_account_id VARCHAR(128) NOT NULL,
  requester_name VARCHAR(255) NOT NULL,
  requester_email VARCHAR(255) NOT NULL,
  department VARCHAR(128) NOT NULL,
  plant_location VARCHAR(255) NOT NULL,
  cost_centre VARCHAR(128) NOT NULL,
  purchase_category VARCHAR(128) NOT NULL,
  required_delivery_date VARCHAR(64) NOT NULL,
  justification TEXT NOT NULL,
  estimated_total DOUBLE PRECISION NOT NULL DEFAULT 0,
  status VARCHAR(64) NOT NULL DEFAULT 'Draft',
  current_level INTEGER NOT NULL DEFAULT 0,
  approval_route_json TEXT NOT NULL DEFAULT '[]',
  submitted_at TIMESTAMPTZ,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw TEXT
);

CREATE INDEX IF NOT EXISTS idx_pr_buyer_status_created
  ON purchase_requisitions (buyer_account_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pr_requester_created
  ON purchase_requisitions (requester_email, created_at DESC);

CREATE TABLE IF NOT EXISTS purchase_requisition_items (
  id VARCHAR(128) PRIMARY KEY,
  pr_id VARCHAR(128) NOT NULL,
  line_number INTEGER NOT NULL,
  item_code VARCHAR(128),
  item_description TEXT NOT NULL,
  specification TEXT NOT NULL DEFAULT '',
  quantity DOUBLE PRECISION NOT NULL,
  unit VARCHAR(64) NOT NULL,
  estimated_unit_price DOUBLE PRECISION NOT NULL DEFAULT 0,
  estimated_line_total DOUBLE PRECISION NOT NULL DEFAULT 0,
  converted_quantity DOUBLE PRECISION NOT NULL DEFAULT 0,
  major_category VARCHAR(128),
  minor_category VARCHAR(128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pr_items_pr_id_line
  ON purchase_requisition_items (pr_id, line_number);

CREATE TABLE IF NOT EXISTS purchase_requisition_approvals (
  id VARCHAR(128) PRIMARY KEY,
  pr_id VARCHAR(128) NOT NULL,
  level_no INTEGER NOT NULL,
  level_name VARCHAR(128) NOT NULL,
  approver_role VARCHAR(128) NOT NULL,
  approver_email VARCHAR(255),
  approver_name VARCHAR(255),
  status VARCHAR(64) NOT NULL DEFAULT 'Pending',
  comments TEXT,
  acted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pr_approvals_pr_level
  ON purchase_requisition_approvals (pr_id, level_no);

CREATE TABLE IF NOT EXISTS pr_rfq_conversions (
  id VARCHAR(128) PRIMARY KEY,
  pr_id VARCHAR(128) NOT NULL,
  pr_item_id VARCHAR(128) NOT NULL,
  rfq_id VARCHAR(128) NOT NULL,
  rfq_number VARCHAR(64) NOT NULL,
  converted_quantity DOUBLE PRECISION NOT NULL,
  idempotency_key VARCHAR(255) UNIQUE,
  converted_by VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pr_rfq_conv_pr_id
  ON pr_rfq_conversions (pr_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pr_rfq_conv_rfq_id
  ON pr_rfq_conversions (rfq_id);
