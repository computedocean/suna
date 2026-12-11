// Suggestions (Drive-style Access Plan A6.1): a held config change waits for a
// person as a change request. A person's suggestion (`path_access` on,
// `head_ref` `held:person`) and an agent session's held change
// (`held:<session_id>`) list, read, accept (merge) and reject (close) through
// the change request routes; the SDK types the record they carry and every
// refusal of an accept a host branches on.
import { beforeEach, expect, mock, test } from 'bun:test';
import { ApiError } from '../../http/api-client';
import { configureKortix } from '../../http/config';
import {
  CONFIG_SUGGESTION_REFUSAL_CODES,
  closeChangeRequest,
  configSuggestionRefusal,
  heldConfigChangeOf,
  listChangeRequests,
  listConfigSuggestions,
  mergeChangeRequest,
  type ChangeRequest,
  type ConfigSuggestion,
  type ConfigSuggestionRefusal,
  type HeldConfigChange,
} from './change-requests';

let calls: { url: string; method: string; body: unknown }[] = [];
let next: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls = [];
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

const W = 'W1';
const PERSON = '33333333-2222-4333-8444-555555555555';
const SESSION = '55555555-2222-4333-8444-555555555555';

/** A change request as the API serves it; the fields a test names override. */
function cr(over: Partial<ChangeRequest>): ChangeRequest {
  return {
    cr_id: 'cr-0',
    account_id: 'A1',
    project_id: W,
    number: 1,
    title: 'Synthetic change',
    description: '',
    base_ref: 'main',
    head_ref: 'feature/x',
    status: 'open',
    head_commit_sha: null,
    base_commit_sha: null,
    origin_session_id: null,
    created_by: PERSON,
    merged_at: null,
    merged_by: null,
    merge_commit_sha: null,
    closed_at: null,
    closed_by: null,
    metadata: {},
    created_at: '2026-12-11T10:00:00.000Z',
    updated_at: '2026-12-11T10:00:00.000Z',
    ...over,
  };
}

const PERSON_RECORD = {
  base: 'vc_base1',
  author: { kind: 'person', id: PERSON, label: 'ana@example.test' },
  reason: 'config_level_insufficient',
  detail: 'Saving this change needs write on /Agents/writer.yaml; the writer has read there.',
  revision: 2,
  requires: {
    paths: [
      { tree: '/Agents/writer.yaml', need: 'write' },
      { tree: '/Skills/triage', need: 'manage' },
    ],
    actions: [],
    agents: ['writer'],
    skills: ['triage'],
  },
};
const SESSION_RECORD = { base: 'vc_base2', author: { kind: 'agent', id: 'sa-1', label: 'writer' }, reason: 'automerge', detail: null };

const suggestion = cr({ cr_id: 'cr-person', number: 7, head_ref: 'held:person', metadata: { held_change: PERSON_RECORD } });
const sessionHeld = cr({ cr_id: 'cr-session', number: 6, head_ref: `held:${SESSION}`, origin_session_id: SESSION, metadata: { held_change: SESSION_RECORD } });
const gitRequest = cr({ cr_id: 'cr-git', number: 5, head_ref: 'feature/x', metadata: { opened_by: 'person' } });

test("a held change request's record reads typed: a person's suggestion and an agent session's held change", () => {
  const person: HeldConfigChange | null = heldConfigChangeOf(suggestion);
  expect(person).toEqual({ from: 'person', ...PERSON_RECORD } as HeldConfigChange);
  expect(heldConfigChangeOf(sessionHeld)).toEqual({ from: 'session', ...SESSION_RECORD } as HeldConfigChange);
  // A merged suggestion names the version its merge saved.
  const merged = cr({ head_ref: 'held:person', status: 'merged', metadata: { held_change: { ...PERSON_RECORD, version_id: 'vc_merged' } } });
  expect(heldConfigChangeOf(merged)?.version_id).toBe('vc_merged');
});

test('a git change request, a held ref with no record, and a record of another shape are no held change', () => {
  expect(heldConfigChangeOf(gitRequest)).toBeNull();
  expect(heldConfigChangeOf(cr({ head_ref: 'held:person', metadata: {} }))).toBeNull();
  expect(heldConfigChangeOf(cr({ head_ref: 'held:person', metadata: { held_change: { author: PERSON_RECORD.author } } }))).toBeNull();
  expect(heldConfigChangeOf(cr({ head_ref: 'feature/x', metadata: { held_change: PERSON_RECORD } }))).toBeNull();
  // A requirement record of another shape is left out; the suggestion still reads.
  const odd = heldConfigChangeOf(cr({ head_ref: 'held:person', metadata: { held_change: { ...PERSON_RECORD, requires: { paths: 'x' } } } }));
  expect(odd?.from).toBe('person');
  expect(odd?.requires).toBeUndefined();
  const badReads = heldConfigChangeOf(cr({ head_ref: 'held:person', metadata: { held_change: { ...PERSON_RECORD, requires: { ...PERSON_RECORD.requires, reads: [1] } } } }));
  expect(badReads?.requires).toBeUndefined();
});

