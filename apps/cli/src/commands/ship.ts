import { basename } from 'node:path';

import { type Auth, loadAuthForHost, sameApiBase } from '../api/auth.ts';
import { type ApiClient, ApiError, clientFromAuth } from '../api/client.ts';
import { activeHostName, getHost, listHosts } from '../api/config.ts';
import type { ProjectSecretsResponse, ProjectSummary } from '../api/types.ts';
import { takeFlags } from '../command-argv.ts';
import { fail, takeFlagBool, takeFlagValue, tokenRejectedLine } from '../command-helpers.ts';
import { readState } from '../config-sync.ts';
import { otherWorkspaceLine, pulledFolderTarget, type FolderWords } from '../config-folders.ts';
import {
  commitIfNeeded,
  currentBranch,
  detectOrigin,
  sameGitHubRepository,
  ensureOrigin,
  explainLinkedProjectError,
  isGitHubUrl,
  linkGitHubBackedProject,
  manifestProjectName,
  pushProjectBranch,
  resolvePushCredential,
  resolveShipAccount,
  run,
  setOrigin,
} from '../git-ops.ts';
import { type EnvSpec, type FileIssue, type LocalManifest, formatIssueLine, loadLocalManifest, validateManifestFile } from '../manifest.ts';
import {
  type ProjectGitTarget,
  configureProjectGitAuth,
  projectIsManaged,
  resolveProjectGitTarget,
} from '../project-git.ts';
import { isKortixProject, LINK_LOCATION, loadLink, migrateLegacyLink, saveLink } from '../project-link.ts';
import { promptSecret } from '../prompts.ts';
import { C, help, status } from '../style.ts';
import { terminalSafe } from '../token-denial.ts';
import { projectWebUrl } from '../web-url.ts';
import { ensureConnectorsConnected, reconcileShippedManifest } from './ship-connectors.ts';
import { declaredTemplateSlugs, reconcileTemplates, writeReconcileLines } from './sandboxes-build.ts';

const HELP = help`Usage: kortix ship [options]

Stage everything, commit, and push your current branch to the workspace's git
repo — in one command. Run it once to create the workspace, then run it again
any time to sync. It's the everyday "save my work to the cloud" command.

Every run:
  1. run the kortix validate checks          (skip with --no-verify)
  2. git add -A + commit                      (skipped if nothing changed)
  3. offer to set any env secret not yet set (prompts you; skip with --no-env)
  4. push the branch you're on → the same-named branch on the workspace's repo
  5. start the cloud build of every sandbox template in kortix.yaml
     (an \`environments\` entry with an image) whose image is missing, and name each one
  6. connect any declared connector that still needs auth   (skip with --no-connect)

First ship vs. after:
  * First ship   uses the saved host default workspace when this folder is unlinked.
                 Without a default, creates a cloud workspace + git repo, links
                 this checkout (git config kortix.workspace), then pushes.
                 The link stays in .git/config and is never committed.
  * Every ship   after that sees the link, skips setup, and just commits +
                 pushes. Continuous by design — re-run as often as you like.
                 A teammate runs \`kortix workspaces clone\`, which links the
                 clone the same way.
                 Ship uses --host, the link's host, or the configured active
                 host's saved login. Workspace order: --workspace, folder link,
                 saved host default. Injected session auth/project is ignored.

Branches:
  Ship pushes whatever branch you're on to the matching remote branch — on
  \`main\` it pushes main; checked out on a \`feature\` branch, it pushes feature.

A workspace served from its config volume:
  Ship never runs git there. Run it in the folder \`kortix config pull\` wrote:
  the workspace is --workspace or this machine's record of that pull, never a
  file in the folder. A folder pulled elsewhere (a zip, a shared drive) needs
  --workspace; one whose files name another workspace is refused before
  anything is sent. Ship runs step 1, saves the files you changed
  as one config version (\`kortix config push\`), then steps 3, 5 and 6. A
  change that waits for a person prints its change request and exits 3. With
  path_access on, a step 1 error only warns: the folder holds only the files
  you may read, and the save checks the whole config.

Where it backs the workspace (origin is inferred, never asked):
  * Existing GitHub \`origin\` (e.g. github.com/you/repo) → links it directly,
    GitHub-backed. If the Kortix GitHub App isn't installed yet, ship prints a
    one-click install link (same as the web UI import); or pass
    --github-token <PAT> to link without the app. Sessions clone/push the real
    repo, so \`git push\` stays synced.
  * Other existing \`origin\` remote (GitLab, Bitbucket, …) → refused: Kortix
    links GitHub repositories only. Pass --origin managed instead.
  * No \`origin\` remote                                    → creates a managed
    Kortix git repo and pushes to it. No GitHub needed.

Workspaces:
  A managed first ship creates a new workspace. A GitHub origin, or
  --account, adds the workspace to an account you belong to: with more than
  one, you're asked which (skip with --account or -y).

Sandbox templates:
  An environment with an image builds on the server after the push. Ship
  starts the build and returns; \`kortix sandboxes build <slug> --wait\` waits
  until the image is ready. Sessions boot the platform default until then.

Options:
  --name <workspace>   Display name for a new workspace (default: folder name).
  --account <id|slug>  Account to add the new workspace to (first ship only).
  --origin <value>     Override origin choice:
                         managed      force a managed Kortix repo
                         <github-url> link + push to this GitHub repo
  --github-token <pat> Link a GitHub origin with this token instead of the
                       GitHub App (App-free import; needs repo Contents R/W).
                       \`-\` reads it from stdin: gh auth token | kortix ship --github-token -
  -m, --message <msg>  Commit message for the sync (default: "kortix: ship").
  --no-commit          Don't commit. Fail if the working tree is dirty.
  --no-verify          Skip the kortix validate checks.
  --no-env             Skip the env secret check + prompts.
  --no-connect         Skip the connector connect/credential prompts.
  -y, --yes            Don't prompt; use the active account, skip secret prompts.
  -n, --dry-run        Print what would happen, do nothing.
  --workspace <id>     Target this workspace (default: linked, then saved host default).
  --host <name>        Operate against a non-default Kortix host.
  -h, --help           Show this help.
`;

