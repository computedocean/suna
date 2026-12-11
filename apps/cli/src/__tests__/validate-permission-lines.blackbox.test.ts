import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * `kortix validate`, as a real process, on a project with one file per agent
 * (Drive-style Access Plan A7.3): an agent file whose agent has permission
 * lines (any key but the content keys: `connectors`, `kortix_permissions`,
 * `skills`, ...) gets one static info line: changing them needs manage on that
 * file. No API call; `--json` is unchanged.
 */

const cli = join(import.meta.dir, '../index.ts');
let cwd: string;

const FILES: Record<string, string> = {
  'kortix.yaml': 'default_agent: lead\nimports:\n  - agents/\nskills:\n  triage: skills/triage\n',
  'agents/lead.yaml': 'agents:\n  lead:\n    description: Leads.\n    prompt: You lead.\n    skills: [triage]\n    kortix_permissions: [workspace.session.start]\n',
  'agents/scout.yaml': 'agents:\n  scout:\n    description: Finds sources.\n    prompt: You find sources.\n    model: kortix/default\n',
  'skills/triage/SKILL.md': '---\nname: triage\ndescription: Sort tickets.\n---\nBody.\n',
};

function write(files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }
}

async function validate(...args: string[]) {
  const proc = Bun.spawn({
    cmd: [process.execPath, cli, 'validate', ...args],
    cwd,
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', KORTIX_NO_UPDATE_CHECK: '1', KORTIX_DISABLE_SANDBOX_ENV_FILE: '1', KORTIX_API_URL: 'http://127.0.0.1:9' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'kortix-validate-permission-lines-'));
  write(FILES);
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('kortix validate: permission lines of an agent file', () => {
  test('one info line names the agent file and its permission lines; an agent file with content keys only gets none', async () => {
    const run = await validate();
    expect(run.code).toBe(0);
    const info = run.stdout.split('\n').filter((line) => line.includes('▸'));
    expect(info).toEqual([
      '  ▸  agents/lead.yaml: permission lines (kortix_permissions, skills). Where Drive-style access is on, changing them needs manage on this file; with write, the change becomes a suggestion.',
    ]);
  });

  test('--json is unchanged: no info line, no new field', async () => {
    const run = await validate('--json');
    expect(run.code).toBe(0);
    expect(Object.keys(JSON.parse(run.stdout))).toEqual(['valid', 'path', 'issues']);
    expect(run.stdout).not.toContain('permission lines');
  });

  test('a single-file manifest prints no info line', async () => {
    rmSync(join(cwd, 'agents'), { recursive: true, force: true });
    write({ 'kortix.yaml': 'default_agent: lead\nagents:\n  lead:\n    prompt: You lead.\n    connectors: []\n' });
    const run = await validate();
    expect(run.code).toBe(0);
    expect(run.stdout).not.toContain('permission lines');
  });
});
