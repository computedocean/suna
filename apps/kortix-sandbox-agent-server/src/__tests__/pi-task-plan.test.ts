import { describe, expect, test } from 'bun:test'
import { PLAN_FIRST_REFUSALS, SCHEDULE_RULE, planFirstGate, planSteps, scheduleBody, scheduleReminder, taskPlan, updatePlan } from '@/harness/pi/extensions/task-plan'
import { setWakeUp } from '@/harness/pi/extensions/follow-through'
import { subagentContextFrom } from '@/harness/pi/cloud-subagent'

describe('update_plan', () => {
  test('keeps well-formed steps, trims titles and drops the rest', () => {
    expect(
      planSteps([
        { title: '  Install   the repo ', status: 'completed' },
        { title: 'Install the command', status: 'in_progress' },
        { title: '', status: 'pending' },
        { title: 'Run setup', status: 'started' },
        'Run setup',
        { title: 'Run the setup', status: 'pending' },
      ]),
    ).toEqual([
      { title: 'Install the repo', status: 'completed' },
      { title: 'Install the command', status: 'in_progress' },
      { title: 'Run the setup', status: 'pending' },
    ])
  })

  test('caps the plan at 12 steps and a title at 120 characters', () => {
    const steps = planSteps(Array.from({ length: 20 }, (_, i) => ({ title: `${'x'.repeat(200)}${i}`, status: 'pending' })))
    expect(steps).toHaveLength(12)
    expect(steps?.[0]?.title).toHaveLength(120)
  })

  test('refuses an empty or malformed plan before any call', async () => {
    expect(planSteps([])).toBeNull()
    expect(planSteps('Install the repo')).toBeNull()
    const result = await updatePlan(null, [])
    expect(result.ok).toBe(false)
    expect(result.error?.kind).toBe('invalid')
  })

  test('without a control plane the plan is not saved', async () => {
    const result = await updatePlan(null, [{ title: 'Install the repo', status: 'in_progress' }])
    expect(result.ok).toBe(false)
    expect(result.error?.kind).toBe('failed')
  })

  test('only the boolean kortix.bot.task marks a Bot task', () => {
    expect(subagentContextFrom(JSON.stringify({ 'kortix.subagent.depth': 1, 'kortix.bot.task': true })).botTask).toBe(true)
    expect(subagentContextFrom(JSON.stringify({ 'kortix.subagent.depth': 1, 'kortix.bot.task': 'true' })).botTask).toBeUndefined()
    expect(subagentContextFrom(JSON.stringify({ 'kortix.subagent.depth': 1 })).botTask).toBeUndefined()
  })
})

describe('plan first', () => {
  test('refuses other tools until the task has tried update_plan, then lets every call through', () => {
    const gate = planFirstGate()
    expect(gate('bash')).toContain('update_plan')
    expect(gate('update_plan')).toBeNull()
    expect(gate('bash')).toBeNull()
    expect(gate('read')).toBeNull()
  })

  test('stops refusing after PLAN_FIRST_REFUSALS, so a task that never plans still works', () => {
    const gate = planFirstGate()
    for (let i = 0; i < PLAN_FIRST_REFUSALS; i += 1) expect(gate('bash')).not.toBeNull()
    expect(gate('bash')).toBeNull()
  })

  test('the extension adds the plan section to the system prompt and blocks the first other call', () => {
    const handlers = new Map<string, (event: never) => unknown>()
    const pi = { on: (name: string, fn: (event: never) => unknown) => handlers.set(name, fn), registerTool: () => {} }
    ;(taskPlan({ controlPlane: () => null }) as unknown as { factory: (api: unknown) => void }).factory(pi)
    const prompt = handlers.get('before_agent_start')!({ systemPrompt: 'base' } as never) as { systemPrompt: string }
    expect(prompt.systemPrompt.startsWith('base\n\n## Your plan')).toBe(true)
    expect(handlers.get('tool_call')!({ toolName: 'bash', input: {} } as never)).toMatchObject({ block: true })
    expect(handlers.get('tool_call')!({ toolName: 'update_plan', input: {} } as never)).toBeUndefined()
    expect(handlers.get('tool_call')!({ toolName: 'bash', input: {} } as never)).toBeUndefined()
  })
})

