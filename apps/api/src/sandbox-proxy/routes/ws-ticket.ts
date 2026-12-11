/**
 * POST /v1/p/ws-ticket — trade a bearer credential for a WebSocket ticket.
 *
 * The caller (a browser PTY terminal, a voice call, the Chrome bridge) then
 * dials `/v1/p/{sandbox_id}/{port}/…` with `Sec-WebSocket-Protocol:
 * kortix.v1, kortix.ws-ticket.<ticket>`. Neither its session token nor the
 * ticket is ever in a URL (`../ws-ticket.ts`). The access rule is the one the
 * upgrade itself applies: the credential must open this sandbox.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { makeOpenApiApp, json, auth, ErrorSchema } from '../../openapi';
import { bearerToken } from '../../shared/bearer-token';
import { adminMfaRequiredBody } from '../../shared/admin-mfa';
import { authenticatePreviewPrincipalResult } from '../preview-auth';
import { mintWsTicket, WS_TICKET_TTL_SECONDS } from '../ws-ticket';

export const previewWsTicket = makeOpenApiApp();

/** A sandbox id as the path proxy reads it: one path segment. */
const SANDBOX_ID = /^[^/?#\s]{1,200}$/;

function parseBody(body: unknown): { sandboxId: string; port: number } | null {
  if (!body || typeof body !== 'object') return null;
  const { sandbox_id: sandboxId, port } = body as { sandbox_id?: unknown; port?: unknown };
  if (typeof sandboxId !== 'string' || !SANDBOX_ID.test(sandboxId)) return null;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { sandboxId, port };
}

previewWsTicket.openapi(
  createRoute({
    method: 'post',
    path: '/',
    operationId: 'preview.ws_tickets.create',
    'x-kortix-action': 'project.read',
    'x-kortix-exposure': 'human',
    tags: ['preview'],
    summary: 'Exchange a bearer credential for a 60-second, single-use WebSocket ticket for one sandbox port',
    description:
      'A browser cannot set Authorization on a WebSocket. Within 60 seconds, dial `/v1/p/{sandbox_id}/{port}/…` ' +
      'with `new WebSocket(url, ["kortix.v1", "kortix.ws-ticket." + ticket])`: the ticket travels in the ' +
      '`Sec-WebSocket-Protocol` header and opens one socket to that sandbox and port only. ' +
      'An upgrade with a credential in its URL (`ws_ticket`, `token`, `ticket`) is refused with 426 `client_update_required`.',
    ...auth,
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              sandbox_id: z.string().openapi({ description: 'The sandbox id in the `/v1/p/{sandbox_id}/{port}` path.' }),
              port: z.number().int().openapi({ description: 'The sandbox port the socket dials (1–65535).' }),
            }),
          },
        },
      },
    },
    responses: {
      200: json(z.object({ ticket: z.string(), expires_in: z.number().int() }), 'WebSocket ticket'),
      400: json(ErrorSchema, 'Missing or invalid sandbox_id or port'),
      401: json(ErrorSchema, 'Unauthorized, or no access to this sandbox'),
      403: json(ErrorSchema, 'admin_mfa_required: a platform admin reaches another account\'s sandbox only from a browser session that passed two-factor authentication'),
    },
  }),
  // Read the body by hand: a malformed body gets this route's own 400, the
  // same shape as POST /v1/p/ticket.
  async (c) => {
    const token = bearerToken(c.req.header('Authorization'));
    if (!token) return c.json({ error: 'Missing Authorization header' }, 401);
    const target = parseBody(await c.req.json().catch(() => null));
    if (!target) return c.json({ error: 'sandbox_id and a port from 1 to 65535 are required' }, 400);
    const authenticated = await authenticatePreviewPrincipalResult(token, target.sandboxId);
    // A platform admin whose session did not pass TOTP (CASA ASVS 3.3.1).
    if ('refusal' in authenticated && authenticated.refusal === 'admin_mfa_required') return c.json(adminMfaRequiredBody(), 403);
    if (!('principal' in authenticated)) return c.json({ error: 'Unauthorized' }, 401);
    const { principal } = authenticated;
    c.header('Cache-Control', 'no-store');
    return c.json({ ticket: mintWsTicket(principal, target.sandboxId, target.port), expires_in: WS_TICKET_TTL_SECONDS }, 200);
  },
);
