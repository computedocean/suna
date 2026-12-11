import { describe, expect, test } from 'bun:test';
import { editGrantRefusal, editorsWithin, grantedEditors, grantersAfter, lapsedEditors, namedEditor, regrantedEditors, shareEditHolds, type GranterStanding } from './share-edit';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const C = '00000000-0000-4000-8000-00000000000c';

describe('editorsWithin', () => {
  test('keeps only people the artifact is shared with, once each', () => {
    expect(editorsWithin([A, B, A], [A])).toEqual([A]);
    expect(editorsWithin([A.toUpperCase()], [A])).toEqual([A.toUpperCase()]);
    expect(editorsWithin([A], [])).toEqual([]);
  });
});

describe('namedEditor', () => {
  const row = { visibility: 'private', sharedWithUserIds: [A, B], editUserIds: [A] };
  test('a person shared with to edit may edit; a viewer may not', () => {
    expect(namedEditor(row, A)).toBe(true);
    expect(namedEditor(row, A.toUpperCase())).toBe(true);
    expect(namedEditor(row, B)).toBe(false);
  });
  test('never once the share is gone or the artifact is not private', () => {
    expect(namedEditor({ ...row, sharedWithUserIds: [B] }, A)).toBe(false);
    expect(namedEditor({ ...row, visibility: 'project' }, A)).toBe(false);
  });
});

describe('namedEditor and the creator', () => {
  test('the creator never edits through the share: only as Files lets them', () => {
    const row = { visibility: 'private', sharedWithUserIds: [A, C], editUserIds: [A, C], createdByUserId: C };
    expect(namedEditor(row, C)).toBe(false);
    expect(namedEditor(row, C.toUpperCase())).toBe(false);
    expect(namedEditor(row, A)).toBe(true);
  });
});

describe('editGrantRefusal', () => {
  const ok = { added: [B], callerId: A, creatorId: A, flagOn: true, callerFilesWrite: true };
  test('the creator with write access in Files adds an editor', () => {
    expect(editGrantRefusal(ok)).toBeNull();
  });
  test('removing editors (none added) always passes, even without the flag or Files write', () => {
    expect(editGrantRefusal({ ...ok, added: [], flagOn: false, callerFilesWrite: false })).toBeNull();
  });
  test('flag off: a new editor is refused (403 feature_disabled)', () => {
    expect(editGrantRefusal({ ...ok, flagOn: false })).toMatchObject({ status: 403, code: 'feature_disabled' });
  });
  test('a granter who can only read the path in Files cannot grant edit (403)', () => {
    expect(editGrantRefusal({ ...ok, callerFilesWrite: false })).toMatchObject({ status: 403, code: 'edit_grant_needs_files_write' });
  });
  test('nobody names themselves or the creator (400), in any letter case, even with Files write', () => {
    expect(editGrantRefusal({ ...ok, added: [A] })).toMatchObject({ status: 400, code: 'self_edit_grant' });
    expect(editGrantRefusal({ ...ok, added: [A.toUpperCase()] })).toMatchObject({ status: 400, code: 'self_edit_grant' });
    // A manager (not the creator) names themselves.
    expect(editGrantRefusal({ ...ok, callerId: B, added: [B] })).toMatchObject({ status: 400, code: 'self_edit_grant' });
    // A manager names the creator.
    expect(editGrantRefusal({ ...ok, callerId: B, added: [A] })).toMatchObject({ status: 400, code: 'self_edit_grant' });
  });
});

describe('shareEditHolds: the edit follows its granter in Files', () => {
  const D = '00000000-0000-4000-8000-00000000000d';
  const E = '00000000-0000-4000-8000-00000000000e';
  // C created it; A granted B, D granted E.
  const row = {
    visibility: 'private', createdByUserId: C, sharedWithUserIds: [B, E], editUserIds: [B, E],
    editGrantedBy: { [B]: A, [E]: D } as Record<string, string>,
  };
  const writes: GranterStanding = { member: true, filesWrite: true };
  const reads: GranterStanding = { member: true, filesWrite: false };
  const gone: GranterStanding = { member: false, filesWrite: false };
  const standings = (map: Record<string, GranterStanding>) => {
    const asked: string[] = [];
    return { asked, standing: async (id: string) => { asked.push(id); return map[id] ?? gone; } };
  };

  test('granter still writes the path: the editor edits', async () => {
    const s = standings({ [A]: writes, [D]: writes });
    expect(await shareEditHolds(row, B, s.standing)).toBe(true);
    expect(await shareEditHolds(row, B.toUpperCase(), s.standing)).toBe(true);
    expect(s.asked).toEqual([A, A]);
  });
  test('granter dropped to read in Files: the editor edits nothing', async () => {
    expect(await shareEditHolds(row, B, standings({ [A]: reads }).standing)).toBe(false);
  });
  test('granter removed from the project: the editor edits nothing', async () => {
    expect(await shareEditHolds(row, B, standings({ [A]: gone }).standing)).toBe(false);
    // A stale write answer without membership never counts.
    expect(await shareEditHolds(row, B, standings({ [A]: { member: false, filesWrite: true } }).standing)).toBe(false);
  });
  test('each editor depends on their own granter', async () => {
    const s = standings({ [A]: reads, [D]: writes });
    expect(await shareEditHolds(row, B, s.standing)).toBe(false);
    expect(await shareEditHolds(row, E, s.standing)).toBe(true);
    expect(s.asked).toEqual([A, D]);
  });
  test('no recorded granter, or not a named editor: no edit, and no granter is asked', async () => {
    const s = standings({ [A]: writes });
    expect(await shareEditHolds({ ...row, editGrantedBy: {} }, B, s.standing)).toBe(false);
    expect(await shareEditHolds({ ...row, editUserIds: [E] }, B, s.standing)).toBe(false);
    expect(await shareEditHolds({ ...row, visibility: 'project' }, B, s.standing)).toBe(false);
    expect(s.asked).toEqual([]);
  });
});

