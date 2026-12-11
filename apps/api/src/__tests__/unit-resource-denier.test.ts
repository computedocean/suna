/**
 * Visibility isolation — the PURE path-matching core (buildResourceDenier) that
 * the file routes (content/list/search) and the Slack picker hang off. Given a
 * member's ACCESSIBLE agent names / skill slugs, it maps the NON-accessible ones
 * to the repo file paths that must be hidden. No DB: locks the exact deny logic,
 * especially the skill-dir prefix matching (the easy place for a sibling-slug
 * collision bug).
 */
import { describe, expect, test } from 'bun:test';
import { buildResourceDenier } from '../projects/lib/project-resources';
import type { ProjectConfigSummary } from '../projects/git/types';
import type { FolderGrant } from '../drives/folders';
import type { ConfigAccessFacts } from '../iam/path-access';

const CONFIG = {
  is_kortix_repo: true,
  signals: {},
  manifest_raw: null,
  manifest: {},
  env: { required: [], optional: [] },
  open_code_raw: null,
  open_code_default_agent: null,
  agent_discovery: 'declarative',
  agents: [
    { name: 'release-bot', path: 'team/agents/release-bot.md', description: null, mode: null, source: 'kortix.yaml' },
    { name: 'free-bot', path: 'team/agents/free-bot.md', description: null, mode: null, source: 'kortix.yaml' },
    // An agent with no prompt file has none to deny.
    { name: 'manifest-bot', path: 'kortix.yaml#agents.manifest-bot', description: null, mode: null, source: 'kortix.yaml' },
  ],
  skills: [
    { name: 'lead-research', path: 'team/skills/lead-research/SKILL.md', description: null },
    { name: 'open-skill', path: 'team/skills/open-skill/SKILL.md', description: null },
  ],
  commands: [],
} as unknown as ProjectConfigSummary;

describe('buildResourceDenier — nothing denied → null', () => {
  test('member can access everything → null (caller skips filtering)', () => {
    const denier = buildResourceDenier(
      CONFIG,
      new Set(['release-bot', 'free-bot', 'manifest-bot']),
      new Set(['lead-research', 'open-skill']),
    );
    expect(denier).toBeNull();
  });
});

describe('buildResourceDenier — denied agent blocks its exact file only', () => {
  // accessible = free-bot only → release-bot is denied.
  const denier = buildResourceDenier(CONFIG, new Set(['free-bot', 'manifest-bot']), new Set(['lead-research', 'open-skill']))!;

  test('the denied agent file is blocked', () => {
    expect(denier.isDenied('team/agents/release-bot.md')).toBe(true);
  });
  test('leading ./ and / are normalized', () => {
    expect(denier.isDenied('./team/agents/release-bot.md')).toBe(true);
    expect(denier.isDenied('/team/agents/release-bot.md')).toBe(true);
  });
  test('every spelling git reads as the same file is blocked (KRTX-3403)', () => {
    for (const path of [
      './/team/agents/release-bot.md',
      '././team/agents/release-bot.md',
      'team//agents/release-bot.md',
      'team/./agents/release-bot.md',
      'team/agents/release-bot.md/',
    ]) {
      expect(denier.isDenied(path)).toBe(true);
    }
  });
  test('an accessible (or unscoped) agent file is NOT blocked', () => {
    expect(denier.isDenied('team/agents/free-bot.md')).toBe(false);
  });
  test('an unrelated file is not blocked', () => {
    expect(denier.isDenied('README.md')).toBe(false);
    expect(denier.isDenied('team/agents/release-bot.md.bak')).toBe(false);
  });
});

