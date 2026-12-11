-- Migration: agent_chat_tasks
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- REVIEW THE GENERATED SQL BELOW. drizzle-kit writes it from the diff between
-- kortix.ts and the snapshot; it knows the target shape, not how to reach it
-- without downtime. Check the same list `migrate:create` prints:
--   [ ] Bare NOT NULL added to an existing populated table (needs a backfill first).
--   [ ] Plain CREATE INDEX / DROP INDEX on an EXISTING table -- move it to
--       `pnpm migrate:create <slug> --concurrent`; it blocks writes here.
--   [ ] New FK/constraint on an existing table -- add NOT VALID, VALIDATE after.
--   [ ] A DROP/RENAME/ALTER ... TYPE the generator proposed from a STALE
--       snapshot. Delete anything already applied by an earlier migration.
--   [ ] Any DROP/RENAME/ALTER ... TYPE/DROP NOT NULL needs the enforced line:
-- mixed-version-safe: <why old code tolerates this change, or why it cannot still be running>
--   [ ] Any ALTER TYPE ... ADD VALUE needs:
-- enum-value-checked: <how you verified every env, including any faked baseline, has this value>

-- Bots Tasks v1 (flag `kortix_bot`): agent_chat_tasks holds one person's
-- tasks with a Bot (the intent and the person's decisions); the status shown
-- is derived on read. Additive only: the new table is empty, so its checks,
-- indexes and FKs scan nothing. The FKs to agent_chats / agent_chat_runs take a
-- brief SHARE ROW EXCLUSIVE lock (bounded by lock_timeout). RLS on with no
-- policy, as for the other Bot tables. The three agent_chat_runs columns have
-- constant or stable defaults: a metadata-only change on PG >= 11, no rewrite.
-- No backfill: a settled run stays a run, it does not become a task.

CREATE TABLE "kortix"."agent_chat_tasks" (
	"task_id" uuid PRIMARY KEY NOT NULL,
	"chat_id" uuid NOT NULL,
	"title" text NOT NULL,
	"brief" text DEFAULT '' NOT NULL,
	"state" text NOT NULL,
	"origin" text NOT NULL,
	"session_id" text,
	"run_id" uuid,
	"created_by_session_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"done_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	CONSTRAINT "agent_chat_tasks_state_check" CHECK ("kortix"."agent_chat_tasks"."state" in ('suggested', 'started', 'done', 'archived')),
	CONSTRAINT "agent_chat_tasks_origin_check" CHECK ("kortix"."agent_chat_tasks"."origin" in ('person', 'bot', 'suggestion')),
	CONSTRAINT "agent_chat_tasks_title_check" CHECK (char_length("kortix"."agent_chat_tasks"."title") <= 200),
	CONSTRAINT "agent_chat_tasks_brief_check" CHECK (char_length("kortix"."agent_chat_tasks"."brief") <= 8000)
);
--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_tasks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_runs" ADD COLUMN "report" text;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_runs" ADD COLUMN "outputs" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_runs" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_tasks" ADD CONSTRAINT "agent_chat_tasks_chat_id_agent_chats_chat_id_fk" FOREIGN KEY ("chat_id") REFERENCES "kortix"."agent_chats"("chat_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_tasks" ADD CONSTRAINT "agent_chat_tasks_run_id_agent_chat_runs_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "kortix"."agent_chat_runs"("run_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_chat_tasks_chat" ON "kortix"."agent_chat_tasks" USING btree ("chat_id","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_agent_chat_tasks_session" ON "kortix"."agent_chat_tasks" USING btree ("session_id") WHERE "kortix"."agent_chat_tasks"."session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_agent_chat_tasks_run" ON "kortix"."agent_chat_tasks" USING btree ("run_id");