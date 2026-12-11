/**
 * `kortix sessions shell`: the local terminal attached to a terminal in the
 * session's sandbox. The attach is `attachTerminal` from `@kortix/sdk`: it
 * reconnects at the exact byte and keeps the local terminal in the modes the
 * remote program set. This file wires it to stdin, stdout, the window title
 * and the process: the pure pieces are in `sessions-shell-parts.ts`, the
 * terminal restore in `sessions-shell-guard.ts`.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  TERMINAL_RESUME_CAPABILITY,
  attachTerminal,
  createKortixPty,
  getKortixPtyWebSocket,
  initialTerminalModes,
  listKortixPty,
  removeKortixPty,
  terminalModeDelta,
  updateKortixPty,
  type KortixPty,
  type SandboxWebSocketTarget,
  type TerminalAttachEnd,
  type TerminalAttachStatus,
  type TerminalAttachment,
} from '@kortix/sdk';

import { configFilePath } from '../api/config.ts';
import { openKortixWebSocket } from '../api/kortix-socket.ts';
import { splitHelp } from '../command-argv.ts';
import { kortixFromAuth, withKortixScope } from '../api/sdk.ts';
import { emitJson, surfaceApiError, fail } from '../command-helpers.ts';
import { readRuntimeCapabilities } from '../session-runtime.ts';
import { C, help, pad, status } from '../style.ts';
import { defaultDeps as computerDeps, readComputerHere } from './computer.ts';
import { loadSessionForChat, resolveRunningSessionId } from './sessions-chat.ts';
import { installTerminalGuard, writeAllSync } from './sessions-shell-guard.ts';
import {
  COMPUTER_HINT_LINE,
  TitleLine,
  commandScript,
  computerHint,
  createLeaveKeys,
  exitCodeForEnd,
  isInterruptKey,
  olderDaemonLine,
  parseShellArgv,
  probeAnswer,
  type ShellCtxOpts,
} from './sessions-shell-parts.ts';
import { terminalSafe } from '../token-denial.ts';

type CtxOpts = ShellCtxOpts;

const PTY_ENV = { TERM: 'xterm-256color', COLORTERM: 'truecolor' } as const;
/** The size of a terminal nobody looks at. */
const DEFAULT_SIZE = { cols: 80, rows: 24 } as const;
/** End-of-input for the remote program, sent once when a piped stdin ends. */
const END_OF_INPUT = 0x04;

const SHELL_HELP = help`Usage: kortix sessions shell [<session-id>] [options] [-- <command>...]

Open a raw interactive terminal (PTY) inside a running session's sandbox —
the same shell you'd get from the "Terminal" panel in the dashboard. It is a
plain shell: no agent, no chat, just a prompt.

Reattaches to the session's running terminal (same one the dashboard shows)
so you never lose your place; pass --new to always start a fresh shell
instead. Behaves like ssh — Ctrl+C/Ctrl+D go to the remote shell, not this
CLI; type \`exit\` or close the window to leave. Closing the window leaves
the remote shell running.

A lost connection reconnects by itself and continues at the exact byte: no
output is lost or printed twice. While the connection is down the window
title says so (reconnecting, asleep, waking, not answering). A stopped
sandbox is not woken by the open window: press a key to wake it. While the
session is not live, press Ctrl-C twice within 2 s to leave.

Run one command:
  -- <command> [args...]
                   Run the command in a new terminal, stream its output, and
                   exit with its exit code. The terminal is removed at the
                   end. Needs no TTY: piped stdin is forwarded and not echoed.
                   A command that ends at once still prints all its output.
                   Every argument stays one argument; for shell syntax pass
                   \`-- bash -c '<script>'\`. A sandbox with an older daemon
                   cannot do this: restart the session.

Subcommands:
  ls               List the session's terminals (id, status, command). --json.
                   Needs no TTY.
  kill <pty-id>    Kill one terminal. The ambient shell respawns on the next
                   attach; anything running inside it does not.

  --new             Start a brand-new shell instead of reattaching.
  --workspace <id>  Pin this workspace id (skips the cross-host scan).
  --host <name>     Pin this Kortix host (skips the cross-host scan).
  --json            Machine-readable output (\`ls\`/\`kill\`).
  -h, --help        Show this help.

Exit code: the remote shell's or command's exit code (128 + N when signal N
ended it); 0 when you leave a running shell; 130 after Ctrl-C twice; 1 when
the terminal could not connect.

Examples:
  kortix sessions shell <session-id>
  kortix sessions shell <session-id> --new
  kortix sessions shell <session-id> -- ls -la /workspace
  echo 'select 1' | kortix sessions shell <session-id> -- psql
  kortix sessions shell <session-id> ls
  kortix sessions shell <session-id> kill <pty-id>`;

