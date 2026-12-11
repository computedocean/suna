import { describe, expect, test } from 'bun:test';
import type { FolderGrant } from '@kortix/sdk';

import { derivedFrom, folderAudience, grantKey, inProjectFolder, isDerivedGrant, planFolderAccess } from './folder-audience';

const grant = (g: Partial<FolderGrant> & Pick<FolderGrant, 'grantId' | 'principalType' | 'level'>): FolderGrant => ({
  path: '/Design',
  inherited: false,
  system: false,
  principalId: g.grantId ?? 'derived',
  label: g.grantId ?? 'derived',
  ...g,
});

describe('folder access choices map onto folder grants', () => {
  const everyone = grant({ grantId: 'g-project', principalType: 'project', level: 'write' });
  const ana = grant({ grantId: 'g-ana', principalType: 'user', principalId: 'ana-id', label: 'ana@x.io', level: 'read' });
  const agent = grant({ grantId: 'g-agent', principalType: 'agent', principalId: 'sa-1', label: 'researcher', level: 'write' });

  test('admins only removes every grant of the folder’s own, and nothing inherited', () => {
    const inherited = grant({ grantId: 'g-up', principalType: 'user', path: '/', inherited: true, level: 'read' });
    const current = folderAudience([everyone, ana, agent, inherited]);
    expect(current.mode).toBe('everyone');
    const plan = planFolderAccess(current, { mode: 'restricted', everyoneLevel: 'write', named: current.named });
    expect(plan.put).toEqual([]);
    expect(plan.remove.sort()).toEqual(['g-agent', 'g-ana', 'g-project']);
  });

  test('specific people drops the project grant, keeps the named ones, and names agents by name', () => {
    const current = folderAudience([everyone, ana]);
    const plan = planFolderAccess(current, {
      mode: 'specific',
      everyoneLevel: 'write',
      named: [
        { ...current.named[0]!, level: 'write' },
        { type: 'agent', id: 'researcher', label: 'researcher', level: 'read' },
      ],
    });
    expect(plan.remove).toEqual(['g-project']);
    expect(plan.put).toEqual([
      { principalType: 'user', principalId: 'ana-id', level: 'write' },
      { principalType: 'agent', principalId: 'researcher', level: 'read' },
    ]);
    // An existing agent grant is keyed by the agent's name, so keeping it writes nothing.
    const withAgent = folderAudience([agent]);
    expect(planFolderAccess(withAgent, { mode: 'specific', everyoneLevel: 'write', named: withAgent.named })).toEqual({ put: [], remove: [] });
  });

  test('a person’s own folder never offers its owner grant for removal', () => {
    const owner = grant({ grantId: 'g-own', principalType: 'user', path: '/Users/ana', system: true, level: 'manage' });
    const current = folderAudience([owner]);
    expect(current.owner?.grantId).toBe('g-own');
    expect(current.mode).toBe('restricted');
    expect(planFolderAccess(current, { mode: 'restricted', everyoneLevel: 'write', named: [] })).toEqual({ put: [], remove: [] });
  });
});

describe('a grant Kortix derives (grantId null) is shown, never edited, removed or counted as a share', () => {
  // The caller's own level on /Project (it follows repository access), as the API answers it with path_access on.
  const mine = grant({ grantId: null, principalType: 'user', principalId: 'ana-id', label: 'ana@x.io', path: '/Project', system: true, level: 'write' });
  const agent = grant({ grantId: 'g-agent', principalType: 'agent', principalId: 'sa-1', label: 'researcher', path: '/Project', level: 'write' });

  test('it lands in derived, not named: the folder is never admins-only, and no plan removes or rewrites it', () => {
    const current = folderAudience([mine]);
    expect(current.derived).toEqual([mine]);
    expect(current.named).toEqual([]);
    expect(current.mode).toBe('derived');
    expect(current.derivedReason).toBe('repository');
    expect(planFolderAccess(current, { mode: 'restricted', everyoneLevel: 'write', named: [] })).toEqual({ put: [], remove: [] });
    // Beside a stored share, removing every named share removes only the stored one.
    const both = folderAudience([mine, agent]);
    expect(both.named.map((n) => n.grantId)).toEqual(['g-agent']);
    expect(planFolderAccess(both, { mode: 'restricted', everyoneLevel: 'write', named: [] })).toEqual({ put: [], remove: ['g-agent'] });
  });

  test('an API that omitted the key (before 2026-12-11) reads the same', () => {
    const { grantId: _omitted, ...legacy } = mine;
    expect(folderAudience([legacy as FolderGrant]).derived).toHaveLength(1);
  });

  test('inherited, it stays with the grants from above; its reason follows its path', () => {
    const below = { ...mine, inherited: true };
    expect(folderAudience([below]).inherited).toEqual([below]);
    expect(derivedFrom(mine)).toBe('repository');
    expect(derivedFrom({ path: '/Bots/b1' })).toBe('kortix');
  });

  test('every row has a distinct key, with or without an id', () => {
    const bot = grant({ grantId: null, principalType: 'user', principalId: 'ana-id', path: '/Bots/b1', system: true, level: 'read' });
    const keys = [mine, bot, agent, { ...agent, grantId: 'g-agent-2' }].map(grantKey);
    expect(new Set(keys).size).toBe(4);
    expect(keys).not.toContain(null);
  });
});

describe('who opens a folder that a derived grant covers: never "admins only"', () => {
  const mine = grant({ grantId: null, principalType: 'user', principalId: 'ana-id', label: 'ana@x.io', path: '/Project', system: true, level: 'write' });

  test('/Project, and a folder below it (the grant inherited): mode derived, reason repository', () => {
    for (const grants of [[mine], [{ ...mine, inherited: true }]]) {
      const audience = folderAudience(grants);
      expect([audience.mode, audience.derivedReason]).toEqual(['derived', 'repository']);
    }
  });

  test("a Bot's folder Kortix gives access to: mode derived, reason kortix", () => {
    const bot = grant({ grantId: null, principalType: 'user', principalId: 'ana-id', path: '/Bots/b1', system: true, level: 'read' });
    expect([folderAudience([bot]).mode, folderAudience([bot]).derivedReason]).toEqual(['derived', 'kortix']);
  });

  test('a share wins: an agent named on /Project makes it specific, with the repository reason kept', () => {
    const agent = grant({ grantId: 'g-agent', principalType: 'agent', principalId: 'sa-1', label: 'researcher', path: '/Project', level: 'write' });
    expect([folderAudience([mine, agent]).mode, folderAudience([mine, agent]).derivedReason]).toEqual(['specific', 'repository']);
  });

  test('a folder with no grant at all stays admins only, with no reason', () => {
    expect([folderAudience([]).mode, folderAudience([]).derivedReason]).toEqual(['restricted', null]);
  });

  test('inProjectFolder: /Project and below, never a sibling that starts the same; isDerivedGrant: no id', () => {
    expect(['/Project', '/Project/docs', '/Projects', '/'].map(inProjectFolder)).toEqual([true, true, false, false]);
    expect([mine, { ...mine, grantId: 'g-1' }].map(isDerivedGrant)).toEqual([true, false]);
  });
});