describe('buildResourceDenier — denied skill blocks its whole directory', () => {
  // accessible = open-skill only → lead-research denied.
  const denier = buildResourceDenier(CONFIG, new Set(['release-bot', 'free-bot', 'manifest-bot']), new Set(['open-skill']))!;

  test('the SKILL.md and nested files are blocked', () => {
    expect(denier.isDenied('team/skills/lead-research/SKILL.md')).toBe(true);
    expect(denier.isDenied('team/skills/lead-research/references/notes.md')).toBe(true);
  });
  test('the bare directory path (no trailing slash) is blocked', () => {
    expect(denier.isDenied('team/skills/lead-research')).toBe(true);
  });
  test('a sibling whose slug PREFIXES the denied one is NOT caught (the collision trap)', () => {
    expect(denier.isDenied('team/skills/lead-research-v2/SKILL.md')).toBe(false);
    expect(denier.isDenied('team/skills/open-skill/SKILL.md')).toBe(false);
  });
});

describe('buildResourceDenier — containsDenied gates archives that cannot be stripped', () => {
  // release-bot agent + lead-research skill denied.
  const denier = buildResourceDenier(CONFIG, new Set(['free-bot', 'manifest-bot']), new Set(['open-skill']))!;

  test('the whole repo always includes a denied file', () => {
    expect(denier.containsDenied('')).toBe(true);
  });
  test('a parent dir that contains a denied resource is refused', () => {
    expect(denier.containsDenied('team')).toBe(true);
    expect(denier.containsDenied('team/agents')).toBe(true);
    expect(denier.containsDenied('team/skills')).toBe(true);
  });
  test('the denied subtree root itself is refused', () => {
    expect(denier.containsDenied('team/skills/lead-research')).toBe(true);
    expect(denier.containsDenied('team/agents/release-bot.md')).toBe(true);
  });
  test('a clean subtree with no denied resources is allowed', () => {
    expect(denier.containsDenied('team/skills/open-skill')).toBe(false);
    expect(denier.containsDenied('docs')).toBe(false);
  });
  test('every spelling of the root or of a parent dir is refused (KRTX-3403)', () => {
    for (const path of ['.', './', './/', './.', 'team/', 'team//', './team/.', 'team//agents']) {
      expect(denier.containsDenied(path)).toBe(true);
    }
  });
});

describe('buildResourceDenier — an agent with its own prompt file', () => {
  const declared = {
    ...CONFIG,
    agent_discovery: 'declarative',
    agents: [
      { name: 'kortix', path: 'agents/kortix.md', description: null, mode: null, source: 'kortix.yaml' },
      { name: 'hidden-bot', path: 'agents/hidden-bot.md', description: null, mode: null, source: 'kortix.yaml' },
      { name: 'inline-bot', path: 'kortix.yaml#agents.inline-bot', description: null, mode: null, source: 'kortix.yaml' },
    ],
    skills: [],
  } as unknown as ProjectConfigSummary;

  test('the denied declared agent’s file is blocked, under any spelling (KRTX-3403)', () => {
    const denier = buildResourceDenier(declared, new Set(['kortix', 'inline-bot']), new Set())!;
    expect(denier.isDenied('agents/hidden-bot.md')).toBe(true);
    expect(denier.isDenied('.//agents/hidden-bot.md')).toBe(true);
    expect(denier.isDenied('agents/kortix.md')).toBe(false);
    expect(denier.containsDenied('agents')).toBe(true);
  });
  test('a respelled declared file path is denied as the file git reads (Strix review 2)', () => {
    const respelled = {
      ...declared,
      agents: [
        ...declared.agents,
        { name: 'odd-bot', path: './agents//odd-bot.md/', description: null, mode: null, source: 'kortix.yaml' },
      ],
    } as unknown as ProjectConfigSummary;
    const denier = buildResourceDenier(respelled, new Set(['kortix', 'hidden-bot', 'inline-bot']), new Set())!;
    expect(denier.isDenied('agents/odd-bot.md')).toBe(true);
  });
  test('a hidden agent\'s prompt file is denied like any other (FILE-15)', () => {
    const withHidden = {
      ...declared,
      agents: [
        ...declared.agents,
        { name: 'internal', path: 'agents/internal.md', description: null, mode: null, hidden: true, source: 'kortix.yaml' },
      ],
    } as unknown as ProjectConfigSummary;
    const denier = buildResourceDenier(withHidden, new Set(['kortix', 'hidden-bot', 'inline-bot']), new Set())!;
    expect(denier.isDenied('agents/internal.md')).toBe(true);
  });
  test('a denied declared agent with no prompt file: the shared manifest stays readable, and its legacy OpenCode-folder files are denied', () => {
    const denier = buildResourceDenier(declared, new Set(['kortix', 'hidden-bot']), new Set())!;
    expect([denier.isDenied('kortix.yaml'), denier.isDenied('harnesses/opencode/agents/inline-bot.md'), denier.isDenied('agents/kortix.md')]).toEqual([false, true, false]);
  });
  test('a prompt file that is not markdown is denied like any other: the agent still owns it', () => {
    const plain = { agents: [{ name: 'text-bot', path: 'prompts/text-bot.txt' }, { name: 'bare-bot', path: 'prompts/bare-bot' }] };
    const denier = buildResourceDenier(plain, new Set(), new Set())!;
    expect([denier.isDenied('prompts/text-bot.txt'), denier.isDenied('prompts/bare-bot'), denier.isDenied('prompts/other.txt')]).toEqual([true, true, false]);
  });
  test('a denied agent: every file a legacy OpenCode folder can hold its prompt in is denied, in the default folders and in the folder the manifest names', () => {
    const legacy = { agents: [{ name: 'writer', path: 'agents/writer.md' }], opencodeDir: 'custom/oc' };
    const denier = buildResourceDenier(legacy, new Set(), new Set())!;
    const files = ['agents/writer.md', 'harnesses/opencode/agents/writer.md', 'harnesses/opencode/agent/writer.md', '.kortix/opencode/agents/writer.md', '.kortix/opencode/agent/writer.md', 'custom/oc/agents/writer.md', 'custom/oc/agent/writer.md'];
    expect(files.filter((path) => !denier.isDenied(path))).toEqual([]);
    expect([denier.isDenied('harnesses/opencode/agents/editor.md'), denier.isDenied('custom/oc/writer.md'), denier.containsDenied('custom/oc')]).toEqual([false, false, true]);
    expect(buildResourceDenier(legacy, new Set(['writer']), new Set())).toBeNull();
  });
});

