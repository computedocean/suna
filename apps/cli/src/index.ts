#!/usr/bin/env bun
import { loadAuth } from './api/auth.ts';
import { printBanner } from './banner.ts';
import { liftLeadingGlobalFlags } from './command-argv.ts';
import { type Command, commandFeatureFlag, TIERS } from './command-table.ts';
import { enabledFeatureFlags, featureOffMessage, featureShown } from './feature-flags.ts';
import { renderContext, renderHostNotice } from './host-notice.ts';
import { confirm } from './prompts.ts';
import { C, header, pad, rule, visibleWidth } from './style.ts';
import { machineErrors, printPermissionDenialIdentity, withIssues, writeMachineError } from './token-denial.ts';
import {
  getUpdateNotice,
  isUpdateSnoozed,
  renderUpdateBox,
  resolveUpdateStatus,
  snoozeUpdate,
} from './update-check.ts';
import { resolveCliVersion } from './cli-version.ts';

// CI bakes the real version via --define process.env.KORTIX_CLI_VERSION (the
// unified X.Y.Z on release, X.Y.Z-dev.<sha> on dev). The `dev` fallback only
// applies to a bare `bun run src/index.ts` during local dev. In a session, the
// release the API serves replaces a staging stamp of the same commit.
const VERSION = resolveCliVersion(process.env.KORTIX_CLI_VERSION ?? 'dev', process.env);

/** A faded, labeled divider that bands a tier above its (bold) section titles. */
function tierBand(label: string): string {
  const dashes = Math.max(0, 56 - visibleWidth(label) - 1);
  return `  ${C.faded}${label} ${'─'.repeat(dashes)}${C.reset}`;
}

function renderHelp(flags: Set<string> | null): string {
  // A flagged command is listed only where its flag is known on (feature-flags.ts).
  const visibleCommands = (commands: readonly Command[]) => commands.filter((c) => featureShown(c.featureFlag, flags));
  const allCommands = TIERS.flatMap((t) => t.sections.flatMap((s) => visibleCommands(s.commands)));
  const labelWidth = Math.max(
    ...allCommands.map((c) => (c.args ? `${c.name} ${c.args}` : c.name).length),
  );
  const lines: string[] = [];
  lines.push('');
  lines.push(header('Kortix CLI', VERSION));
  lines.push(rule());
  for (const tier of TIERS) {
    const sections = tier.sections
      .map((section) => ({ ...section, commands: visibleCommands(section.commands) }))
      .filter((s) => s.commands.length > 0);
    if (sections.length === 0) continue;
    lines.push('');
    lines.push(tierBand(tier.label));
    for (const section of sections) {
      lines.push('');
      if (section.title) lines.push(`  ${C.white}${C.bold}${section.title}${C.reset}`);
      for (const cmd of section.commands) {
        const label = cmd.args ? `${cmd.name} ${C.faded}${cmd.args}${C.reset}` : cmd.name;
        lines.push(`  ${pad(label, labelWidth)}   ${C.dim}${cmd.blurb}${C.reset}`);
      }
    }
  }
  lines.push('');
  lines.push(
    `  ${C.dim}Run${C.reset} ${C.cyan}kortix <subcommand> --help${C.reset} ${C.dim}for command-specific options.${C.reset}`,
  );
  lines.push(
    '  --debug  Print resolved host, workspace and credential source to stderr (also KORTIX_DEBUG=1).',
  );
  lines.push('');
  lines.push('  Inside a Kortix sandbox, plain commands use the delegated session identity,');
  lines.push('  not stored host credentials. KORTIX_DISABLE_SANDBOX_ENV_FILE=1 disables the');
  lines.push('  sandbox env-file fallback. To use stored credentials, also unset exported KORTIX_TOKEN,');
  lines.push('  KORTIX_API_URL, KORTIX_FRONTEND_URL and KORTIX_PROJECT_ID for that invocation.');
  lines.push('');
  lines.push(
    `  ${C.dim}Older names still work: projects → workspaces, --project → --workspace, KORTIX_PROJECT_ID → KORTIX_WORKSPACE_ID.${C.reset}`,
  );
  lines.push('');
  return lines.join('\n');
}

function printVersion(): void {
  process.stdout.write(`${header('Kortix CLI', VERSION)}\n`);
}

