import { afterAll, beforeAll, expect } from 'bun:test';
import { apps, connectors, projectTriggerRuntime } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { appEventToken } from '../apps/events';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// The actual App-token issuer reads this override at call time. Only this process knows the fixture key.
/* eslint-disable no-restricted-properties -- Exercise real token issuance with an ephemeral process-only key, never the configured signing key. */
const previousSecret = process.env.KORTIX_APPS_ACCESS_SECRET;
beforeAll(() => { process.env.KORTIX_APPS_ACCESS_SECRET = crypto.randomUUID(); });
afterAll(() => {
  if (previousSecret === undefined) delete process.env.KORTIX_APPS_ACCESS_SECRET;
  else process.env.KORTIX_APPS_ACCESS_SECRET = previousSecret;
});
/* eslint-enable no-restricted-properties */

const operation = 'apps.connector_subscriptions.list';
registerAuthorizationMatrix('apps-connector-subscriptions', {
  [operation]: async cell => {
    const { accountId, projectId, userId } = cell;
    const appId = crypto.randomUUID();
    const siblingId = crypto.randomUUID();
    const app = (id: string, slug: string) => ({ appId: id, projectId, accountId, slug, name: slug,
      routeKey: id.replaceAll('-', '').slice(0, 16), accessMode: 'private' as const, createdBy: userId,
    });
    await db.insert(apps).values([app(appId, 'sales-app'), app(siblingId, 'other-app')]);
    const declared = (slug: string, name: string) => ({ type: `connector.${slug}.${name}`, title: name, description: name, subject: null, data: {} });
    await db.insert(connectors).values([
      { projectId, accountId, slug: 'sales', name: 'Sales', providerType: 'app', config: { app: 'sales-app' }, events: [declared('sales', 'lead.created'), declared('sales', 'lead.archived')] },
      { projectId, accountId, slug: 'other', name: 'Other', providerType: 'app', config: { app: 'other-app' }, events: [declared('other', 'lead.created')] },
    ]);
    const trigger = (slug: string, enabled: boolean, types: string[]) => ({ projectId, slug, triggerType: 'log', enabled,
      scheduleRevision: 'c'.repeat(64), scheduleSpec: {
        slug, path: `kortix.yaml#triggers.${slug}`, name: slug, type: 'log', agent: 'default', model: null, enabled,
        promptTemplate: 'Record a synthetic event', cron: null, runAt: null, timezone: 'UTC', secretEnv: null,
        sessionMode: 'fresh', pinnedSessionId: null, sessionKey: null, filter: null, log: { types, source: null, subject: null },
      },
    });
    await db.insert(projectTriggerRuntime).values([
      trigger('enabled-events', true, ['connector.sales.lead.created', 'connector.sales.undeclared', 'connector.other.lead.created']),
      trigger('disabled-event', false, ['connector.sales.lead.archived']),
    ]);
    const read = async () => ({
      catalog: await db.select().from(connectors).where(eq(connectors.projectId, projectId)).orderBy(connectors.connectorId),
      triggers: await db.select().from(projectTriggerRuntime).where(eq(projectTriggerRuntime.projectId, projectId)).orderBy(projectTriggerRuntime.slug),
    });
    const before = await read();
    const request = (id: string, credential?: string) => cell.request(operation, { params: { appId: id }, credential });
    // Matrix caller credentials are controls, not supported positive identities for this internal route.
    const refused = await request(appId);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ code: 'app_token_invalid' });
    const otherApp = await request(appId, appEventToken(siblingId));
    expect(otherApp.status).toBe(401);
    expect(await otherApp.json()).toMatchObject({ code: 'app_token_invalid' });
    const result = await request(appId, appEventToken(appId));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ connectors: [{ connector: 'sales', types: ['lead.created'] }] });
    expect(await read()).toEqual(before);
  },
});
