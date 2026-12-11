/** `AGENT_SWITCH_NEEDS_NEW_SESSION_CODE` (config-releases/view.ts), spelled here so this module imports no config code. */
const AGENT_SWITCH_NEEDS_NEW_SESSION_CODE = 'agent_switch_needs_new_session';

/** A permanent prompt refusal must escape the transient readiness retry loop. */
export class PromptDeliveryRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'PromptDeliveryRefused';
  }
}

export async function throwIfPromptRefused(response: Response): Promise<void> {
  // 404 heals a rotated runtime; 408/429 are transient. Unknown conflicts can
  // represent a busy runtime, so only classified 409 refusals are terminal.
  if (response.status < 400 || response.status >= 500 || [404, 408, 429].includes(response.status)) return;
  const body = await response
    .clone()
    .json()
    .catch(() => null);
  const code = typeof body?.code === 'string' ? body.code : null;
  // A 409 is terminal only when classified: the two connector-requirement
  // refusals that used to be classified here were retired with the session
  // connector gate (2026-09-16), and every other 409 can be a busy runtime
  // worth retrying. The one classified 409 is the proxy's agent-switch
  // refusal of a `path_access` session (`AGENT_SWITCH_NEEDS_NEW_SESSION_CODE`,
  // config-releases/view.ts): a retry is refused the same way.
  const terminalClientError =
    (response.status === 409 && code === AGENT_SWITCH_NEEDS_NEW_SESSION_CODE) ||
    (response.status >= 400 &&
      response.status < 500 &&
      ![404, 408, 409, 429].includes(response.status));
  if (!terminalClientError) return;
  const message =
    typeof body?.message === 'string'
      ? body.message
      : typeof body?.error === 'string'
        ? body.error
        : `Prompt rejected (HTTP ${response.status})`;
  throw new PromptDeliveryRefused(response.status, code, message);
}
