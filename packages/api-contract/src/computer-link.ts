/**
 * The computer link: the wire between a person's computer (the computer agent,
 * `@kortix/agent-tunnel`) and the daemon in one of their session's sandboxes
 * (kortixd, `/kortix/link`).
 *
 * The computer dials the sandbox through the API's sandbox proxy and then
 * answers the sandbox's requests: file operations for the `/computer` mount,
 * the clipboard, opening a URL, a notification. The sandbox never reaches the
 * computer any other way.
 *
 * kortixd bundles this file into the guest binary and `@kortix/agent-tunnel`
 * holds a byte-identical copy (`src/shared/computer-link.ts`, a test keeps them
 * equal), so it imports nothing and runs in Bun and Node.
 *
 * One WebSocket binary message is one frame:
 *
 *     kind u8 | id u32 BE | body
 *
 * | kind | Direction | id | body |
 * | --- | --- | --- | --- |
 * | HELLO | computer → sandbox, first frame | 0 | JSON `ComputerHello` |
 * | REQUEST | sandbox → computer | request id | message: JSON `ComputerRequest` + bytes |
 * | RESPONSE | computer → sandbox | the request's id | message: JSON `ComputerResponse` + bytes |
 * | CANCEL | sandbox → computer | the request's id | empty |
 * | PING | either | n | empty |
 * | PONG | either | the ping's n | empty |
 * | PORTS | sandbox → computer | 0 | JSON `ComputerPortsMessage`: the sandbox's listening ports, on every change |
 * | STREAM_OPEN | either | stream id | JSON `ComputerStreamOpen` |
 * | STREAM_DATA | either | stream id | raw bytes, at most `COMPUTER_STREAM_CHUNK` |
 * | STREAM_END | either | stream id | empty: the sender will send no more bytes (half-close) |
 * | STREAM_RESET | either | stream id | JSON `{ code, message }`: the stream failed or was refused |
 * | STREAM_WINDOW | either | stream id | u32 BE: more bytes the receiver accepts |
 * | FORWARDED | computer → sandbox | 0 | JSON `ComputerForwardedMessage`: where each port is on the computer, on every change |
 *
 * A stream is one TCP connection. The computer opens odd stream ids (a
 * connection to a forwarded port on its `localhost`, to the sandbox's port);
 * the sandbox opens even ids (a connection to `kortixd local port` in the
 * sandbox, to the computer's `localhost`). Each side may send
 * `COMPUTER_STREAM_WINDOW` bytes before the first STREAM_WINDOW and then as
 * many more as the receiver grants.
 *
 * A message is `jsonLength u32 BE | JSON (UTF-8) | bytes`. Bytes carry file
 * data (`fs.pread` results, `fs.pwrite` input) and a clipboard image.
 */

export const COMPUTER_LINK_VERSION = 1;
/** The daemon's WebSocket path. The API proxy lets only a computer credential reach it. */
export const COMPUTER_LINK_PATH = '/kortix/link';
/** Where the sandbox mounts the computer. `/computer/Users/x` is the computer's `/Users/x`. */
export const COMPUTER_MOUNT = '/computer';
/** The most file data one request or response carries. */
export const COMPUTER_LINK_MAX_IO = 1024 * 1024;
/** The largest frame either side accepts. A larger frame closes the link. */
export const COMPUTER_LINK_MAX_FRAME = COMPUTER_LINK_MAX_IO + 64 * 1024;
/**
 * The largest clipboard image the computer sends. A `clipboard.read` image
 * answer is the one frame allowed past `COMPUTER_LINK_MAX_FRAME`, by up to this
 * much. It stays under the 16 MiB WebSocket frame limit of the API that relays
 * the link.
 */
export const COMPUTER_LINK_MAX_CLIPBOARD_IMAGE = 15 * 1024 * 1024;
/** Each side pings this often. */
export const COMPUTER_LINK_PING_MS = 5_000;
/** A link that received no frame for this long is dead. */
export const COMPUTER_LINK_DEAD_AFTER_MS = 15_000;
/** How long the sandbox waits for an answer, by kind of request. */
export const COMPUTER_LINK_TIMEOUT_MS = { metadata: 10_000, data: 20_000, clipboard: 15_000, action: 10_000 } as const;
/** Close code: a newer link of the same session took over. */
export const COMPUTER_LINK_CLOSE_SUPERSEDED = 4409;
/** Close code: the daemon refused the link (bad hello, wrong version). */
export const COMPUTER_LINK_CLOSE_REFUSED = 4400;

