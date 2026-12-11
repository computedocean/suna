import { afterEach, describe, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, create } from 'react-test-renderer';
import { SessionPermissionPrompt } from './session-permission-prompt';


const request = { id: 'permission-test', sessionID: 'session-test', permission: 'bash', patterns: ['echo test'], always: [], metadata: {} };

describe('permission decision buttons', () => {
  afterEach(() => mock.restore());

  test('forwards each reply and disables all choices while retaining the pending label', async () => {
    for (const [label, reply] of [['Deny', 'reject'], ['Allow for session', 'always'], ['Allow once', 'once']] as const) {
      let release = () => {};
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      const onReply = mock(() => waiting);
      let tree: ReturnType<typeof create> | undefined;
      await act(async () => {
        tree = create(
          <QueryClientProvider client={new QueryClient()}>
            <SessionPermissionPrompt sessionId="session-test" permissions={[request]} onReply={onReply} />
          </QueryClientProvider>,
        );
      });
      if (!tree) throw new Error('Renderer did not mount');
      const renderer = tree;
      const button = renderer.root.findAllByType('button').find((node) => node.findAllByType('span').some((span) => span.children.includes(label)));
      if (!button) throw new Error(`Missing ${label}`);
      await act(async () => { button.props.onClick(); });
      expect(onReply).toHaveBeenCalledWith('permission-test', reply);
      expect(renderer.root.findAllByType('button').every((node) => node.props.disabled)).toBe(true);
      expect(renderer.root.findAllByType('span').some((node) => node.props.className?.includes('invisible'))).toBe(true);
      await act(async () => { release(); await waiting; });
      expect(renderer.root.findAllByType('button').some((node) => node.props.disabled)).toBe(false);
      await act(async () => { renderer.unmount(); });
    }
  });
});

// A phone fits about 42 monospace characters on the card. A detail too short to
// expand wraps, so a 43-64 character command is never cut off with no way to read it.
describe('permission detail on a narrow screen', () => {
  async function detailOf(command: string) {
    let tree: ReturnType<typeof create> | undefined;
    await act(async () => {
      tree = create(
        <QueryClientProvider client={new QueryClient()}>
          <SessionPermissionPrompt sessionId="session-test" permissions={[{ ...request, patterns: [command] }]} onReply={async () => undefined} />
        </QueryClientProvider>,
      );
    });
    if (!tree) throw new Error('Renderer did not mount');
    const renderer = tree;
    const span = renderer.root.findAll((node) => node.type === 'span' && String(node.props.className).includes('font-mono'))[0];
    if (!span) throw new Error('Missing detail');
    const classes = String(span.props.className).split(/\s+/);
    const expander = renderer.root.findAll((node) => node.type === 'button' && node.props['aria-expanded'] !== undefined);
    await act(async () => { renderer.unmount(); });
    return { classes, expandable: expander.length > 0 };
  }

  test('a detail too short to expand wraps instead of being cut off', async () => {
    const { classes, expandable } = await detailOf('git push origin feature-branch-with-a-long-name-1');
    expect(expandable).toBe(false);
    expect(classes).not.toContain('truncate');
    expect(classes).toContain('wrap-break-word');
  });

  test('a long detail stays one line until it is expanded', async () => {
    const { classes, expandable } = await detailOf(`git push origin ${'x'.repeat(80)}`);
    expect(expandable).toBe(true);
    expect(classes).toContain('truncate');
  });
});
