/**
 * The real `kortix` CLI on Drive-style access (Drive-style Access Plan A6.5,
 * A4.3, A6.4). Maps to spec §10b (DRIVE-9). The operator imports a split
 * config and turns `config_volume` on; `path_access` stays off at first.
 * OWNER's `kortix drive share /Agents/scout.yaml --user <email>` is refused in
 * one plain sentence (exit 1). With `path_access` on the same command shares
 * it, and `kortix drive access` prints the person grant and the role rule.
 * The member holds only the project role `member`: by the role rule they
 * read `/Agents` and cannot open `/Config`; OWNER shares
 * `/Config/kortix.yaml` with them at read, and `kortix drive access` there
 * says nobody else opens it (`others: none`). The member, who reads the file,
 * runs `kortix drive put` on it: held as a
 * suggestion (exit 3, its change request). OWNER's `kortix cr ls
 * --suggestions` lists it. The member's `kortix config push` of that file again
 * is refused (exit 1: their suggestion holds it); a push of `kortix.yaml`, a
 * path they read, is held whole into the same suggestion (exit 3: revision
 * 2). The member's `kortix cr merge --revision 2` is refused (exit 1).
 * OWNER's merge with revision 1, the one listed before the join, is refused
 * (`suggestion_changed`, exit 1); without `--revision` it stops (exit 2);
 * `kortix cr show` prints revision 2 with no merge, `kortix cr diff` prints it
 * with the merge, and `--revision 2` accepts it. `kortix ship` with no
 * `--workspace` in a folder `kortix config pull` wrote (this machine's record
 * names it) saves OWNER's edit as one config version and never pushes git; a
 * copy of that folder (a handed folder: no record) is refused with nothing
 * sent; the member's ship is held as a suggestion (exit 3).
 * Every fixture is synthetic.
 */
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { flow } from '../core/flow';
import { waitForStatus } from '../core/poll';
import { openWorld } from '../fixtures/agent-principals';
import { CliSandbox } from '../fixtures/cli';
import { asPlatformAdmin } from '../fixtures/enterprise-access';
import { setFeatureAsOperator } from '../fixtures/feature-flags';

const IMPORT = '/v1/admin/api/projects/:id/config-volume/import';
const FEATURES = '/v1/admin/api/projects/:id/features';
const VERSIONS = '/v1/workspaces/:projectId/config/versions';
const VERSION = '/v1/workspaces/:projectId/config/versions/:versionId';
const CONTENT = '/v1/workspaces/:projectId/files/content';

/** A split config: the root imports `agents/`; two agents, one file each. */
const SPLIT: Record<string, string> = {
  'kortix.yaml': ['project:', '  name: example-org-cli-share', 'default_agent: worker', 'imports:', '  - agents/', ''].join('\n'),
  'agents/worker.yaml': ['agents:', '  worker:', '    description: The sessions agent.', '    tools: "*"', '    kortix_permissions: [project.read, project.file.read]', ''].join('\n'),
  'agents/scout.yaml': ['agents:', '  scout:', '    description: Finds sources.', '    tools: "*"', '    kortix_permissions: [project.read]', ''].join('\n'),
};

/** scout's file with another description: a content change, so write on the file accepts it. */
const scoutWith = (description: string) => SPLIT['agents/scout.yaml']!.replace('Finds sources.', description);

const fail = (what: string, got: unknown): never => {
  throw new Error(`${what}; got ${typeof got === 'string' ? got : JSON.stringify(got)}`);
};
const check = (ok: boolean, what: string, got: unknown) => {
  if (!ok) fail(what, got);
};

