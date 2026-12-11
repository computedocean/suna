import { config } from '../../config';

// Platinum is the only provider. A stored `daytona` or `e2b` row (both
// removed) resolves through tryGetProvider() to null.
export type ProviderName = 'platinum';

export class WarmRuntimeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WarmRuntimeUnavailableError';
  }
}

export class SandboxTemplateNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxTemplateNotFoundError';
  }
}

/** The provider is still building (or copying) the image a create needs. */
export class SnapshotStillBuildingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotStillBuildingError';
  }
}

/**
 * Which runtime contract a provider object hosts. One name per workload, used
 * verbatim as `sandbox_compute_sessions.workload_type`, so the union and that
 * column's CHECK constraint must stay in lockstep.
 */
export type SandboxWorkloadType = 'session' | 'app' | 'monitor';

export interface CreateSandboxOpts {
  accountId: string;
  userId: string;
  name: string;
  envVars?: Record<string, string>;
  serverType?: string;
  location?: string;
  /**
   * True ⇒ the box runs in `location` or not at all. False/absent ⇒ Platinum
   * boots it in its home region when `location` cannot hold the image and no
   * copy is running (platinum.ts). Set for a box that mounts the project's Files.
   */
  locationRequired?: boolean;
  /**
   * Override the provider's default snapshot/image with one built
   * specifically for this project. The snapshot builder
   * (apps/api/src/snapshots/builder.ts) populates this when a session
   * boots; falls back to the provider-wide default when absent.
   */
  snapshot?: string;
  /**
   * Provider auto-stop idle timeout in minutes. Defaults to the provider's own
   * value (15). Providers clamp session sandboxes so normal runtime creation
   * cannot create persistent boxes.
   */
  autoStopInterval?: number;
  /** Full logical sandbox UUID for create idempotency; never the truncated name. */
  sandboxId?: string;
  /** Monotonic across restarts; stable on retries of the same create attempt. */
  createAttempt?: number;
  /**
   * Internal to the Platinum provider: until when a create keeps waiting out
   * a volume that still saves the last box's writes (`409 volume_flushing`).
   */
  volumeFlushDeadline?: number;
  /**
   * Runtime contract hosted by the provider object. Missing means `session`
   * for backward compatibility with every existing caller.
   *
   * `monitor` is the per-project monitor box: the SAME image and the SAME agent port as a session, running the
   * daemon in monitor mode instead of the session runtime. It differs from a session only
   * in lifecycle (`autoStopInterval: 0` → persistent) and in having no
   * `session_sandboxes` row.
   */
  workloadType?: SandboxWorkloadType;
  /**
   * The box size apart from its image's: App machines, and a session whose size
   * differs from its image's (`session-box-size.ts`). Absent: the image's size.
   */
  resourceSpec?: {
    cpuCores: number;
    memoryGb: number;
    diskGb: number;
  };
  /** Ports that the provider must make reachable through resolveIngress(). */
  publishedPorts?: number[];
  /**
   * Volumes mounted at create, keyed by guest mount path: the session's
   * drives. Platinum only; every other provider ignores it.
   */
  volumes?: Record<string, { volume: string; read_only?: boolean; subdir?: string; ref?: string; share?: 'node' | 'private' }>;
  /**
   * The box keeps its state on its `volumes` (an App machine), so Platinum's
   * periodic whole-box backup is off. (A create refused over any `volumes`
   * always fails: a box never boots without them.)
   */
  volumesRequired?: boolean;
  /**
   * Mount paths in `volumes` the box may boot without: the session's Files
   * folders. Platinum is asked to hold them (`required: false`) rather than
   * refuse the create; an older Platinum that refuses a create over one boots
   * once more without them. Either way the result's
   * `metadata.droppedVolumes` names them, for the session to attach to the
   * running box later. Every other volume is required: a create refused over
   * it fails.
   */
  optionalVolumes?: string[];
  /**
   * The sandbox template's `residential_proxy` (platform/services/residential-proxy.ts):
   * the box's web traffic leaves through a residential IP in `country` (any when
   * absent), except to the `bypass` hosts. Platinum only; a session with it does
   * not start elsewhere.
   */
  residentialProxy?: { bypass: string[]; country?: string };
  /**
   * The agent environment's `network` (platform/services/session-network.ts):
   * outbound destinations the provider enforces outside the box, applied
   * before its first packet. Absent: open internet. Platinum only; a session
   * with it does not start elsewhere.
   */
  network?: { allowOut: string[]; denyOut: string[] };
}

/** One refused outbound destination of a box, aggregated. */
export interface BlockedConnection {
  /** The hostname the box asked for (TLS SNI, HTTP Host or DNS name), when known. */
  host: string | null;
  /** The IPv4 address, when the box dialed an address. */
  address: string | null;
  port: number | null;
  protocol: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
}