export const ComputerFrameKind = {
  HELLO: 1,
  REQUEST: 2,
  RESPONSE: 3,
  CANCEL: 4,
  PING: 5,
  PONG: 6,
  PORTS: 7,
  STREAM_OPEN: 8,
  STREAM_DATA: 9,
  STREAM_END: 10,
  STREAM_RESET: 11,
  STREAM_WINDOW: 12,
  FORWARDED: 13,
} as const;
export type ComputerFrameKind = (typeof ComputerFrameKind)[keyof typeof ComputerFrameKind];

export interface ComputerFrame {
  kind: ComputerFrameKind;
  id: number;
  body: Uint8Array;
}

// ── The computer's hello ────────────────────────────────────────────────────

export type ComputerOs = 'macos' | 'linux' | 'windows';

export interface ComputerHello {
  v: typeof COMPUTER_LINK_VERSION;
  os: ComputerOs;
  hostname: string;
  /** The computer's user name and home folder, as the computer spells them. */
  user: string;
  home: string;
  /**
   * Absolute paths on the computer that the sandbox maps at the same path,
   * when that path does not exist in the sandbox. macOS:
   * `/Users`, `/var/folders`, `/private/var/folders`. Linux: the home folder.
   */
  mapPaths: string[];
  /** The computer refuses every write. */
  readOnly: boolean;
  /** What the computer answers besides files. */
  clipboard: boolean;
  open: boolean;
  notify: boolean;
  agentVersion: string;
}

// ── Requests ────────────────────────────────────────────────────────────────

/** Every path is absolute, as the computer spells it (`/Users/x/a.png`). */
export type ComputerRequest =
  | { op: 'fs.lstat'; path: string }
  | { op: 'fs.readdir'; path: string }
  | { op: 'fs.readlink'; path: string }
  /** Up to `COMPUTER_LINK_MAX_IO` bytes at `offset`. The response's bytes are the data. */
  | { op: 'fs.pread'; path: string; offset: number; length: number }
  /** The request's bytes are written at `offset`. */
  | { op: 'fs.pwrite'; path: string; offset: number }
  | { op: 'fs.create'; path: string; mode: number; exclusive: boolean }
  | { op: 'fs.truncate'; path: string; size: number }
  | { op: 'fs.utimes'; path: string; atimeMs: number; mtimeMs: number }
  | { op: 'fs.mkdir'; path: string; mode: number }
  | { op: 'fs.unlink'; path: string }
  | { op: 'fs.rmdir'; path: string }
  | { op: 'fs.rename'; from: string; to: string }
  | { op: 'clipboard.targets' }
  /** `text`: the result is `{ text }`. `image/png`: the response's bytes are the PNG. */
  | { op: 'clipboard.read'; type: 'text' | 'image/png' }
  /** Text, or with `type: 'image/png'` the request's bytes are the PNG and `text` is empty. */
  | { op: 'clipboard.write'; text: string; type?: 'text' | 'image/png' }
  /** `http:`, `https:` or `mailto:` only. */
  | { op: 'open'; url: string }
  | { op: 'notify'; title: string; body: string };

export type ComputerOp = ComputerRequest['op'];

export function computerRequestTimeoutMs(op: ComputerOp): number {
  if (op === 'fs.pread' || op === 'fs.pwrite') return COMPUTER_LINK_TIMEOUT_MS.data;
  if (op.startsWith('clipboard.')) return COMPUTER_LINK_TIMEOUT_MS.clipboard;
  if (op === 'open' || op === 'notify') return COMPUTER_LINK_TIMEOUT_MS.action;
  return COMPUTER_LINK_TIMEOUT_MS.metadata;
}

// ── Responses ───────────────────────────────────────────────────────────────

export type ComputerFileType = 'file' | 'dir' | 'symlink' | 'other';

export interface ComputerStat {
  type: ComputerFileType;
  size: number;
  /** Permission bits only (`0o755`). */
  mode: number;
  mtimeMs: number;
  atimeMs: number;
  ctimeMs: number;
  ino: number;
  nlink: number;
}

