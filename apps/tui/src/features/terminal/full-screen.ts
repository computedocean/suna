/**
 * The session's terminal, full screen: the person's own terminal attached to
 * the shell in the sandbox, with no emulator in between.
 *
 * The side panel is an emulator in 40 % of the window. This is the other
 * mode: the TUI suspends its renderer (alternate screen off, mouse off,
 * keyboard protocol popped, stdin released), and the attach client of
 * `kortix sessions shell` takes the real tty. It is the same runner, not a
 * copy: bytes pass unchanged both ways, a lost connection resumes at the exact
 * byte, and the terminal modes are restored on every way out. `Alt+J`
 * (`leave-chord.ts`) returns to the TUI, and the React tree never unmounts, so
 * the session view is as it was.
 *
 * It attaches to the terminal the panel uses (`ensureSessionPty`), so both
 * show the same shell.
 *
 * Opening it again continues where the person left (`TerminalPositions`). The
 * person's main screen still shows the earlier output, because the TUI lives
 * on the alternate screen in between. A fresh attach would print the last
 * 64 KiB of it a second time.
 */

import { writeSync } from 'node:fs';

import { probeAnswer } from '@kortix/cli/src/commands/sessions-shell-parts.ts';
import { type TerminalRunResult, runTerminal } from '@kortix/cli/src/commands/sessions-shell.ts';
import {
  type KortixPty,
  TERMINAL_RESUME_CAPABILITY,
  createKortixPty,
  getKortixPtyWebSocket,
  listKortixPty,
  updateKortixPty,
} from '@kortix/sdk';

import { kortix } from '../../kortix.ts';
import type { ToastKind } from '../../ui/index.ts';
import { isLeaveChord } from './leave-chord.ts';

/**
 * Same title + env the CLI's `sessions shell` creates, so the panel, the full
 * screen and the CLI reuse ONE ambient shell per session.
 */
export const SESSION_PTY_BODY = {
  title: 'Session terminal',
  env: { TERM: 'xterm-256color', COLORTERM: 'truecolor' },
} as const;

/** The session's first running terminal, or a new one when none runs. */
export async function ensureSessionPty(
  runtimeUrl: string,
): Promise<{ pty: KortixPty; created: boolean }> {
  const existing = await listKortixPty(runtimeUrl);
  const running = existing.find((terminal) => terminal.status === 'running');
  if (running) return { pty: running, created: false };
  const pty = await createKortixPty(runtimeUrl, {
    ...SESSION_PTY_BODY,
    env: { ...SESSION_PTY_BODY.env },
  });
  return { pty, created: true };
}

// ── Where the person left ───────────────────────────────────────────────────

/** A byte of one incarnation of a terminal's output stream. */
export interface TerminalPosition {
  epoch: string;
  offset: number;
}

/**
 * The stream position each session terminal was left at, for the life of the
 * TUI process. An open that finds one continues there and the daemon sends
 * only the bytes printed since, the side panel's included. Anything that makes
 * the position wrong drops it, and the next open is a fresh attach.
 */
export class TerminalPositions {
  private readonly left = new Map<string, TerminalPosition>();

  /** The position to continue from for the terminal an open found, if any. */
  resumeFor(
    sessionId: string,
    pty: { id: string; epoch?: string; created: boolean },
  ): TerminalPosition | undefined {
    const key = `${sessionId}:${pty.id}`;
    const position = this.left.get(key);
    // One shell per session: a position of another terminal id is of a shell
    // this session no longer shows.
    for (const other of [...this.left.keys()]) {
      if (other !== key && other.startsWith(`${sessionId}:`)) this.left.delete(other);
    }
    if (position === undefined) return undefined;
    // Created now, or the same id with another shell behind it.
    const replaced = pty.epoch !== undefined && pty.epoch !== position.epoch;
    if (pty.created || replaced) {
      this.left.delete(key);
      return undefined;
    }
    return position;
  }

  /**
   * Records where a run ended. After a restart inside the run the position is
   * the new shell's. A run that never started keeps what was stored.
   */
  record(
    sessionId: string,
    ptyId: string,
    result: Pick<TerminalRunResult, 'end' | 'position'>,
  ): void {
    const key = `${sessionId}:${ptyId}`;
    if (result.end.kind === 'exit') this.left.delete(key);
    else if (result.position) this.left.set(key, result.position);
  }
}

const POSITIONS = new TerminalPositions();

// ── The pure pieces ─────────────────────────────────────────────────────────

/** What `/terminal <args>` asks for, or null when the argument is not one of them. */
export function terminalCommandMode(args: string): 'panel' | 'full' | null {
  const word = args.trim().toLowerCase();
  if (word === '') return 'panel';
  if (word === 'full' || word === 'fullscreen') return 'full';
  return null;
}

export const TERMINAL_COMMAND_USAGE =
  'Usage: /terminal opens the panel, /terminal full takes the whole terminal.';

/**
 * The full screen is a shell INSIDE the open session's sandbox: with no
 * session there is nothing to attach to. Null when the request can go ahead.
 */
export function fullTerminalRefusal(sessionId: string | null): string | null {
  return sessionId
    ? null
    : 'Open a session first: the terminal runs inside its sandbox. Type /sessions or a prompt.';
}

/** `--terminal` (`KORTIX_TUI_TERMINAL=1`): the full screen at boot. It needs a session. */
export function fullTerminalAtBoot(
  openTerminal: boolean | undefined,
  sessionId: string | null | undefined,
): boolean {
  return Boolean(openTerminal) && Boolean(sessionId);
}