describe('buildResourceDenier — a path with `#` is a file; only the manifest pointer of the agent itself is not (Strix review 8)', () => {
  test('a denied agent whose prompt file or legacy folder file holds `#` is denied there', () => {
    const declared = { agents: [{ name: 'hash-bot', path: 'agents/s#1.md' }, { name: 's#1', path: null }] };
    const denier = buildResourceDenier(declared, new Set(), new Set())!;
    const files = ['agents/s#1.md', './agents//s#1.md', 'harnesses/opencode/agents/s#1.md', '.kortix/opencode/agent/s#1.md', 'harnesses/opencode/agents/hash-bot.md'];
    expect(files.filter((path) => !denier.isDenied(path))).toEqual([]);
    expect(denier.isDenied('agents/s#2.md')).toBe(false);
  });
  test('the pointer `<manifest>#agents.<name>` of the agent itself is no file; a pointer of another agent, or after a file that is no manifest, is one', () => {
    const declared = {
      agents: [
        { name: 'inline-bot', path: 'kortix.yaml#agents.inline-bot' },
        { name: 'toml-bot', path: 'team/kortix.toml#agents.toml-bot' },
        { name: 'other-bot', path: 'kortix.yaml#agents.someone-else' },
        { name: 'note-bot', path: 'notes.md#agents.note-bot' },
      ],
    };
    const denier = buildResourceDenier(declared, new Set(), new Set())!;
    expect(denier.denied.filter((path) => path.includes('#'))).toEqual(['kortix.yaml#agents.someone-else', 'notes.md#agents.note-bot']);
    // The manifest of a folder stays readable, and the folder stays zippable: a pointer denies no file.
    expect([denier.isDenied('kortix.yaml'), denier.isDenied('team/kortix.toml'), denier.containsDenied('team')]).toEqual([false, false, false]);
  });
});