test('AD39: a suggestion that adds a skill to an agent reads with the skill folders its accepter must read', () => {
  const requires = { ...PERSON_RECORD.requires, reads: ['/Skills', '/Skills/vault'] };
  const record = { ...PERSON_RECORD, reason: 'skill_not_readable', detail: 'Saving this change needs read on /Skills/vault; the writer has none there.', requires };
  const held = heldConfigChangeOf(cr({ head_ref: 'held:person', metadata: { held_change: record } }));
  const reads: string[] | undefined = held?.requires?.reads;
  expect(reads).toEqual(['/Skills', '/Skills/vault']);
  expect(held?.reason).toBe('skill_not_readable');
  // A record from before 2026-12-11 has no reads.
  expect(heldConfigChangeOf(suggestion)?.requires).not.toHaveProperty('reads');
});

test('listConfigSuggestions asks the API for the open held changes (filtered before the page is cut), one page', async () => {
  next = { status: 200, body: { change_requests: [suggestion, sessionHeld], next_cursor: '5' } };
  const page = await listConfigSuggestions(W);
  expect(calls).toEqual([{ url: `http://test.local/workspaces/${W}/change-requests?status=open&held=any`, method: 'GET', body: undefined }]);
  const expected: ConfigSuggestion[] = [
    { change_request: suggestion, held: heldConfigChangeOf(suggestion)! },
    { change_request: sessionHeld, held: heldConfigChangeOf(sessionHeld)! },
  ];
  expect(page).toEqual({ suggestions: expected, next_cursor: '5' });

  // A person's suggestions on one Files tree path, another status, page size and cursor.
  next = { status: 200, body: { change_requests: [suggestion], next_cursor: null } };
  await listConfigSuggestions(W, { status: 'all', from: 'person', path: '/Agents/writer.yaml', limit: 20, cursor: '9' });
  expect(calls.at(-1)!.url).toBe(
    `http://test.local/workspaces/${W}/change-requests?status=all&held=person&path=%2FAgents%2Fwriter.yaml&limit=20&cursor=9`,
  );
  // An agent session's held changes only.
  await listConfigSuggestions(W, { from: 'session' });
  expect(calls.at(-1)!.url).toBe(`http://test.local/workspaces/${W}/change-requests?status=open&held=session`);
});

test('an API before the held filter ignores it: a git request it answers is no suggestion; no cursor reads as the last page', async () => {
  next = { status: 200, body: { change_requests: [gitRequest, suggestion] } };
  expect(await listConfigSuggestions(W)).toEqual({ suggestions: [{ change_request: suggestion, held: heldConfigChangeOf(suggestion)! }], next_cursor: null });
});

test('listChangeRequests passes the held and path filters as the API names them', async () => {
  next = { status: 200, body: { change_requests: [], next_cursor: null } };
  await listChangeRequests(W, 'open', { held: 'any', path: '/Config/workflows' });
  expect(calls.at(-1)!.url).toBe(`http://test.local/workspaces/${W}/change-requests?status=open&held=any&path=%2FConfig%2Fworkflows`);
});

test('an accept names the revision the person read; a reject closes the request', async () => {
  next = { status: 200, body: { change_request: { ...suggestion, status: 'merged' }, merge: { merge_commit_sha: 'vc_new', fast_forward: true, base_sha_before: 'vc_base1', base_sha_after: 'vc_new' } } };
  await mergeChangeRequest(W, 'cr-person', { expected_revision: 2 });
  expect(calls.at(-1)).toEqual({ url: `http://test.local/workspaces/${W}/change-requests/cr-person/merge`, method: 'POST', body: { expected_revision: 2 } });
  await mergeChangeRequest(W, 'cr-person', { allow_secrets: true, message: 'Accepted' });
  expect(calls.at(-1)!.body).toEqual({ allow_secrets: true, message: 'Accepted' });

  next = { status: 200, body: { ...suggestion, status: 'closed' } };
  await closeChangeRequest(W, 'cr-person');
  expect(calls.at(-1)).toEqual({ url: `http://test.local/workspaces/${W}/change-requests/cr-person/close`, method: 'POST', body: {} });
});