interface ShipFlags {
  name?: string;
  account?: string;
  origin?: string;
  githubToken?: string;
  message?: string;
  noCommit: boolean;
  noVerify: boolean;
  noEnv: boolean;
  noConnect: boolean;
  yes: boolean;
  dryRun: boolean;
  project?: string;
  host?: string;
}

interface ProvisionResponse extends ProjectSummary {
  push_token: string | null;
  git_username?: string | null;
  repo_id: string;
}

export async function runShip(argv: string[]): Promise<number> {
  const flags = takeFlags(
    argv,
    HELP,
    (rest): ShipFlags => ({
      name: takeFlagValue(rest, ['--name']),
      account: takeFlagValue(rest, ['--account']),
      origin: takeFlagValue(rest, ['--origin']),
      githubToken: takeFlagValue(rest, ['--github-token']),
      message: takeFlagValue(rest, ['--message', '-m']),
      project: takeFlagValue(rest, ['--project', '--workspace']),
      host: takeFlagValue(rest, ['--host']),
      noCommit: takeFlagBool(rest, ['--no-commit']),
      noVerify: takeFlagBool(rest, ['--no-verify']),
      noEnv: takeFlagBool(rest, ['--no-env']),
      noConnect: takeFlagBool(rest, ['--no-connect']),
      yes: takeFlagBool(rest, ['-y', '--yes']),
      dryRun: takeFlagBool(rest, ['-n', '--dry-run']),
    }),
  );
  if (typeof flags === 'number') return flags;

  // ── Guards ───────────────────────────────────────────────────────────────
  if (!isKortixProject()) {
    process.stderr.write(
      `${status.err(`Not a Kortix workspace — no kortix.yaml in ${process.cwd()}.`)}\n` +
        `  ${C.dim}Run ${C.reset}${C.cyan}kortix init${C.reset}${C.dim} here first.${C.reset}\n`,
    );
    return 1;
  }
  // A folder `kortix config pull` wrote from a config volume need not be a git
  // checkout: the target workspace decides, once ship has read it (shipExisting).
  const pulled = pulledWorkspace();
  const inGit = run(['rev-parse', '--is-inside-work-tree']).ok;
  if (!inGit && !pulled) return notInGit();

  // An older CLI wrote the link into .kortix/link.json and committed it. Move it
  // into the git config before the commit below, so the commit deletes the file.
  if (inGit && !flags.dryRun && migrateLegacyLink()) {
    process.stdout.write(`  ${C.dim}moved the workspace link from .kortix/link.json to ${LINK_LOCATION}${C.reset}\n`);
  }

  // Ship binds this workspace, not the session that happens to run the CLI.
  const link = loadLink();
  // A folder `kortix config pull` wrote, outside git: the target is --workspace or
  // this machine's record of the pull, never a file the folder brings (its state,
  // a .kortix/link.json): those only have to agree. Checked before any request.
  let pulledTarget: string | undefined;
  if (!inGit && pulled) {
    const target = pulledFolderTarget(process.cwd(), pulled, flags.project, SHIP_WORDS);
    if (!target.ok) {
      process.stderr.write(`${status.err(target.line)}\n`);
      return 1;
    }
    pulledTarget = target.workspaceId;
  }
  const hostName = flags.host ?? link?.host ?? activeHostName() ?? undefined;
  const hostUrl = hostName ? getHost(hostName)?.url : undefined;
  // In a checkout: --workspace, the checkout's link, the saved host default.
  const linkedId = pulledTarget ?? flags.project ?? link?.project_id ??
    (hostName ? getHost(hostName)?.default_project?.project_id : undefined);
  // A link that records no host name (an older CLI's, or a clone made with no
  // active host) still records its server's url: compare that one.
  if (
    !flags.project && link && link.host !== hostName &&
    (link.host || (link.host_url && hostUrl && !sameApiBase(link.host_url, hostUrl)))
  ) {
    // The link is a file in the checkout: print its fields without their control sequences.
    const linkUrl = link.host_url && terminalSafe(link.host_url);
    const linked = link.host ? `host "${terminalSafe(link.host)}"${linkUrl ? ` (${linkUrl})` : ''}` : linkUrl;
    const linkedUrl = link.host_url;
    const linkedHost = link.host ? terminalSafe(link.host) : linkedUrl ? listHosts().find(({ host }) => sameApiBase(host.url, linkedUrl))?.name : undefined;
    const lines = [
      status.err(`Host mismatch: this folder is linked to workspace ${terminalSafe(link.project_id)} on ${linked}, not on host "${hostName}"${hostUrl ? ` (${hostUrl})` : ''}.`),
      linkedHost ? `  ${C.dim}• Ship to the linked host:${C.reset}  ${C.cyan}kortix ship --host ${linkedHost}${C.reset}` : '',
      `  ${C.dim}• Ship a workspace on "${hostName}":${C.reset}  ${C.cyan}kortix ship --host ${hostName} --workspace <id>${C.reset}`,
      `  ${C.dim}• Or bind this folder to it:${C.reset}  ${C.cyan}kortix workspaces link <id> --host ${hostName}${C.reset}`,
    ];
    process.stderr.write(`${lines.filter(Boolean).join('\n')}\n`);
    return 1;
  }
  const auth = hostName ? loadAuthForHost(hostName) : null;
  if (!auth?.token) {
    // Name the host only when the workspace itself named it (--host or the
    // link); the config-active host keeps the generic login line.
    const namedHost = flags.host ?? link?.host;
    if (namedHost) {
      process.stderr.write(
        `${status.err(`Host "${namedHost}" is not logged in.`)} Run ` +
          `${C.cyan}kortix login --host ${namedHost}${C.reset}.\n`,
      );
    } else {
      process.stderr.write(
        `${status.err('Not logged in.')} Run ${C.cyan}kortix login${C.reset}.\n`,
      );
    }
    return 1;
  }
  const client = clientFromAuth(auth);

  // ── Verify the manifest "compiles" before we touch the cloud ──────────────
  // Parse + validate kortix.yaml locally so a broken config fails fast — long
  // before we create a project, commit, or push. Also yields the env: spec
  // we use to make sure required secrets are set.
  const prepared = prepareManifest(flags, pulled !== undefined);
  if (!prepared.ok) return 1;

  // ── Resolve state: already linked (sync) vs first ship (create) ───────────
  try {
    if (linkedId) {
      return await shipExisting(client, auth, linkedId, flags, prepared, inGit);
    }
    if (prepared.errors?.length) {
      reportManifestErrors(prepared.errors);
      return 1;
    }
    return await shipFirstTime(client, auth, hostName, flags, prepared.env);
  } catch (err) {
    return surface(err);
  }
}

