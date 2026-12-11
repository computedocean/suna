-- Migration: password_changes
--
-- When each person's password last changed, written by the auth.users trigger
-- of 20261211141344200_revoke_login_credentials_on_password_change. The API
-- refuses a stateless credential issued before it: the App access cookie, the
-- sandbox preview cookie, and an open Chrome extension socket
-- (apps/api/src/shared/password-change.ts). Additive: a new, empty table that
-- no older code reads. RLS on with no policy: only the API (owner role) and
-- the SECURITY DEFINER trigger use it.
--
-- The partial index on oauth_refresh_tokens that drizzle-kit generated here is
-- built CONCURRENTLY in 20261211141344300_oauth_refresh_tokens_user_live_index.
set lock_timeout = '2s';
set statement_timeout = '30s';

CREATE TABLE "kortix"."password_changes" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"changed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "kortix"."password_changes" ENABLE ROW LEVEL SECURITY;