// Drive-style Access Plan A4.1: with `path_access` on, the read scope asks the
// path level. A config grant that reaches the caller opens a path the scope
// hides; with none, the scope denies exactly what it denies today.
describe('buildResourceDenier — with path_access on, a config grant opens what the scope hides (A4.1)', () => {
  const declared = {
    agents: [{ name: 'closed-bot', path: 'agents/closed-bot.yaml' }, { name: 'other-bot', path: 'agents/other-bot.yaml' }],
    skills: [{ name: 'triage', path: 'skills/triage/SKILL.md' }, { name: 'billing', path: 'skills/billing/SKILL.md' }],
  };
  const grant = (path: string, principalType: FolderGrant['principalType'] = 'user'): FolderGrant => ({ path, level: 'read', principalType, principalId: 'ana' });
  const access = (grants: FolderGrant[]): ConfigAccessFacts => ({ kind: 'person', root: 'kortix.yaml', grants });
  const view = (denier: ReturnType<typeof buildResourceDenier>) =>
    denier
      ? {
          denied: denier.denied,
          files: ['agents/closed-bot.yaml', 'agents/other-bot.yaml', 'skills/triage/SKILL.md', 'skills/triage/references/a.md', 'skills/billing/SKILL.md'].filter((p) => denier.isDenied(p)),
          archives: ['', 'agents', 'skills', 'skills/triage', 'skills/billing'].filter((p) => denier.containsDenied(p)),
        }
      : null;

  test('no grant: the same denier as without path_access', () => {
    expect(view(buildResourceDenier(declared, new Set(), new Set(), { access: access([]) }))).toEqual(view(buildResourceDenier(declared, new Set(), new Set())));
  });

  test('a grant on an agent file opens that file and its legacy prompt files (they take its level); a /Config grant opens none', () => {
    const v = view(buildResourceDenier(declared, new Set(), new Set(), { access: access([grant('/Agents/closed-bot.yaml')]) }))!;
    expect(v.denied.filter((p) => !p.includes('opencode/'))).toEqual(['agents/other-bot.yaml', 'skills/triage/', 'skills/billing/']);
    expect(v.denied.filter((p) => p.includes('closed-bot'))).toEqual([]);
    const config = view(buildResourceDenier(declared, new Set(), new Set(), { access: access([grant('/Config')]) }))!;
    expect(config.denied).toContain('harnesses/opencode/agents/closed-bot.md');
    expect(v.files).toEqual(['agents/other-bot.yaml', 'skills/triage/SKILL.md', 'skills/triage/references/a.md', 'skills/billing/SKILL.md']);
  });

  test('a grant on a skill folder opens the folder and its archive', () => {
    const v = view(buildResourceDenier(declared, new Set(['closed-bot', 'other-bot']), new Set(), { access: access([grant('/Skills/triage')]) }))!;
    expect(v.denied).toEqual(['skills/billing/']);
    expect(v.files).toEqual(['skills/billing/SKILL.md']);
    expect(v.archives).toEqual(['', 'skills', 'skills/billing']);
  });

  test('a grant on one file of a skill opens that file; the folder and its archive stay closed', () => {
    const v = view(buildResourceDenier(declared, new Set(['closed-bot', 'other-bot']), new Set(['billing']), { access: access([grant('/Skills/triage/SKILL.md')]) }))!;
    expect(v.files).toEqual(['skills/triage/references/a.md']);
    expect(v.archives).toEqual(['', 'skills', 'skills/triage']);
  });

  test('grants that open every hidden path: no denier at all', () => {
    expect(buildResourceDenier(declared, new Set(), new Set(), { access: access([grant('/Agents'), grant('/Skills', 'group'), grant('/Config')]) })).toBeNull();
  });
});

