import { beforeEach, describe, expect, mock, test } from 'bun:test';

// Same harness as `./use-config-versions.test.ts`: the React Query hooks
// return their config, so the wiring is asserted without a render tree.
let invalidated: unknown[][] = [];
mock.module('@tanstack/react-query', () => ({
  useQuery: (config: Record<string, unknown>) => config,
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => ({
    invalidateQueries: (opts: { queryKey: unknown[] }) => {
      invalidated.push(opts.queryKey);
    },
  }),
}));

const { changeRequestsKey, useChangeRequests, useConfigSuggestions } = await import('./use-change-requests');
const { qk } = await import('./query-keys');
const { configureKortix } = await import('../core/http/config');

beforeEach(() => {
  invalidated = [];
});

describe('useChangeRequests', () => {
  test('a merge refreshes the change requests, every read of the workspace and Files: a merged held config change is a new config version, and Files shows the config (path_access on)', async () => {
    const { merge } = useChangeRequests('W1') as any;
    await merge.onSuccess();
    expect(invalidated).toEqual([[...changeRequestsKey('W1')], [...qk.project.scope('W1')], [...qk.drives.scope()]]);
  });

  test('open, close and request changes refresh the change requests only', async () => {
    const { open, close, requestChanges } = useChangeRequests('W1') as any;
    for (const mutation of [open, close, requestChanges]) {
      invalidated = [];
      await mutation.onSuccess();
      expect(invalidated).toEqual([[...changeRequestsKey('W1')]]);
    }
  });
});

describe('useConfigSuggestions', () => {
  test('lists the suggestions under the change requests key, so every change request mutation refreshes them; waits for a workspace', async () => {
    const query = useConfigSuggestions('W1', { status: 'all' }) as any;
    expect(query.queryKey).toEqual([...changeRequestsKey('W1'), 'suggestions', { status: 'all' }]);
    expect(query.enabled).toBe(true);
    expect((useConfigSuggestions(null) as any).enabled).toBe(false);

    const urls: string[] = [];
    globalThis.fetch = mock(async (url: unknown) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ change_requests: [], next_cursor: null }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
    expect(await query.queryFn()).toEqual({ suggestions: [], next_cursor: null });
    expect(urls).toEqual(['http://test.local/workspaces/W1/change-requests?status=all&held=any']);
  });
});
