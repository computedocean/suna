import { expect } from 'bun:test';
import { appArtifacts, appDeployments, apps, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// Exercise only metadata transitions: no image resolution, object upload,
// runtime, DNS, edge configuration, or external App URL changes.
const operations = ['apps.update', 'apps.artifacts.create', 'apps.artifacts.finalize', 'apps.deployments.delete'];
const image = 'registry.example.test/local/fixture:1';
const bytes = Buffer.from('local archive metadata\n');
const sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
registerAuthorizationMatrix('apps-release-mutations', Object.fromEntries(operations.map(operation => [operation, async cell => {
  const { accountId, projectId, userId } = cell;
  const appId = crypto.randomUUID();
  const artifactId = crypto.randomUUID();
  const deploymentId = crypto.randomUUID();
  const isUpdate = operation === 'apps.update';
  const isCreate = operation === 'apps.artifacts.create';
  const isFinalize = operation === 'apps.artifacts.finalize';
  const projectArtifacts = () => db.select({ id: appArtifacts.artifactId, kind: appArtifacts.kind, status: appArtifacts.status, image: appArtifacts.imageReference, sha256: appArtifacts.sha256, size: appArtifacts.sizeBytes }).from(appArtifacts).where(eq(appArtifacts.projectId, projectId));
  const readApp = () => db.select({ name: apps.name, externalUrl: apps.externalUrl }).from(apps).where(eq(apps.appId, appId));
  const readDeployment = () => db.select({ status: appDeployments.status }).from(appDeployments).where(eq(appDeployments.deploymentId, deploymentId));
  if (isUpdate || operation === 'apps.deployments.delete') {
    await db.insert(apps).values({ appId, accountId, projectId, slug: `local-${appId}`, name: 'Local metadata fixture', routeKey: appId.replaceAll('-', '').slice(0, 16), accessMode: 'project', externalUrl: 'https://fixture.example.test', createdBy: userId });
  }
  if (isFinalize) {
    await db.insert(appArtifacts).values({ accountId, projectId, artifactId, kind: 'archive', status: 'uploading', objectPath: `local/${artifactId}.tar.gz`, mediaType: 'application/gzip', createdBy: userId });
  }
  if (operation === 'apps.deployments.delete') {
    await db.insert(appDeployments).values({ appId, deploymentId, version: 1, status: 'failed', sourceKind: 'convex', runtimeVersion: 'local-fixture', createdBy: userId });
  }
  const readArchive = async () => (await projectArtifacts()).filter(row => row.id === artifactId);
  const read = isUpdate ? readApp : isCreate ? projectArtifacts : isFinalize ? readArchive : readDeployment;
  const before = await read();
  const input: Parameters<typeof cell.request>[1] = isUpdate ? { params: { appId }, body: { name: 'Renamed local App' } }
    : isCreate ? { body: { kind: 'oci_image', image } }
    : isFinalize ? { params: { artifactId }, body: { sha256, size_bytes: bytes.length } }
    : { params: { appId, deploymentId } };
  const response = await cell.request(operation, input);
  const allowed = cell.caller !== 'service-account' && cell.role !== 'none'
    && (cell.role !== 'member' || (cell.sessionCaller && cell.caller !== 'my-kortix'));
  const success = isCreate ? 201 : 200;
  let changed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect(await read()).toEqual(before);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      changed = cell.decision === 'approve' && allowed;
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : changed ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, status: 'queued', attempts: 0 }] : []);
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? success : 403);
    const body = await response.json();
    if (allowed) {
      changed = true;
      if (isUpdate) expect(body).toMatchObject({ app_id: appId, name: 'Renamed local App' });
      else if (isCreate) expect(body).toMatchObject({ artifact: { artifact_id: expect.any(String), project_id: projectId, status: 'ready', image_reference: image }, upload: null });
      else if (isFinalize) expect(body).toMatchObject({ artifact_id: artifactId, status: 'uploaded', sha256, size_bytes: bytes.length });
      else expect(body).toEqual({ ok: true, deployment_id: deploymentId, image: 'none' });
    } else expect(body.message ?? body.error).toEqual(expect.any(String));
  }
  if (!changed) expect(await read()).toEqual(before);
  else if (isUpdate) expect(await readApp()).toEqual([{ name: 'Renamed local App', externalUrl: 'https://fixture.example.test' }]);
  else if (isCreate) expect(await projectArtifacts()).toEqual([{ id: expect.any(String), kind: 'oci_image', status: 'ready', image, sha256: null, size: null }]);
  else if (isFinalize) expect(await readArchive()).toEqual([{ id: artifactId, kind: 'archive', status: 'uploaded', image: null, sha256, size: bytes.length }]);
  else expect(await readDeployment()).toEqual([{ status: 'deleted' }]);
}])));