// The landing screen: ASCII banner → host/workspace context → update
// notice → the grouped command list. `kortix`, `kortix help`, and
// `kortix --help` all render EXACTLY this, so there's no "which one shows the
// banner/context" surprise. The one difference is that BARE `kortix` may stop
// at the update notice to ask (see offerInteractiveUpdate) — an explicit help
// request stays a pure, non-blocking render.
async function printLanding(opts: { offerUpdate: boolean; argv?: readonly string[] }): Promise<void> {
  printBanner();
  // Always surface what host/workspace commands will act on.
  process.stdout.write(`${renderContext()}\n`);
  if (opts.offerUpdate) {
    if (await offerInteractiveUpdate()) return; // binary replaced — this help is stale
  } else {
    const notice = await getUpdateNotice(VERSION, { allowFetch: true, style: 'box' });
    if (notice) process.stdout.write(`${notice}\n`);
  }
  // The linked project's flags decide which flagged commands are listed; a slow
  // or absent answer hides them rather than delaying the help screen.
  process.stdout.write(renderHelp(await enabledFeatureFlags(opts.argv ?? [], { timeoutMs: 1500 })));
}

/** Can we actually ask a question here? `resolveUpdateStatus` already rules out
 *  CI and a non-TTY stdout; a prompt additionally needs a readable stdin, and
 *  an explicit opt-out for anyone who wants the notice without the question. */