export interface ComputerDirEntry extends ComputerStat {
  name: string;
}

/** The result each request answers with. */
export interface ComputerResults {
  'fs.lstat': ComputerStat;
  /** An entry the computer cannot stat is left out. A protected entry is listed by name with `mode: 0`. */
  'fs.readdir': { entries: ComputerDirEntry[] };
  'fs.readlink': { target: string };
  /** The file's size and mtime at the read, so the sandbox can drop a stale cache. */
  'fs.pread': { size: number; mtimeMs: number };
  'fs.pwrite': { written: number };
  'fs.create': ComputerStat;
  'fs.truncate': ComputerStat;
  'fs.utimes': ComputerStat;
  'fs.mkdir': ComputerStat;
  'fs.unlink': Record<string, never>;
  'fs.rmdir': Record<string, never>;
  'fs.rename': Record<string, never>;
  'clipboard.targets': { targets: string[] };
  'clipboard.read': { text?: string };
  'clipboard.write': Record<string, never>;
  open: Record<string, never>;
  notify: Record<string, never>;
}

/**
 * POSIX error names: the FUSE server answers with the matching errno. `EACCES`
 * with `refused` set means the computer's settings refused the path or the
 * action; the sandbox says so instead of guessing.
 */
export const COMPUTER_ERROR_CODES = [
  'ENOENT',
  'EACCES',
  'EPERM',
  'EEXIST',
  'ENOTDIR',
  'EISDIR',
  'ENOTEMPTY',
  'EINVAL',
  'EFBIG',
  'ENOSPC',
  'EROFS',
  'EIO',
  'ETIMEDOUT',
  'ENOTSUP',
  'EXDEV',
  'ENAMETOOLONG',
  'ELOOP',
  'EBUSY',
] as const;
export type ComputerErrorCode = (typeof COMPUTER_ERROR_CODES)[number];

export type ComputerResponse =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; error: { code: ComputerErrorCode; message: string; refused?: boolean } };

// ── Codec ───────────────────────────────────────────────────────────────────

const HEADER = 5;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function encodeComputerFrame(kind: ComputerFrameKind, id: number, body: Uint8Array = new Uint8Array(0)): Uint8Array {
  if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) throw new RangeError(`frame id out of range: ${id}`);
  const out = new Uint8Array(HEADER + body.byteLength);
  out[0] = kind;
  new DataView(out.buffer).setUint32(1, id, false);
  out.set(body, HEADER);
  return out;
}

/** The frame, or null when it is malformed or larger than `COMPUTER_LINK_MAX_FRAME`. */
export function decodeComputerFrame(data: Uint8Array): ComputerFrame | null {
  if (data.byteLength < HEADER || data.byteLength > COMPUTER_LINK_MAX_FRAME) return null;
  const kind = data[0]!;
  if (kind < ComputerFrameKind.HELLO || kind > ComputerFrameKind.FORWARDED) return null;
  const id = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(1, false);
  return { kind: kind as ComputerFrameKind, id, body: data.subarray(HEADER) };
}

/** `jsonLength u32 BE | JSON | bytes`. */
export function encodeComputerMessage(json: unknown, bytes: Uint8Array = new Uint8Array(0)): Uint8Array {
  const text = encoder.encode(JSON.stringify(json));
  const out = new Uint8Array(4 + text.byteLength + bytes.byteLength);
  new DataView(out.buffer).setUint32(0, text.byteLength, false);
  out.set(text, 4);
  out.set(bytes, 4 + text.byteLength);
  return out;
}

/** The JSON value and the bytes after it, or null when the body is malformed. */
export function decodeComputerMessage(body: Uint8Array): { json: unknown; bytes: Uint8Array } | null {
  if (body.byteLength < 4) return null;
  const length = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, false);
  if (4 + length > body.byteLength) return null;
  try {
    return { json: JSON.parse(decoder.decode(body.subarray(4, 4 + length))), bytes: body.subarray(4 + length) };
  } catch {
    return null;
  }
}

// ── Validation ──────────────────────────────────────────────────────────────

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown, max = 4096): value is string => typeof value === 'string' && value.length <= max;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isPath = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('/') && value.length <= 4096 && !value.includes('\0');