/**
 * Parse the local kortix.yaml and run the `kortix validate` checks on it.
 * Returns `ok:false` to abort the ship, plus the parsed `env:` spec so the
 * caller can reconcile required secrets. A YAML syntax error or a schema
 * error blocks the ship unless `--no-verify` is passed; warnings never block.
 * In a folder `kortix config pull` wrote (`pulledFolder`), the check's errors
 * come back in `errors` unprinted: whether they block waits for the workspace
 * (`shipConfigVolume`, `blockOnErrors`).
 */
function prepareManifest(flags: ShipFlags, pulledFolder = false): Prepared {
  const empty: EnvSpec = { required: [], optional: [] };

  let manifest: LocalManifest | null;
  try {
    manifest = loadLocalManifest();
  } catch (err) {
    const detail = (err as Error).message;
    if (flags.noVerify) {
      process.stdout.write(
        `  ${status.warn(`kortix.yaml has a syntax error (ignored via --no-verify)`)}\n`,
      );
      return { ok: true, env: empty };
    }
    process.stderr.write(
      `\n${status.err("kortix.yaml doesn't parse — fix it before shipping.")}\n` +
        `  ${C.dim}${detail.split('\n').join('\n  ')}${C.reset}\n` +
        `  ${C.dim}Bypass with ${C.reset}${C.cyan}--no-verify${C.reset}${C.dim}.${C.reset}\n\n`,
    );
    return { ok: false, env: empty };
  }

  // NO MANIFEST AT ALL. This used to pass as "a project with only a config
  // folder — nothing to verify", and it is the client half of the same defect as the
  // server's opt-in seeding: it let `kortix ship` push a project that has no
  // kortix.yaml, so the project came out with no declared agents and no skills.
  //
  // A project always has a manifest (apps/api/src/projects/managed-repo-seed.ts).
  // Ship declares `seed_starter: false` — it takes responsibility for the first
  // commit — so it must actually HAVE one to push. `--no-verify` deliberately
  // does not bypass this: it waives *validation* of a manifest, not its
  // existence, and waiving existence is what produced the broken projects.
  if (!manifest) {
    process.stderr.write(
      `\n${status.err('No kortix.yaml here — refusing to ship a workspace with no manifest.')}\n` +
        `  ${C.dim}A Kortix workspace is defined by its manifest: agents, skills and\n` +
        `  connectors all come from it. Pushing without one creates a workspace\n` +
        `  that cannot start a session.${C.reset}\n` +
        `  ${C.dim}Create one with ${C.reset}${C.cyan}kortix init${C.reset}${C.dim} in ${process.cwd()}.${C.reset}\n\n`,
    );
    return { ok: false, env: empty };
  }

  if (!flags.noVerify) {
    // The same checks as `kortix validate`: schema, sandbox Dockerfiles,
    // agent wiring, and the repository size warning. One line per issue.
    const { issues } = validateManifestFile(manifest.path);
    const errors = issues.filter((issue) => issue.severity === 'error');
    for (const w of issues.filter((issue) => issue.severity === 'warning')) process.stdout.write(`  ${formatIssueLine(w)}\n`);
    if (errors.length > 0) {
      if (pulledFolder) return { ok: true, env: manifest.env, errors };
      reportManifestErrors(errors);
      return { ok: false, env: manifest.env };
    }
    process.stdout.write(`  ${status.ok('kortix.yaml verified')}\n`);
  }

  return { ok: true, env: manifest.env };
}

