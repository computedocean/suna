import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import type { ChatActor } from '../channels/core/identity';
import type { SlackInteractionPayload } from '../channels/slack/types';
import { encodeReviewMetadata, REVIEW_FEEDBACK_CALLBACK } from '../channels/slack/review-modal';

let missing = false;
let already = false;
let actor: ChatActor = { userId: 'actor', mfaVerified: false };
const applied: unknown[] = [];
const responses: unknown[] = [];
const turns: unknown[] = [];
const realItems = await import('../projects/review-items');
mock.module('../projects/review-items', () => ({ ...realItems,
  getReviewItemById: async () => missing ? null : { accountId: 'account', title: 'Synthetic review', sessionId: 'session' },
  applyVerdict: async (...args: unknown[]) => { applied.push(args); return already ? null : {}; },
}));
const realActor = await import('../channels/slack/auto-link');
mock.module('../channels/slack/auto-link', () => ({ ...realActor, resolveSlackActor: async () => actor }));
const realInbound = await import('../channels/slack/inbound');
mock.module('../channels/slack/inbound', () => ({ ...realInbound, findSlackThread: async () => ({ projectId: 'project' }) }));
const realLink = await import('../channels/slack/link');
mock.module('../channels/slack/link', () => ({ ...realLink, holdsSlackWorkspace: async () => true }));
const realUtil = await import('../channels/slack/util');
mock.module('../channels/slack/util', () => ({ ...realUtil, respondViaUrl: async (_url: unknown, body: unknown) => { responses.push(body); } }));
const realDispatch = await import('../channels/slack/dispatch');
mock.module('../channels/slack/dispatch', () => ({ ...realDispatch, spawnAgentTurn: async (...args: unknown[]) => { turns.push(args); } }));
const { handleBlockAction, handleViewSubmission } = await import('../channels/slack/interactivity');
afterAll(() => mock.restore());
beforeEach(() => { missing = false; already = false; actor = { userId: 'actor', mfaVerified: false }; applied.length = 0; responses.length = 0; turns.length = 0; });
const meta = { reviewItemId: 'review', projectId: 'project', teamId: 'T1', channelId: 'C1', threadTs: '1.0', messageTs: '1.1', responseUrl: 'https://hooks.slack.test/response' };
const button = (verb: string) => handleBlockAction({ type: 'block_actions', team: { id: 'T1' }, user: { id: 'U1' }, channel: { id: 'C1' }, message: { ts: '1.1', thread_ts: '1.0' }, response_url: meta.responseUrl, actions: [{ action_id: `review_${verb}_review` }] });
const modal = (inbound?: Parameters<typeof handleViewSubmission>[1]) => handleViewSubmission({ type: 'view_submission', user: { id: 'U1' }, view: { callback_id: REVIEW_FEEDBACK_CALLBACK, private_metadata: encodeReviewMetadata(meta), state: { values: { feedback_block: { feedback_input: { value: '  revise this  ' } } } } } } satisfies SlackInteractionPayload, inbound);
for (const [verb, verdict] of [['approve', 'approve'], ['deny', 'reject'], ['changes', 'changes']]) {
  test(`button ${verb} preserves verdict and null feedback`, async () => { await button(verb ?? ''); expect(applied).toEqual([['review', 'project', { verdict, feedback: null, actingUserId: 'actor' }]]); expect(responses).toHaveLength(1); expect(turns).toHaveLength(1); });
}
for (const path of ['button', 'modal']) {
  for (const reason of ['missing', 'unlinked', 'forbidden', 'already']) {
    test(`${path} ${reason} decides nothing new and starts no turn`, async () => {
      missing = reason === 'missing'; already = reason === 'already';
      if (reason === 'unlinked') actor = { reason: 'unlinked' };
      if (reason === 'forbidden') actor = { reason: 'not_member' };
      await (path === 'button' ? button('approve') : modal());
      expect(applied).toHaveLength(already ? 1 : 0); expect(turns).toHaveLength(0);
      expect(JSON.stringify(responses)).toContain(reason === 'missing' ? 'no longer available' : reason === 'unlinked' ? 'Connect your Kortix' : reason === 'forbidden' ? "don\u0027t have access" : 'already decided');
    });
  }
}
test('modal carries trimmed feedback', async () => { await modal(); expect(applied).toEqual([['review', 'project', { verdict: 'changes', feedback: 'revise this', actingUserId: 'actor' }]]); expect(JSON.stringify(turns)).toContain('revise this'); });

test('modal refuses another project app scope', async () => { await modal({ kind: 'project', projectId: 'other', teamId: 'T1' }); expect(applied).toEqual([]); expect(turns).toEqual([]); expect(responses).toEqual([]); });