/** The whole outbound policy of one box: Platinum replaces it as a unit. */
export interface SandboxNetworkPolicy {
  network?: CreateSandboxOpts['network'];
  residentialProxy?: CreateSandboxOpts['residentialProxy'];
}

/** The Platinum `network` body of a policy: `{}` is open internet with no residential IP. */
export function platinumNetworkBody(policy: SandboxNetworkPolicy): Record<string, unknown> {
  return {
    ...(policy.residentialProxy ? { residential_proxy: policy.residentialProxy } : {}),
    ...(policy.network?.allowOut.length ? { allow_out: policy.network.allowOut } : {}),
    ...(policy.network?.denyOut.length ? { deny_out: policy.network.denyOut } : {}),
  };
}

export function sandboxWorkloadType(opts: CreateSandboxOpts): SandboxWorkloadType {
  return opts.workloadType ?? 'session';
}

export function assertWorkloadCredential(
  provider: ProviderName,
  opts: CreateSandboxOpts,
  envVars: Record<string, string>,
): void {
  const workloadType = sandboxWorkloadType(opts);
  // A monitor box runs the SAME daemon a session runs, so it carries the SAME
  // sandbox credential — the ingest route is a sandbox-token route. Only the
  // App runtime speaks the appd control protocol and needs the appd token.
  const required = workloadType === 'app' ? 'KORTIX_APPD_TOKEN' : 'KORTIX_TOKEN';
  if (!envVars[required]) {
    throw new Error(
      `[${provider}] create() called without ${required} for ${workloadType} workload`,
    );
  }
}

export interface ProvisionResult {
  externalId: string;
  baseUrl: string;
  metadata: Record<string, unknown>;
  /**
   * How long the provider's own steps took, in ms (session speed records,
   * projects/speed). Platinum: `platinum_vm_ms` (the create call until the box
   * runs, the volume mount included) and `platinum_expose_ms`.
   */
  timing?: Record<string, number>;
}

/** An optional volume a box booted without, and Platinum's refusal of it (`metadata.droppedVolumes`). */
export interface DroppedVolume {
  mountPath: string;
  status: number | null;
  code: string | null;
  /** Platinum's own words, at most 300 characters. */
  reason: string;
  /** For `sub_path_too_large`: what the folder holds, and the folder-mount cap. */
  bytes?: number;
  maxBytes?: number;
}

export type { SandboxStatus } from './status';
import type { SandboxStatus } from './status';
export type InPlaceRecoveryStatus = 'running' | 'recovering' | 'unavailable';

export interface ResolvedEndpoint {
  url: string;
  headers: Record<string, string>;
}

export interface SandboxIngressRequest {
  /** Port named by the caller-facing Kortix proxy URL. */
  port: number;
  path?: string;
  transport?: 'http' | 'websocket';
}

/**
 * Provider-normalized sandbox ingress. Provider-specific edge auth, port
 * bridging, and WebSocket query behavior live here so the proxy never branches
 * on a provider name.
 */
export interface ResolvedSandboxIngress {
  url: string;
  headers: Record<string, string>;
  effectivePort: number;
  /**
   * A credential the upstream also accepts as a query parameter and reads
   * BEFORE its header form. Build request URLs with `ingressTargetUrl` so a
   * client query parameter of the same name cannot shadow it.
   */
  queryToken?: { name: string; value: string };
  websocket?: {
    queryDefaults?: Record<string, string>;
  };
}

export type SandboxIngressRoute = Pick<ResolvedSandboxIngress, 'effectivePort' | 'websocket'>;

interface ProvisioningStage {
  id: string;
  progress: number;
  message: string;
}

export interface ProvisioningTraits {
  async: boolean;
  stages: ProvisioningStage[];
}

export interface ProvisioningStatus {
  stage: string;
  progress: number;
  message: string;
  complete: boolean;
  error: boolean;
  errorMessage?: string;
}


/** Result of a provider-level command run inside a sandbox VM/container. */
export interface SandboxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface SandboxExecOptions {
  /** Wall-clock budget for the command itself. The provider call gets a margin on top. */
  timeoutMs: number;
}

/**
 * `discardMemory`: keep only the disk, so the next start cold-boots. For a box
 * whose memory is the problem (a daemon starved by runaway processes): a
 * memory image would bring the same state back on every start (prod
 * 2026-11-28, three starts). Platinum honors it (`POST /stop {"memory":"discard"}`);
 * a provider without the option stops as before.
 */
export interface SandboxStopOptions {
  discardMemory?: boolean;
}

