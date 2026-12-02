-- Allow multiple buyer_accounts rows to share a corporate_email (multi-account / multi-org users).
ALTER TABLE buyer_accounts DROP CONSTRAINT IF EXISTS buyer_accounts_corporate_email_key;
