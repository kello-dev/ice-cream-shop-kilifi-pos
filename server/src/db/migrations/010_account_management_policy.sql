-- 010_account_management_policy.sql
-- Session invalidation (token_version), unique emails, and one-time pending email registration.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique
  ON users (LOWER(email))
  WHERE email IS NOT NULL AND TRIM(email) <> '';

ALTER TABLE email_tokens
  ADD COLUMN IF NOT EXISTS pending_email VARCHAR(180);