export interface SandboxStartOptions {
  /**
   * Called while start() waits on provider-side work that legitimately
   * outlasts a plain start: today Platinum's restore from cold storage, which
   * takes minutes under load, or its wait for host capacity or another start.
   * A caller holding a time-boxed claim on the start (a wake or restart lease)
   * renews it here, so the claim does not lapse and hand the box to cleanup
   * while it is still coming up. Called at most every 30 s per kind (a new
   * kind is reported at once), only while that work is observed in progress;
   * a throw is ignored. `archive`: the box is restoring from cold storage;
   * `wait`: any other wait (no host capacity yet, a start in flight, a
   * relocation).
   */
  onProgress?: (kind: 'archive' | 'wait') => Promise<void>;
}

export interface SandboxProvider {
  readonly name: ProviderName;
  readonly provisioning: ProvisioningTraits;
  /**
   * How long the shared proxy may cache one resolved ingress. Omit for the
   * default cache. Use zero when the provider owns a shorter credential cache.
   */
  readonly ingressCacheTtlMs?: number;
  create(opts: CreateSandboxOpts): Promise<ProvisionResult>;
  /**
   * Ensure the Kortix App supervisor is running after create or resume.
   * Providers that honor the image ENTRYPOINT implement this as a no-op.
   * Providers that replace ENTRYPOINT must start `/kortix/bin/kortix-appd`
   * through their native process API. The operation must be idempotent.
   */
  ensureAppRuntimeStarted(externalId: string): Promise<void>;
  /**
   * FIX-A: boot a sandbox from an EXACT provider template id (not a name). The
   * boot path uses this to honor a project's activated
   * `active_sandbox_external_template_id` pin, so the running sandbox is the
   * precise warm image activation chose — the name path can drift behind a
   * truncated template list or an idempotent-adopt that reused a name. OPTIONAL:
   * only providers with a durable external template id implement it (Platinum).
   * On a DEFINITIVE
   * not-found (404 = GC'd pin) it MUST throw {@link SandboxTemplateNotFoundError}
   * so the caller can fall back to a name-boot; a transient 5xx throws a normal
   * (retryable) error and MUST NOT be turned into a name fallback.
   */
  createFromExternalId?(
    externalTemplateId: string,
    opts: CreateSandboxOpts,
  ): Promise<ProvisionResult>;
  start(externalId: string, opts?: SandboxStartOptions): Promise<void>;
  /**
   * Renew the provider-native lifecycle deadline for a sandbox that Kortix has
   * already confirmed is running and whose `session_sandboxes.deadline_at` is
   * still live.
   *
   * This operation is mandatory for every provider. It must be idempotent,
   * bounded, and must not wake a stopped sandbox. The provider implementation
   * owns its native mechanism: absolute timeout renewal, idle-timer activity,
   * or an equivalent control-plane operation. Only the Kortix reaper calls it;
   * an in-sandbox process cannot renew its own lifecycle.
   */
  renewLifecycle(externalId: string): Promise<void>;
  /**
   * Replace the box's outbound network policy (the agent environment's
   * `network`, plus its residential IP). `network` undefined is open internet.
   * `applied`: in force now. `stored`: the box is not running and gets it
   * before its first packet at the next start. `not-running`: the provider
   * cannot hold it for a stopped box; the caller applies it after the start.
   * Absent on a provider that cannot enforce a network policy.
   */
  updateNetwork?(externalId: string, policy: SandboxNetworkPolicy): Promise<'applied' | 'stored' | 'not-running'>;
  /**
   * The outbound connections the provider refused for this box, newest first:
   * destination, port, protocol and counts, never a path, header or body.
   * Null when the provider does not report them.
   */
  getBlockedConnections?(externalId: string): Promise<BlockedConnection[] | null>;
  /**
   * Change the size of a STOPPED box: only the fields given (GB for memory
   * and disk). The provider boots the box at once at the new size, cold: its
   * files and volumes stay, its processes do not. A size it already has is a
   * success. Throws the provider's refusal otherwise (below the template, over
   * a cap, a smaller disk, no capacity). Absent on a provider that cannot resize.
   */
  resize?(externalId: string, size: { cpuCores?: number; memoryGb?: number; diskGb?: number }): Promise<void>;
  stop(externalId: string, opts?: SandboxStopOptions): Promise<void>;
  remove(externalId: string): Promise<void>;
  getStatus(externalId: string): Promise<SandboxStatus>;
  /**
   * Recover the SAME provider object when provider state looks terminal.
   * Implementations may restore a provider-native disk backup, but must never
   * create or return a different external identity. Callers fail closed when
   * this capability is absent or returns unavailable.
   */
  recoverInPlace?(externalId: string): Promise<InPlaceRecoveryStatus>;
  /**
   * Run one command as root inside the sandbox through the PROVIDER's own
   * channel (Platinum `/exec`) — independent of
   * the in-box kortix-agent daemon, which is exactly what a legacy-runtime
   * bootstrap needs: the daemon being replaced cannot be the thing that
   * replaces it. Optional: a provider without an exec channel cannot be
   * converged from the control plane.
   */
  exec?(externalId: string, command: string[], opts: SandboxExecOptions): Promise<SandboxExecResult>;
  /**
   * Read a guest file through the provider's own file channel, without a
   * shell in the image. `tailBytes` reads only the file's last bytes. Null
   * when the file does not exist. Optional: App diagnostics use it to read
   * what a machine left behind when its supervisor no longer answers.
   */
  readGuestFile?(externalId: string, path: string, opts?: { tailBytes?: number }): Promise<string | null>;
  resolveEndpoint(externalId: string): Promise<ResolvedEndpoint>;
  routeIngress(request: SandboxIngressRequest): SandboxIngressRoute;
  /**
   * Resolve a reachable upstream URL for an arbitrary port — the data path the
   * `/v1/p/<externalId>/<port>` reverse proxy forwards to. Unlike resolveEndpoint
   * (fixed at the agent port), this takes any port so user preview apps work too.
   * EVERY provider must implement it: the proxy once hardcoded one provider,
   * which silently broke every other provider's runtime connection (502/503).
   * Keeping it on the interface makes that regression a compile error.
   */
  resolveIngress(
    externalId: string,
    request: SandboxIngressRequest,
  ): Promise<ResolvedSandboxIngress>;
  ensureRunning(externalId: string, wakeReason?: unknown): Promise<void>;
  getProvisioningStatus(sandboxId: string): Promise<ProvisioningStatus | null>;
  /**
   * List the running boxes this deployment owns, for the orphan-box reaper
   * (boxes still running on the provider with no live DB row). OPTIONAL: a
   * provider that can't enumerate simply omits it and the reaper skips that
   * provider. Implementations MUST scope the result to THIS environment
   * (the provider org may be shared across prod/dev/local) and return
   * `createdAt` so the reaper can age-gate.
   */
  listManagedRunningSandboxes?(): Promise<Array<{ externalId: string; createdAt: Date | null }>>;
}

