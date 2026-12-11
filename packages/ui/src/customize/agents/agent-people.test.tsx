import type { Bot } from '@kortix/sdk';
import { createKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { IntlTestProvider } from '../../test-utils/intl';
import { AgentPeople } from './agent-people';

createKortix({ backendUrl: 'http://test.local/v1', getToken: async () => 'token' });

const bot = (over: Partial<Bot>) =>
  ({
    bot_id: 'scout',
    name: 'Scout',
    visibility: 'private',
    personal: true,
    access: { use: true, configure: true, share: true },
    ...over,
  }) as Bot;

const render = (b: Bot | null) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <IntlTestProvider>
        <AgentPeople projectId="p1" agentName="scout" agentLabel="Scout" bot={b} />
      </IntlTestProvider>
    </QueryClientProvider>,
  );

describe('AgentPeople: sharing reads visibility, ownership reads personal', () => {
  test('a Personal agent not shared with the workspace says Personal; Manage access needs project.members.manage (unknown here, so hidden)', () => {
    const html = render(bot({}));
    expect(html).toContain('Personal');
    expect(html).toContain('not shared with the workspace');
    expect(html).not.toContain('Manage access');
    expect(html).not.toContain('Team agent');
  });

  test('a Personal agent shared with the workspace says Team agent, owned by the viewer', () => {
    const html = render(bot({ visibility: 'workspace' }));
    expect(html).not.toContain('not shared with the workspace');
    expect(html).toContain('Team agent');
    expect(html).toContain('You own Scout.');
  });

  test('a Team agent someone else created does not claim the viewer owns it', () => {
    const html = render(bot({ visibility: 'workspace', personal: false }));
    expect(html).toContain('Team agent');
    expect(html).not.toContain('You own Scout.');
  });

  test('an agent not in the sidebar says who can use it, with no Bot words', () => {
    const html = render(null);
    expect(html).toContain('Who can use it');
    expect(html).not.toContain('Personal');
    expect(html).not.toMatch(/\bbot\b/i);
  });
});
