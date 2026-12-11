-- Migration: config_object_grants_validate
--
-- Step 2/2 for 20261211145157000_config_object_grants.sql, which added the
-- source CHECK NOT VALID. It already governs every INSERT and UPDATE; this
-- marks the pre-existing rows as checked. Every existing row has a source the
-- old CHECK accepted, and the new list holds every one of them, so the
-- validation cannot fail on any environment's data.
--
-- VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE on kortix.role_assignments.
-- It blocks no read and no ordinary write; it excludes only concurrent DDL and
-- VACUUM, for one sequential scan of the table.
--
-- mixed-version-safe: adds no column, drops nothing, renames nothing. No
-- deployed version, old or new, can observe a difference.
--
-- backfill-safe: no DML.

set lock_timeout = '3s';
set statement_timeout = '300s';

-- squawk-ignore constraint-missing-not-valid
ALTER TABLE kortix.role_assignments
  VALIDATE CONSTRAINT role_assignments_source_check;