function canPromptForUpdate(): boolean {
  if (process.env.KORTIX_NO_UPDATE_PROMPT) return false;
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

/**
 * Bare `kortix` on a terminal: show the update box and offer to install it on
 * the spot, so being out of date takes a deliberate "no" rather than the
 * inertia of never getting around to `kortix update`.
 *
 * Returns true when the binary was replaced — the caller then skips the help
 * screen, which came from the version that no longer exists on disk.
 */
async function offerInteractiveUpdate(): Promise<boolean> {
  const status = await resolveUpdateStatus(VERSION, { allowFetch: true });
  if (!status) return false;

  const askable = canPromptForUpdate() && !isUpdateSnoozed(status.latestTag);
  process.stdout.write(`${renderUpdateBox(status, askable)}\n`);
  if (!askable) return false;

  let accepted: boolean;
  try {
    // Defaults to yes on Enter — the point is to make staying behind the
    // deliberate choice. But a stream that just ENDS is nobody answering, and
    // that must never self-trigger a binary-replacing install.
    accepted = await confirm(`  Update to ${status.latestDisplay} now?`, true, {
      onEndOfInput: false,
    });
  } catch {
    return false; // not really interactive after all — leave the box standing
  }
  if (!accepted) {
    // Remember the "no" so we ask once per release, not once per invocation.
    snoozeUpdate(status.latestTag);
    process.stdout.write(
      `  ${C.dim}Skipped. Run ${C.reset}${C.cyan}kortix update${C.reset}${C.dim} whenever you're ready.${C.reset}\n`,
    );
    return false;
  }

  process.stdout.write('\n');
  if ((await (await import('./commands/update.ts')).runUpdate([])) !== 0) return false;
  process.stdout.write(
    `  ${C.dim}Run ${C.reset}${C.cyan}kortix${C.reset}${C.dim} again to pick it up.${C.reset}\n\n`,
  );
  return true;
}

/**
 * argv[0] → handler for every routed command. Aliases point at the same
 * handler (`deploy`→ship, `t`→tui, `perms`→permissions,
 * `session`→sessions, `workspace`/`projects`/`project`→workspaces); the token-only, remind and
 * skills adapters keep their extra arguments. `help`, `version`, `git-credential` and bare `kortix` stay
 * special-cased in main() — they are landing-screen or protocol verbs, not
 * subcommand dispatch.
 *
 * The record's KEY ORDER is load-bearing: the did-you-mean suggestion keeps
 * the first best match on an edit-distance tie, and this order is the
 * pre-1341 KNOWN_COMMANDS candidate order, with `perms` (dispatched before
 * but never listed as a suggestion candidate) added after `permissions`.
 */
type RootCommandHandler = (argv: string[], invoked: string) => number | Promise<number>;

const COMMAND_HANDLERS: Record<string, RootCommandHandler> = {
  init: (rest) => import('./commands/init.ts').then((m) => m.runInit(rest)),
  ship: (rest) => import('./commands/ship.ts').then((m) => m.runShip(rest)),
  deploy: (rest) => import('./commands/ship.ts').then((m) => m.runShip(rest)),
  validate: (rest) => import('./commands/validate.ts').then((m) => m.runValidate(rest)),
  schema: (rest) => import('./commands/schema.ts').then((m) => m.runSchema(rest)),
  templates: (rest) => import('./commands/templates.ts').then((m) => m.runTemplates(rest)),
  plan: (rest) => import('./commands/plan.ts').then((m) => m.runPlan(rest)),
  onboard: (rest) => import('./commands/onboard.ts').then((m) => m.runOnboard(rest)),
  'self-host': (rest) => import('./commands/self-host.ts').then((m) => m.runSelfHost(rest)),
  login: (rest) => import('./commands/login.ts').then((m) => m.runLogin(rest)),
  logout: (rest) => import('./commands/logout.ts').then((m) => m.runLogout(rest)),
  whoami: (rest) => import('./commands/whoami.ts').then((m) => m.runWhoami(rest)),
  doctor: (rest) => import('./commands/doctor.ts').then((m) => m.runDoctor(rest)),
  token: (rest) => import('./commands/whoami.ts').then((m) => m.runToken(rest)),
  hosts: (rest) => import('./commands/hosts.ts').then((m) => m.runHosts(rest)),
  accounts: (rest) => import('./commands/accounts.ts').then((m) => m.runAccounts(rest)),
  members: (rest) => import('./commands/members.ts').then((m) => m.runMembers(rest)),
  groups: (rest) => import('./commands/groups.ts').then((m) => m.runGroups(rest)),
  tokens: (rest) => import('./commands/tokens.ts').then((m) => m.runTokens(rest)),
  billing: (rest) => import('./commands/billing.ts').then((m) => m.runBilling(rest)),
  workspaces: (rest) => import('./commands/projects.ts').then((m) => m.runProjects(rest)),
  workspace: (rest) => import('./commands/projects.ts').then((m) => m.runProjects(rest)),
  // Older names of `workspaces`, kept working for scripts. Not listed in help.
  projects: (rest) => import('./commands/projects.ts').then((m) => m.runProjects(rest, { olderName: true })),
  project: (rest) => import('./commands/projects.ts').then((m) => m.runProjects(rest, { olderName: true })),
  sessions: (rest) => import('./commands/sessions.ts').then((m) => m.runSessions(rest)),
  session: (rest) => import('./commands/sessions.ts').then((m) => m.runSessions(rest)),
  // `kortix board post|history` is an agent's chat with a person (chat.ts). `kortix chat post|send|history` is the same command;
  // any other first argument to `chat` is the session REPL.
  board: (rest) => import('./commands/chat.ts').then((m) => m.runChat(rest)),
  chat: (rest) =>
    rest[0] === 'post' || rest[0] === 'send' || rest[0] === 'history'
      ? import('./commands/chat.ts').then((m) => m.runChat(rest))
      : import('./commands/sessions-chat.ts').then((m) => m.runSessionsChat(rest)),
  tui: (rest) => import('./commands/tui.ts').then((m) => m.runTui(rest)),
  t: (rest) => import('./commands/tui.ts').then((m) => m.runTui(rest)),
  files: (rest) => import('./commands/files.ts').then((m) => m.runFiles(rest)),
  drive: (rest) => import('./commands/drive.ts').then((m) => m.runDrive(rest)),
  search: (rest) => import('./commands/search.ts').then((m) => m.runSearch(rest)),
  cr: (rest) => import('./commands/cr.ts').then((m) => m.runCr(rest)),
  config: (rest) => import('./commands/config.ts').then((m) => m.runConfig(rest)),
  review: (rest) => import('./commands/review.ts').then((m) => m.runReview(rest)),
  // Hidden alias, not in the command table: the name `automations` had before Triggers won. Its `add` was runtime.
  automations: (rest) => import('./commands/triggers.ts').then((m) => m.runTriggers(rest[0] === 'add' || rest[0] === 'create' ? [...rest, '--runtime'] : rest)),
  triggers: (rest) => import('./commands/triggers.ts').then((m) => m.runTriggers(rest)),
  events: (rest) => import('./commands/events.ts').then((m) => m.runEvents(rest)),
  loops: (rest) => import('./commands/reminders.ts').then((m) => m.runReminders(rest)),
  reminders: (rest) => import('./commands/reminders.ts').then((m) => m.runReminders(rest)),
  chrome: (rest) => import('./commands/chrome.ts').then((m) => m.runChrome(rest)),
  computer: (rest) => import('./commands/computer.ts').then((m) => m.runComputer(rest)),
  browser: (rest) => import('./commands/browser-provider.ts').then((m) => m.runBrowser(rest)),
  goals: (rest) => import('./commands/goals.ts').then((m) => m.runGoals(rest)),
  bots: (rest) => import('./commands/bots.ts').then((m) => m.runBots(rest)),
  evals: (rest) => import('./commands/evals.ts').then((m) => m.runEvals(rest)),
  artifacts: (rest) => import('./commands/artifacts.ts').then((m) => m.runArtifacts(rest)),
  canvas: (rest) => import('./commands/canvas.ts').then((m) => m.runCanvas(rest)),
  capture: (rest) => import('./commands/capture.ts').then((m) => m.runCapture(rest)),
  spaces: (rest) => import('./commands/spaces.ts').then((m) => m.runSpaces(rest)),
  loop: (rest) => import('./commands/reminders.ts').then((m) => m.runReminders(rest, true)),
  remind: (rest) => import('./commands/reminders.ts').then((m) => m.runReminders(rest, true)),
  connectors: (rest) => import('./commands/connectors.ts').then((m) => m.runConnectors(rest)),
  secrets: (rest) => import('./commands/secrets.ts').then((m) => m.runSecrets(rest)),
  ops: (rest) => import('./commands/operations.ts').then((m) => m.runOps(rest)),
  providers: (rest) => import('./commands/providers.ts').then((m) => m.runProviders(rest)),
  env: (rest) => import('./commands/env.ts').then((m) => m.runEnv(rest)),
  gateway: (rest) => import('./commands/gateway.ts').then((m) => m.runGateway(rest)),
  apps: (rest) => import('./commands/apps.ts').then((m) => m.runApps(rest)),
  channels: (rest) => import('./commands/channels.ts').then((m) => m.runChannels(rest)),
  sandboxes: (rest) => import('./commands/sandboxes.ts').then((m) => m.runSandboxes(rest)),
  'system-skills': (rest, invoked) => import('./commands/system-skills.ts').then((m) => m.runSystemSkills(rest, invoked)),
  skills: (rest, invoked) => import('./commands/system-skills.ts').then((m) => m.runSystemSkills(rest, invoked)),
  agents: (rest) => import('./commands/agents.ts').then((m) => m.runAgents(rest)),
  tools: (rest) => import('./commands/tools.ts').then((m) => m.runTools(rest)),
  models: (rest) => import('./commands/models.ts').then((m) => m.runModels(rest)),
  access: (rest) => import('./commands/access.ts').then((m) => m.runAccess(rest)),
  roles: (rest) => import('./commands/roles.ts').then((m) => m.runRoles(rest)),
  permissions: (rest) => import('./commands/permissions.ts').then((m) => m.runPermissions(rest)),
  perms: (rest) => import('./commands/permissions.ts').then((m) => m.runPermissions(rest)),
  audit: (rest) => import('./commands/audit.ts').then((m) => m.runAudit(rest)),
  feedback: (rest) => import('./commands/feedback.ts').then((m) => m.runFeedback(rest)),
  grants: (rest) => import('./commands/grants.ts').then((m) => m.runGrants(rest)),
  update: (rest) => import('./commands/update.ts').then((m) => m.runUpdate(rest)),
  uninstall: (rest) => import('./commands/uninstall.ts').then((m) => m.runUninstall(rest)),
  tasks: (rest) => import('./commands/tasks.ts').then((m) => m.runTasks(rest)),
  // Last: a newer command never wins an edit-distance tie over an older one
  // (`kortix les` still suggests `files`).
  keys: (rest) => import('./commands/keys.ts').then((m) => m.runKeys(rest)),
};

async function main(rawArgv: string[]): Promise<number> {
  // A compiled binary names itself for the processes it starts: the TUI runs
  // the computer agent through it (`kortix __computer-agent`).
  if (/^(\/\$bunfs\/|B:[\\/]~BUN)/.test(process.argv[1] ?? '')) process.env.KORTIX_BIN = process.execPath;
  let argv = rawArgv;
  const separator = argv.indexOf('--');
  const options = separator < 0 ? argv : argv.slice(0, separator);
  // Trade-off (accepted): a `--debug` sitting in a value slot (e.g.
  // `kortix whoami --host --debug x`) is stripped here rather than surfacing
  // as a usage error. takeFlagValue rejects `-`-prefixed values anyway.
  if (options.includes('--debug')) {
    process.env.KORTIX_DEBUG = '1';
    argv = [
      ...options.filter((arg) => arg !== '--debug'),
      ...(separator < 0 ? [] : argv.slice(separator)),
    ];
  }
  if (process.env.KORTIX_DEBUG === '1') loadAuth();
  // A per-invocation global flag may lead the line (KRTX-2603):
  // `kortix --host <name> sessions ls` is `sessions ls --host <name>`.
  // With a `--` separator the position IS the meaning — leave argv alone.
  let liftedGlobals = 0;
  if (separator < 0) {
    const lift = liftLeadingGlobalFlags(argv);
    argv = lift.argv;
    liftedGlobals = lift.lifted;
  }
  // Only the LEADING `--version`/`-v` is the global "print the CLI's own
  // version" flag. Scanning the whole argv used to hijack any subcommand's
  // own same-named flag (e.g. `kortix self-host update --version <tag>`)
  // before it ever reached the subcommand parser.
  if (argv[0] === '--version' || argv[0] === '-v') {
    printVersion();
    return 0;
  }
  // The computer agent (`@kortix/agent-tunnel`) runs inside this binary, so a
  // computer connects with no desktop app and no Node: `kortix computer`, the
  // TUI's /computer and the background service all run it this way.
  if (argv[0] === '__computer-agent') {
    const { runEmbeddedAgent } = await import('@kortix/agent-tunnel/embed');
    await runEmbeddedAgent(argv.slice(1), {
      command: process.execPath,
      args: ['__computer-agent'],
      version: VERSION,
      name: 'kortix computer',
    });
    // The agent owns the process from here: a command exits when it is done,
    // and the service keeps running.
    return 0;
  }
  // The dev channel updates itself (dev-update.ts): the hidden worker command,
  // then, for every other command, a due check started in the background.
  if (argv[0] === '__dev-update') {
    const { runDevUpdate } = await import('./dev-update.ts');
    const result = await runDevUpdate({ version: VERSION }).catch(() => null);
    return result ? 0 : 1;
  }
  if (argv[0] !== 'update' && argv[0] !== 'uninstall') {
    const { maybeStartDevUpdate, takeDevUpdateNotice } = await import('./dev-update.ts');
    const notice = isMachineOutput(argv) || !process.stderr.isTTY ? null : takeDevUpdateNotice();
    if (notice) process.stderr.write(`${C.dim}${notice}${C.reset}\n`);
    maybeStartDevUpdate(VERSION);
  }
  // Bare `kortix` and explicit help are the same landing screen. Only the bare
  // form offers to update: `kortix --help` is what people (and scripts) reach
  // for to READ something, and it must never block on a question. Bare
  // `kortix` must ALWAYS land here, never an interactive picker.
  //
  // `kortix help <topic>` prints the topic's own help (the git/npm/gh
  // convention, KRTX-2604): a known command's usage, `version`'s version,
  // an unknown topic's suggestion. Bare `help` and a flag-shaped or absent
  // topic stay the landing screen.
  if (argv.length === 0 || argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
    const topic = argv[0] === 'help' ? argv[1] : undefined;
    if (!topic || topic.startsWith('-')) {
      await printLanding({ offerUpdate: argv.length === 0, argv });
      return 0;
    }
    if (topic === 'help') {
      // `kortix help help` — the landing screen IS the help about help.
      await printLanding({ offerUpdate: false, argv });
      return 0;
    }
    if (topic === 'version') {
      printVersion();
      return 0;
    }
    const topicHandler = COMMAND_HANDLERS[topic];
    const topicFlag = commandFeatureFlag(topic);
    if (topicFlag) {
      const flags = await enabledFeatureFlags(argv.slice(2));
      if (!featureShown(topicFlag, flags)) {
        process.stderr.write(`${C.red}kortix:${C.reset} ${featureOffMessage(`\`kortix ${topic}\``, topicFlag, flags)}\n`);
        return 1;
      }
    }
    if (topicHandler) return topicHandler(['--help'], topic);
    const topicSuggestion = closestCommand(topic);
    const topicLines = [`${C.red}kortix:${C.reset} unknown help topic \`${topic}\``];
    if (topicSuggestion)
      topicLines.push(`       Did you mean ${C.cyan}kortix help ${topicSuggestion}${C.reset}?`);
    topicLines.push(`       Run ${C.cyan}kortix --help${C.reset} for the full list.`);
    process.stderr.write(`${topicLines.join('\n')}\n`);
    return 2;
  }
  // The documented global flags were understood but no command follows
  // (`kortix --host x`, `kortix --host x --help`): the landing screen names
  // the verbs — there is nothing else to report, and blaming a flag the CLI
  // just honored would be absurd.
  if (liftedGlobals > 0 && argv[0]?.startsWith('-')) {
    await printLanding({ offerUpdate: false, argv });
    return 0;
  }
  if (argv[0] === 'version') {
    printVersion();
    const notice = await getUpdateNotice(VERSION, { allowFetch: true, style: 'box' });
    if (notice) process.stdout.write(`${notice}\n`);
    return 0;
  }
  // Machine-only Git credential-helper protocol. It must never print the
  // human host/update notices that would corrupt key=value output on stdout.
  if (argv[0] === 'git-credential') {
    return (await import('./commands/git-credential.ts')).runGitCredential(argv.slice(1));
  }
  const connectorMachineCommand =
    argv[0] === 'connectors' &&
    (['call', 'discover', 'upload', 'mcp', 'types'].includes(argv[1] ?? '') ||
      (argv[1] === 'show' && (argv[2] ?? '').includes('.')) ||
      ((argv[1] === 'ls' || argv[1] === 'list') &&
        argv.some((arg) => arg === '--session' || arg.startsWith('--session='))));
  // An operation id (`secrets.set`) is a command generated from the API's own routes; it always answers JSON.
  const operation = argv[0].includes('.') ? (await import('./commands/operations.ts')).operationNamed(argv[0]) : null;
  if (!connectorMachineCommand && !operation && !isMachineOutput(argv)) {
    printActiveHostNotice(argv);
    await printUpdateNoticeForCommand(argv[0]);
  }
  // A flag is never a command name (KRTX-2603): after the lift, anything
  // still leading the line flag-shaped was never a documented global flag —
  // name the option instead of reporting `unknown command`.
  if (argv[0].startsWith('-')) {
    const lines = [
      `${C.red}kortix:${C.reset} unknown option \`${argv[0]}\` in command position`,
      '       Global flags (--host <name>, --workspace <id>) work before the command too.',
      `       Run ${C.cyan}kortix --help${C.reset} for the command list.`,
    ];
    process.stderr.write(`${lines.join('\n')}\n`);
    return 2;
  }
  // argv[0] → handler. One exact-match dispatch replaces the old 47-branch
  // if-chain. Aliases point at the same handler (`deploy`→ship, `t`→tui,
  // `perms`→permissions, `session`→sessions);
  // the token-only, remind and skills adapters keep their extra arguments.
  //
  // The record's KEY ORDER is load-bearing for behavior, not cosmetics: the
  // did-you-mean suggestion keeps the first best match on an edit-distance
  // tie, so this order must match the old KNOWN_COMMANDS list exactly.
  const handler = COMMAND_HANDLERS[argv[0]];
  if (handler) {
    const flag = commandFeatureFlag(argv[0]);
    if (flag) {
      const flags = await enabledFeatureFlags(argv.slice(1));
      if (!featureShown(flag, flags)) {
        process.stderr.write(`${C.red}kortix:${C.reset} ${featureOffMessage(`\`kortix ${argv[0]}\``, flag, flags)}\n`);
        return 1;
      }
    }
    return handler(argv.slice(1), argv[0]);
  }
  if (operation) return (await import('./commands/operations.ts')).runOperation(operation, argv.slice(1));
  // Anything else is an unknown command. This must NEVER fall through to a
  // project scaffold — `kortix <new-project-name>` used to, which turned
  // every mistyped subcommand into a freshly scaffolded directory in cwd.
  // Scaffolding is explicit-only: `kortix init [project-name]`.
  const suggestion = closestCommand(argv[0]);
  const lines = [`${C.red}kortix:${C.reset} unknown command \`${argv[0]}\``];
  if (suggestion) lines.push(`       Did you mean ${C.cyan}kortix ${suggestion}${C.reset}?`);
  lines.push(
    `       Run ${C.cyan}kortix --help${C.reset} for the full list, or ${C.cyan}kortix workspaces create <name>${C.reset} to create a workspace.`,
  );
  process.stderr.write(`${lines.join('\n')}\n`);
  return 2;
}

/** Suggestion candidates for an unknown argv[0]: every dispatch key, plus the
 *  two landing-screen verbs. Kept in the handler record's order, so a tie in
 *  edit distance still resolves to the first candidate — the exact behavior
 *  of the pre-1341 KNOWN_COMMANDS list. */
const SUGGESTION_CANDIDATES: readonly string[] = [
  // A command behind a feature flag is never suggested: whether it exists here
  // is the project's flag, which a typo suggestion does not read.
  ...Object.keys(COMMAND_HANDLERS).filter((name) => !commandFeatureFlag(name)),
  'help',
  'version',
];

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const next = Math.min(
        prev[j] + 1,
        prev[j - 1] + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diagonal = prev[j];
      prev[j] = next;
    }
  }
  return prev[b.length];
}