export async function runSessionsShell(argv: string[]): Promise<number> {
  // A bare `sessions shell` reports the session it needs; only a help FLAG
  // shows help. After `--` a help flag belongs to the command.
  const separator = argv.indexOf('--');
  const own = separator < 0 ? argv : argv.slice(0, separator);
  const helped = own.length > 0 ? splitHelp(own, SHELL_HELP) : null;
  if (helped !== null) return helped;

  const invocation = parseShellArgv(argv);
  if (invocation.kind === 'error') return fail(invocation.message);
  if (invocation.kind === 'pty') {
    return runShellPty({
      sub: invocation.sub,
      sessionArg: invocation.sessionArg,
      ptyId: invocation.ptyId,
      opts: invocation.opts,
      json: invocation.json,
    });
  }

  const command = invocation.kind === 'exec' ? invocation.command : null;
  if (command === null && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    process.stderr.write(
      `${status.err('sessions shell requires an interactive terminal.')}\n` +
        `  ${C.dim}Run one command without a terminal: ${C.reset}` +
        `${C.cyan}kortix sessions shell <session-id> -- <command>${C.reset}\n`,
    );
    return 1;
  }

  const opts: CtxOpts = invocation.opts;
  const sessionId = await resolveRunningSessionId(
    invocation.sessionArg,
    opts,
    'Pick a session to open a shell in',
  );
  if (!sessionId) return 1;

  // Attaching wakes a stopped session, as opening a terminal on a sleeping
  // machine does: a person never has to restart it first.
  const resolved = await loadSessionForChat(sessionId, opts, 'sessions shell', {
    onNotRunning: 'start',
    onStarting: (session) => {
      process.stderr.write(`${C.dim}  Waking ${terminalSafe(session.name ?? session.session_id.split('-')[0]!)}…${C.reset}\n`);
    },
  });
  if (!resolved) return 1;

  // The SDK resolved this session's runtime base URL. The CLI never builds a
  // `/p/<external-id>/<port>` proxy URL by hand.
  const runtimeUrl = resolved.runtimeUrl;
  let pty: KortixPty;
  let resume: boolean;
  try {
    // A daemon that lists the capability resumes at the exact byte. Any other
    // daemon gets the previous protocol.
    const capabilities = await readRuntimeCapabilities(resolved);
    resume = capabilities?.includes(TERMINAL_RESUME_CAPABILITY) ?? false;
    // A command may end before the client connects. Only a daemon that
    // resumes delivers its output then, so no terminal is created without it.
    if (command !== null && !resume) {
      process.stderr.write(`${status.err(olderDaemonLine(resolved.session.session_id))}\n`);
      return 1;
    }
    pty = await withKortixScope(resolved.auth, async () => {
      if (command !== null) return createCommandPty(runtimeUrl, command);
      return invocation.kind === 'attach' && invocation.wantNew ? createPty(runtimeUrl) : ensurePty(runtimeUrl);
    });
  } catch (err) {
    process.stderr.write(`${status.err((err as Error).message)}\n`);
    return 1;
  }

  // A session name is set by any member of a shared project: never let it
  // carry escape sequences into this person's terminal or window title.
  const label = terminalSafe(resolved.session.name ?? resolved.session.session_id.split('-')[0]!);
  if (command === null) {
    printComputerHint(resolved.auth.api_base);
    process.stderr.write(
      `${status.ok(`Opening shell in ${C.bold}${label}${C.reset}`)} ${C.dim}(pty ${pty.id})${C.reset}\n`,
    );
  }

  const result = await runTerminal({
    ptyId: pty.id,
    // A command's terminal is read from its first byte: a command that ended
    // before this connect still delivers all its output and its exit code.
    ...(command !== null && pty.epoch ? { from: { epoch: pty.epoch, offset: 0 } } : {}),
    resume,
    label,
    sessionId: resolved.session.session_id,
    exec: command !== null,
    scope: (work) => withKortixScope(resolved.auth, work),
    connectUrl: ({ ptyId, wake }) => getKortixPtyWebSocket(ptyId, runtimeUrl, { wake }),
    probe: () => probeAnswer(() => resolved.handle.get({ showErrors: false })),
    resizePty: (ptyId, size) => updateKortixPty(runtimeUrl, ptyId, { size }),
    removePty: (ptyId) => removeKortixPty(runtimeUrl, ptyId),
  });
  return result.code;
}

