-- Migration: revoke_login_credentials_on_password_change
--
-- A password change, and a password reset or recovery, must end every other
-- session of the person, refresh tokens included, across the application and
-- every relying party (OWASP ASVS 2.2.2, the CASA assessment).
--
-- GoTrue ends the Supabase sessions itself. Every password write it makes
-- (PUT /user from the web reset page, the mobile app, the API's
-- POST /v1/auth/password/update, and the admin API) runs
-- models.User.UpdatePassword, which deletes every other auth.sessions row of
-- the user, or all of them on an admin update. Their refresh tokens go with
-- the rows, and the API refuses an access token whose session row is gone
-- (apps/api/src/shared/jwt-liveness.ts).
--
-- GoTrue cannot see the credentials Kortix mints from a sign-in. This trigger
-- ends them in the same transaction as the password write, so no client path
-- can skip it:
--   - the OAuth access and refresh tokens Kortix issues as an authorization
--     server (MCP clients, Kortix in Chrome, apps that sign in with Kortix),
--     and the authorization codes not yet redeemed;
--   - the CLI logins: the account_tokens row that `kortix login` (browser or
--     device code) and `kortix tui` mint. They carry a renewing expiry
--     (expiry_renew_days); the ones minted before 2026-11-07 carry the
--     generated name "CLI · <host>" instead;
--   - the Kortix Capture devices the person paired with a device code (an
--     admin enrollment token pairs the others: those stay);
--   - the computers the person connected (tunnel_connections): the machine
--     credential is cleared, and the relay disconnects the machine (4003).
-- It also records the change in kortix.password_changes. The API refuses a
-- stateless credential issued before that time: the App access cookie, the
-- sandbox preview cookie, and an open Chrome extension socket.
--
-- Kept: the keys a person creates on purpose (personal access tokens,
-- workspace keys, agent and bot keys), agent session tokens the platform holds
-- for a running session, gateway keys and SCIM tokens. They are API keys with
-- their own expiry and revocation, not sessions.
--
-- "Changed" means encrypted_password differs. GoTrue also rewrites the hash
-- at sign-in when its database encryption of passwords is on (Kortix does not
-- turn it on); that rewrite would count as a change.
set lock_timeout = '2s';
set statement_timeout = '30s';

CREATE OR REPLACE FUNCTION kortix.revoke_login_credentials_on_password_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, kortix
AS $$
BEGIN
  INSERT INTO kortix.password_changes (user_id, changed_at)
  VALUES (NEW.id, now())
  ON CONFLICT (user_id) DO UPDATE SET changed_at = excluded.changed_at;

  UPDATE kortix.oauth_access_tokens
     SET revoked_at = now()
   WHERE user_id = NEW.id AND revoked_at IS NULL;
  UPDATE kortix.oauth_refresh_tokens
     SET revoked_at = now()
   WHERE user_id = NEW.id AND revoked_at IS NULL;
  DELETE FROM kortix.oauth_authorization_codes
   WHERE user_id = NEW.id AND used_at IS NULL;

  UPDATE kortix.account_tokens
     SET status = 'revoked', revoked_at = now()
   WHERE user_id = NEW.id
     AND status = 'active' AND revoked_at IS NULL
     AND session_id IS NULL AND project_id IS NULL AND service_account_id IS NULL
     AND (expiry_renew_days IS NOT NULL OR name LIKE 'CLI · %');

  -- revoked_by = the person: they may pair the device again themselves
  -- (capture/devices.ts revokedByAdmin).
  UPDATE kortix.capture_devices
     SET revoked_at = now(), revoked_by = NEW.id, updated_at = now()
   WHERE user_id = NEW.id AND enrollment_token_id IS NULL AND revoked_at IS NULL;

  UPDATE kortix.tunnel_connections
     SET setup_token_hash = NULL, updated_at = now()
   WHERE owner_user_id = NEW.id AND setup_token_hash IS NOT NULL;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION kortix.revoke_login_credentials_on_password_change() FROM PUBLIC;

-- auth.users is Supabase-managed; a role without TRIGGER on it must attach the
-- trigger by hand (same tolerance as 20260929225114414).
DO $$ BEGIN
  IF to_regclass('auth.users') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS revoke_login_credentials_on_password_change ON auth.users;
    CREATE TRIGGER revoke_login_credentials_on_password_change
      AFTER UPDATE OF encrypted_password ON auth.users
      FOR EACH ROW
      WHEN (OLD.encrypted_password IS DISTINCT FROM NEW.encrypted_password)
      EXECUTE FUNCTION kortix.revoke_login_credentials_on_password_change();
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE WARNING '[revoke-login-credentials] NO PRIVILEGE to create the auth.users trigger: a password change keeps CLI logins and OAuth tokens working until it is created by a superuser. Verify: select tgname from pg_trigger where tgrelid = ''auth.users''::regclass and tgname = ''revoke_login_credentials_on_password_change''';
END $$;
