-- Composite unique constraint on (lower(username), phone) when phone is present.
-- Allows the same email with different mobile numbers or the same mobile number
-- with different emails, while preventing duplicate (email, mobile) accounts.
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_email_phone_unique
  ON "user" (lower(username), phone)
  WHERE phone IS NOT NULL AND phone <> '';