/**
 * `sessions shell <id> ls|kill` — inspect and clean up the terminals a session
 * is carrying, without attaching to one. The dashboard's terminal panel lists
 * the same rows; the CLI only ever showed you the one it attached to, so a
 * wedged extra PTY was invisible and unkillable from here.
 */
async function runShellPty(args: {
  sub: 'ls' | 'kill';
  sessionArg?: string;
  ptyId?: string;
  opts: CtxOpts;
  json: boolean;
}): Promise<number> {
  if (args.sub === 'kill' && !args.ptyId) return fail('`shell kill` needs a pty id (see `shell ls`).');
  const sessionId = await resolveRunningSessionId(
    args.sessionArg,
    args.opts,
    'Pick a session to inspect terminals in',
  );
  if (!sessionId) return 1;
  const resolved = await loadSessionForChat(sessionId, args.opts, 'sessions shell');
  if (!resolved) return 1;

  try {
    return await withKortixScope(resolved.auth, async () => {
      const runtimeUrl = (
        await kortixFromAuth(resolved.auth)
          .session(resolved.ctx.projectId, resolved.session.session_id)
          .ensureReady()
      ).runtimeUrl;

      if (args.sub === 'kill') {
        await removeKortixPty(runtimeUrl, args.ptyId!);
        if (args.json) {
          emitJson({ pty_id: args.ptyId, killed: true });
          return 0;
        }
        process.stdout.write(`${status.ok(`Killed terminal ${C.bold}${args.ptyId}${C.reset}`)}\n`);
        return 0;
      }

      const terminals = await listKortixPty(runtimeUrl);
      if (args.json) {
        emitJson(terminals);
        return 0;
      }
      if (terminals.length === 0) {
        process.stdout.write(
          `  ${C.dim}No terminals — \`kortix sessions shell ${sessionId}\` starts one.${C.reset}\n`,
        );
        return 0;
      }
      const idW = Math.max(...terminals.map((t) => t.id.length), 6);
      const titleW = Math.max(...terminals.map((t) => terminalSafe(t.title).length), 5);
      process.stdout.write('\n');
      process.stdout.write(
        `  ${C.dim}${pad('PTY', idW)}   ${pad('TITLE', titleW)}   STATUS    PID     COMMAND${C.reset}\n`,
      );
      for (const t of terminals) {
        const color = t.status === 'running' ? C.green : C.faded;
        process.stdout.write(
          `  ${pad(terminalSafe(t.id), idW)}   ${pad(terminalSafe(t.title), titleW)}   ${color}${pad(t.status, 8)}${C.reset}  ${pad(String(t.pid), 6)}  ${C.faded}${terminalSafe([t.command, ...t.args].join(' '))}${C.reset}\n`,
        );
      }
      process.stdout.write(
        `\n  ${C.dim}${terminals.length} terminal${terminals.length === 1 ? '' : 's'}${C.reset}\n\n`,
      );
      return 0;
    });
  } catch (err) {
    return surfaceApiError(err);
  }
}

