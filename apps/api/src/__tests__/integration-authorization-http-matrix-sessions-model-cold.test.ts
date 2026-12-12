import { expect } from 'bun:test';
import { auditEvents, projectSessions, serviceAccounts, sessionLifecycleCommands } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
// eslint-disable-next-line kortix-api/projects-surface -- Seed the cold session through its guarded status owner.
import { transitionSession } from '../projects/session-lifecycle/status-transitions';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// Servability reads the declared local provider; no inference or runtime starts.
const model = 'matrix/local-model';
registerAuthorizationMatrix('sessions-model-cold', {
  'sessions.model.set': async cell => {
    const operation = 'sessions.model.set';
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    let owner = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing local service account');
      owner = service.serviceAccountId;
    }
    if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: owner, agentName: 'mykortix', status: 'stopped', visibility: 'project', metadata: { synthetic: true } });
    else {
      expect(await transitionSession('stop', sessionId)).toBe(true);
      await db.update(projectSessions).set({ agentName: cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent' }).where(eq(projectSessions.sessionId, sessionId));
    }
    const rows = () => db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    const commands = () => db.select().from(sessionLifecycleCommands).where(and(eq(sessionLifecycleCommands.sessionId, sessionId), sql`${sessionLifecycleCommands.payload} ? 'modelSwitch'`));
    const resumes = () => db.select().from(sessionLifecycleCommands).where(and(eq(sessionLifecycleCommands.sessionId, sessionId), eq(sessionLifecycleCommands.source, 'system:approval-resume')));
    const audits = () => db.select().from(auditEvents).where(and(eq(auditEvents.sessionId, sessionId), eq(auditEvents.action, 'session.model.changed')));
    const before = await rows();
    expect(await commands()).toEqual([]);
    expect(await audits()).toEqual([]);
    const response = await cell.request(operation, { params: { sessionId }, body: { model } });
    const expected = { model: `kortix/${model}`, applied_live: false, detail: 'stored — applies when the sandbox next starts' };
    let changed = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await rows()).toEqual(before);
      expect(await commands()).toEqual([]);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        changed = cell.decision === 'approve';
        const held = await cell.held(id);
        expect(structuredClone(held)).toMatchObject(changed ? { state: 'ok' } : { state: 'cancelled' });
        if (changed) expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200, data: expected });
      }
    } else {
      changed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status, await response.clone().text()).toBe(changed ? 200 : 403);
      if (changed) expect(await response.json()).toEqual(expected);
      else {
        const output = await response.json();
        expect(output.message ?? output.error).toBe('You do not have access to this workspace');
      }
    }
    const resumed = await resumes();
    const approvalResolved = cell.sessionCaller && cell.policy.startsWith('ask') && cell.role !== 'none';
    expect(resumed).toHaveLength(approvalResolved ? 1 : 0);
    if (approvalResolved) expect(resumed[0]).toMatchObject({ status: 'queued', source: 'system:approval-resume' });
    if (!changed) {
      expect(await rows()).toEqual(before);
      expect(await commands()).toEqual([]);
      expect(await audits()).toEqual([]);
      return;
    }
    const [saved] = await rows();
    expect(saved).toMatchObject({ status: 'stopped', createdBy: owner, metadata: { model: `kortix/${model}` } });
    const stored = await commands();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ status: 'succeeded', actorUserId: owner, sessionId,
      payload: { modelSwitch: { from: null, to: `kortix/${model}`, prompt: null, actorSessionId: cell.sessionId } } });
    const recorded = await audits();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ action: 'session.model.changed', outcome: 'success', actorUserId: owner,
      actorType: cell.sessionCaller ? 'agent_session' : 'user', agentId: cell.sessionId });
  },
}, { metadata: { custom_llm_providers: [{ id: 'matrix', name: 'Local matrix', base_url: 'http://127.0.0.1:1/v1',
  models: [{ id: 'local-model', name: 'Local model', context: 4096, output: 1024 }] }] } });