export function parseComputerHello(json: unknown): ComputerHello | null {
  if (!isRecord(json) || json.v !== COMPUTER_LINK_VERSION) return null;
  if (json.os !== 'macos' && json.os !== 'linux' && json.os !== 'windows') return null;
  if (!isText(json.hostname, 255) || !isText(json.user, 255) || !isText(json.home) || !isText(json.agentVersion, 64)) return null;
  if (!Array.isArray(json.mapPaths) || json.mapPaths.length > 16 || !json.mapPaths.every(isPath)) return null;
  for (const flag of ['readOnly', 'clipboard', 'open', 'notify'] as const) {
    if (typeof json[flag] !== 'boolean') return null;
  }
  return {
    v: COMPUTER_LINK_VERSION,
    os: json.os,
    hostname: json.hostname,
    user: json.user,
    home: json.home,
    mapPaths: [...(json.mapPaths as string[])],
    readOnly: json.readOnly as boolean,
    clipboard: json.clipboard as boolean,
    open: json.open as boolean,
    notify: json.notify as boolean,
    agentVersion: json.agentVersion,
  };
}

/** A request with every field checked, or null. The computer answers `EINVAL` to null. */
export function parseComputerRequest(json: unknown): ComputerRequest | null {
  if (!isRecord(json) || typeof json.op !== 'string') return null;
  const path = json.path;
  switch (json.op) {
    case 'fs.lstat':
    case 'fs.readdir':
    case 'fs.readlink':
    case 'fs.unlink':
    case 'fs.rmdir':
      return isPath(path) ? { op: json.op, path } : null;
    case 'fs.pread':
      return isPath(path) && isCount(json.offset) && isCount(json.length) && json.length <= COMPUTER_LINK_MAX_IO
        ? { op: 'fs.pread', path, offset: json.offset, length: json.length }
        : null;
    case 'fs.pwrite':
      return isPath(path) && isCount(json.offset) ? { op: 'fs.pwrite', path, offset: json.offset } : null;
    case 'fs.create':
      return isPath(path) && isCount(json.mode) && json.mode <= 0o7777 && typeof json.exclusive === 'boolean'
        ? { op: 'fs.create', path, mode: json.mode, exclusive: json.exclusive }
        : null;
    case 'fs.truncate':
      return isPath(path) && isCount(json.size) ? { op: 'fs.truncate', path, size: json.size } : null;
    case 'fs.utimes':
      return isPath(path) && isCount(json.atimeMs) && isCount(json.mtimeMs)
        ? { op: 'fs.utimes', path, atimeMs: json.atimeMs, mtimeMs: json.mtimeMs }
        : null;
    case 'fs.mkdir':
      return isPath(path) && isCount(json.mode) && json.mode <= 0o7777 ? { op: 'fs.mkdir', path, mode: json.mode } : null;
    case 'fs.rename':
      return isPath(json.from) && isPath(json.to) ? { op: 'fs.rename', from: json.from, to: json.to } : null;
    case 'clipboard.targets':
      return { op: 'clipboard.targets' };
    case 'clipboard.read':
      return json.type === 'text' || json.type === 'image/png' ? { op: 'clipboard.read', type: json.type } : null;
    case 'clipboard.write':
      if (json.type === 'image/png') return { op: 'clipboard.write', text: '', type: 'image/png' };
      if (json.type !== undefined && json.type !== 'text') return null;
      return isText(json.text, 16 * 1024 * 1024) ? { op: 'clipboard.write', text: json.text } : null;
    case 'open':
      return isText(json.url, 8192) && /^(https?:\/\/|mailto:)/i.test(json.url) ? { op: 'open', url: json.url } : null;
    case 'notify':
      return isText(json.title, 256) && isText(json.body, 4096) ? { op: 'notify', title: json.title, body: json.body } : null;
    default:
      return null;
  }
}

export function parseComputerResponse(json: unknown): ComputerResponse | null {
  if (!isRecord(json)) return null;
  if (json.ok === true) return isRecord(json.result) ? { ok: true, result: json.result } : null;
  if (json.ok !== false || !isRecord(json.error)) return null;
  const { code, message, refused } = json.error;
  if (!(COMPUTER_ERROR_CODES as readonly unknown[]).includes(code) || !isText(message)) return null;
  return {
    ok: false,
    error: { code: code as ComputerErrorCode, message, ...(refused === true ? { refused: true } : {}) },
  };
}

