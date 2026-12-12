import { afterAll, expect, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as archiveStore from '../config-releases/store';
import { MemoryConfigArchiveStore } from '../config-releases/__tests__/fakes';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

const raw = 'kortix_version: 3\nagents:\n  helper:\n    prompt: Help.\n';
const upstream = createLocalGitUpstream('authorization-archives', { 'kortix.yaml': raw });
const tree = execFileSync('git', ['--git-dir', upstream.repoUrl, 'rev-parse', 'main^{tree}']).toString().trim();
const store = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(new MemoryConfigArchiveStore());
afterAll(() => { store.mockRestore(); upstream.remove(); });

// Internal daemon RPC: agent policies do not apply. An active session's own
// sandbox credential reads its project's config archive. My Kortix still
// needs its person's live membership. Other non-session callers need file.read.
registerAuthorizationMatrix('git-internal-config-archive', {
  'config_archives.get': async cell => {
    const response = await cell.request('config_archives.get', { params: { configTreeId: tree } });
    const permitted = (cell.sessionCaller && !(cell.caller === 'my-kortix' && cell.role === 'none')) || (cell.caller === 'person' && ['owner', 'manager'].includes(cell.role));
    expect(response.status, await response.clone().text()).toBe(permitted ? 200 : 403);
    if (!permitted) { expect(await response.json()).toMatchObject({ error: expect.anything() }); return; }
    expect(response.headers.get('content-type')).toBe('application/gzip');
    expect(response.headers.get('etag')).toBe(`"${tree}"`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const files = execFileSync('tar', ['-tzf', '-'], { input: bytes }).toString().split('\n');
    expect(files).toContain('kortix.yaml');
    expect(execFileSync('tar', ['-xOzf', '-', 'kortix.yaml'], { input: bytes }).toString()).toBe(raw);
  },
}, { repoUrl: upstream.repoUrl });
