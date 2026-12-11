// A question push one tap answers (reactions as answers, P4): which questions
// get the Yes/No category, and what the Expo message carries. Pure, no DB.
import { describe, expect, test } from 'bun:test';
import type { RuntimeQuestion } from '@kortix/api-contract/transcript';
import type { PushDeviceTokenRow } from './device-tokens';
import { buildExpoMessages, buildPushContent, notificationUrl, pushBodyFor, QUESTION_YESNO_CATEGORY, type PushAnswerButtons } from './push-payload';
import { answerButtonsOf } from './session-push';

const PROJECT = '00000000-0000-4000-8000-000000000001';
const SESSION = 'session-synthetic-1';
const ASK = 'question:00000000-0000-4000-8000-0000000000aa';

const question = (labels: string[], overrides: Partial<RuntimeQuestion> = {}): RuntimeQuestion => ({
  question: 'Deploy to staging?',
  header: 'Deploy',
  options: labels.map((label) => ({ label, description: '' })),
  multiple: false,
  custom: true,
  ...overrides,
});

const buttons = (questions: RuntimeQuestion[], askId: string | null = ASK) =>
  answerButtonsOf({ type: 'question', questions, askId });

function device(token: string): PushDeviceTokenRow {
  const now = new Date(0);
  return {
    token,
    userId: 'user-1',
    platform: 'ios',
    provider: 'expo',
    enabled: true,
    onCompletion: true,
    onError: true,
    onQuestion: true,
    onPermission: true,
    playSound: true,
    authSessionId: null,
    createdAt: now,
    updatedAt: now,
  };
}

const content = (answerButtons: PushAnswerButtons | null) =>
  buildPushContent({
    notificationId: 'n1',
    kind: 'question',
    title: 'Fix the build',
    body: 'Deploy to staging?',
    projectId: PROJECT,
    sessionId: SESSION,
    triggerSlug: null,
    answerButtons,
  });

describe('answerButtonsOf — which question a notification answers', () => {
  test('a single yes/no question gets both labels, in Yes/No order', () => {
    expect(buttons([question(['Yes, deploy', 'No'])])).toEqual({ askId: ASK, yes: 'Yes, deploy', no: 'No' });
    expect(buttons([question(['Cancel', 'Ship it'])])).toEqual({ askId: ASK, yes: 'Ship it', no: 'Cancel' });
  });

  test('no buttons for 3+ options, multiple choice, several questions, or labels that are not yes/no', () => {
    expect(buttons([question(['Yes', 'No', 'Later'])])).toBeNull();
    expect(buttons([question(['Yes', 'No', 'Maybe', 'Later'])])).toBeNull();
    expect(buttons([question(['Yes', 'No'], { multiple: true })])).toBeNull();
    expect(buttons([question(['Yes', 'No']), question(['Yes', 'No'])])).toBeNull();
    expect(buttons([question(['main', 'staging'])])).toBeNull();
    expect(buttons([question(['Yes', 'Yeah'])])).toBeNull();
  });

  test('no buttons without a runtime-named ask, or for another event type', () => {
    expect(buttons([question(['Yes', 'No'])], null)).toBeNull();
    expect(answerButtonsOf({ type: 'question', askId: ASK })).toBeNull();
    expect(answerButtonsOf({ type: 'permission', questions: [question(['Yes', 'No'])], askId: ASK })).toBeNull();
  });
});

describe('buildExpoMessages — the answer category on the Expo message', () => {
  test('a yes/no question carries the category and data.answer; the rest is unchanged', () => {
    const answer = { askId: ASK, yes: 'Yes', no: 'No' };
    const [withButtons] = buildExpoMessages(content(answer), [device('t')]);
    const [plain] = buildExpoMessages(content(null), [device('t')]);
    expect(withButtons!.categoryId).toBe(QUESTION_YESNO_CATEGORY);
    expect(withButtons!.data.answer).toEqual(answer);
    const { categoryId: _c, data: { answer: _a, ...dataRest }, ...rest } = withButtons!;
    expect({ ...rest, data: dataRest }).toEqual(plain!);
  });

  test('a question without buttons has no category and no data.answer', () => {
    const [message] = buildExpoMessages(content(null), [device('t')]);
    expect('categoryId' in message!).toBe(false);
    expect('answer' in message!.data).toBe(false);
  });

  test('the Web Push payload never carries the buttons', () => {
    expect('answer' in content({ askId: ASK, yes: 'Yes', no: 'No' }).payload).toBe(false);
  });
});

describe('a channel health alert', () => {
  test('opens the Channels tab of the workspace connectors, where the failing channel shows its error', () => {
    for (const kind of ['channel_failed', 'channel_recovered']) {
      expect(notificationUrl({ notificationId: 'n-1', projectId: PROJECT, sessionId: null, triggerSlug: null, kind })).toBe(
        `/projects/${PROJECT}/admin/connectors?scope=channels&notification=n-1`,
      );
    }
  });

  test('pushes the failure reason, and a plain line when it works again', () => {
    expect(pushBodyFor('channel_failed', 'No model is configured')).toBe('Failing: No model is configured');
    expect(pushBodyFor('channel_recovered', '')).toBe('This channel works again.');
  });
});

describe('a completion with a report line', () => {
  test('the push says the line; without one it keeps the generic line', () => {
    const base = { notificationId: 'n2', kind: 'turn_done' as const, title: 'Total the invoices', body: '', projectId: PROJECT, sessionId: SESSION, triggerSlug: null };
    expect(buildPushContent({ ...base, pushBody: 'The total is 1,200.' }).body).toBe('The total is 1,200.');
    expect(buildPushContent({ ...base, pushBody: '  ' }).body).toBe('Session complete. Tap to see the result.');
    expect(buildPushContent(base).body).toBe('Session complete. Tap to see the result.');
  });
});