describe('grantersAfter and grantedEditors', () => {
  test('a new editor records the caller; a kept one keeps their granter; a dropped one leaves', () => {
    expect(grantersAfter({ [B]: C }, [B, A.toUpperCase()], [A.toUpperCase()], C.toUpperCase())).toEqual({ [B]: C, [A]: C });
    expect(grantersAfter({ [B]: C, [A]: C }, [A], [], B)).toEqual({ [A]: C });
    expect(grantersAfter({ [B]: C }, [], [], A)).toEqual({});
  });
  test('an editor with no granter is not granted yet: naming them again grants anew', () => {
    const row = { editUserIds: [A, B], editGrantedBy: { [A]: C } };
    expect([...grantedEditors(row)]).toEqual([A]);
    expect(grantersAfter(row.editGrantedBy, [A, B], [B], C)).toEqual({ [A]: C, [B]: C });
  });
});

describe('a lapsed editor: listed, and granted again in one save', () => {
  const D = '00000000-0000-4000-8000-00000000000d';
  const E = '00000000-0000-4000-8000-00000000000e';
  // C created it; A granted B, D granted E. A then dropped to read in Files.
  const row = {
    visibility: 'private', createdByUserId: C, sharedWithUserIds: [B, E], editUserIds: [B, E],
    editGrantedBy: { [B]: A, [E]: D } as Record<string, string>,
  };
  const standing = (map: Record<string, GranterStanding>) => {
    const asked: string[] = [];
    return { asked, ask: async (id: string) => { asked.push(id); return map[id] ?? { member: false, filesWrite: false }; } };
  };

  test('lapsedEditors lists the editors whose granter lost write, asking each granter once', async () => {
    const s = standing({ [A]: { member: true, filesWrite: false }, [D]: { member: true, filesWrite: true } });
    expect(await lapsedEditors(row, s.ask)).toEqual([B]);
    const shared = standing({ [A]: { member: true, filesWrite: false } });
    expect(await lapsedEditors({ ...row, editGrantedBy: { [B]: A, [E]: A } }, shared.ask)).toEqual([B, E]);
    expect(shared.asked).toEqual([A]);
    expect(await lapsedEditors({ ...row, editGrantedBy: {} }, s.ask)).toEqual([B, E]);
  });

  test('a writer who keeps B becomes their granter: the edit holds again', async () => {
    const regranted = regrantedEditors({ editors: [B, E], callerId: C, creatorId: C, callerMayGrant: true });
    expect(regranted).toEqual([B, E]);
    const after = { ...row, editGrantedBy: grantersAfter(row.editGrantedBy, [B, E], regranted, C) };
    expect(after.editGrantedBy).toEqual({ [B]: C, [E]: C });
    const s = standing({ [A]: { member: true, filesWrite: false }, [C]: { member: true, filesWrite: true } });
    expect(await shareEditHolds(after, B, s.ask)).toBe(true);
    expect(await lapsedEditors(after, s.ask)).toEqual([]);
  });

  test('a caller who may not grant re-records nobody; never the caller or the creator', () => {
    expect(regrantedEditors({ editors: [B, E], callerId: C, creatorId: C, callerMayGrant: false })).toEqual([]);
    expect(regrantedEditors({ editors: [B, A.toUpperCase(), D], callerId: A, creatorId: D, callerMayGrant: true })).toEqual([B]);
    // Without a re-record, B keeps the lapsed granter A.
    expect(grantersAfter(row.editGrantedBy, [B, E], [], C)).toEqual({ [B]: A, [E]: D });
  });
});
