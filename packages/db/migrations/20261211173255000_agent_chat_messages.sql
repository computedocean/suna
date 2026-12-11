-- Migration: agent_chat_messages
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

-- Bots v1 (flag `kortix_bot`): agent_chat_messages is the stored DM of one
-- person's chat with a Bot, apart from the sessions that do the work. A person
-- row is written when a prompt reaches the chat session; an agent row is
-- a `kortix board post` (`cli`) or the turn-end post (`auto`). `seq` orders
-- a chat and comes from agent_chats.last_message_seq, bumped in the insert's
-- transaction. Additive only: the new table is empty, so its checks, indexes
-- and FK scan nothing; the FK to agent_chats takes a brief SHARE ROW EXCLUSIVE
-- lock (bounded by lock_timeout). RLS on with no policy, as for the other Bot
-- tables. agent_chats.last_message_seq has a constant default: a
-- metadata-only change on PG >= 11, no rewrite. No backfill: a chat's earlier
-- session-log history stays in its sessions, and every chat starts at seq 0.

CREATE TABLE "kortix"."agent_chat_messages" (
	"message_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chat_id" uuid NOT NULL,
	"seq" bigint NOT NULL,
	"author" text NOT NULL,
	"user_id" uuid,
	"session_id" text,
	"run_id" uuid,
	"task_id" uuid,
	"text" text NOT NULL,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_chat_messages_author_check" CHECK ("kortix"."agent_chat_messages"."author" in ('person', 'agent')),
	CONSTRAINT "agent_chat_messages_source_check" CHECK ("kortix"."agent_chat_messages"."source" in ('person', 'cli', 'auto'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chats" ADD COLUMN "last_message_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_messages" ADD CONSTRAINT "agent_chat_messages_chat_id_agent_chats_chat_id_fk" FOREIGN KEY ("chat_id") REFERENCES "kortix"."agent_chats"("chat_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_agent_chat_messages_seq" ON "kortix"."agent_chat_messages" USING btree ("chat_id","seq");--> statement-breakpoint
CREATE INDEX "idx_agent_chat_messages_session" ON "kortix"."agent_chat_messages" USING btree ("session_id") WHERE "kortix"."agent_chat_messages"."session_id" IS NOT NULL;