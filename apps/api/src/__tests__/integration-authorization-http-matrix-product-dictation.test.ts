import { afterAll, expect, spyOn } from 'bun:test';
import { gatewayRequestLogs, sessionLifecycleCommands, usageEvents } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// Same inert provider seam as integration-dictation-budget. The real multipart parser,
// authorization, budget admission and synthetic usage settlement remain in the path.
const previous = { enabled: config.KORTIX_MANAGED_PROVIDER_ENABLED, billing: config.KORTIX_BILLING_INTERNAL_ENABLED, key: config.PLATINUM_INFERENCE_API_KEY, url: config.PLATINUM_INFERENCE_URL };
const upstream = 'https://dictation.example.test/v1/inference';
const transcript = 'A synthetic transcription.';
Object.assign(config, { KORTIX_MANAGED_PROVIDER_ENABLED: true, KORTIX_BILLING_INTERNAL_ENABLED: false, PLATINUM_INFERENCE_API_KEY: 'synthetic-key', PLATINUM_INFERENCE_URL: upstream });
const transport = spyOn(globalThis, 'fetch');
transport.mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  expect(String(input)).toBe(`${upstream}/audio/transcriptions`);
  expect(init?.body).toBeInstanceOf(FormData);
  if (!(init?.body instanceof FormData)) throw new Error('Expected multipart upstream input');
  const file = init.body.get('file');
  expect(file).toBeInstanceOf(File);
  if (!(file instanceof File)) throw new Error('Expected the synthetic clip');
  expect(file.size).toBe(46);
  expect(await file.text()).toStartWith('RIFF');
  return Response.json({ text: transcript, usage: { type: 'duration', seconds: 30, cost: 0.00125 } });
}, { preconnect: globalThis.fetch.preconnect }));
afterAll(() => {
  Object.assign(config, { KORTIX_MANAGED_PROVIDER_ENABLED: previous.enabled, KORTIX_BILLING_INTERNAL_ENABLED: previous.billing, PLATINUM_INFERENCE_API_KEY: previous.key, PLATINUM_INFERENCE_URL: previous.url });
  transport.mockRestore();
});

registerAuthorizationMatrix('product-dictation', {
  'dictation.transcribe': async cell => {
    const operation = 'dictation.transcribe';
    const state = async () => ({ usage: await db.select().from(gatewayRequestLogs).where(eq(gatewayRequestLogs.projectId, cell.projectId)), settlement: await db.select().from(usageEvents).where(eq(usageEvents.projectId, cell.projectId)), lifecycle: await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, cell.projectId)), network: transport.mock.calls.length });
    const before = await state();
    // PCM, mono, 8kHz, 16-bit, one silent sample. No real voice content.
    const wav = new Uint8Array(46);
    const view = new DataView(wav.buffer);
    const ascii = (at: number, text: string) => wav.set(new TextEncoder().encode(text), at);
    ascii(0, 'RIFF'); view.setUint32(4, 38, true); ascii(8, 'WAVE'); ascii(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, 8000, true); view.setUint32(28, 16000, true); view.setUint16(32, 2, true);
    view.setUint16(34, 16, true); ascii(36, 'data'); view.setUint32(40, 2, true);
    const form = new FormData();
    form.set('audio', new File([wav], 'synthetic.wav', { type: 'audio/wav' }));
    form.set('surface', 'other');
    const response = await cell.request(operation, { rawBody: form });
    let resumed = false;
    let succeeded = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await state()).toEqual(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        resumed = true;
        // The current JSON connector replay cannot carry the clip. This is explicitly not
        // successful multipart replay coverage: its real, invalid-request failure is pinned.
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 400') } });
      }
    } else if (cell.role !== 'none' || cell.caller === 'service-account') {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ text: transcript, seconds: 30, credits: 0.5 });
      succeeded = true;
      config.KORTIX_MANAGED_PROVIDER_ENABLED = false;
      try {
        const unavailable = await cell.request(operation, { rawBody: form });
        expect(unavailable.status).toBe(503);
        expect(await unavailable.json()).toMatchObject({ code: 'dictation_unavailable', message: 'Dictation is not available on this server.' });
      } finally { config.KORTIX_MANAGED_PROVIDER_ENABLED = true; }
    } else {
      expect(response.status).toBe(403);
    }
    const after = await state();
    if (succeeded) {
      expect(after.network).toBe(before.network + 1);
      expect(after.usage).toHaveLength(1);
      expect(after.usage[0]).toMatchObject({ requestedModel: 'dictation', status: 200, ok: true });
      expect(Number(after.usage[0]?.finalCost)).toBeCloseTo(0.005, 6);
      expect(after.settlement).toHaveLength(1);
      expect(after.settlement[0]).toMatchObject({ model: 'dictation', provider: 'kortix', accountId: cell.accountId });
      expect(Number(after.settlement[0]?.costUsd)).toBeCloseTo(0.005, 6);
      expect(JSON.stringify([after.usage, after.settlement])).not.toContain(transcript);
    } else {
      expect(after.usage).toEqual(before.usage);
      expect(after.settlement).toEqual(before.settlement);
      expect(after.network).toBe(before.network);
    }
    if (resumed) {
      expect(after.lifecycle).toHaveLength(1);
      expect(after.lifecycle[0]).toMatchObject({ commandType: 'continue_session', sessionId: cell.sessionId, status: 'queued', attempts: 0 });
    } else expect(after.lifecycle).toEqual(before.lifecycle);
  },
});
