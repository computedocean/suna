import type { AgentConfigBlock, Bot } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';
import { createElement, useState } from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';

import { canOpenAgentEditorDialog } from './agent-editor-dialog';
import {
  agentEditorMode,
  agentEditorRows,
  blockWithBotFallback,
  botInstructionsLocked,
  botUpdateFromDraft,
  configBackedRow,
} from './agent-editor';
import { IdentityHero } from './agent-editor-general';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const access = (configure: boolean) => ({ use: true, configure, share: configure });

describe('agentEditorMode: never takes editing from someone who has it', () => {
  test('a writer edits kortix.yaml', () => {
    expect(agentEditorMode({ canWriteConfig: true, bot: null })).toBe('config');
    expect(agentEditorMode({ canWriteConfig: true, bot: { access: access(true) } })).toBe('config');
  });
  test("a Personal agent's owner without project.agent.write edits through the Bot API", () => {
    expect(agentEditorMode({ canWriteConfig: false, bot: { access: access(true) } })).toBe('bot');
  });
  test('anyone else reads', () => {
    expect(agentEditorMode({ canWriteConfig: false, bot: { access: access(false) } })).toBe('read');
    expect(agentEditorMode({ canWriteConfig: false, bot: null })).toBe('read');
  });
  test('My Kortix is never written here, even by a writer', () => {
    expect(agentEditorMode({ canWriteConfig: true, bot: { access: access(true), builtin: true } })).toBe('read');
  });
});

describe('agentEditorRows', () => {
  test('a writer on a Bot with drives and a capability on gets all fourteen rows, in nav order', () => {
    expect(agentEditorRows({ mode: 'config', isBot: true, drivesOn: true, capabilities: true })).toEqual([
      'general',
      'instructions',
      'model',
      'people',
      'channels',
      'triggers',
      'connections',
      'apps',
      'files',
      'secrets',
      'identity',
      'kortix',
      'rules',
      'skills',
      'tools',
      'extensions',
      'commands',
      'workspace',
    ]);
  });
  test('an agent not in the sidebar has no Identity; without drives no Files', () => {
    const rows = agentEditorRows({ mode: 'config', isBot: false, drivesOn: false, capabilities: true });
    expect(rows).not.toContain('identity');
    expect(rows).not.toContain('files');
    expect(rows).toContain('skills');
  });
  test('a Bot has no Identity with no capability on: its folder is in Files', () => {
    const rows = agentEditorRows({ mode: 'bot', isBot: true, drivesOn: false, capabilities: false });
    expect(rows).not.toContain('identity');
    expect(rows).toContain('files');
  });
  test('a host with no Kortix Apps screen has no Apps row', () => {
    expect(agentEditorRows({ mode: 'config', isBot: true, drivesOn: true, capabilities: true, appsScreen: false })).not.toContain('apps');
  });
  test('the Bot API mode drops the rows only kortix.yaml saves', () => {
    expect(agentEditorRows({ mode: 'bot', isBot: true, drivesOn: true, capabilities: true })).toEqual([
      'general',
      'instructions',
      'model',
      'people',
      'channels',
      'triggers',
      'files',
      'identity',
      'kortix',
      'rules',
    ]);
  });
  test('My Kortix: General, and Identity while a capability is on', () => {
    expect(agentEditorRows({ mode: 'read', isBot: true, builtin: true, drivesOn: true, capabilities: true })).toEqual(['general', 'identity']);
    expect(agentEditorRows({ mode: 'read', isBot: true, builtin: true, drivesOn: true, capabilities: false })).toEqual(['general']);
  });
});

