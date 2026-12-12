import { expect } from 'bun:test';
import { projectGitConnections } from '@kortix/db';
// eslint-disable-next-line kortix-api/projects-surface -- Seed an inert stored generic credential; never call a hosting provider.
import { upsertProjectGitCredential } from '../projects/lib/git';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('product-git-token', {
  'git_token.create': async (cell: AuthorizationMatrixCell) => {
    const operation = 'git_token.create';
    const value = 'synthetic-inert-git-value';
    const credential = await upsertProjectGitCredential({ accountId: cell.accountId, projectId: cell.projectId, provider: 'generic', token: value, createdBy: cell.userId });
    await db.insert(projectGitConnections).values({ accountId: cell.accountId, projectId: cell.projectId, provider: 'generic', repoUrl: 'https://repo.example.test/synthetic.git', defaultBranch: 'main', authMethod: 'project_credential', credentialRef: credential.credentialId, managed: true, status: 'connected' });
    const response = await cell.request(operation);
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      // Local-only operations are deliberately absent from the agent connector catalog; Ask cannot execute one.
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'action_not_found', operation });
    } else if (cell.caller === 'person' && (cell.role === 'owner' || cell.role === 'manager')) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ push_token: value, git_username: 'x-access-token' });
    } else {
      expect(response.status).toBe(403);
      const body = await response.json();
      if (cell.sessionCaller && cell.role !== 'none' && (cell.caller !== 'my-kortix' || cell.role !== 'member')) expect(body).toMatchObject({ code: 'agent_human_only_action' });
    }
  },
});