// With `path_access` on, an agent file reads as none while IAM closes the
// agent its file name names (the Files tree's rule, `configTreeLevels`):
// a split agent's own file, which the scope leaves readable today.
describe('buildResourceDenier — with path_access on, the agent file of a closed agent is hidden (A4.1)', () => {
  // A split config: each agent's block in its own file, no prompt file (`scopeDeclarations` gives no path).
  const split = {
    agents: [
      { name: 'closed-bot', path: null },
      { name: 'other-bot', path: null },
    ],
    skills: [{ name: 'triage', path: 'skills/triage/SKILL.md' }],
  };
  const closedAgent = (name: string) => name !== 'other-bot';
  const grant = (path: string): FolderGrant => ({ path, level: 'read', principalType: 'user', principalId: 'ana' });
  const access = (grants: FolderGrant[], root = 'kortix.yaml'): ConfigAccessFacts => ({ kind: 'person', root, grants });
  const LEGACY = 'harnesses/opencode/agents/closed-bot.md';
  const FILES = [
    'agents/closed-bot.yaml',
    'agents/closed-bot.md',
    'agents/closed-bot/prompt.md',
    'agents/other-bot.yaml',
    'agents/other-bot.md',
    'agents/draft.yml',
    'agents/notes/x.yaml',
    LEGACY,
    'kortix.yaml',
    'skills/triage/SKILL.md',
  ];
  const view = (denier: ReturnType<typeof buildResourceDenier>) =>
    denier ? { files: FILES.filter((p) => denier.isDenied(p)), archives: ['agents', 'skills'].filter((p) => denier.containsDenied(p)) } : null;

  test('flag off (no access): the agent files stay readable, closedAgent or not', () => {
    const off = view(buildResourceDenier(split, new Set(['other-bot']), new Set(['triage'])));
    expect(off).toEqual(view(buildResourceDenier(split, new Set(['other-bot']), new Set(['triage']), { closedAgent })));
    expect(off!.files).toEqual([LEGACY]);
    expect(off!.archives).toEqual([]);
  });

  test('on, no grant: the file and the prompts of every closed name are hidden, declared or not; an open agent and other files stay', () => {
    const v = view(buildResourceDenier(split, new Set(['other-bot']), new Set(['triage']), { access: access([]), closedAgent }))!;
    // `agents/notes/x.yaml` takes the level of `/Agents/notes.yaml`: IAM closes the name `notes` too.
    expect(v.files).toEqual(['agents/closed-bot.yaml', 'agents/closed-bot.md', 'agents/closed-bot/prompt.md', 'agents/draft.yml', 'agents/notes/x.yaml', LEGACY]);
    expect(v.archives).toEqual(['agents']);
  });

  test('on, a grant on the agent file opens that file and its prompts; a /Config grant opens none of them', () => {
    const v = view(buildResourceDenier(split, new Set(['other-bot']), new Set(['triage']), { access: access([grant('/Agents/closed-bot.yaml')]), closedAgent }))!;
    expect(v.files).toEqual(['agents/draft.yml', 'agents/notes/x.yaml']);
    const config = view(buildResourceDenier(split, new Set(['other-bot']), new Set(['triage']), { access: access([grant('/Config'), grant('/Config/agents/closed-bot.md')]), closedAgent }))!;
    expect(config.files).toEqual(['agents/closed-bot.yaml', 'agents/closed-bot.md', 'agents/closed-bot/prompt.md', 'agents/draft.yml', 'agents/notes/x.yaml', LEGACY]);
    // The `.yml` name of the closed agent's file is not granted: the archive of the folder stays refused.
    expect(v.archives).toEqual(['agents']);
  });

  test('on, a root in a folder: the agent files beside it are the /Agents files', () => {
    const nested = { agents: [{ name: 'closed-bot', path: null }] };
    const denier = buildResourceDenier(nested, new Set(), new Set(), { access: access([], 'config/kortix.yaml'), closedAgent })!;
    // `agents/closed-bot.yaml` is in the `agents` config folder: it takes the level of the agent's file too.
    expect(['config/agents/closed-bot.yaml', 'config/agents/closed-bot.yml', 'agents/closed-bot.yaml', 'config/other.yaml'].filter((p) => denier.isDenied(p))).toEqual([
      'config/agents/closed-bot.yaml',
      'config/agents/closed-bot.yml',
      'agents/closed-bot.yaml',
    ]);
    expect(['config', 'config/agents', 'agents', 'skills'].filter((p) => denier.containsDenied(p))).toEqual(['config', 'config/agents', 'agents']);
  });

  test('on, every agent usable (no closedAgent): the same denier as without it', () => {
    const all = new Set(['closed-bot', 'other-bot']);
    expect(view(buildResourceDenier(split, all, new Set(), { access: access([]) }))).toEqual(view(buildResourceDenier(split, all, new Set())));
  });
});