describe('botUpdateFromDraft', () => {
  const baseline: AgentConfigBlock = {
    title: 'Scout',
    behavior: { description: 'd', prompt: 'old', model: 'a/b', color: '#2b91f7' },
  } as AgentConfigBlock;
  test('nothing changed: an empty write', () => {
    expect(botUpdateFromDraft(baseline, baseline)).toEqual({});
  });
  test('sends only trimmed fields that differ, in the Bot API names', () => {
    const draft = {
      title: ' Scout ',
      behavior: { description: 'new ', prompt: 'new prompt', model: undefined, color: undefined },
    } as unknown as AgentConfigBlock;
    expect(botUpdateFromDraft(baseline, draft)).toEqual({
      description: 'new',
      instructions: 'new prompt',
      model: null,
      color: null,
    });
    expect(botUpdateFromDraft(baseline, { ...baseline, title: 'Ranger' } as AgentConfigBlock)).toEqual({ name: 'Ranger' });
  });
  test('an unreadable prompt file never sends instructions', () => {
    const draft = { ...baseline, behavior: { ...baseline.behavior, prompt: 'new' } } as AgentConfigBlock;
    expect(botUpdateFromDraft(baseline, draft, { instructionsUnavailable: true })).toEqual({});
  });
});

describe('a failed agent-config read: the editor starts from the Bot read', () => {
  const summary = { enabled: true, behavior: { description: 'from summary', model: 'a/b' } } as AgentConfigBlock;
  const bot = {
    name: 'Scout',
    description: 'Finds leads',
    instructions: 'Answer in German.',
    instructions_unavailable: false,
    model: null,
    color: '#2b91f7',
  } as Pick<Bot, 'name' | 'description' | 'instructions' | 'instructions_unavailable' | 'model' | 'color'>;
  test("the Bot's prompt seeds Instructions, so the field is never a blank stand-in", () => {
    expect(blockWithBotFallback(summary, bot)).toEqual({
      enabled: true,
      title: 'Scout',
      behavior: { description: 'Finds leads', prompt: 'Answer in German.', color: '#2b91f7' },
    } as AgentConfigBlock);
    expect(botInstructionsLocked(bot as Bot, true)).toBe(false);
  });
  test('without a prompt from the Bot, Instructions is locked and a Save never sends it', () => {
    const blank = { ...bot, instructions: '' };
    expect(blockWithBotFallback(summary, blank).behavior?.prompt).toBeUndefined();
    expect(botInstructionsLocked(blank as Bot, true)).toBe(true);
    expect(botInstructionsLocked({ ...bot, instructions_unavailable: true } as Bot, false)).toBe(true);
    expect(botInstructionsLocked(blank as Bot, false)).toBe(false);
  });
  test('a seeded field unchanged sends nothing', () => {
    const block = blockWithBotFallback(summary, bot);
    expect(botUpdateFromDraft(block, block)).toEqual({});
  });
  test('only rows the Bot read cannot fill show the error', () => {
    expect(configBackedRow('kortix', null)).toBe(true);
    expect(configBackedRow('model', { model: undefined })).toBe(true);
    expect(configBackedRow('model', { model: null })).toBe(false);
    for (const row of ['general', 'instructions', 'people', 'files', 'identity'] as const) {
      expect(configBackedRow(row, { model: null })).toBe(false);
    }
  });
});

describe('canOpenAgentEditorDialog', () => {
  test('a viewer who may not configure the agent gets no gear', () => {
    expect(canOpenAgentEditorDialog({ access: access(false) } as Bot)).toBe(false);
    expect(canOpenAgentEditorDialog({ access: access(true) } as Bot)).toBe(true);
  });
});

/** The hero over a draft title, as AgentGeneral wires it: the shown name trimmed, the field raw. */
function Harness() {
  const [title, setTitle] = useState('Scout');
  return createElement(IdentityHero, {
    slug: 'scout',
    name: title.trim() || 'Scout',
    nameValue: title,
    description: '',
    color: undefined,
    builtin: false,
    meta: '',
    editable: true,
    onName: setTitle,
    onDescription: () => {},
    onColor: () => {},
  });
}

describe('IdentityHero name field', () => {
  test('keeps a trailing space while typing and can be cleared', () => {
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(createElement(Harness));
    });
    act(() => {
      renderer.root.findByType('button').props.onClick();
    });
    const field = () => renderer.root.findAll((node) => node.type === 'input' && node.props['aria-label'] !== undefined)[0]!;
    act(() => field().props.onChange({ target: { value: 'Scout ' } }));
    expect(field().props.value).toBe('Scout ');
    act(() => field().props.onChange({ target: { value: '' } }));
    expect(field().props.value).toBe('');
    act(() => renderer.unmount());
  });
});