/**
 * PROVIDER-SAFETY POLICY. Nothing to do with billing — see the sibling constant
 * `billingLivenessGraceMinutes()` in billing/services/compute-liveness.ts, which
 * this function used to double as and must never be re-welded to. One number was
 * answering two unrelated questions:
 *
 *   billing grace     "how long after the last CONTROL-PLANE observation may we
 *                      still charge?" — a money guarantee, must stay TIGHT.
 *   provider backstop "how long may the PROVIDER let an unreachable box run
 *                      before killing it itself?" — a safety net, must stay
 *                      LOOSE or it kills working boxes.
 *
 * Tightening one used to loosen the other, so neither could be tuned.
 *
 * This is a BACKSTOP, not the primary stop mechanism. `deadline_at`
 * (projects/sandbox-deadline.ts) is primary: the reaper stops any active box
 * past its deadline, extended only by control-plane observations and the
 * durable active-turn record created by an accepted prompt. The
 * provider's native timer only sees INBOUND traffic — blind to local tool runs,
 * and no longer reset by an in-box keep-alive now that the execution lease is
 * deleted — so at the reaper's TTL it WOULD kill working boxes (the 2026-06-24
 * "stopped too quickly mid-session" class). Its sole job is to stop boxes when
 * this API is dead or the box has no DB row.
 *
 * WHY 12h. It must exceed the longest plausible stretch of a real run with zero
 * inbound requests, which is a whole turn spent in local tools. Measured on 30
 * days of prod: the p99 turn is ~78 min and the MAX is ~8.4h, and the p99.9 gap
 * between consecutive usage_events is already ~1h (long local tool runs emit
 * none at all). 12h is ~1.4x the worst turn ever observed and ~12x that p99.9
 * gap, so it cannot plausibly pre-empt a working box. The reaper resets this
 * provider timer while exact active-turn evidence remains live. When the API is
 * dead, an orphan bleeds at most 12 box-hours instead of the 264h measured on
 * 2026-07-29.
 *
 * FLOOR 60. Never below the value this function returned before the split, so a
 * mis-set env var cannot resurrect the mid-work-kill class. Callers needing a
 * deliberately short timer pass an explicit override instead. The floor is also what makes
 * the required ordering `billingLivenessGraceMinutes() <= this` structural
 * rather than coincidental — the billing grace floors at the same 60 and only
 * leaves that floor above a 30-minute idle window, which no environment sets.
 * Asserted in ./autostop-backstop.test.ts; lowering this default below the
 * billing grace fails CI there.
 */
export function providerAutoStopBackstopMinutes(): number {
  return Math.max(60, config.KORTIX_SANDBOX_PROVIDER_AUTOSTOP_MINUTES || 720);
}
