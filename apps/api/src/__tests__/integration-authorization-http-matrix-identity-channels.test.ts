import { expect } from 'bun:test';
import { projectUserMarks, serviceAccounts } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const read = 'onboarding.channels.get';
const write = 'onboarding.channels.marks.create';
const mark = 'channels_intro';
const mayUseChannels = (cell: AuthorizationMatrixCell) =>
  (cell.caller === 'person' && cell.role !== 'none') || cell.caller === 'service-account';
const marks = (projectId: string) => db.select({ userId: projectUserMarks.userId, mark: projectUserMarks.mark })
  .from(projectUserMarks).where(eq(projectUserMarks.projectId, projectId));
const parseList = (value: string | undefined) => value === undefined ? null : value.split(',').map(value => value.trim()).filter(Boolean);

registerAuthorizationMatrix('identity-channels', {
  'auth.client_config.get': async cell => {
    // Each synthetic client gets its own bucket in the in-process HTTP app.
    const response = await cell.request('auth.client_config.get', { headers: { 'x-real-ip': crypto.randomUUID() } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      supabase_url: config.SUPABASE_PUBLIC_URL || config.SUPABASE_URL,
      supabase_anon_key: config.SUPABASE_ANON_KEY || null,
      frontend_url: config.FRONTEND_URL || null,
      auth_methods: parseList(config.KORTIX_PUBLIC_AUTH_METHODS),
      auth_providers: parseList(config.KORTIX_PUBLIC_AUTH_PROVIDERS),
    });
  },
  [read]: async cell => {
    const other = { projectId: cell.projectId, userId: crypto.randomUUID(), mark };
    await db.insert(projectUserMarks).values(other);
    const response = await cell.request(read);
    const allowed = mayUseChannels(cell);
    expect(response.status).toBe(allowed ? 200 : 403);
    if (allowed) {
      expect(await response.json()).toEqual({
        intro_seen: false,
        get_started: { visible: true, create_channel: false, remember: false, open_dm: false },
      });
    }
    expect(await marks(cell.projectId)).toEqual([{ userId: other.userId, mark }]);
  },
  [write]: async cell => {
    const before = await marks(cell.projectId);
    const body = { mark };
    const allowed = mayUseChannels(cell);
    const response = await cell.request(write, { body });
    expect(response.status).toBe(allowed ? 204 : 403);
    if (!allowed) {
      expect(await marks(cell.projectId)).toEqual(before);
      return;
    }
    expect((await cell.request(write, { body })).status).toBe(204);
    const after = await marks(cell.projectId);
    expect(after).toHaveLength(before.length + 1);
    // A standalone service account has its own identity, not its creator's.
    const userId = cell.caller === 'service-account'
      ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts)
        .where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
      : cell.userId;
    if (!userId) throw new Error('Expected the authorized principal');
    expect(after).toEqual(expect.arrayContaining([...before, { userId, mark }]));
    if (cell.caller === 'service-account') expect(after).not.toContainEqual({ userId: cell.userId, mark });
    const state = await cell.request(read);
    expect(state.status).toBe(200);
    expect(await state.json()).toMatchObject({ intro_seen: true });
  },
}, { metadata: { experimental: { channels: true } } });