// A read grant opens reads only: a write gate (`need: 'write'`) opens a path the
// scope hides only at write or above (security review finding 1).
describe('buildResourceDenier — a write needs a write grant to open what the scope hides (A4.1)', () => {
  const declared = {
    agents: [{ name: 'closed-bot', path: 'agents/closed-bot.md' }],
    skills: [{ name: 'billing', path: 'skills/billing/SKILL.md' }, { name: 'triage', path: 'skills/triage/SKILL.md' }],
  };
  const grant = (path: string, level: FolderGrant['level']): FolderGrant => ({ path, level, principalType: 'user', principalId: 'ana' });
  const access = (grants: FolderGrant[]): ConfigAccessFacts => ({ kind: 'person', root: 'kortix.yaml', grants });
  const PATHS = ['skills/billing/SKILL.md', 'agents/closed-bot.md', 'skills/triage/SKILL.md', 'workflows/daily.md'];
  const denied = (need: 'read' | 'write', grants: FolderGrant[]) => {
    // Null: every path is open (the legacy prompt files of the agent included: they take its agent file's level).
    const denier = buildResourceDenier(declared, new Set(), new Set(['triage']), { access: access(grants), need });
    return PATHS.filter((p) => denier?.isDenied(p) ?? false);
  };

  test('read grants: a read opens both, a write opens neither; a path the scope shows is never denied', () => {
    // The prompt `agents/closed-bot.md` takes the level of its agent's file, `/Agents/closed-bot.yaml`.
    const reads = [grant('/Skills/billing', 'read'), grant('/Agents/closed-bot.yaml', 'read')];
    expect(denied('read', reads)).toEqual([]);
    expect(denied('write', reads)).toEqual(['skills/billing/SKILL.md', 'agents/closed-bot.md']);
  });

  test('write grants open the write; manage too', () => {
    expect(denied('write', [grant('/Skills/billing', 'write'), grant('/Agents/closed-bot.yaml', 'manage')])).toEqual([]);
  });

  test('a grant on the prompt\'s own Files path (/Config/agents/…) opens nothing: its agent\'s file decides', () => {
    expect(denied('read', [grant('/Config/agents/closed-bot.md', 'manage'), grant('/Config', 'manage')])).toEqual(['skills/billing/SKILL.md', 'agents/closed-bot.md']);
  });

  test('no grant: a write denies exactly what a read denies; flag off (no access) a write is today\'s read scope', () => {
    expect(denied('write', [])).toEqual(denied('read', []));
    const off = buildResourceDenier(declared, new Set(), new Set(['triage']), { need: 'write' })!;
    const offRead = buildResourceDenier(declared, new Set(), new Set(['triage']))!;
    expect(PATHS.map((p) => off.isDenied(p))).toEqual(PATHS.map((p) => offRead.isDenied(p)));
  });
});