describe('schedule', () => {
  function extension(reminders: boolean, plane: Parameters<typeof scheduleReminder>[0] = null) {
    const handlers = new Map<string, (event: never) => unknown>()
    const tools: Array<{ name: string; execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<{ details: { ok: boolean } }> }> = []
    const pi = { on: (name: string, fn: (event: never) => unknown) => handlers.set(name, fn), registerTool: (tool: (typeof tools)[number]) => tools.push(tool) }
    ;(taskPlan({ controlPlane: () => plane, reminders }) as unknown as { factory: (api: unknown) => void }).factory(pi)
    handlers.get('session_start')!({} as never)
    const prompt = (handlers.get('before_agent_start')!({ systemPrompt: 'base' } as never) as { systemPrompt: string }).systemPrompt
    return { tools: tools.map((tool) => tool.name), prompt, tool: (name: string) => tools.find((tool) => tool.name === name)! }
  }

  test('registered with its rule only while reminders is on', () => {
    const on = extension(true)
    expect(on.tools).toEqual(['update_plan', 'schedule'])
    expect(on.prompt.endsWith(SCHEDULE_RULE)).toBe(true)
    expect(SCHEDULE_RULE).toContain("set the current step to 'Send the reminder at <local time>'")
    const off = extension(false)
    expect(off.tools).toEqual(['update_plan'])
    expect(off.prompt).not.toContain('schedule')
  })

  test('the body: the note as the prompt and exactly one of in, at, every or cron', () => {
    expect(scheduleBody({ note: ' Remind them to call the vendor ', in: '30s' })).toEqual({ body: { prompt: 'Remind them to call the vendor', in: '30s' } })
    expect(scheduleBody({ note: 'Weekly list', cron: '0 15 * * 5', timezone: 'Europe/Berlin' })).toEqual({ body: { prompt: 'Weekly list', cron: '0 15 * * 5', timezone: 'Europe/Berlin' } })
    expect(scheduleBody({ in: '30s' })).toEqual({ error: expect.stringContaining('note') })
    expect(scheduleBody({ note: 'x' })).toEqual({ error: expect.stringContaining('exactly one') })
    expect(scheduleBody({ note: 'x', in: '30s', every: '1h' })).toEqual({ error: expect.stringContaining('exactly one') })
  })

  test("posts to the session's own reminders and reports the next fire; a refusal is a result", async () => {
    const calls: Array<{ path: string; auth: string | null; body: unknown }> = []
    let refuse = false
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        calls.push({ path: new URL(req.url).pathname, auth: req.headers.get('authorization'), body: await req.json() })
        if (refuse) return Response.json({ error: 'every must be at least 5m' }, { status: 400 })
        return Response.json({ id: 'reminder.abc', next_fire_at: '2026-12-11T16:04:00.000Z', every: null, cron: null }, { status: 201 })
      },
    })
    try {
      const plane = { apiUrl: `http://127.0.0.1:${server.port}/v1`, projectId: 'p1', token: 'tok', sessionId: 's-task' }
      const ext = extension(true, plane)
      const done = (await ext.tool('schedule').execute('call-1', { note: 'Remind them to call the vendor', in: '30s' })).details as unknown as Awaited<ReturnType<typeof scheduleReminder>>
      expect(calls[0]).toEqual({ path: '/v1/workspaces/p1/sessions/s-task/reminders', auth: 'Bearer tok', body: { prompt: 'Remind them to call the vendor', in: '30s' } })
      expect(done).toMatchObject({ ok: true, tool: 'schedule', card: { title: 'Reminder set', subtitle: 'At 2026-12-11T16:04:00.000Z' }, data: { reminder_id: 'reminder.abc', recurring: false } })
      refuse = true
      const refused = await scheduleReminder(plane, { note: 'x', every: '1m' })
      expect(refused).toMatchObject({ ok: false, error: { kind: 'invalid', message: 'every must be at least 5m' } })
    } finally {
      server.stop(true)
    }
    expect(await scheduleReminder(null, { note: 'x', in: '1m' })).toMatchObject({ ok: false, error: { kind: 'failed' } })
  })

  test('a successful schedule call counts as a wake-up for follow-through; a failed one does not', () => {
    const call = { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'schedule', arguments: { note: 'x', in: '30s' } }] }
    expect(setWakeUp([{ role: 'user', content: 'remind me in 30 sec' }, call])).toBe(true)
    expect(setWakeUp([{ role: 'user', content: 'remind me in 30 sec' }, call, { role: 'toolResult', toolCallId: 't1', isError: true }])).toBe(false)
  })
})
