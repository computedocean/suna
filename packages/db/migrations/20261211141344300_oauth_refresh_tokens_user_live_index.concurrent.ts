// Migration: oauth_refresh_tokens_user_live_index  (NON-TRANSACTIONAL -- CONCURRENTLY escape hatch)
//
// The password-change trigger on auth.users
// (20261211141344200_revoke_login_credentials_on_password_change) revokes a
// person's live OAuth refresh tokens inside GoTrue's password write.
// oauth_refresh_tokens had no user_id index, and refresh rotation leaves every
// used row behind, so that UPDATE scanned the whole table. A partial index
// over the live rows keeps it a lookup. Declared in kortix.ts.
// One CONCURRENTLY statement per pgm.sql() call: see MIGRATIONS.md
// "Roll-forward safety".

export const shorthands = undefined;

/** @param {import('node-pg-migrate').MigrationBuilder} pgm */
export const up = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`set lock_timeout = '180s'`);
  pgm.sql(`set statement_timeout = '30min'`);
  pgm.sql(`create index concurrently if not exists idx_oauth_refresh_tokens_user_live on kortix.oauth_refresh_tokens (user_id) where revoked_at is null`);
};

export const down = false;