// One canonical path for the scope and the grants (security review finding 4).
describe('buildResourceDenier — a respelled path answers as its canonical path', () => {
  const declared = { agents: [{ name: 'closed-bot', path: null }], skills: [{ name: 'billing', path: 'skills/billing/SKILL.md' }] };
  const closedAgent = (name: string) => name === 'closed-bot';
  const RESPELLED: Array<[string, string]> = [
    ['skills//billing/SKILL.md', 'skills/billing/SKILL.md'],
    ['skills/./billing/SKILL.md', 'skills/billing/SKILL.md'],
    ['skills/./billing', 'skills/billing'],
    ['./skills/billing/', 'skills/billing'],
    ['agents//closed-bot.yaml', 'agents/closed-bot.yaml'],
    ['agents/./closed-bot.yaml', 'agents/closed-bot.yaml'],
  ];
  const grant = (path: string, level: FolderGrant['level']): FolderGrant => ({ path, level, principalType: 'user', principalId: 'ana' });
  const cases: Array<[string, Parameters<typeof buildResourceDenier>[3]]> = [
    ['flag off', {}],
    ['on, no grant', { access: { kind: 'person', root: 'kortix.yaml', grants: [] }, closedAgent }],
    ['on, read grants', { access: { kind: 'person', root: 'kortix.yaml', grants: [grant('/Skills/billing', 'read'), grant('/Agents/closed-bot.yaml', 'read')] }, closedAgent }],
    ['on, read grants, a write', { access: { kind: 'person', root: 'kortix.yaml', grants: [grant('/Skills/billing', 'read'), grant('/Agents/closed-bot.yaml', 'read')] }, closedAgent, need: 'write' }],
    ['on, write grants, a write', { access: { kind: 'person', root: 'kortix.yaml', grants: [grant('/Skills/billing', 'write'), grant('/Agents/closed-bot.yaml', 'write')] }, closedAgent, need: 'write' }],
  ];
  for (const [label, terms] of cases) {
    test(label, () => {
      const denier = buildResourceDenier(declared, new Set(), new Set(), terms);
      const answer = (p: string) => denier?.isDenied(p) ?? false;
      expect(RESPELLED.map(([respelled]) => [respelled, answer(respelled)])).toEqual(RESPELLED.map(([respelled, canonical]) => [respelled, answer(canonical)]));
    });
  }
});

// A skill declared outside `skills/`: its files and its name take one level, at
// `/Skills/<slug>` (security review finding 5).
describe('buildResourceDenier — a skill declared outside skills/ takes the level of /Skills/<slug> for its files', () => {
  const declared = { skills: [{ name: 'billing', path: 'custom/billing/SKILL.md' }] };
  const grant = (path: string): FolderGrant => ({ path, level: 'read', principalType: 'user', principalId: 'ana' });
  const denied = (grants: FolderGrant[]) => {
    const denier = buildResourceDenier(declared, new Set(), new Set(), { access: { kind: 'person', root: 'kortix.yaml', grants } });
    return ['custom/billing/SKILL.md', 'custom/billing/references/a.md', 'custom/billing', 'custom/other.md'].filter((p) => denier?.isDenied(p));
  };

  test('no grant: the folder is hidden', () => {
    expect(denied([])).toEqual(['custom/billing/SKILL.md', 'custom/billing/references/a.md', 'custom/billing']);
  });

  test('a grant on /Skills/billing (what opens the name) opens the files', () => {
    expect(denied([grant('/Skills/billing')])).toEqual([]);
  });

  test('a grant on /Config/custom/billing (the folder in the Files tree) opens neither the files nor the name', () => {
    expect(denied([grant('/Config/custom/billing')])).toEqual(['custom/billing/SKILL.md', 'custom/billing/references/a.md', 'custom/billing']);
  });
});

// An agent file is hidden declared or not; the denier lists only declared ones,
// so an archive that holds the agent folder is refused (A4.1 review).
describe('buildResourceDenier — with a closed agent name, an archive that holds the agent folder is refused', () => {
  const closedAgent = (name: string) => name === 'ghost';
  const access = (root: string): ConfigAccessFacts => ({ kind: 'person', root, grants: [] });
  const declared = { agents: [{ name: 'open', path: null }] };

  test('the agent folder and its ancestors are refused; a sibling folder and an open agent file are not', () => {
    const denier = buildResourceDenier(declared, new Set(['open']), new Set(), { access: access('kortix.yaml'), closedAgent })!;
    const subtrees = ['', 'agents', './agents/', 'workflows', 'agents/open.yaml', 'agents/ghost.yaml'];
    expect(subtrees.map((s) => [s, denier.containsDenied(s)])).toEqual([
      ['', true],
      ['agents', true],
      ['./agents/', true],
      ['workflows', false],
      ['agents/open.yaml', false],
      ['agents/ghost.yaml', true],
    ]);
  });

  test('a nested root: its own agent folder, and the `agents` config folder (its paths take their agent\'s level)', () => {
    const denier = buildResourceDenier(declared, new Set(['open']), new Set(), { access: access('config/kortix.yaml'), closedAgent })!;
    expect(['config', 'config/agents', 'agents', 'skills'].map((s) => denier.containsDenied(s))).toEqual([true, true, true, false]);
  });

  test('flag off (no access), or no closed name: no denier, as today', () => {
    expect(buildResourceDenier(declared, new Set(['open']), new Set(), { closedAgent })).toBeNull();
    expect(buildResourceDenier(declared, new Set(['open']), new Set(), { access: access('kortix.yaml') })).toBeNull();
  });
});