interface Prepared {
  ok: boolean;
  env: EnvSpec;
  /** The check's errors in a pulled folder, not yet printed. */
  errors?: FileIssue[];
}

function reportManifestErrors(errors: FileIssue[]): void {
  process.stderr.write(
    `\n${status.err(`kortix.yaml has ${errors.length} error${errors.length === 1 ? '' : 's'}:`)}\n`,
  );
  for (const e of errors) process.stderr.write(`  ${formatIssueLine(e)}\n`);
  process.stderr.write(
    `  ${C.dim}Fix them, or bypass with ${C.reset}${C.cyan}--no-verify${C.reset}${C.dim}.${C.reset}\n\n`,
  );
}

/**
 * Make sure the env vars the manifest declares (`[env]` required + optional)
 * are set on the cloud project. Missing ones are prompted for (masked) and
 * uploaded in place — so a single `kortix ship` leaves the project ready to
 * run. Required and optional are both offered (blank skips); skipping a
 * required one warns but never hard-fails (required is advisory at boot).
 * Non-interactive / --yes / --no-env: skip prompts, warn only about missing
 * required vars.
 */
async function ensureProjectEnv(
  client: ApiClient,
  projectId: string,
  spec: EnvSpec,
  flags: ShipFlags,
): Promise<void> {
  if (flags.noEnv || (spec.required.length === 0 && spec.optional.length === 0)) return;

  // Which declared secrets already exist on the cloud project?
  let setNames = new Set<string>();
  try {
    const resp = await client.get<ProjectSecretsResponse>(`/workspaces/${projectId}/secrets`);
    setNames = new Set(resp.items.map((s) => s.name));
  } catch {
    // Couldn't read cloud secrets — don't block the ship over env setup.
    return;
  }

  // Required first, then optional — each tagged so the user knows what matters.
  const missing: { name: string; required: boolean }[] = [
    ...spec.required.filter((n) => !setNames.has(n)).map((name) => ({ name, required: true })),
    ...spec.optional.filter((n) => !setNames.has(n)).map((name) => ({ name, required: false })),
  ];
  const requiredMissing = missing.filter((m) => m.required).map((m) => m.name);

  if (missing.length === 0) {
    const total = spec.required.length + spec.optional.length;
    process.stdout.write(
      `  ${C.dim}env  ${total} declared secret${total === 1 ? '' : 's'} set${C.reset}\n`,
    );
    return;
  }

  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;

  // Non-interactive or --yes: can't prompt safely. Only nag about required.
  if (!interactive || flags.yes) {
    if (requiredMissing.length > 0) {
      const plural = requiredMissing.length === 1 ? '' : 's';
      process.stdout.write(
        `  ${status.warn(`${requiredMissing.length} required secret${plural} not set: ${requiredMissing.join(', ')}`)}\n` +
          `  ${C.dim}Set ${requiredMissing.length === 1 ? 'it' : 'them'} with ${C.reset}${C.cyan}kortix secrets set ${requiredMissing[0]}=…${C.reset}${C.dim} or re-run ship interactively.${C.reset}\n`,
      );
    }
    return;
  }

  process.stdout.write(
    `\n  ${C.bold}env${C.reset}  ${C.dim}${missing.length} declared secret${missing.length === 1 ? '' : 's'} not set — enter ${missing.length === 1 ? 'it' : 'them'} now (blank = skip):${C.reset}\n`,
  );
  let setCount = 0;
  const stillMissing: string[] = [];
  for (const { name, required } of missing) {
    const tag = required ? `${C.yellow}required${C.reset}` : `${C.faded}optional${C.reset}`;
    const value = await promptSecret(`    ${name} ${C.dim}(${tag}${C.dim})${C.reset}`);
    if (!value) {
      if (required) stillMissing.push(name);
      continue;
    }
    try {
      await client.post(`/workspaces/${projectId}/secrets`, { name, value });
      setCount += 1;
      process.stdout.write(`    ${status.ok(`${C.bold}${name}${C.reset} set`)}\n`);
    } catch (err) {
      if (required) stillMissing.push(name);
      const msg = err instanceof ApiError ? err.message : (err as Error).message;
      process.stderr.write(`    ${status.err(`couldn't set ${name}: ${msg}`)}\n`);
    }
  }
  if (setCount > 0) {
    process.stdout.write(
      `  ${C.dim}${setCount} secret${setCount === 1 ? '' : 's'} saved to the cloud workspace.${C.reset}\n`,
    );
  }
  if (stillMissing.length > 0) {
    process.stdout.write(
      `  ${status.warn(`required still unset: ${stillMissing.join(', ')}`)} ${C.dim}— sessions start but may misbehave.${C.reset}\n`,
    );
  }
}

// ── First ship: create the cloud project, wire the remote, push ─────────────
async function shipFirstTime(
  client: ApiClient,
  auth: Auth,
  hostName: string | undefined,
  flags: ShipFlags,
  env: EnvSpec,
): Promise<number> {
  const name = flags.name ?? manifestProjectName() ?? basename(process.cwd());

  // Decide origin without asking: explicit flag → existing remote → managed.
  const explicitUrl =
    flags.origin && flags.origin !== 'managed' && flags.origin !== 'github' ? flags.origin : null;
  const forceManaged = flags.origin === 'managed';
  const existingOrigin = forceManaged ? null : detectOrigin();
  const byoUrl = explicitUrl ?? existingOrigin;
  // POST /projects links GitHub repositories only (normalizeRepoUrl in
  // apps/api/src/projects/lib/serializers.ts): refuse any other remote here
  // instead of after the account prompt with the server's 400.
  if (byoUrl && !isGitHubUrl(byoUrl)) {
    return fail(
      `Kortix links GitHub repositories only, and ${byoUrl} is not one. ` +
        'Pass --origin managed to create a managed Kortix repo (origin then points at it), ' +
        'or --origin <github-url>.',
    );
  }

  // A managed first ship creates a whole new workspace (`new_workspace: true`,
  // the same call as `kortix workspaces create`): one account is one
  // workspace. A GitHub origin, or an explicit --account, still names the
  // account the project joins, so only those paths resolve one.
  const accountId = byoUrl || flags.account ? await resolveShipAccount(client, auth, flags) : undefined;

  let project: ProjectSummary;
  let gitTarget: ProjectGitTarget;
  let cred: { pushToken: string | null; pushUsername: string } = {
    pushToken: null,
    pushUsername: 'x-access-token',
  };

  if (byoUrl) {
    process.stdout.write(
      `\n  ${C.bold}kortix ship${C.reset}  ${C.dim}new workspace → your git${C.reset}\n` +
        `  ${C.dim}origin  ${C.reset}${byoUrl}  ${C.faded}(GitHub)${C.reset}\n\n`,
    );
    if (flags.dryRun) {
      process.stdout.write(
        `  ${C.dim}[dry-run] would: link ${byoUrl} ${flags.githubToken ? 'with the GitHub token from stdin' : 'via the Kortix GitHub App (1-click install if needed)'} + push${C.reset}\n\n`,
      );
      return 0;
    }
    // GitHub origin → the seamless import (one-click App install, or --github-token).
    project = await linkGitHubBackedProject(client, {
      repoUrl: byoUrl,
      name,
      accountId: accountId!,
      // `-` reads the token from stdin, so it never sits in the process list.
      githubToken: flags.githubToken === '-' ? (await Bun.stdin.text()).trim() || undefined : flags.githubToken,
      yes: flags.yes,
    }).catch(explainCreationRefusal);
    await bindShippedFolder(client, project, hostName, auth);
    // BYO stays BYO: push with the user's own git credentials, to their remote.
    gitTarget = { repoUrl: project.repo_url, credentialMode: 'none' };
    // Only touch the remote when the user named one explicitly — an existing
    // `origin` is left exactly as-is so their credential setup keeps working.
    if (explicitUrl) setOrigin(explicitUrl);
  } else {
    process.stdout.write(
      `\n  ${C.bold}kortix ship${C.reset}  ${C.dim}new workspace → managed Kortix git${C.reset}\n` +
        `  ${C.dim}name    ${C.reset}${name}\n\n`,
    );
    if (flags.dryRun) {
      process.stdout.write(
        `  ${C.dim}[dry-run] would: POST /projects/provision {name:"${name}"}, set origin, push${C.reset}\n\n`,
      );
      return 0;
    }
    // Legacy-only route: provision and link-repository have no /v1/workspaces name
    // (WORKSPACE_LEGACY_ONLY_ROUTES); POST /v1/workspaces is the new-workspace create.
    const prov = await client.post<ProvisionResponse>('/projects/provision', {
      name,
      ...(accountId ? { account_id: accountId } : { new_workspace: true }),
      // WE own the first commit: this folder is already a `kortix init` scaffold
      // and we push its history below with a plain (non-force) push, which a
      // server-seeded repo would reject as non-fast-forward. Seeding is the
      // server's DEFAULT now, so this has to be said out loud — an absent flag
      // means "seed it" (apps/api/src/projects/managed-repo-seed.ts). The
      // project still ends up with a kortix.yaml either way; this only picks
      // who writes it.
      seed_starter: false,
    }).catch(explainCreationRefusal);
    project = prov;
    // Bind the folder to the project the INSTANT it exists — before resolving a
    // push credential, committing, or pushing, any of which can fail. Without
    // this, a failure after provision left an unlinked cloud project behind and
    // the retry provisioned a SECOND one, silently burning the account's
    // project quota until creation started 403ing on the limit.
    await bindShippedFolder(client, project, hostName, auth);
    gitTarget = resolveProjectGitTarget(prov);
    cred = await resolvePushCredential(client, auth, project.project_id, gitTarget, prov);
    setOrigin(gitTarget.repoUrl);
    if (gitTarget.credentialMode === 'kortix-token') {
      configureProjectGitAuth(process.cwd(), gitTarget.repoUrl);
    }
  }

  return finishShip(client, auth, project, project.project_id, gitTarget, cred, env, flags);
}

function explainCreationRefusal(err: unknown): never {
  if (err instanceof ApiError && err.status === 403) {
    process.stderr.write('To ship to an existing workspace, run kortix workspaces link <project_id>, then kortix ship.\n');
  }
  throw err;
}

// ── Subsequent ship: commit + push to the linked project ────────────────────
async function shipExisting(
  client: ApiClient,
  auth: Auth,
  projectId: string,
  flags: ShipFlags,
  prepared: Prepared,
  inGit: boolean,
): Promise<number> {
  const env = prepared.env;
  let project: ProjectSummary;
  try {
    project = await client.get<ProjectSummary>(`/workspaces/${projectId}`);
  } catch (err) {
    const handled = explainLinkedProjectError(err, projectId, auth);
    if (handled !== null) return handled;
    throw err;
  }
  // The flag off sends no other request. On, the probe `kortix config push` runs
  // decides: the volume serves (200), or the config is still in git (409).
  if (project.experimental?.config_volume === true) {
    const { servedFromConfigVolume } = await import('./config.ts');
    const served = await servedFromConfigVolume(client, auth, projectId);
    if (served === null) return 1;
    if (served) return shipConfigVolume(client, auth, project, flags, prepared);
  }
  if (!inGit) return notInGit();
  if (prepared.errors?.length) {
    reportManifestErrors(prepared.errors);
    return 1;
  }
  // A workspace linked to the person's own GitHub repository keeps their
  // `origin`: when it already names that repository, push there with their
  // own git credentials. Kortix reads the repository from GitHub either way,
  // and a developer's remote must never be rewritten to a Kortix proxy.
  const origin = detectOrigin();
  const ownGitHubOrigin = !projectIsManaged(project) && origin !== null && sameGitHubRepository(origin, project.repo_url);
  const target = ownGitHubOrigin ? { repoUrl: origin, credentialMode: 'none' as const } : resolveProjectGitTarget(project);
  const mintsProviderToken = target.credentialMode === 'managed-git-token';
  const kortixOwnsOrigin = target.credentialMode !== 'none';
  const repoUrl = target.repoUrl;

  process.stdout.write(
    `\n  ${C.bold}kortix ship${C.reset}  ${C.dim}sync${C.reset}\n` +
      `  ${C.dim}workspace ${C.reset}${project.name} ${C.faded}(${project.project_id})${C.reset}\n` +
      `  ${C.dim}branch  ${C.reset}${currentBranch()}\n\n`,
  );

  if (flags.dryRun) {
    process.stdout.write(
      `  ${C.dim}[dry-run] would: ${mintsProviderToken ? 'mint push token, ' : ''}commit + push to ${repoUrl}${C.reset}\n\n`,
    );
    return 0;
  }

  // Push credential: through the proxy we authenticate with our own Kortix
  // token; a proxy-less host mints a fresh repo-scoped provider token per ship
  // (never persisted in .git/config).
  const cred = await resolvePushCredential(client, auth, projectId, target);
  // Kortix owns the remote URL for proxy + managed projects, so keep origin
  // aligned with the target the credential above matches. BYO repos may have
  // lost their remote (fresh clone of a linked repo); heal only when missing so
  // user-managed credentials stay untouched.
  if (kortixOwnsOrigin) setOrigin(repoUrl);
  else ensureOrigin(repoUrl);
  // Leave the repo able to `git push` on its own afterwards, same as a
  // `kortix projects clone` — the helper hands git a Kortix token on demand
  // without ever writing one into .git/config.
  if (target.credentialMode === 'kortix-token') configureProjectGitAuth(process.cwd(), repoUrl);

  return finishShip(client, auth, project, projectId, target, cred, env, flags);
}

/**
 * Ship to a workspace served from its config volume: `kortix config push` of
 * this folder, then the env, template and connector steps. Ship never runs
 * git here: the volume is the config, and once `path_access` is on git is for
 * admins only (owner decision M1). A refusal or a conflict exits 1, a change
 * that waits for a person exits 3, as `kortix config push` does.
 */
async function shipConfigVolume(client: ApiClient, auth: Auth, project: ProjectSummary, flags: ShipFlags, prepared: Prepared): Promise<number> {
  const { env, errors } = prepared;
  const projectId = project.project_id;
  const name = terminalSafe(project.name);
  process.stdout.write(
    `\n  ${C.bold}kortix ship${C.reset}  ${C.dim}sync${C.reset}\n` +
      `  ${C.dim}workspace ${C.reset}${name} ${C.faded}(${projectId})${C.reset}\n` +
      `  ${C.dim}config  ${C.reset}its config volume, as kortix config push saves it\n\n`,
  );
  const pulled = readState(process.cwd());
  if (!pulled) {
    process.stderr.write(
      `${status.err(`${name} keeps its config in its config volume, so ship never pushes git there.`)}\n` +
        `  ${C.dim}This folder holds no pulled config: run ${C.reset}${C.cyan}kortix config pull <new folder>${C.reset}${C.dim}, make your changes there and run ${C.reset}${C.cyan}kortix ship${C.reset}${C.dim} in it.${C.reset}\n`,
    );
    return 1;
  }
  // In a checkout too, the save goes only where --workspace or this machine's record
  // of the pull points: the checkout's link is a file the folder can bring.
  const target = pulledFolderTarget(process.cwd(), pulled.workspace_id, flags.project, SHIP_WORDS);
  const refusal = !target.ok ? target.line : target.workspaceId !== projectId ? otherWorkspaceLine(SHIP_WORDS, target.workspaceId, projectId) : null;
  if (refusal) {
    process.stderr.write(`${status.err(refusal)}\n`);
    return 1;
  }
  if (errors?.length) {
    // With path_access on, the folder holds only the files this person may read, so
    // the check can name a file it lacks. The save checks the whole config (422
    // MANIFEST_INVALID, nothing saved). Off, the folder is the whole config: errors block.
    if (project.experimental?.path_access !== true) {
      reportManifestErrors(errors);
      return 1;
    }
    process.stdout.write(
      `  ${status.warn(`kortix.yaml has ${errors.length} error${errors.length === 1 ? '' : 's'} in the files here; the save checks the whole config, which can hold files you may not read:`)}\n`,
    );
    for (const e of errors) process.stdout.write(`  ${formatIssueLine(e)}\n`);
  }
  if (flags.noCommit) {
    process.stderr.write(
      `${status.err('--no-commit is for a workspace whose config is in git: here ship saves the files you changed as one config version.')}\n` +
        `  ${C.dim}See them with ${C.reset}${C.cyan}kortix config status${C.reset}${C.dim}.${C.reset}\n`,
    );
    return 1;
  }
  if (flags.dryRun) {
    process.stdout.write(
      `  ${C.dim}[dry-run] would: save the files changed since version ${terminalSafe(pulled.version)} as one config version (kortix config push); git is not pushed${C.reset}\n\n`,
    );
    return 0;
  }
  await ensureProjectEnv(client, projectId, env, flags);
  const { pushPulledConfig } = await import('./config.ts');
  const code = await pushPulledConfig(client, auth, projectId, process.cwd(), flags.message);
  if (code !== 0) return code;
  await reconcileShippedManifest(client, projectId);
  await buildShippedTemplates(client, projectId);
  await ensureConnectorsConnected(client, projectId, flags);
  const url = projectWebUrl(auth.api_base, projectId, project.dashboard_url);
  process.stdout.write(
    `\n${status.ok(`Shipped ${C.bold}${name}${C.reset}`)}\n` +
      `  ${C.dim}version  ${C.reset}${terminalSafe(readState(process.cwd())?.version ?? pulled.version)}\n` +
      `  ${C.dim}live     ${C.reset}${C.cyan}${url}${C.reset}\n\n`,
  );
  return 0;
}

/**
 * The shared ship tail — commit, set declared env secrets, push, reconcile
 * connectors, report. Both ship paths end here so their output stays
 * byte-identical by construction. Returns the exit code.
 */
async function finishShip(
  client: ApiClient,
  auth: Auth,
  project: ProjectSummary,
  projectId: string,
  target: ProjectGitTarget,
  cred: { pushToken: string | null; pushUsername: string },
  env: EnvSpec,
  flags: ShipFlags,
): Promise<number> {
  const committed = commitIfNeeded(flags);
  if (committed === 'error') return 1;

  await ensureProjectEnv(client, projectId, env, flags);

  const pushed = await pushProjectBranch(
    client,
    project,
    target,
    cred.pushToken,
    cred.pushUsername,
  );
  if (!pushed) return 1;

  await reconcileShippedManifest(client, projectId);
  await buildShippedTemplates(client, projectId);
  await ensureConnectorsConnected(client, projectId, flags);

  reportShipped(auth, project, target.repoUrl);
  return 0;
}

/**
 * Start the cloud build of each sandbox template kortix.yaml declares. A push
 * straight to a linked GitHub repository reaches no other build trigger, so
 * without this a new template stayed unbuilt and sessions booted the platform
 * default image. A failure here never fails the completed push.
 */
async function buildShippedTemplates(client: ApiClient, projectId: string): Promise<void> {
  let declared: string[] = [];
  try {
    declared = declaredTemplateSlugs(loadLocalManifest()?.data);
  } catch {
    // An unparseable manifest was already reported (or waived with --no-verify).
  }
  if (declared.length === 0) return;
  try {
    const templates = await reconcileTemplates(client, `/workspaces/${projectId}`);
    if (templates === null) {
      process.stdout.write(
        `  ${status.warn(`this Kortix host does not build sandbox templates on ship`)} ${C.dim}— run ${C.reset}${C.cyan}kortix sandboxes build ${declared[0]} --wait${C.reset}\n`,
      );
      return;
    }
    writeReconcileLines(templates.filter((t) => declared.includes(t.slug)));
    for (const slug of declared.filter((slug) => !templates.some((t) => t.slug === slug))) {
      process.stdout.write(`  ${status.warn(`sandbox ${slug} is not in the pushed kortix.yaml yet; run kortix sandboxes build ${slug} --wait`)}\n`);
    }
  } catch (err) {
    const msg = err instanceof ApiError ? err.message : (err as Error).message;
    process.stdout.write(
      `  ${status.warn(`sandbox build not started: ${msg}`)} ${C.dim}— run ${C.reset}${C.cyan}kortix sandboxes build ${declared[0]} --wait${C.reset}\n`,
    );
  }
}

/** Link this checkout to the cloud project (git config `kortix.workspace`).
 *  Called the moment the project exists — see the note at its first-ship call
 *  site for why ordering matters. */
async function bindShippedFolder(
  client: ApiClient,
  project: ProjectSummary,
  hostName: string | undefined,
  auth: Auth,
): Promise<void> {
  saveLink({
    project_id: project.project_id,
    account_id: project.account_id,
    host: hostName ?? activeHostName() ?? 'default',
    host_url: auth.api_base,
    linked_at: new Date().toISOString(),
  });
  // CLI creation is an implicit skip of the web project wizard.
  try {
    await client.patch(`/workspaces/${project.project_id}/onboarding`, { completed: true });
  } catch {
    process.stderr.write('Could not dismiss workspace onboarding; skip it on your first web visit.\n');
  }
}

function reportShipped(auth: Auth, project: ProjectSummary, repoUrl: string): void {
  // Prefer the server-provided dashboard URL; only fall back to guessing from
  // the API host for older backends that don't return one.
  const url = projectWebUrl(auth.api_base, project.project_id, project.dashboard_url);
  process.stdout.write(
    `\n${status.ok(`Shipped ${C.bold}${project.name}${C.reset}`)}\n` +
      `  ${C.dim}repo  ${C.reset}${repoUrl}\n` +
      `  ${C.dim}live  ${C.reset}${C.cyan}${url}${C.reset}\n\n`,
  );
}

// ── plumbing ─────────────────────────────────────────────────────────────────

function notInGit(): number {
  process.stderr.write(
    `${status.err('Not inside a git repository.')}\n` +
      `  ${C.dim}Run ${C.reset}${C.cyan}kortix init${C.reset}${C.dim} (it runs git init for you).${C.reset}\n`,
  );
  return 1;
}

/** How ship names itself in a pulled folder's refusals (`config-folders.ts`). */
const SHIP_WORDS: FolderWords = { folder: 'This folder', command: 'kortix ship', verb: 'ship' };

/** The workspace `.kortix/config-state.json` names: a folder `kortix config pull` wrote from a config volume. */
function pulledWorkspace(): string | undefined {
  try {
    return readState(process.cwd())?.workspace_id || undefined;
  } catch {
    return undefined; // Not a state file `config pull` wrote: the folder is no pulled config.
  }
}

function surface(err: unknown): number {
  if (err instanceof ApiError) {
    if (err.status === 401) {
      process.stderr.write(
        `${status.err(tokenRejectedLine(err.message, 'Run `kortix login`.'))}\n`,
      );
    } else if (err.status === 503) {
      // Don't diagnose — the server owns the reason. The one thing we DO know
      // is that a stale CLI is a common cause (older builds pushed to the raw
      // upstream with a minted provider token instead of the Kortix git proxy,
      // which a token-configured host can't hand out), so say that and stop.
      process.stderr.write(
        `${status.err(err.message)}\n` +
          `  ${C.dim}Update first — ${C.reset}${C.cyan}kortix update${C.reset}${C.dim} — then retry. Still failing? ` +
          `Pass ${C.reset}${C.cyan}--origin <github-url>${C.reset}${C.dim} to push to your own GitHub repo instead.${C.reset}\n`,
      );
    } else {
      process.stderr.write(`${status.err(`HTTP ${err.status}: ${err.message}`)}\n`);
    }
    return 1;
  }
  process.stderr.write(`${status.err((err as Error).message)}\n`);
  return 1;
}
