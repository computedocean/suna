import { describe, expect, test } from 'bun:test';
import { agentsDrivePath, botFolderOf, reservedDriveName, reservedNamesIn, strayAgentsEntries, strayAgentsEntry } from './reserved-names';

/**
 * Decision AD30: a Drive top-level name a person could take for `/Agents`,
 * `/Skills` or `/Config` in a listing is reserved while `path_access` is on.
 * Each probe is written with escapes, so the invisible and lookalike
 * characters stay readable.
 */
const refused = (paths: string[]) => {
  for (const path of paths) expect([path, reservedDriveName(path)]).toEqual([path, `/${path.split('/').filter(Boolean)[0]}`]);
};

describe('reservedDriveName: the names a person could take for the config folders', () => {
  test('any case, whitespace at either end, punctuation and symbols at the end', () => {
    refused(['/Agents', '/agents', '/AGENTS', '/Agents ', '/ Agents', '/Agents.', '/Agents...', '/agents_', '/Skills!', '/config-', '/skills/notes.md', '/Config/a/b.md']);
  });

  test('fullwidth and other compatibility forms (NFKD)', () => {
    refused(['/Ａgents', '/Ｃｏｎｆｉｇ', '/Ⓢkills']);
  });

  test('invisible characters around or inside the name (default-ignorable code points)', () => {
    refused(['/Agents​', '/Age​nts', '/Con­fig', '/﻿Skills', '/Ski‍lls', '/Agents️', '/Con⁠fig']);
  });

  test('combining marks on a letter', () => {
    refused(['/Ag̣ents', '/Skílls', '/Config̈', '/ÀGENTS']);
  });

  test('letters that look like Latin ones: Cyrillic, Greek, small capitals, Cherokee; 1, I, l and 0', () => {
    refused(['/Аgents', '/Ѕkills', '/Сonfig', '/cоnfig', '/ΑGENTS', '/AGEΝTS', '/sкills', '/Skiіls', '/аgеnts']);
    refused(['/ᴀɢᴇɴᴛꜱ', '/ꜱᴋɪʟʟꜱ', '/ᴄᴏɴꜰɪɢ']);
    refused(['/Ꭺgents', '/ᎪᏀᎬɴᎢᏚ', '/Ꮥkills', '/Ꮯonfig']);
    refused(['/SkiIls', '/Skil1s', '/c0nfig']);
  });

  test('every other name is free: a leading dot or underscore keeps a name distinct', () => {
    for (const path of ['/', '', '/.config', '/_skills', '/.agents', '/__config', '/-config', '/team', '/Agents Archive', '/agentsx', '/my-skills', '/configs', '/Configuration', '/skill', '/agent', '/Age.nts', '/Users/agents', '/team/Agents']) {
      expect([path, reservedDriveName(path)]).toEqual([path, null]);
    }
  });
});

/**
 * Decision AD36: with `kortix_bot` on, `/Agents` keeps the Bots' own folders
 * on the Drive beside the agents' definitions in the config tree. A Bot
 * folder is named as an agent's key; anything else directly in `/Agents` is
 * a stray the switch names and the Drive refuses to make.
 */