// ── Asking for a link ───────────────────────────────────────────────────────

/**
 * How a session gets its owner's computer. The daemon needs it (a path under
 * `/computer` or a mapped path, a clipboard read, an `open`) and asks the API:
 * `POST /v1/computer/link` with the sandbox's own token and a fresh `ticket`.
 * The API checks the session may reach a person's computer (a private session
 * acting for that person), picks that person's computer, and calls the
 * computer agent's `computer.link` method over the agent's existing
 * connection. The agent dials `<runtimeUrl>/kortix/link` with its machine
 * credential in `Authorization` and the ticket in `COMPUTER_LINK_TICKET_HEADER`,
 * never in the URL (CASA ADA 2.1.1). The API passes the ticket on in the same
 * header. The daemon accepts only its current ticket.
 */
export const COMPUTER_LINK_API_PATH = '/v1/computer/link';
/** The daemon's ticket: 32 random bytes, base64url. */
export const COMPUTER_LINK_TICKET = /^[A-Za-z0-9_-]{43}$/;
/** The header the dial carries the daemon's ticket in (`KORTIX_DAEMON_TICKET_HEADER` in `websocket-auth.ts`). */
export const COMPUTER_LINK_TICKET_HEADER = 'X-Kortix-Daemon-Ticket';
export const COMPUTER_LINK_RPC_METHOD = 'computer.link';

/** `computer.link` params: the session to link and where its daemon answers. */
export interface ComputerLinkOpen {
  sessionId: string;
  projectId: string;
  /** The session's runtime base on this API, `<api>/v1/p/<external id>/8000`. */
  runtimeUrl: string;
  /** The daemon's ticket, passed back on the dial. */
  ticket: string;
  /** The session's title, for what the computer shows the person. */
  sessionTitle?: string;
}

/** `POST /v1/computer/link` body. The session comes from the sandbox token. */
export interface ComputerLinkRequestBody {
  ticket: string;
}

/**
 * Why a session has no computer. The daemon shows the reason and its fix to
 * the person (`kortixd local status`, the terminal) and to the agent.
 */
export const COMPUTER_LINK_UNAVAILABLE = [
  /** The session is shared, or runs for no person (a trigger, a channel): it never reaches a person's computer. */
  'not_private',
  /** The person has connected no computer. */
  'no_computer',
  /** Their computer is connected but not online now. */
  'computer_offline',
  /** Their computer agent is older than the link. */
  'agent_outdated',
  /** The computer's access is off, or it denied this session. */
  'access_off',
  /** The computer allows no file access. */
  'no_file_access',
] as const;
export type ComputerLinkUnavailable = (typeof COMPUTER_LINK_UNAVAILABLE)[number];

/** The API's answer to the daemon's request. */
export type ComputerLinkAnswer =
  | { status: 'linking'; computer: { name: string; os: string } }
  | { status: 'unavailable'; reason: ComputerLinkUnavailable; message: string };

// ── Ports and streams ───────────────────────────────────────────────────────

/** Bytes either side may send on a stream before the receiver grants more. */
export const COMPUTER_STREAM_WINDOW = 1024 * 1024;
/** The most bytes one STREAM_DATA frame carries. */
export const COMPUTER_STREAM_CHUNK = 64 * 1024;
/** A port the sandbox never offers: below this, and the daemon's own ports. */
export const COMPUTER_PORT_MIN = 1024;
/** How far the computer moves a port that is taken on its side (`port + 1` … `port + 19`). */
export const COMPUTER_PORT_SHIFT_TRIES = 19;

export interface ComputerPort {
  port: number;
  /** The listening program, when the sandbox can tell (`node`, `postgres`). */
  name?: string;
  /** Its command line, first 200 characters. */
  cmd?: string;
}

/** The sandbox's listening ports on its loopback or all addresses, on every change. */
export interface ComputerPortsMessage {
  ports: ComputerPort[];
}

/**
 * Where the computer listens for each sandbox port: `local` is the port on its
 * `localhost`, the same number unless that one was taken there.
 */
