-- Remove the AI consent field and store durable sync idempotency results.
ALTER TABLE "user_settings" DROP COLUMN IF EXISTS "aiConsentGiven";

ALTER TABLE "sync_queue" ADD COLUMN IF NOT EXISTS "result" JSONB;

-- Explicit FORCE RLS declarations for every user-owned table (idempotent;
-- the earlier RLS migration applies the same through a DO loop). Keeping them
-- explicit also makes the policy coverage auditable per table.
ALTER TABLE "user_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_settings" FORCE ROW LEVEL SECURITY;
ALTER TABLE "tasks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tasks" FORCE ROW LEVEL SECURITY;
ALTER TABLE "expenses" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "expenses" FORCE ROW LEVEL SECURITY;
ALTER TABLE "assets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "assets" FORCE ROW LEVEL SECURITY;
ALTER TABLE "reports" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "reports" FORCE ROW LEVEL SECURITY;
ALTER TABLE "sync_queue" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sync_queue" FORCE ROW LEVEL SECURITY;
ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;
ALTER TABLE "exchange_rate_snapshots" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "exchange_rate_snapshots" FORCE ROW LEVEL SECURITY;
ALTER TABLE "tombstones" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tombstones" FORCE ROW LEVEL SECURITY;

-- FORCE RLS for the two token tables (M1). Anonymous token lookup is only
-- possible through the explicit, transaction-scoped app.anonymous_token_lookup
-- flag set by withAnonymousTokenLookup(); all other reads/writes require the
-- row's userId to match app.current_user_id().
ALTER TABLE "password_reset_tokens" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "password_reset_tokens" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "password_reset_tokens_user_isolation" ON "password_reset_tokens";
CREATE POLICY "password_reset_tokens_user_isolation" ON "password_reset_tokens"
  USING ("userId" = prime_current_user_id())
  WITH CHECK ("userId" = prime_current_user_id());
DROP POLICY IF EXISTS "password_reset_tokens_anon_lookup" ON "password_reset_tokens";
CREATE POLICY "password_reset_tokens_anon_lookup" ON "password_reset_tokens"
  FOR SELECT
  USING (current_setting('app.anonymous_token_lookup', true) = 'on');

ALTER TABLE "refresh_tokens" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "refresh_tokens" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "refresh_tokens_user_isolation" ON "refresh_tokens";
CREATE POLICY "refresh_tokens_user_isolation" ON "refresh_tokens"
  USING ("userId" = prime_current_user_id())
  WITH CHECK ("userId" = prime_current_user_id());
DROP POLICY IF EXISTS "refresh_tokens_anon_lookup" ON "refresh_tokens";
CREATE POLICY "refresh_tokens_anon_lookup" ON "refresh_tokens"
  FOR SELECT
  USING (current_setting('app.anonymous_token_lookup', true) = 'on');