function closestCommand(input: string): string | undefined {
  const needle = input.toLowerCase();
  let best: { name: string; distance: number } | undefined;
  for (const name of SUGGESTION_CANDIDATES) {
    const distance = editDistance(needle, name);
    // The distance cap alone lets tiny inputs match anything short ("us" →
    // "cr"), so also require most of the input to survive the edit.
    if (
      distance <= 2 &&
      distance < needle.length &&
      (best === undefined || distance < best.distance)
    ) {
      best = { name, distance };
    }
  }
  return best?.name;
}

function printActiveHostNotice(argv: readonly string[]): void {
  // An agent in a session box runs the CLI from its shell, which captures
  // stderr into the chat: the host line repeated on every call. It is for a
  // person at a terminal, so a box without a TTY gets none.
  if (process.env.KORTIX_SESSION_ID && !process.stderr.isTTY) return;
  const notice = renderHostNotice(argv);
  if (notice) process.stderr.write(notice);
}

/** A `--json` invocation asked for machine-readable output. The human host +
 *  update notices stay off entirely — even on stderr — so every capture style
 *  pipes cleanly: `kortix whoami --json | jq` and a merged
 *  `kortix whoami --json 2>&1 | jq` both parse. The command's own
 *  diagnostics (auth errors, API failures) always keep their stream. */