export interface ComputerForwardedMessage {
  forwarded: Array<{ port: number; local: number }>;
}

export function parseComputerForwarded(json: unknown): ComputerForwardedMessage | null {
  if (!isRecord(json) || !Array.isArray(json.forwarded) || json.forwarded.length > 512) return null;
  const forwarded: Array<{ port: number; local: number }> = [];
  for (const entry of json.forwarded) {
    if (!isRecord(entry) || !isPortNumber(entry.port) || !isPortNumber(entry.local)) return null;
    forwarded.push({ port: entry.port, local: entry.local });
  }
  return { forwarded };
}

/**
 * STREAM_OPEN body. From the computer: connect to `port` on the sandbox's
 * loopback. From the sandbox: connect to `port` on the computer's loopback.
 */
export interface ComputerStreamOpen {
  port: number;
}

export function parseComputerPorts(json: unknown): ComputerPortsMessage | null {
  if (!isRecord(json) || !Array.isArray(json.ports) || json.ports.length > 512) return null;
  const ports: ComputerPort[] = [];
  for (const entry of json.ports) {
    if (!isRecord(entry) || !isPortNumber(entry.port)) return null;
    ports.push({
      port: entry.port,
      ...(isText(entry.name, 64) ? { name: entry.name } : {}),
      ...(isText(entry.cmd, 200) ? { cmd: entry.cmd } : {}),
    });
  }
  return { ports };
}

export function parseComputerStreamOpen(json: unknown): ComputerStreamOpen | null {
  return isRecord(json) && isPortNumber(json.port) ? { port: json.port } : null;
}

function isPortNumber(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65535;
}

// ── Status ──────────────────────────────────────────────────────────────────

/** The daemon's read path for the person: `GET /kortix/computer`. */
export const COMPUTER_STATUS_PATH = '/kortix/computer';

/**
 * Whether this session has the person's computer, served by the daemon at
 * `GET /kortix/computer` (behind the signed user context) and printed by
 * `kortixd local status --json`. The web session header, the TUI and the CLI
 * show it.
 */
export interface ComputerLinkStatus {
  /** A computer is linked now. */
  linked: boolean;
  /** The linked computer, or the last one linked to this session. */
  computer: { name: string; os: ComputerOs; user: string; home: string } | null;
  /** What the computer allows this session. All false while unlinked. */
  allows: { files: boolean; write: boolean; clipboard: boolean; open: boolean; notify: boolean };
  /** `/computer` in the sandbox: mounted, failed (with why), or not tried. */
  mount: { state: 'mounted' | 'failed' | 'none'; detail?: string };
  /** The computer's paths mapped at their own place in this sandbox. */
  mapped: string[];
  /** Why there is no computer, from the API's last answer. Null while linked or before any request. */
  unavailable: { reason: ComputerLinkUnavailable; message: string } | null;
  /** ISO time the current link opened. */
  since: string | null;
  /** The sandbox's ports on the computer's `localhost`, as the computer last reported them. */
  ports?: Array<{ port: number; local: number; name?: string }>;
}

/** A link with no request for this long is closed by the computer. The next need opens it again. */
export const COMPUTER_LINK_IDLE_MS = 30 * 60 * 1000;

const ID = /^[A-Za-z0-9_-]{1,128}$/;

export function parseComputerLinkOpen(json: unknown): ComputerLinkOpen | null {
  if (!isRecord(json)) return null;
  if (typeof json.sessionId !== 'string' || !ID.test(json.sessionId)) return null;
  if (typeof json.projectId !== 'string' || !ID.test(json.projectId)) return null;
  if (!isText(json.runtimeUrl, 2048)) return null;
  try {
    const url = new URL(json.runtimeUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  } catch {
    return null;
  }
  if (typeof json.ticket !== 'string' || !COMPUTER_LINK_TICKET.test(json.ticket)) return null;
  const title = typeof json.sessionTitle === 'string' ? json.sessionTitle.slice(0, 200) : undefined;
  return {
    sessionId: json.sessionId,
    projectId: json.projectId,
    runtimeUrl: json.runtimeUrl,
    ticket: json.ticket,
    ...(title ? { sessionTitle: title } : {}),
  };
}
