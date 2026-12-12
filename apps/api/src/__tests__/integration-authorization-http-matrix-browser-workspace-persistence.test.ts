import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { accountMembers } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { ensureProjectDrive, findProjectDrive } from '../drives/service';
import { db } from '../shared/db';
import { getSupabase } from '../shared/supabase';
import { accountsView, deleteAccountRows, projectsView } from '../workspaces/rows';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { insertIntoView } from './helpers/compat-views';
import { seedAccount } from './helpers/integration-fixtures';

const original = {
  KORTIX_BILLING_INTERNAL_ENABLED: config.KORTIX_BILLING_INTERNAL_ENABLED,
  ENTERPRISE_LICENSE_AVAILABLE: config.ENTERPRISE_LICENSE_AVAILABLE,
  KORTIX_STORAGE_BACKEND: config.KORTIX_STORAGE_BACKEND,
};
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>';
const hash = createHash('sha256').update(svg).digest('hex').slice(0, 12);
const objects: string[] = [];
const targets: string[] = [];
const bucket = () => getSupabase().storage.from('branding');

beforeAll(async () => {
  const local = new URL(config.SUPABASE_URL);
  if (local.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(local.hostname)) {
    throw new Error('Branding matrix requires the test runner’s local Storage');
  }
  config.KORTIX_BILLING_INTERNAL_ENABLED = false;
  config.ENTERPRISE_LICENSE_AVAILABLE = true;
  config.KORTIX_STORAGE_BACKEND = 'supabase';
  const storage = getSupabase().storage;
  // The disposable Storage service can have an empty bucket catalog before migrations.
  if ((await storage.getBucket('branding')).error) {
    const result = await storage.createBucket('branding', { public: true });
    if (result.error && (await storage.getBucket('branding')).error) throw result.error;
  }
});

registerAuthorizationMatrix('browser-workspace-persistence', {
  'branding.assets.upload': async cell => {
    const operation = 'branding.assets.upload';
    const form = new FormData();
    form.set('file', new File([svg], 'synthetic.svg', { type: 'image/svg+xml' }));
    const path = `${cell.accountId}/logo-${hash}.svg`;
    objects.push(path);
    const response = await cell.request(operation, { params: { kind: 'logo' }, rawBody: form });
    const allowed = cell.caller === 'person' && cell.role === 'owner';
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller) {
      const id = await cell.approvalId(response, operation);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        // A held call does not preserve the multipart bytes. Once past IAM,
        // the native handler refuses the missing file; this is not an upload.
        const canWrite = cell.caller !== 'my-kortix' || cell.role === 'owner';
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny'
          ? { state: 'cancelled' }
          : { state: 'error', outcome: { message: expect.stringContaining(canWrite ? 'answered HTTP 400' : 'answered HTTP 403') } });
      }
    } else {
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) expect(await response.json()).toMatchObject({ branding: { logo_url: expect.stringContaining(path) }, entitled: true });
    }
    const [row] = await db.select({ branding: accountsView.branding }).from(accountsView).where(eq(accountsView.accountId, cell.accountId));
    const stored = await bucket().list(cell.accountId);
    expect(stored.error).toBeNull();
    if (allowed) {
      expect(row?.branding).toMatchObject({ logo_url: expect.stringContaining(path) });
      expect(stored.data).toEqual([expect.objectContaining({ name: `logo-${hash}.svg`, metadata: expect.objectContaining({ mimetype: 'image/svg+xml' }) })]);
      const downloaded = await bucket().download(path);
      expect(downloaded.error).toBeNull();
      expect(await downloaded.data?.text()).toBe(svg);
    } else {
      expect(row?.branding).toEqual({});
      expect(stored.data).toEqual([]);
    }
  },
  'workspaces.transfer': async cell => {
    const operation = 'workspaces.transfer';
    const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
    expect(drive.platinumVolumeId).toBeNull();
    const target = await seedAccount('matrix-transfer-target');
    targets.push(target);
    const readAccount = async () => (await db.select({ accountId: projectsView.accountId }).from(projectsView)
      .where(eq(projectsView.projectId, cell.projectId)))[0]?.accountId;
    const allowed = cell.caller === 'person' && (cell.role === 'owner' || cell.role === 'manager');
    if (cell.caller === 'person' && !cell.browserSession) throw new Error('Transfer needs a local browser session');
    if (allowed) {
      const denied = await cell.request(operation, { body: { account_id: target }, credential: cell.browserSession?.token });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ error: 'You do not have permission to create projects in the target account' });
      expect(await readAccount()).toBe(cell.accountId);
    }
    const destination = allowed ? await seedAccount('matrix-transfer-allowed-target') : target;
    if (allowed) targets.push(destination);
    await insertIntoView(db, accountMembers, { accountId: destination, userId: cell.userId, accountRole: 'owner' });
    const response = await cell.request(operation, { body: { account_id: destination }, credential: cell.browserSession?.token });
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller) {
      const id = await cell.approvalId(response, operation);
      expect(await readAccount()).toBe(cell.accountId);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny'
          ? { state: 'cancelled' }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      }
    } else {
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) expect(await response.json()).toEqual({ ok: true, project_id: cell.projectId, account_id: destination });
    }
    const accountId = allowed ? destination : cell.accountId;
    expect(await readAccount()).toBe(accountId);
    expect(await findProjectDrive(cell.projectId)).toMatchObject({ driveId: drive.driveId, accountId, platinumVolumeId: null });
  },
}, { browserAuth: true });

afterAll(async () => {
  try {
    if (objects.length) {
      const { error } = await bucket().remove(objects);
      if (error) throw error;
    }
    for (const id of targets) await deleteAccountRows(eq(accountsView.accountId, id));
  } finally {
    Object.assign(config, original);
  }
});
