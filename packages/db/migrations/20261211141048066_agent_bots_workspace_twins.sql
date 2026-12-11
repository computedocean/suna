-- Migration: agent_bots_workspace_twins
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- 20261210094330822_agent_bots added agent_chats and agent_profiles with a
-- foreign key into projects(project_id) and no workspace twin. Every such key
-- has a NO ACTION, deferred twin into workspaces(workspace_id), named
-- `<table>_project_id_workspaces_fk`
-- (packages/db/scripts/workspaces-twin-foreign-keys.integration.test.ts).
-- Both tables are new and written only behind the `kortix_bot` flag, which is
-- off by default: empty in staging and prod (this runs in the same deploy that
-- creates them), a few rows at most on dev. Each ADD takes a brief SHARE ROW
-- EXCLUSIVE lock on workspaces (bounded by lock_timeout), and each VALIDATE
-- scans a table of at most a few rows.
ALTER TABLE kortix.agent_chats ADD CONSTRAINT agent_chats_project_id_workspaces_fk
  FOREIGN KEY (project_id) REFERENCES kortix.workspaces(workspace_id)
  ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
-- Safe: agent_chats is new and written only behind the off-by-default kortix_bot flag.
-- squawk-ignore constraint-missing-not-valid
ALTER TABLE kortix.agent_chats VALIDATE CONSTRAINT agent_chats_project_id_workspaces_fk;

ALTER TABLE kortix.agent_profiles ADD CONSTRAINT agent_profiles_project_id_workspaces_fk
  FOREIGN KEY (project_id) REFERENCES kortix.workspaces(workspace_id)
  ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED NOT VALID;
-- Safe: agent_profiles is new and written only behind the off-by-default kortix_bot flag.
-- squawk-ignore constraint-missing-not-valid
ALTER TABLE kortix.agent_profiles VALIDATE CONSTRAINT agent_profiles_project_id_workspaces_fk;