test('every refusal of an accept or a reject reads as one typed value', async () => {
  const cases: Array<{ call: () => Promise<unknown>; status: number; body: Record<string, unknown>; expected: ConfigSuggestionRefusal }> = [
    {
      // AD17: accepting needs write (manage where its change needs manage) on every path it changes.
      call: () => mergeChangeRequest(W, 'cr-person'),
      status: 403,
      body: {
        error: 'Accepting this suggestion needs write on /Agents/writer.yaml; the merging person has read there.',
        code: 'config_level_insufficient',
        action: 'project.agent.write',
      },
      expected: {
        code: 'config_level_insufficient',
        status: 403,
        action: 'project.agent.write',
        message: 'Accepting this suggestion needs write on /Agents/writer.yaml; the merging person has read there.',
      },
    },
    {
      // AD37 at the accept: the change removes what another principal holds a grant on, and the accepter lacks manage there.
      call: () => mergeChangeRequest(W, 'cr-person'),
      status: 403,
      body: { error: 'Saving this change needs manage on /Skills/extra; the writer has write there.', code: 'removal_needs_manage', action: 'project.skill.write' },
      expected: { code: 'removal_needs_manage', status: 403, action: 'project.skill.write', message: 'Saving this change needs manage on /Skills/extra; the writer has write there.' },
    },
    {
      // AD39 at the accept: the suggestion adds a skill to an agent, and the accepter does not read that skill.
      call: () => mergeChangeRequest(W, 'cr-person'),
      status: 403,
      body: {
        error: 'Accepting this suggestion needs read on /Skills/vault; the merging person has none there. It adds that skill to an agent.',
        code: 'skill_not_readable',
        action: 'project.file.read',
      },
      expected: {
        code: 'skill_not_readable',
        status: 403,
        action: 'project.file.read',
        message: 'Accepting this suggestion needs read on /Skills/vault; the merging person has none there. It adds that skill to an agent.',
      },
    },
    {
      call: () => mergeChangeRequest(W, 'cr-person', { expected_revision: 2 }),
      status: 409,
      body: { error: 'Change request #7 changed since revision 2: it is at revision 3.', code: 'suggestion_changed', revision: 3 },
      expected: { code: 'suggestion_changed', status: 409, revision: 3, message: 'Change request #7 changed since revision 2: it is at revision 3.' },
    },
    {
      call: () => mergeChangeRequest(W, 'cr-person'),
      status: 400,
      body: { error: 'Change request #7 is a suggestion: name the revision you read (expected_revision). Nothing was merged.', code: 'expected_revision_required', revision: 3 },
      expected: { code: 'expected_revision_required', status: 400, revision: 3, message: 'Change request #7 is a suggestion: name the revision you read (expected_revision). Nothing was merged.' },
    },
    {
      call: () => mergeChangeRequest(W, 'cr-person'),
      status: 403,
      body: { error: "Change request #7 holds a person's suggestion. A person accepts it.", code: 'CR_HELD_NEEDS_PERSON' },
      expected: { code: 'CR_HELD_NEEDS_PERSON', status: 403, message: "Change request #7 holds a person's suggestion. A person accepts it." },
    },
    {
      call: () => mergeChangeRequest(W, 'cr-session'),
      status: 409,
      body: { error: 'Another write changed agents/writer.yaml since change request #6 was held.', code: 'MERGE_CONFLICT', conflicts: ['agents/writer.yaml'] },
      expected: {
        code: 'MERGE_CONFLICT',
        status: 409,
        conflicts: ['agents/writer.yaml'],
        message: 'Another write changed agents/writer.yaml since change request #6 was held.',
      },
    },
    {
      call: () => closeChangeRequest(W, 'cr-person'),
      status: 409,
      body: { error: 'A person is merging change request #7 right now.', code: 'CR_HELD_MERGE_BUSY' },
      expected: { code: 'CR_HELD_MERGE_BUSY', status: 409, message: 'A person is merging change request #7 right now.' },
    },
    {
      call: () => mergeChangeRequest(W, 'cr-person'),
      status: 409,
      body: { error: 'Change request #7 is closed: its held change is gone.', code: 'CR_HELD_FILES_GONE' },
      expected: { code: 'CR_HELD_FILES_GONE', status: 409, message: 'Change request #7 is closed: its held change is gone.' },
    },
    {
      call: () => mergeChangeRequest(W, 'cr-session'),
      status: 409,
      body: { error: 'The config version change request #6 is based on is not served now.', code: 'CR_HELD_BASE_UNAVAILABLE' },
      expected: { code: 'CR_HELD_BASE_UNAVAILABLE', status: 409, message: 'The config version change request #6 is based on is not served now.' },
    },
  ];
  for (const c of cases) {
    next = { status: c.status, body: c.body };
    const error = await c.call().then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(configSuggestionRefusal(error)).toEqual(c.expected);
  }
});

test('the refusal codes are exactly the listed ones; any other error is not a suggestion refusal', () => {
  expect([...CONFIG_SUGGESTION_REFUSAL_CODES].sort() as string[]).toEqual(
    [
      'CR_HELD_BASE_UNAVAILABLE',
      'CR_HELD_FILES_GONE',
      'CR_HELD_MERGE_BUSY',
      'CR_HELD_NEEDS_PERSON',
      'MERGE_CONFLICT',
      'config_level_insufficient',
      'expected_revision_required',
      'removal_needs_manage',
      'skill_not_readable',
      'suggestion_changed',
    ].sort(),
  );
  expect(configSuggestionRefusal(new ApiError('Self merge', { status: 403, code: 'CR_SELF_MERGE_REFUSED' }))).toBeNull();
  expect(configSuggestionRefusal(new ApiError('Not found', { status: 404, code: '404' }))).toBeNull();
  expect(configSuggestionRefusal(new Error('x'))).toBeNull();
  expect(configSuggestionRefusal(undefined)).toBeNull();
});