function isMachineOutput(argv: readonly string[]): boolean {
  return argv.includes('--json');
}

// Passive, cache-only nudge for subcommands (never touches the network, so it
// adds no latency). The prominent box only shows on the bare landing screen.
// `update`/`uninstall` skip it — they're about the binary itself.
async function printUpdateNoticeForCommand(command: string): Promise<void> {
  if (command === 'update' || command === 'uninstall') return;
  const notice = await getUpdateNotice(VERSION, { allowFetch: false, style: 'line' });
  if (notice) process.stderr.write(`${notice}\n`);
}

// `process.exit()` does NOT wait for a piped stdout/stderr to flush — on large
// output (e.g. `kortix projects ls --all --json | jq`, or connector JSON the
// in-sandbox agent parses) it drops everything past the ~64KiB pipe buffer,
// producing truncated/invalid output. Instead set the exit code and let the
// runtime flush both streams and exit naturally. Release stdin first so an
// interactive raw-mode read (tui-select / prompts) can't keep the event loop
// alive after the command is done.
function finish(code: number): void {
  process.exitCode = code;
  try {
    process.stdin.pause();
    (process.stdin as unknown as { unref?: () => void }).unref?.();
  } catch {
    /* stdin may not support pause/unref in every environment */
  }
}

import { argvForInvocation } from './invocation.ts';

main(argvForInvocation(process.argv0 ?? '', process.argv.slice(2)))
  // A refused call names the action, never the identity. Answer that here —
  // once, after the command's own output, and only when something was refused.
  .then(async (code) => {
    await printPermissionDenialIdentity();
    // A call held for a person's approval exits 3.
    return (await import('./command-helpers.ts')).exitCodeFor(code);
  })
  .then((code) => finish(code))
  .catch(async (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (machineErrors()) {
      // A refused call records its denial before it throws: that line names the action.
      await printPermissionDenialIdentity();
      const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : undefined;
      writeMachineError({ kind: 'failed', message: withIssues(msg, (err as { body?: unknown })?.body), ...(status ? { status } : {}) });
    } else {
      process.stderr.write(`${C.red}kortix:${C.reset} ${msg}\n`);
    }
    finish(1);
  });
