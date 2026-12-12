import { afterAll, beforeAll, expect } from 'bun:test';
import { artifacts } from '@kortix/db';
import { config } from '../config';
import { ensureProjectDrive } from '../drives/service';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { fakePlatinum } from './helpers/fake-config-volume';

// eslint-disable-next-line kortix-api/layers -- Compare the registered request with a truly anonymous call of the assembled app.
const { app } = await import('../app');
const fake = fakePlatinum();
const previousContentUrl = config.ARTIFACT_CONTENT_URL;
const contentOrigin = 'http://localhost:8008';
beforeAll(() => {
  fake.install();
  config.ARTIFACT_CONTENT_URL = contentOrigin;
});
afterAll(() => {
  config.ARTIFACT_CONTENT_URL = previousContentUrl;
  fake.uninstall();
});

const operation = 'artifacts.public.get';
registerAuthorizationMatrix('apps-artifact-public', {
  [operation]: async cell => {
    const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
    const artifactId = crypto.randomUUID();
    const privateId = crypto.randomUUID();
    const updatedAt = new Date('2026-01-01T00:00:00Z');
    const fixture = {
      entry: 'index.md', title: 'Local public fixture', type: 'doc', projectId: cell.projectId,
      accountId: cell.accountId, driveId: drive.driveId, folder: false, createdByUserId: cell.userId, updatedAt,
    };
    await db.insert(artifacts).values([
      { ...fixture, artifactId, root: `/Shared/${artifactId}`, visibility: 'public' },
      { ...fixture, artifactId: privateId, root: `/Shared/${privateId}`, visibility: 'private' },
    ]);
    const reads = fake.reads.length;
    const output = {
      artifact_id: artifactId, title: fixture.title, description: null, type: 'doc', kind: 'doc',
      entry: 'index.md', files: ['index.md'], updated_at: updatedAt.toISOString(),
      content_url: `${contentOrigin}/v1/artifacts/p/${artifactId}/`,
    };
    // Public metadata is intentionally anon: auth and connector policy do not gate it.
    for (const response of [
      await cell.request(operation, { params: { artifactId } }),
      await app.request(`/v1/artifacts/meta/${artifactId}`),
    ]) {
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')?.split(',').map(directive => directive.trim())).toContain('no-store');
      expect(await response.json()).toEqual(output);
    }
    for (const response of [
      await cell.request(operation, { params: { artifactId: privateId } }),
      await app.request(`/v1/artifacts/meta/${privateId}`),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Artifact not found' });
    }
    expect(fake.reads).toHaveLength(reads);
    expect(fake.writes).toHaveLength(0);
  },
}, { metadata: { experimental: { path_access: false } } });
