import { expect } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { sessionRuntimeProjections } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

const operation = 'platform.runtime_projection.relay';

registerAuthorizationMatrix('runtime-projection-wire', {
  [operation]: async (cell) => {
    const projection = { schema: 'kortix.runtime.v1', harness: 'pi', epoch: 'fixture-boot', seq: 1 };
    const etag = 'fixture-projection';
    const response = await cell.request(operation, {
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      rawBody: new Blob([gzipSync(JSON.stringify({ session_id: cell.sessionId ?? crypto.randomUUID(), projection_etag: etag, projection }))]),
    });
    const rows = await db.select({ sessionId: sessionRuntimeProjections.sessionId, source: sessionRuntimeProjections.source,
      projection: sessionRuntimeProjections.projection, projectionEtag: sessionRuntimeProjections.projectionEtag })
      .from(sessionRuntimeProjections).where(eq(sessionRuntimeProjections.projectId, cell.projectId));
    if (!cell.sessionCaller) {
      expect(response.status).toBe(403);
      expect(rows).toEqual([]);
      return;
    }
    const { sessionId } = cell;
    if (!sessionId) throw new Error('Expected the synthetic runtime session');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, stored: 'stored', etag });
    expect(rows).toEqual([{ sessionId, source: 'daemon_push', projection, projectionEtag: etag }]);
  },
});
