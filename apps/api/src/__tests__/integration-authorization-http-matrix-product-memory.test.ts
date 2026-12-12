import { afterAll, expect, mock } from 'bun:test';
import { projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { ensurePersonalFolder, ensureProjectDrive } from '../drives/service';
import { setVolumeOpsForTests } from '../memory/volume-ops';
import { validateServiceAccountToken } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { FakeVolume } from './helpers/memory-fake-volume';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Storage availability is the only provider check. Every file operation uses the existing in-memory volume.
const volumes = await import('../drives/volumes');
mock.module('../drives/volumes', () => ({ ...volumes, driveStorageAvailable: () => true }));
afterAll(() => setVolumeOpsForTests(null));

const pageId = Buffer.from('mykortix\ntone.md').toString('base64url');
const agent = { agent: 'mykortix' };
const page = { ...agent, name: 'tone' };
const ordinaryPage = { pageId };
const seed = '# Tone\n\nUse concise synthetic replies.\n';
const contracts = {
  'memory.layers.get': { input: { params: { layerKey: 'mykortix' } }, status: 200, output: { layer_id: 'mykortix' } },
  'memory.layers.pages.list': { input: { params: { layerKey: 'mykortix' } }, status: 200, output: { pages: expect.arrayContaining([expect.objectContaining({ title: 'Tone' })]) } },
  'memory.layers.pages.create': { input: { params: { layerKey: 'mykortix' }, body: { type: 'other', title: 'New fact', body: 'A synthetic fact.' } }, status: 201, output: { title: 'New fact' }, writes: 'new-fact.md' },
  'memory.layers.notes.create': { input: { params: { layerKey: 'mykortix' }, body: { text: 'Remember the synthetic preference.' } }, status: 201, output: { title: 'Notes' }, writes: 'Notes.md' },
  'memory.pages.get': { input: { params: ordinaryPage }, status: 200, output: { title: 'Tone', body: 'Use concise synthetic replies.\n' } },
  'memory.pages.update': { input: { params: ordinaryPage, body: { base_version: 1, body: 'Updated synthetic preference.' } }, status: 200, output: { body: 'Updated synthetic preference.\n' }, writes: 'tone.md' },
  'memory.pages.delete': { input: { params: ordinaryPage }, status: 200, output: { ok: true }, removes: 'tone.md' },
  'memory.pages.history.list': { input: { params: ordinaryPage }, status: 200, output: { versions: expect.any(Array) } },
  'memory.search': { input: { query: { q: 'concise', layer: 'mykortix' } }, status: 200, output: { hits: expect.arrayContaining([expect.objectContaining({ title: 'Tone' })]) } },
  'memory.me.agent.get': { input: { params: agent }, status: 200, output: { entries: expect.arrayContaining([expect.objectContaining({ name: 'tone' })]) } },
  'memory.me.agent.pages.get': { input: { params: page }, status: 200, output: { name: 'tone', body: 'Use concise synthetic replies.' } },
  'memory.me.agent.pages.set': { input: { params: { ...agent, name: 'personal-fact' }, body: { description: 'Synthetic preference', type: 'feedback', body: 'Use a short list.' } }, status: 201, output: { created: true, page: { name: 'personal-fact' } }, writes: 'personal-fact.md' },
  'memory.me.agent.pages.delete': { input: { params: page }, status: 200, output: { ok: true, name: 'tone' }, removes: 'tone.md' },
};

registerAuthorizationMatrix('product-memory', Object.fromEntries(Object.entries(contracts).map(([operation, contract]) => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const volume = new FakeVolume();
    setVolumeOpsForTests(volume);
    if (cell.sessionId) await db.update(projectSessions).set({ agentName: cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent' }).where(eq(projectSessions.sessionId, cell.sessionId));
    const userId = cell.caller === 'service-account' ? (await validateServiceAccountToken(cell.token)).serviceAccountId : cell.userId;
    if (!userId) throw new Error('Missing synthetic principal');
    const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
    const root = cell.caller === 'service-account' ? '/Users/no-personal-folder/Memory/mykortix' : `${await ensurePersonalFolder(drive, userId)}/Memory/mykortix`;
    volume.put(`${root}/tone.md`, seed);
    const seededPage = volume.files.get(`${root}/tone.md`);
    if (!seededPage) throw new Error('Missing synthetic memory page');
    const input = operation === 'memory.pages.update'
      ? { ...contract.input, body: { base_version: seededPage.mtime, body: 'Updated synthetic preference.' } }
      : contract.input;
    const before = new Map(volume.files);
    const allowed = !(cell.role === 'none' && cell.caller !== 'service-account') &&
      (!cell.sessionCaller || (operation.startsWith('memory.me.') && cell.caller === 'my-kortix'));
    const unchanged = () => expect(volume.files).toEqual(before);
    const changed = () => {
      if ('writes' in contract) expect(volume.files.get(`${root}/${contract.writes}`)?.text).not.toBe(before.get(`${root}/${contract.writes}`)?.text);
      else if ('removes' in contract) expect(volume.files.has(`${root}/${contract.removes}`)).toBe(false);
      else unchanged();
    };
    const response = await cell.request(operation, input);
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
      unchanged();
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      unchanged();
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        if (cell.decision === 'deny') {
          expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
          unchanged();
        } else if (allowed) {
          expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { output_preview: expect.stringContaining(`"status":${contract.status}`) } });
          changed();
        } else {
          expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
          unchanged();
        }
      }
    } else if (cell.caller === 'service-account') {
      // A service account has no personal Drive folder. The real folder grant validator refuses it.
      expect(response.status).toBe(404);
      const body = await response.json();
      expect(body.message ?? body.error).toBe('principal_id is not a known user');
      unchanged();
    } else if (allowed) {
      expect(response.status, operation).toBe(contract.status);
      expect(await response.json()).toMatchObject(contract.output);
      changed();
    } else {
      expect(response.status, operation).toBe(403);
      const body = await response.json();
      if (cell.sessionCaller && cell.role !== 'none') expect(body).toMatchObject({ code: operation.startsWith('memory.me.') ? 'my_kortix_only' : 'use_files' });
      else expect(body.message ?? body.error).toBe('You do not have access to this workspace');
      unchanged();
    }
  },
])));
