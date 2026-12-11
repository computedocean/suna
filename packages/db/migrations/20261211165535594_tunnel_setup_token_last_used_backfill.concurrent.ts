// Migration: tunnel_setup_token_last_used_backfill  (NON-TRANSACTIONAL -- batched data pass)
//
// batched-dml: walks over kortix.tunnel_connections in tunnel_id order, 1,000
// rows per statement, each statement its own short transaction. A walk ends
// after the last row, so its number of statements is the row count / 1,000,
// rounded up, and MAX_BATCHES bounds it. Idempotent: a second run writes no
// row.
//
// The previous migration gave every machine the deploy time as the last use
// of its setup token. This pass moves that value back to the machine's newest
// real sign of life: the newest of last_heartbeat_at,
// relay_owner_heartbeat_at, updated_at and created_at, the expression the
// tunnel cleanup reads for a silent registration
// (apps/api/src/tunnel/registrations.ts retireStaleUnidentifiedRegistrations).
// Every heartbeat writes the first three, so a machine online in the last 90
// days keeps working. A machine silent for more than 90 days is refused at
// its next handshake, and its person pairs it again.
//
// A row is written only when its sign of life is older than the stored value,
// so a machine that heartbeats during the pass keeps the newer value. Only
// setup_token_last_used_at is written; updated_at is not. No trigger on
// tunnel_connections fires on UPDATE. Row locks only; the house 5s lock budget
// keeps the heartbeat writers from queueing behind a batch.

export const shorthands = undefined;

const BATCH = 1000;
// A bound, not an expectation: 10 million machines.
const MAX_BATCHES = 10000;
const SIGN_OF_LIFE = 'greatest(t.last_heartbeat_at, t.relay_owner_heartbeat_at, t.updated_at, t.created_at)';

/** @param {import('node-pg-migrate').MigrationBuilder} pgm */
export const up = async (pgm) => {
  pgm.noTransaction();
  // pgm.db.query, not pgm.sql: pgm.sql() is queued until up() returns, so a
  // timeout set through it would not govern the batches below.
  await pgm.db.query(`set lock_timeout = '5s'`);
  await pgm.db.query(`set statement_timeout = '5min'`);

  let after = '00000000-0000-0000-0000-000000000000';
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const { rows } = await pgm.db.query(
      `
      with win as (
        select tunnel_id from kortix.tunnel_connections
         where tunnel_id > $1::uuid
         order by tunnel_id
         limit ${BATCH}
      ), moved as (
        update kortix.tunnel_connections t
           set setup_token_last_used_at = ${SIGN_OF_LIFE}
         where t.tunnel_id in (select tunnel_id from win)
           and ${SIGN_OF_LIFE} < t.setup_token_last_used_at
        returning 1
      )
      select (select tunnel_id::text from win order by tunnel_id desc limit 1) as last,
             (select count(*) from moved) as moved
      `,
      [after],
    );
    const last = rows[0]?.last;
    if (last == null) return;
    after = last;
  }
  throw new Error('tunnel_setup_token_last_used_backfill: batch bound reached');
};

export const down = false;