describe('one /Agents folder (AD36): which store a path is in, and what a Bot folder is', () => {
  test("a definition (<name>.yaml or .yml directly in /Agents) and /Agents itself are the config tree's; every other path below /Agents is the Drive's", () => {
    const at = (paths: string[]) => paths.map((p) => [p, agentsDrivePath(p)]);
    expect(at(['/Agents', '/Agents/alpha.yaml', '/Agents/Alpha.YML', '/Agents/x.yml'])).toEqual(at(['/Agents', '/Agents/alpha.yaml', '/Agents/Alpha.YML', '/Agents/x.yml']).map(([p]) => [p, false]));
    expect(at(['/Agents/alpha', '/Agents/alpha/notes.md', '/Agents/alpha/plan.yaml', '/Agents/notes.txt', '/Agents/Archive', '/Agents/a.yaml/b'])).toEqual(
      ['/Agents/alpha', '/Agents/alpha/notes.md', '/Agents/alpha/plan.yaml', '/Agents/notes.txt', '/Agents/Archive', '/Agents/a.yaml/b'].map((p) => [p, true]),
    );
    // Another case or another top folder is no part of it.
    expect(at(['/agents/alpha', '/Skills/x', '/team/Agents/alpha', '/Agentsx/alpha'])).toEqual(['/agents/alpha', '/Skills/x', '/team/Agents/alpha', '/Agentsx/alpha'].map((p) => [p, false]));
  });

  test('a Bot folder is /Agents/<an agent key>: lowercase letters, digits, - and _', () => {
    const of = (paths: string[]) => paths.map((p) => [p, botFolderOf(p)]);
    expect(of(['/Agents/alpha', '/Agents/alpha/notes.md', '/Agents/old-bot_2/x/y', '/Agents/0ps'])).toEqual([
      ['/Agents/alpha', '/Agents/alpha'],
      ['/Agents/alpha/notes.md', '/Agents/alpha'],
      ['/Agents/old-bot_2/x/y', '/Agents/old-bot_2'],
      ['/Agents/0ps', '/Agents/0ps'],
    ]);
    expect(of(['/Agents', '/Agents/', '/Agents/Archive', '/Agents/notes.txt', '/Agents/alpha.yaml', '/Agents/-x', '/Agents/my bot/x', '/agents/alpha', '/team/alpha'])).toEqual(
      ['/Agents', '/Agents/', '/Agents/Archive', '/Agents/notes.txt', '/Agents/alpha.yaml', '/Agents/-x', '/Agents/my bot/x', '/agents/alpha', '/team/alpha'].map((p) => [p, null]),
    );
  });

  test('the stray entry a Drive write would make directly in /Agents; a file never takes a Bot folder\'s own place', () => {
    const stray = (rows: [string, 'file' | 'folder'][]) => rows.map(([p, k]) => [p, k, strayAgentsEntry(p, k)]);
    expect(stray([['/Agents/alpha/notes.md', 'file'], ['/Agents/alpha/sub', 'folder'], ['/Agents/beta', 'folder'], ['/team/x', 'file']])).toEqual([
      ['/Agents/alpha/notes.md', 'file', null],
      ['/Agents/alpha/sub', 'folder', null],
      ['/Agents/beta', 'folder', null],
      ['/team/x', 'file', null],
    ]);
    expect(stray([['/Agents/beta', 'file'], ['/Agents/notes.txt', 'file'], ['/Agents/Archive', 'folder'], ['/Agents/Archive/x.md', 'file']])).toEqual([
      ['/Agents/beta', 'file', '/Agents/beta'],
      ['/Agents/notes.txt', 'file', '/Agents/notes.txt'],
      ['/Agents/Archive', 'folder', '/Agents/Archive'],
      ['/Agents/Archive/x.md', 'file', '/Agents/Archive'],
    ]);
  });

  test("what /Agents holds besides Bot folders: a file but the empty .keep, a non-Bot folder, a grant on /Agents itself or below a stray", () => {
    const entries = [
      { path: '/Agents/.keep', type: 'file' as const, size: 0 },
      { path: '/Agents/alpha', type: 'dir' as const, size: 0 },
      { path: '/Agents/notes.txt', type: 'file' as const, size: 4 },
      { path: '/Agents/Archive', type: 'dir' as const, size: 0 },
      { path: '/Agents/beta', type: 'file' as const, size: 1 },
    ];
    expect(strayAgentsEntries(entries, ['/Agents/alpha', '/Agents/gamma/x'])).toEqual(['/Agents/Archive', '/Agents/beta', '/Agents/notes.txt']);
    expect(strayAgentsEntries([{ path: '/Agents/.keep', type: 'file', size: 3 }], [])).toEqual(['/Agents/.keep']);
    expect(strayAgentsEntries([], ['/Agents', '/Agents/Team/x'])).toEqual(['/Agents', '/Agents/Team']);
    expect(strayAgentsEntries([{ path: '/Agents/alpha', type: 'dir', size: 0 }], ['/Agents/alpha'])).toEqual([]);
  });

  test('the switch: with Bot folders, the Drive /Agents passes when it holds only them; without, it is reserved as before', async () => {
    const listAgents = async () => [
      { path: '/Agents/alpha', type: 'dir' as const, size: 0, mtime: 0 },
      { path: '/Agents/.keep', type: 'file' as const, size: 0, mtime: 0 },
    ];
    const top = [{ path: '/Agents', type: 'dir' as const }, { path: '/team', type: 'dir' as const }];
    expect(await reservedNamesIn({ top, grants: [], botFolders: true, listAgents })).toEqual([]);
    expect(await reservedNamesIn({ top, grants: [], botFolders: false, listAgents })).toEqual(['/Agents']);
    // Lookalikes and the other config folders stay reserved; a top-level file named Agents too.
    expect(await reservedNamesIn({ top: [...top, { path: '/agents', type: 'dir' }, { path: '/Skills', type: 'dir' }], grants: [], botFolders: true, listAgents })).toEqual(['/Skills', '/agents']);
    expect(await reservedNamesIn({ top: [{ path: '/Agents', type: 'file' }], grants: [], botFolders: true, listAgents })).toEqual(['/Agents']);
    // No Drive /Agents: listed only when a grant sits there.
    let listed = 0;
    const counted = async () => {
      listed += 1;
      return [];
    };
    expect(await reservedNamesIn({ top: [{ path: '/team', type: 'dir' }], grants: ['/Agents/alpha'], botFolders: true, listAgents: counted })).toEqual([]);
    expect(await reservedNamesIn({ top: [{ path: '/team', type: 'dir' }], grants: ['/Agents'], botFolders: true, listAgents: counted })).toEqual(['/Agents']);
    expect(listed).toBe(0);
  });
});