flow(
  'DRIVE-9',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 300_000,
    routes: [
      `POST ${IMPORT}`,
      `PUT ${FEATURES}`,
      'GET /v1/drives',
      'GET /v1/drives/:driveId/principals',
      'GET /v1/drives/:driveId/access',
      'PUT /v1/drives/:driveId/access',
      'PUT /v1/drives/:driveId/files/content',
      'GET /v1/workspaces/:projectId/change-requests',
      'GET /v1/workspaces/:projectId/change-requests/:crId',
      'POST /v1/workspaces/:projectId/change-requests/:crId/merge',
      `GET ${VERSIONS}`,
      `GET ${VERSION}`,
      `GET ${CONTENT}`,
      'GET /v1/workspaces/:projectId/files/raw',
      'POST /v1/workspaces/:projectId/config/changes',
    ],
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    const operator = asPlatformAdmin(ctx);
    const owner = ctx.client.as(ctx.P.OWNER);
    const path = '/Agents/scout.yaml';
    const at = ['--workspace', project.id];
    const ownerCli = new CliSandbox('drive9-owner');
    const memberCli = new CliSandbox('drive9-member');
    const head = async () => (await owner.get(VERSIONS, { params: { projectId: project.id }, query: { limit: 1 } })).status(200).json<{ head: string }>().head;
    const fileAtHead = async (file: string) => (await owner.get(CONTENT, { params: { projectId: project.id }, query: { path: file } })).status(200).json<{ content: string }>().content;
    try {
      const member = await team.addMember('member');
      await team.grantProjectRole(project.id, member.userId!, 'member');
      const email = member.email!;

      await ctx.step('the split config is committed, imported, config_volume on; path_access stays off', async () => {
        await world.commitToMain(SPLIT, 'ke2e: a split config for the CLI');
        (await operator.post(IMPORT, undefined, { params: { id: project.id } })).status(200).body().has('$.status', 'imported');
        await setFeatureAsOperator(ctx, project.id, 'config_volume', true);
      });

      await ctx.step('OWNER and a member (project role member only: no custom role) log in to the CLI with their own tokens; the member may run scout, never write an agent', async () => {
        await world.grantRun('scout', member);
        const ownerLogin = await ownerCli.login(await ctx.fixtures.pat({ name: ctx.fixtures.name('cli-drive9') }), { noProject: true });
        check(ownerLogin.exitCode === 0, 'OWNER logs in', ownerLogin.all);
        const minted = (await ctx.client.as(member).post('/v1/accounts/tokens', { name: ctx.fixtures.name('cli-drive9-member') })).status([200, 201]);
        const token = minted.json<{ secret_key?: string; id?: string; token_id?: string }>();
        const tokenId = token.id ?? token.token_id;
        if (tokenId) world.tokens.push(tokenId);
        const memberLogin = await memberCli.login(token.secret_key ?? fail('a member token', token), { noProject: true });
        check(memberLogin.exitCode === 0, 'the member logs in', memberLogin.all);
        // Each API process caches membership and IAM policies for up to 15 s.
        await waitForStatus(() => ctx.client.as(member).get('/v1/drives', { query: { projectId: project.id } }), 200);
      });

      await ctx.step(`path_access off: OWNER's kortix drive share ${path} --user <email> → exit 1, one plain sentence, no share`, async () => {
        const r = await ownerCli.run(['drive', 'share', path, '--user', email, ...at]);
        check(r.exitCode === 1, 'exit 1', r.all);
        check(r.stderr.includes(`People and teams can be given ${path} once Drive-style access is on for this workspace`), 'the plain sentence', r.all);
        check(!r.stdout.includes('Shared'), 'no success line', r.all);
      });

      await ctx.step('the operator turns path_access on → 200', async () => {
        (await operator.put(FEATURES, { feature: 'path_access', enabled: true }, { params: { id: project.id } })).status(200).body().has('$.enabled', true);
      });

      await ctx.step(`OWNER's kortix drive share ${path} --user <email> → exit 0, "Shared ${path} with <email> (read)"`, async () => {
        const r = await ownerCli.run(['drive', 'share', path, '--user', email, ...at]);
        check(r.exitCode === 0 && r.stdout.includes(`Shared ${path} with ${email} (read)`), 'the share', r.all);
      });

      await ctx.step(`OWNER's kortix drive access ${path} → exit 0: the role rule as general access, and the person grant with the email`, async () => {
        const r = await ownerCli.run(['drive', 'access', path, ...at]);
        check(r.exitCode === 0, 'exit 0', r.all);
        check(r.stdout.includes('General access: who holds project.agent.write manages it; everyone else in the workspace reads it.'), 'general access', r.all);
        check(r.stdout.split('\n').some((line) => line.trim().startsWith('person') && line.includes(email) && /\bread\b/.test(line)), 'the person grant at read', r.all);
      });

      const rootPath = '/Config/kortix.yaml';
      await ctx.step(`OWNER's kortix drive share ${rootPath} --user <email> → exit 0; kortix drive access ${rootPath} → general access says nobody else opens it (others: none), and the person grant`, async () => {
        const shared = await ownerCli.run(['drive', 'share', rootPath, '--user', email, ...at]);
        check(shared.exitCode === 0 && shared.stdout.includes(`Shared ${rootPath} with ${email} (read)`), 'the share', shared.all);
        const r = await ownerCli.run(['drive', 'access', rootPath, ...at]);
        check(r.exitCode === 0, 'exit 0', r.all);
        check(r.stdout.includes("; nobody else in the workspace can open it without a grant or a role that reads the workspace's files."), 'general access: others none', r.all);
        check(!r.stdout.includes('everyone else in the workspace reads it'), 'never that everyone reads it', r.all);
        check(r.stdout.split('\n').some((line) => line.trim().startsWith('person') && line.includes(email) && /\bread\b/.test(line)), 'the person grant at read', r.all);
        // The member reads the config through the level now (PR6e): wait out the 15 s cache.
        await waitForStatus(() => ctx.client.as(member).get(VERSIONS, { params: { projectId: project.id }, query: { limit: 1 } }), 200);
      });

      let number = 0;
      let before = '';
      await ctx.step(`the member's kortix drive put scout.yaml ${path} → exit 3: nothing saved, the change request printed; the config head unchanged`, async () => {
        before = await head();
        writeFileSync(join(memberCli.cwd, 'scout.yaml'), scoutWith('Finds sources, suggested by a member.'));
        const r = await memberCli.run(['drive', 'put', 'scout.yaml', path, ...at]);
        check(r.exitCode === 3, 'exit 3', r.all);
        const m = /Nothing was saved yet\. A person must merge change request #(\d+)/.exec(r.stdout);
        number = Number(m?.[1] ?? fail('the change request number', r.all));
        check(r.stdout.includes('Why:') && r.stdout.includes(`kortix cr show ${number}`), 'why it waits, and how to follow it', r.all);
        check((await head()) === before, 'the head is unchanged', await head());
      });

      await ctx.step("OWNER's kortix cr ls --suggestions → exit 0: the member's suggestion, from a person, needing write on the path", async () => {
        const r = await ownerCli.run(['cr', 'ls', '--suggestions', ...at]);
        check(r.exitCode === 0 && r.stdout.includes(`#${number}`), 'the suggestion is listed', r.all);
        check(r.stdout.includes('(person)') && r.stdout.includes(`write on ${path}`), 'who suggested and the level it needs', r.all);
        const json = await ownerCli.run(['cr', 'ls', '--suggestions', '--from', 'person', '--path', '/Agents', '--json', ...at]);
        check(json.exitCode === 0, 'the JSON list exits 0', json.all);
        const parsed = JSON.parse(json.stdout) as { suggestions: Array<{ change_request: { number: number }; held: { from: string; revision?: number } }> };
        const mine = parsed.suggestions.find((s) => s.change_request.number === number);
        check(mine?.held.from === 'person' && mine.held.revision === 1, 'a person suggestion at revision 1', parsed);
      });

      const comment = '# Suggested from the CLI.\n';
      await ctx.step("the member's kortix config pull → exit 0, the head's files; a push of agents/scout.yaml, which their suggestion holds, → exit 1 naming it", async () => {
        const pulled = await memberCli.run(['config', 'pull', 'cfg', ...at]);
        check(pulled.exitCode === 0, 'the member pulls', pulled.all);
        const local = join(memberCli.cwd, 'cfg', 'agents', 'scout.yaml');
        check(readFileSync(local, 'utf8') === SPLIT['agents/scout.yaml'], 'the pulled agents/scout.yaml is the head', readFileSync(local, 'utf8'));
        writeFileSync(local, scoutWith('Finds sources, pushed by a member.'));
        const r = await memberCli.run(['config', 'push', 'cfg', ...at]);
        check(r.exitCode === 1 && r.stderr.includes(`Change request #${number} holds another change of agents/scout.yaml`), 'the overlap refusal', r.all);
        writeFileSync(local, SPLIT['agents/scout.yaml']!);
        check((await head()) === before, 'the head is unchanged', await head());
      });

      await ctx.step("the member's edit of kortix.yaml (a path they read) and kortix config push → exit 3, held whole into the same suggestion (revision 2)", async () => {
        const root = join(memberCli.cwd, 'cfg', 'kortix.yaml');
        writeFileSync(root, `${readFileSync(root, 'utf8')}${comment}`);
        const r = await memberCli.run(['config', 'push', 'cfg', ...at]);
        check(r.exitCode === 3 && r.stdout.includes(`change request #${number}`), 'held into the same change request', r.all);
        check((await head()) === before, 'the head is unchanged', await head());
        const json = await ownerCli.run(['cr', 'ls', '--suggestions', '--json', ...at]);
        const parsed = JSON.parse(json.stdout) as { suggestions: Array<{ change_request: { number: number }; held: { revision?: number; requires?: { paths: Array<{ tree: string }> } } }> };
        const mine = parsed.suggestions.find((s) => s.change_request.number === number);
        const trees = (mine?.held.requires?.paths ?? []).map((p) => p.tree).sort();
        check(mine?.held.revision === 2 && trees.includes(path) && trees.includes('/Config/kortix.yaml'), 'revision 2, both paths', mine);
      });

      await ctx.step("the member's kortix cr merge --revision 2 → exit 1: they read the path, so they may not accept it", async () => {
        const r = await memberCli.run(['cr', 'merge', String(number), '--revision', '2', ...at]);
        check(r.exitCode === 1 && r.stderr.includes(`You may not accept #${number}`), 'the refusal sentence', r.all);
        check((await head()) === before, 'the head is unchanged', await head());
      });

      await ctx.step("OWNER's kortix cr merge --revision 1, the revision listed before the member's push joined it → exit 1, suggestion_changed (now revision 2); the head unchanged", async () => {
        const r = await ownerCli.run(['cr', 'merge', String(number), '--revision', '1', ...at]);
        check(r.exitCode === 1 && r.stderr.includes(`#${number} changed since you read it (now revision 2)`), 'the suggestion_changed sentence', r.all);
        check(!r.stdout.includes('Merged'), 'nothing merged', r.all);
        check((await head()) === before, 'the head is unchanged', await head());
      });

      await ctx.step("OWNER's kortix cr merge with no --revision → exit 2: show it, then merge with --revision; nothing sent, the head unchanged", async () => {
        const r = await ownerCli.run(['cr', 'merge', String(number), ...at]);
        check(r.exitCode === 2 && r.stderr.includes(`Merge #${number} with the revision you reviewed: review it with kortix cr diff ${number}`), 'the --revision sentence', r.all);
        check((await head()) === before, 'the head is unchanged', await head());
      });

      await ctx.step("OWNER's kortix cr show → exit 0: revision 2 as information, pointing to cr diff, never the merge (it shows no held file)", async () => {
        const r = await ownerCli.run(['cr', 'show', String(number), ...at]);
        check(r.exitCode === 0 && r.stdout.includes(`Revision 2: review it with kortix cr diff ${number}, which prints the revision to merge`), 'the revision line', r.all);
        check(!r.stdout.includes('--revision'), 'no merge instruction', r.all);
      });

      await ctx.step("OWNER's kortix cr diff → exit 0: the held files' diff and revision 2 with the merge that accepts it", async () => {
        const r = await ownerCli.run(['cr', 'diff', String(number), '--no-color', ...at]);
        check(r.exitCode === 0 && r.stdout.includes(`Revision 2: accept what you read with kortix cr merge ${number} --revision 2`), 'the revision and the merge', r.all);
        check(r.stdout.includes('kortix.yaml') && r.stdout.includes('agents/scout.yaml'), 'both held files', r.all);
      });

      await ctx.step("OWNER's kortix cr merge --revision 2 → exit 0; the head holds the member's put and push", async () => {
        const r = await ownerCli.run(['cr', 'merge', String(number), '--revision', '2', ...at]);
        check(r.exitCode === 0 && r.stdout.includes(`Merged CR #${number}`), 'merged', r.all);
        check((await fileAtHead('agents/scout.yaml')) === scoutWith('Finds sources, suggested by a member.'), "the member's put at the head", await fileAtHead('agents/scout.yaml'));
        check((await fileAtHead('kortix.yaml')) === `${SPLIT['kortix.yaml']}${comment}`, "the member's push at the head", await fileAtHead('kortix.yaml'));
      });

      // The workspace's git repository: ship on a config volume never moves it.
      const repo = await world.localRepoPath();
      const gitMain = () => (repo ? spawnSync('git', ['--git-dir', repo, 'rev-parse', 'main'], { encoding: 'utf8' }).stdout.trim() : null);
      const mainBefore = gitMain();
      check(Boolean(mainBefore), "the workspace's local git repository has a main branch to compare", { repo, mainBefore });
      const shipArgs = ['ship', '-y', '--no-env', '--no-connect'];
      await ctx.step("OWNER's kortix ship with no --workspace in the folder kortix config pull wrote (this machine's record names it) → exit 0: one new config version holds the edit; git is not pushed", async () => {
        const pulled = await ownerCli.run(['config', 'pull', 'ship-owner', ...at]);
        check(pulled.exitCode === 0, 'OWNER pulls', pulled.all);
        const file = join(ownerCli.cwd, 'ship-owner', 'agents', 'worker.yaml');
        const edited = SPLIT['agents/worker.yaml']!.replace('The sessions agent.', 'The sessions agent, shipped from the CLI.');
        writeFileSync(file, edited);
        const before = await head();
        const r = await ownerCli.run([...shipArgs, '-m', 'Ship from the CLI'], { cwd: join(ownerCli.cwd, 'ship-owner') });
        check(r.exitCode === 0, 'exit 0', r.all);
        const saved = /Saved version (vc_\w+): 1 written, 0 removed\./.exec(r.stdout)?.[1] ?? fail('the saved version', r.all);
        check(r.stdout.includes('Shipped') && r.stdout.includes(`version  ${saved}`), 'the ship report names the version', r.all);
        const now = await head();
        check(now === saved && now !== before, 'the head is the shipped version', { before, now, saved });
        check((await fileAtHead('agents/worker.yaml')) === edited, 'the edit at the head', await fileAtHead('agents/worker.yaml'));
        const newest = (await owner.get(VERSIONS, { params: { projectId: project.id }, query: { limit: 1 } })).status(200).json<{ versions: Array<{ message: string }> }>();
        check(newest.versions[0]?.message === 'Ship from the CLI', 'the version message is -m', newest.versions[0]);
        check(gitMain() === mainBefore, 'the git default branch did not move', { mainBefore, now: gitMain() });
      });

      await ctx.step("a copy of OWNER's pulled folder (a handed folder: its state, no record on this machine): OWNER's kortix config push and kortix ship there, no --workspace → exit 1 naming --workspace; the head unchanged", async () => {
        const handed = join(ownerCli.cwd, 'ship-handed');
        cpSync(join(ownerCli.cwd, 'ship-owner'), handed, { recursive: true });
        writeFileSync(join(handed, 'kortix.yaml'), `${readFileSync(join(handed, 'kortix.yaml'), 'utf8')}# from a handed folder\n`);
        const before = await head();
        const pushed = await ownerCli.run(['config', 'push', 'ship-handed']);
        check(pushed.exitCode === 1 && pushed.stderr.includes('but kortix config pull did not write it on this machine: run kortix config push --workspace <id>'), 'push refused', pushed.all);
        const shipped = await ownerCli.run(shipArgs, { cwd: handed });
        check(shipped.exitCode === 1 && shipped.stderr.includes('This folder holds the config of workspace') && shipped.stderr.includes('run kortix ship --workspace <id>'), 'ship refused', shipped.all);
        check(!shipped.stdout.includes('Shipped'), 'nothing shipped', shipped.all);
        check((await head()) === before, 'the head is unchanged', await head());
      });

      await ctx.step("the member's edit of kortix.yaml and kortix ship in their pulled folder → exit 3: held as a suggestion, its change request printed; the head and git unchanged", async () => {
        const pulled = await memberCli.run(['config', 'pull', 'ship-member', ...at]);
        check(pulled.exitCode === 0, 'the member pulls', pulled.all);
        const root = join(memberCli.cwd, 'ship-member', 'kortix.yaml');
        writeFileSync(root, `${readFileSync(root, 'utf8')}# Shipped by a member.\n`);
        const before = await head();
        const r = await memberCli.run([...shipArgs, ...at], { cwd: join(memberCli.cwd, 'ship-member') });
        check(r.exitCode === 3, 'exit 3', r.all);
        const held = /Nothing was saved yet\. A person must merge change request #(\d+)/.exec(r.stdout)?.[1] ?? fail('the change request number', r.all);
        check(Number(held) !== number, 'a new suggestion: the first one was merged', { held, number });
        check(r.stdout.includes('Why:') && !r.stdout.includes('Shipped'), 'why it waits, and no ship report', r.all);
        check((await head()) === before, 'the head is unchanged', await head());
        check(gitMain() === mainBefore, 'the git default branch did not move', { mainBefore, now: gitMain() });
      });
    } finally {
      ownerCli.dispose();
      memberCli.dispose();
      await setFeatureAsOperator(ctx, project.id, 'path_access', null).catch(() => undefined);
      await world.close();
    }
  },
);