/**
 * One dim line before an interactive attach when the sessions of this host
 * cannot reach this computer: at most once a day per host. The day is kept in
 * `computer-hint.json` beside the CLI's config. Best effort: a read-only home
 * or a broken file never stops the attach.
 */
function printComputerHint(apiBase: string | undefined): void {
  if (!apiBase) return;
  try {
    const deps = computerDeps();
    const path = join(dirname(configFilePath()), 'computer-hint.json');
    let stamps: Record<string, string> = {};
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) stamps = parsed as Record<string, string>;
    } catch {
      // No file yet.
    }
    const decision = computerHint({
      interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
      inSession: deps.inSession,
      here: readComputerHere(deps, apiBase).kind,
      origin: new URL(apiBase).origin,
      stamps,
      now: Date.now(),
    });
    if (!decision.show) return;
    process.stderr.write(`${C.dim}${COMPUTER_HINT_LINE}${C.reset}\n`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(decision.stamps, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // The hint is a courtesy.
  }
}

/** Reuse the session's running terminal (the dashboard's "ambient shell":
 *  one persistent terminal per session, never killed on disconnect), else
 *  spawn one. A terminal whose shell exited is never reused. */
async function ensurePty(runtimeUrl: string): Promise<KortixPty> {
  const existing = await listKortixPty(runtimeUrl);
  return existing.find((terminal) => terminal.status === 'running') ?? createPty(runtimeUrl);
}

function createPty(runtimeUrl: string): Promise<KortixPty> {
  return createKortixPty(runtimeUrl, { title: 'Session terminal', env: { ...PTY_ENV } });
}

/** A new terminal that runs one command in a login shell and ends with it. */
function createCommandPty(runtimeUrl: string, command: readonly string[]): Promise<KortixPty> {
  return createKortixPty(runtimeUrl, {
    command: 'bash',
    args: ['-lc', commandScript(command)],
    // Piped input must not come back in the output. A person who types sees the echo.
    ...(process.stdin.isTTY === true ? {} : { echo: false }),
    title: command[0]!,
    env: { ...PTY_ENV },
  });
}

/**
 * What `runTerminal` needs from its host. The CLI command fills it from a
 * resolved session; the TUI's full-screen terminal fills it from its own
 * client. Nothing here is a CLI type.
 */
export interface TerminalRun {
  /** The terminal to attach to. */
  ptyId: string;
  /**
   * The first connect continues at this byte of this incarnation of the
   * terminal: a position an earlier run returned, or offset 0 of a terminal
   * the host just created. Absent: a fresh attach, which replays recent output.
   */
  from?: { epoch: string; offset: number };
  /** The daemon resumes at the exact byte. False: the previous protocol. */
  resume: boolean;
  /** The session's name, for the window title and the leave line. */
  label: string;
  /** The session id the leave line names for the reattach. */
  sessionId: string;
  /** A command terminal: it needs no TTY, and it is removed at the end. */
  exec?: boolean;
  /** Runs one piece of network work as the person: the host's client scope. */
  scope<T>(work: () => Promise<T>): Promise<T>;
  /**
   * What one attempt dials, without the protocol query: the URL and the
   * subprotocols that carry its single-use ticket (`getKortixPtyWebSocket`).
   */
  connectUrl(input: { ptyId: string; wake: boolean }): Promise<SandboxWebSocketTarget>;
  /** The state of the session's sandbox. */
  probe(): Promise<'running' | 'stopped' | 'gone'>;
  /** The previous protocol has no resize message: the size goes over HTTP. */
  resizePty?(ptyId: string, size: { cols: number; rows: number }): Promise<unknown>;
  /** Removes a command terminal at the end. */
  removePty?(ptyId: string): Promise<unknown>;
  /**
   * True when one read of stdin is the host's chord to leave. The read is not
   * sent to the remote shell, the shell keeps running, and no line is printed:
   * the host says what it wants in its own interface.
   */
  leaveChord?(bytes: Uint8Array): boolean;
}

