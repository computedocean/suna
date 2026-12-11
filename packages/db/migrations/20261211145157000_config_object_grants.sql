-- Migration: config_object_grants
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Drive-style Access Plan A2 (PR6b): grants on a workspace's config tree.
--
-- 1. Object type `config`: a path of the config tree (`/Agents/alpha.yaml`,
--    `/Skills/triage`, `/Config/workflows`) as the object id of a
--    `kortix.role_assignments` row, with one of the three folder roles
--    (`folder-reader`, `folder-writer`, `folder-manager`). A separate type
--    from `folder` on purpose: every Files reader (mounts, shared Drives,
--    search, memory) reads `folder` rows, and a config grant must reach none
--    of them. Closed by default: a path no grant names takes only the
--    principal's role rule (apps/api iam/path-access.ts).
--
-- 2. Source `seed`: the rows the `path_access` switch writes from each
--    agent's live rule (its `kortix_permissions` ∩ ceiling). A re-seed
--    rewrites only its own rows, so it never undoes a person's share
--    (`manual`) or a row Kortix wrote for an agent's creator (`system`).
--    The new CHECK is added NOT VALID (a catalog update, no scan);
--    20261211145158000_config_object_grants_validate.sql validates it.
--
-- mixed-version-safe: the source CHECK is replaced by a strict superset:
-- every value the old one accepted ('manual', 'scim', 'sso', 'invite',
-- 'system') is still accepted, so no running API version writes a row the
-- new constraint rejects. Only the new code writes 'seed', and migrations
-- land before the rollout. The drop and the add run in one transaction, so
-- no window exists without a source check.
--
-- backfill-safe: kortix.object_policies is a 7-row lookup table read only by
-- the IAM engine and written only by migrations; the one INSERT below is a
-- seed row, ON CONFLICT DO NOTHING, and no writer queues behind it.

ALTER TABLE kortix.role_assignments
  DROP CONSTRAINT role_assignments_source_check;

ALTER TABLE kortix.role_assignments
  ADD CONSTRAINT role_assignments_source_check
  CHECK ("source" IN ('manual','scim','sso','invite','system','seed'))
  NOT VALID;

INSERT INTO kortix.object_policies (object_type, unscoped_default_for_member, description) VALUES
  ('config', 'closed', 'A path of the workspace''s config tree (/Agents, /Skills, /Config). Reached through a grant on it or a folder above it, else the principal''s role rule.')
ON CONFLICT (object_type) DO NOTHING;
