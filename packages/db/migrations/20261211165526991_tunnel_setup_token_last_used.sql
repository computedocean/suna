-- Migration: tunnel_setup_token_last_used
--
-- A connected computer's setup token (`kortix_tnl_`) stops working 90 days
-- after its last use, the rule of a CLI login (CASA ASVS 2.2.1). This column
-- holds that last use. The API writes it at pairing and rotation, and at
-- most once per 15 min per process on a relay handshake, a heartbeat and a
-- computer link (apps/api/src/tunnel/machine-credential.ts).
--
-- Metadata only: now() is stable, so PostgreSQL stores the value once and
-- rewrites no row. Every existing machine reads the deploy time until the
-- next migration (..._backfill.concurrent.ts) moves it back to the machine's
-- newest real sign of life. The previous API never reads the column, and its
-- inserts take the default.
set lock_timeout = '2s';
set statement_timeout = '30s';

ALTER TABLE "kortix"."tunnel_connections" ADD COLUMN "setup_token_last_used_at" timestamp with time zone DEFAULT now() NOT NULL;