/** How a run ended. `code` is the exit code `kortix sessions shell` returns for it. */
export interface TerminalRunResult {
  code: number;
  end: TerminalAttachEnd;
  /** The person left: by the host's chord, or by Ctrl-C twice while the session was not live. */
  left: 'chord' | 'interrupt' | null;
  /**
   * The next byte this client needs. Passed as `from` to a later run, that run
   * continues here and prints nothing twice. Undefined when the attach never
   * started and with the previous protocol.
   */
  position?: { epoch: string; offset: number };
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * Turns the terminal driver's output processing off. Raw mode of the runtime
 * leaves it on, and the driver then writes CR LF for every LF. A full-screen
 * program sends a bare LF to move the cursor one line down, so its bytes must
 * reach the terminal unchanged. Leaving raw mode restores the setting.
 */
function passOutputUnchanged(): void {
  try {
    spawnSync('stty', ['-opost'], { stdio: ['inherit', 'ignore', 'ignore'], timeout: 2000 });
  } catch {
    // No `stty` on this system: output keeps the driver's line endings.
  }
}

/** A full pipe needs a moment: block this thread for 2 ms. */
function pauseBriefly(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
}

/** Waits for `work`, at most `ms`. Leaves no timer behind. */
async function within(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Attaches the local terminal to the remote one until the shell exits or the
 * person leaves. Stdin bytes go to the remote shell unchanged, and its output
 * bytes go to stdout unchanged and unbuffered. Returns the exit code.
 */
export async function runTerminal(run: TerminalRun): Promise<TerminalRunResult> {
  const { resume, label } = run;
  const exec = run.exec === true;
  const stdin = process.stdin;
  const stdinTTY = stdin.isTTY === true;
  const stdoutTTY = process.stdout.isTTY === true;
  const encoder = new TextEncoder();

  let attachment: TerminalAttachment | null = null;
  let state: TerminalAttachStatus['state'] = 'connecting';
  let left: TerminalRunResult['left'] = null;
  /** The daemon's id once it is known: a restarted terminal has another one. */
  const ptyId = (): string => attachment?.ptyId ?? run.ptyId;

  const out = (bytes: Uint8Array): void => {
    if (writeAllSync(bytes, (chunk, offset, length) => writeSync(1, chunk, offset, length), pauseBriefly)) return;
    // Nobody reads the output any more: leave, and keep the remote shell.
    attachment?.detach();
  };

  const title = new TitleLine({
    session: label,
    // The title is for a person: a pipe gets none.
    write: (text) => {
      if (stdoutTTY && !guard.restored) out(encoder.encode(text));
    },
  });

  const removeTerminal = async (): Promise<void> => {
    try {
      await run.scope(async () => run.removePty?.(ptyId()));
    } catch {
      // Already gone.
    }
  };

  const guard = installTerminalGuard({
    stdin: {
      isTTY: stdinTTY,
      setRawMode: (on) => {
        stdin.setRawMode(on);
        // Only when the output goes to this terminal: a pipe has no driver in between.
        if (on && stdoutTTY) passOutputUnchanged();
      },
    },
    write: out,
    process,
    // What the attach did not undo itself: the modes of a session that is
    // still running, and the window title.
    resetBytes: () => {
      if (!stdoutTTY) return new Uint8Array(0);
      const modes = attachment
        ? terminalModeDelta(attachment.modes, initialTerminalModes())
        : new Uint8Array(0);
      return concatBytes(modes, encoder.encode(title.restore()));
    },
    onHangup: () => attachment?.detach(),
    cleanup: exec ? removeTerminal : undefined,
    onError: (error) => {
      process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    },
  });

  const terminalSize = (): { cols: number; rows: number } =>
    stdoutTTY
      ? { cols: process.stdout.columns || DEFAULT_SIZE.cols, rows: process.stdout.rows || DEFAULT_SIZE.rows }
      : { ...DEFAULT_SIZE };

  // The previous protocol has no resize message: the size goes over HTTP.
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  const patchSize = (): void => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      const size = terminalSize();
      run.scope(async () => run.resizePty?.(ptyId(), size)).catch(() => {});
    }, 100);
  };
  const onResize = (): void => {
    if (!resume) {
      patchSize();
      return;
    }
    const size = terminalSize();
    attachment?.resize(size.cols, size.rows);
  };

  /** A person comes back to a terminal they left: the stream continues at `from`. */
  const continued = run.from !== undefined && !exec && stdoutTTY;
  let repaintAsked = false;
  /** A program repaints when its terminal changes size: one row less, and back. */
  const askRepaint = (): void => {
    const size = terminalSize();
    if (size.rows < 2) return;
    attachment?.resize(size.cols, size.rows - 1);
    attachment?.resize(size.cols, size.rows);
  };

  const live = attachTerminal({
    ptyId: run.ptyId,
    connectUrl: ({ query, wake }) =>
      run.scope(async () => {
        const { url, protocols } = await run.connectUrl({ ptyId: ptyId(), wake });
        return { url: query ? `${url}${url.includes('?') ? '&' : '?'}${query}` : url, protocols };
      }),
    openSocket: (url, protocols) => openKortixWebSocket(url, { protocols }),
    size: terminalSize,
    // The guard owns the last write: nothing follows its restore.
    write: (bytes) => {
      if (!guard.restored) out(bytes);
    },
    resume,
    ...(run.from ? { from: run.from } : {}),
    probe: () => run.scope(() => run.probe()),
    onStatus: (next) => {
      state = next.state;
      title.status(next);
      if (!resume && next.state === 'live' && stdoutTTY) patchSize();
      if (next.state === 'live' && continued && !repaintAsked) {
        repaintAsked = true;
        // The alternate screen starts empty here, and a continued stream holds
        // only what the program printed since. Make the program repaint.
        if (attachment !== null && attachment.modes.altScreen !== 0) askRepaint();
      }
    },
    onNotice: (text) => {
      if (stdoutTTY && !guard.restored) out(encoder.encode(`\r\n\x1b[2m[${text}]\x1b[0m\r\n`));
      else process.stderr.write(`${text}\n`);
    },
    timers: {
      // Wall-clock time: it moves while the computer sleeps, which is how a stall shows.
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    windowId: randomUUID().replaceAll('-', ''),
  });
  attachment = live;

  const leaveKeys = createLeaveKeys(() => Date.now());
  const onData = (chunk: Buffer): void => {
    const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (stdinTTY) {
      if (run.leaveChord?.(bytes) === true) {
        left = 'chord';
        live.detach();
        return;
      }
      if (leaveKeys.press(bytes, state === 'live')) {
        left = 'interrupt';
        live.detach();
        return;
      }
      // Asleep: Ctrl-C is the way out, not the key that wakes the sandbox.
      if (state === 'asleep' && isInterruptKey(bytes) > 0) return;
    }
    live.input(bytes);
  };
  let inputEnded = false;
  const onEnd = (): void => {
    if (inputEnded) return;
    inputEnded = true;
    live.input(new Uint8Array([END_OF_INPUT]));
  };
  // Stdin goes to the remote shell as it arrives.
  stdin.on('data', onData);
  if (!stdinTTY) stdin.on('end', onEnd);
  stdin.resume();
  if (stdoutTTY) process.stdout.on('resize', onResize);

  const end = await live.done;

  if (resizeTimer) clearTimeout(resizeTimer);
  process.stdout.removeListener('resize', onResize);
  stdin.removeListener('data', onData);
  stdin.removeListener('end', onEnd);
  stdin.pause();
  guard.restore();
  if (exec) await within(removeTerminal(), 3000);

  const position = live.position;
  const result = (code: number): TerminalRunResult => ({
    code,
    end,
    left,
    ...(position ? { position } : {}),
  });
  if (left === 'chord') return result(0);
  if (left === 'interrupt') {
    const line = exec
      ? `Left ${label}; the command's terminal was removed.`
      : `Left ${label}; the shell is still running. Reattach: kortix sessions shell ${run.sessionId}`;
    // The cursor may sit in the middle of a line the remote shell drew.
    process.stderr.write(`${stdoutTTY ? '\n' : ''}${line}\n`);
    return result(130);
  }
  if (end.kind === 'failed') process.stderr.write(`${status.err(end.message)}\n`);
  return result(exitCodeForEnd(end));
}