export type FullTerminalOutcome =
  /** `Alt+J`. The shell keeps running. */
  | { kind: 'left' }
  /** Ctrl-C twice while the session was not live. The shell keeps running. */
  | { kind: 'interrupted' }
  | { kind: 'exited'; code: number | null; signal: string | null }
  | { kind: 'failed'; message: string };

export function fullTerminalOutcome(result: TerminalRunResult): FullTerminalOutcome {
  if (result.left === 'chord') return { kind: 'left' };
  if (result.left === 'interrupt') return { kind: 'interrupted' };
  if (result.end.kind === 'exit') {
    return { kind: 'exited', code: result.end.code, signal: result.end.signal };
  }
  if (result.end.kind === 'failed') return { kind: 'failed', message: result.end.message };
  return { kind: 'left' };
}

/** The one line the TUI shows after the full screen, or null when it says nothing. */
export function fullTerminalNotice(
  outcome: FullTerminalOutcome,
): { message: string; kind: ToastKind } | null {
  switch (outcome.kind) {
    case 'left':
      return null;
    case 'interrupted':
      return { message: 'Left the terminal. The shell is still running.', kind: 'info' };
    case 'exited': {
      const how =
        outcome.code !== null
          ? `exited with code ${outcome.code}`
          : `was ended by ${outcome.signal ?? 'a signal'}`;
      return {
        message: `The shell ${how}. /terminal starts a new one.`,
        kind: outcome.code === 0 ? 'info' : 'error',
      };
    }
    case 'failed':
      return { message: `Terminal: ${outcome.message}`, kind: 'error' };
  }
}

/** The line on the person's own screen before the stream starts. */
export function fullTerminalBanner(label: string): string {
  // A session name is free text: a control character must not reach the terminal.
  const name = label.replace(/[\p{Cc}]/gu, '');
  return `\x1b[2m[Kortix · ${name} · Alt+J returns to Kortix]\x1b[0m\r\n`;
}

/**
 * What an open prints on the person's screen before the stream. An open that
 * continues prints nothing: the main screen shows where the person left, with
 * the cursor on the prompt line, and a line printed there would land on it.
 */
export function fullTerminalOpening(label: string, from: TerminalPosition | undefined): string {
  return from === undefined ? fullTerminalBanner(label) : '';
}

// ── The run ─────────────────────────────────────────────────────────────────

export interface FullTerminalRun {
  /** OpenTUI's renderer: `suspend()` gives the tty away, `resume()` takes it back. */
  renderer: { suspend(): void; resume(): void };
  /** The session's runtime origin (`useSession().runtimeUrl`). */
  runtimeUrl: string;
  projectId: string;
  sessionId: string;
  /** The session's name. */
  label: string;
  /** The runtime's `/kortix/health` capabilities, or a read of them. */
  capabilities: readonly string[] | null;
  readCapabilities(): Promise<readonly string[] | null>;
  /** Test seam. Production keeps one store for the process. */
  positions?: TerminalPositions;
}

/** One full screen at a time: a second attach would fight for the same stdin. */
let active = false;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Hands the tty to the session's shell until the person leaves or the shell
 * exits. Never throws. The renderer is resumed on every way out.
 */
export async function runFullTerminal(run: FullTerminalRun): Promise<FullTerminalOutcome> {
  if (active) return { kind: 'failed', message: 'The full-screen terminal is already open.' };
  active = true;
  try {
    // The network work comes first: a failure leaves the TUI on screen.
    const positions = run.positions ?? POSITIONS;
    let pty: KortixPty;
    let resume: boolean;
    let from: TerminalPosition | undefined;
    try {
      const capabilities = run.capabilities ?? (await run.readCapabilities());
      // A daemon without the capability gets the previous protocol.
      resume = capabilities?.includes(TERMINAL_RESUME_CAPABILITY) ?? false;
      const found = await ensureSessionPty(run.runtimeUrl);
      pty = found.pty;
      from = positions.resumeFor(run.sessionId, {
        id: pty.id,
        epoch: pty.epoch,
        created: found.created,
      });
      // The previous protocol has no offsets to continue at.
      if (!resume) from = undefined;
    } catch (error) {
      return { kind: 'failed', message: errorMessage(error) };
    }

    const handle = kortix().session(run.projectId, run.sessionId);
    run.renderer.suspend();
    try {
      const opening = fullTerminalOpening(run.label, from);
      if (opening) writeSync(1, opening);
      const result = await runTerminal({
        ptyId: pty.id,
        ...(from ? { from } : {}),
        resume,
        label: run.label,
        sessionId: run.sessionId,
        // One client for the process: there is no scope to enter.
        scope: (work) => work(),
        connectUrl: ({ ptyId, wake }) => getKortixPtyWebSocket(ptyId, run.runtimeUrl, { wake }),
        probe: () => probeAnswer(() => handle.get({ showErrors: false })),
        resizePty: (ptyId, size) => updateKortixPty(run.runtimeUrl, ptyId, { size }),
        leaveChord: isLeaveChord,
      });
      positions.record(run.sessionId, pty.id, result);
      return fullTerminalOutcome(result);
    } catch (error) {
      return { kind: 'failed', message: errorMessage(error) };
    } finally {
      run.renderer.resume();
    }
  } finally {
    active = false;
  }
}