describe('buildResourceDenier — a seeded agent reads by its config grants only (Q5), whatever IAM lets it use', () => {
  const declared = { agents: [{ name: 'worker', path: 'config/agents/worker.yaml' }], skills: [{ name: 'triage', path: 'config/skills/triage/SKILL.md' }] };
  const all = { agents: new Set(['worker']), skills: new Set(['triage']) };
  const grant = (path: string): FolderGrant => ({ path, level: 'read', principalType: 'agent', principalId: 'worker-sa' });
  const agent = (grants: FolderGrant[], seeded = true): ConfigAccessFacts => ({ kind: 'agent', root: 'config/kortix.yaml', grants, seeded });

  test('grants on /Agents and /Config: every skill path is denied, the skills folders beside the root and at the top included; an archive that holds one is refused', () => {
    const denier = buildResourceDenier(declared, all.agents, all.skills, { access: agent([grant('/Agents'), grant('/Config')]) })!;
    const files = ['config/skills/triage/SKILL.md', 'skills/notes/SKILL.md', 'config/agents/worker.yaml', 'config/agents/worker.md', 'agents/worker.md', 'config/kortix.yaml', 'config/workflows/daily.md'];
    expect(files.map((p) => [p, denier.isDenied(p)])).toEqual([
      ['config/skills/triage/SKILL.md', true],
      ['skills/notes/SKILL.md', true],
      ['config/agents/worker.yaml', false],
      ['config/agents/worker.md', false],
      ['agents/worker.md', false],
      ['config/kortix.yaml', false],
      ['config/workflows/daily.md', false],
    ]);
    const subtrees = ['', 'config', 'config/skills', 'skills', 'config/agents', 'config/workflows', 'agents'];
    expect(subtrees.map((s) => [s, denier.containsDenied(s)])).toEqual([
      ['', true],
      ['config', true],
      ['config/skills', true],
      ['skills', true],
      ['config/agents', false],
      ['config/workflows', false],
      ['agents', false],
    ]);
  });

  test('grants on /Skills and /Config only: the agents folders are denied, and so is a folder that holds one', () => {
    const denier = buildResourceDenier(declared, all.agents, all.skills, { access: agent([grant('/Skills'), grant('/Config')]) })!;
    expect(['config/agents/worker.yaml', 'agents/worker.md', 'config/skills/triage/SKILL.md'].map((p) => denier.isDenied(p))).toEqual([true, true, false]);
    expect(['config', 'config/agents', 'agents', 'config/skills', 'config/workflows'].map((s) => denier.containsDenied(s))).toEqual([true, true, true, false, false]);
  });

  test('no denier: a grant on every top folder, not seeded, a person, or a write', () => {
    const every = [grant('/Agents'), grant('/Skills'), grant('/Config')];
    expect(buildResourceDenier(declared, all.agents, all.skills, { access: agent(every) })).toBeNull();
    expect(buildResourceDenier(declared, all.agents, all.skills, { access: agent([grant('/Agents')], false) })).toBeNull();
    expect(buildResourceDenier(declared, all.agents, all.skills, { access: { ...agent([grant('/Agents')]), kind: 'person' } })).toBeNull();
    expect(buildResourceDenier(declared, all.agents, all.skills, { access: agent([grant('/Agents')]), need: 'write' })).toBeNull();
  });
});
