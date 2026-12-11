import { projectSecrets } from '@kortix/db';
import { HTTPException } from 'hono/http-exception';
import { ACCOUNT_ACTIONS, PROJECT_ACTIONS, assertAuthorized, workspaceRoleFor } from '../../iam';
import type { Actor } from '../../iam/actor';
import { approvedOperationPerson } from '../../iam/approved-operation-person';
import { PERSON_APPROVED_OPERATION } from '../../iam/kortix-rules';
import { assignRole } from '../../iam/assignments';
import { createServiceAccount } from '../../repositories/service-accounts';
import { runAuditedTransaction } from '../../shared/audit';
import { db, withDbTransaction } from '../../shared/db';
import { encryptProjectSecret } from './envelope';

export async function createServiceAccountSecret(actor: Actor, projectId: string, input: {
  secret_name: string; name: string; role: 'member'; description?: string;
}): Promise<{ service_account_id: string; secret_name: string }> {
  return withDbTransaction(async () => {
    const { person, sessionId, tokenId, approvedBy } = await approvedOperationPerson(actor, projectId, PERSON_APPROVED_OPERATION.CREATE_SERVICE_ACCOUNT_SECRET);
    const personId = person.userId;
    await assertAuthorized(person, PROJECT_ACTIONS.PROJECT_SECRET_WRITE, { type: 'project', id: projectId });
    await assertAuthorized(person, ACCOUNT_ACTIONS.TOKEN_CREATE);
    if (!await workspaceRoleFor(person, projectId)) throw new HTTPException(403, { message: 'The person must hold at least workspace member role.' });
    return runAuditedTransaction(async () => {
      const created = await createServiceAccount({ accountId: actor.accountId, name: input.name, description: input.description, createdBy: personId });
      await assignRole(person, actor.accountId, { principal: { type: 'service_account', id: created.serviceAccountId }, roleKey: 'member', scope: { type: 'project', id: projectId } });
      // App runtime resolution accepts runtime strategy. Sandbox delivery requires
      // consumer=sandbox; connector reads require broker. Neither can spend this row.
      await db.insert(projectSecrets).values({ projectId, identifier: input.secret_name, name: input.secret_name,
        valueEnc: encryptProjectSecret(projectId, created.secret), scope: 'runtime', strategy: 'runtime',
        consumer: 'connector', strategyLocked: true, createdBy: personId, rotatedAt: new Date(),
      });
      return { service_account_id: created.serviceAccountId, secret_name: input.secret_name };
    }, receipt => ({ accountId: actor.accountId, projectId, sessionId,
      actorType: 'agent', actorUserId: actor.userId, onBehalfOfUserId: personId,
      credentialKind: actor.credential.kind, credentialId: tokenId,
      action: 'iam.service_account.create_secret', resourceType: 'service_account', resourceId: receipt.service_account_id,
      after: { secret_name: receipt.secret_name, role: 'member', approved_by: approvedBy },
    }));
  });
}
