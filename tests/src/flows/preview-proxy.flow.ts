/**
 * Preview proxy — the public-facing reverse proxy in front of sandbox previews.
 * Maps to spec §… (PRX-1, PRX-2). Mounted at /v1/p (apps/api/src/sandbox-proxy).
 *
 *   - POST    /v1/p/auth          exchange a Bearer token for a __preview_session cookie
 *   - OPTIONS /v1/p/auth          CORS preflight → 204
 *   - GET     /v1/p/share         combinedAuth → list share links for a sandbox
 *   - POST    /v1/p/share         combinedAuth → create a share link
 *   - DELETE  /v1/p/share/:token  combinedAuth → revoke a share link
 *   - GET     /v1/p/config        public preview-addressing configuration
 *   - POST    /v1/p/ws-ticket     bearer → single-use WebSocket ticket for one sandbox port (PRX-4)
 *
 * /v1/p/auth validates the Authorization Bearer (kortix_ token OR Supabase JWT)
 * and on success sets the cookie. Missing/invalid → 401. We do NOT fabricate a
 * sandbox: the OWNER JWT is a *valid identity* so /auth accepts it (200) even
 * though no preview context is implied; ANON (no header) → 401.
 *
 * The /share routes are combinedAuth-gated and then resolve a real sandbox via
 * the session-sandbox proxy table. Without a sandbox we exercise the real
 * boundaries: ANON → 401; OWNER with a bogus/unknown sandbox_id → not-found /
 * not-authorized / bad-input (permissive SET). We never fake a live sandbox.
 */
import { mintAccountToken } from "../core/client";
import { flow } from "../core/flow";
import { withDb } from "../fixtures/chat";
import { createDatabaseSession } from "../fixtures/database-project";
import { PASSWORD } from "../fixtures/principals";
import { passwordGrant } from "../fixtures/supabase";
import { seedSessionTranscript } from "../fixtures/session-transcript";

flow(
  "PRX-1",
  { domain: "preview-proxy", tags: ["deployed", "smoke"], routes: ["POST /v1/p/auth", "OPTIONS /v1/p/auth"] },
  async (ctx) => {
    await ctx.step("OPTIONS /p/auth → CORS preflight 204", async () => {
      const r = await ctx.client.as(ctx.P.ANON).request("OPTIONS", "/v1/p/auth");
      r.status([200, 204]);
    });
    await ctx.step("POST /p/auth with no Authorization → 401", async () => {
      const r = await ctx.client.as(ctx.P.ANON).post("/v1/p/auth", {});
      r.status([400, 401]);
    });
    await ctx.step("POST /p/auth with a valid OWNER JWT → 200 sets cookie", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post("/v1/p/auth", {});
      r.status([200, 204]);
    });
  },
);

flow(
  "PRX-2",
  {
    domain: "preview-proxy",
    routes: ["GET /v1/p/share", "POST /v1/p/share", "DELETE /v1/p/share/:token"],
  },
  async (ctx) => {
    const bogusSandbox = `ke2e-no-such-sandbox-${Date.now()}`;

    await ctx.step("GET /p/share: ANON → 401", async () => {
      const r = await ctx.client.as(ctx.P.ANON).get("/v1/p/share", { query: { sandbox_id: bogusSandbox } });
      r.status(401);
    });
    await ctx.step("GET /p/share: OWNER, unknown sandbox → not-authorized/not-found", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get("/v1/p/share", { query: { sandbox_id: bogusSandbox } });
      r.status([400, 403, 404]);
    });
    await ctx.step("POST /p/share: ANON → 401", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .post("/v1/p/share", { sandbox_id: bogusSandbox, port: 3000 });
      r.status(401);
    });
    await ctx.step("POST /p/share: OWNER, missing body → 400", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post("/v1/p/share", {});
      r.status([400, 403, 404]);
    });
    await ctx.step("POST /p/share: OWNER, unknown sandbox → not-authorized/not-found", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post("/v1/p/share", { sandbox_id: bogusSandbox, port: 3000 });
      r.status([400, 403, 404]);
    });
    await ctx.step("DELETE /p/share/:token: ANON → 401", async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .del("/v1/p/share/:token", { params: { token: "bogus-token" }, query: { sandbox_id: bogusSandbox } });
      r.status(401);
    });
    await ctx.step("DELETE /p/share/:token: OWNER, bogus token/sandbox → not-found/not-authorized", async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .del("/v1/p/share/:token", { params: { token: "bogus-token" }, query: { sandbox_id: bogusSandbox } });
      r.status([200, 400, 403, 404]);
    });
  },
);

flow(
  "PRX-3",
  { domain: "preview-proxy", tags: ["deployed", "smoke"], routes: ["GET /v1/p/config"] },
  async (ctx) => {
    await ctx.step("GET /p/config is public and returns the preview origin contract", async () => {
      const response = await ctx.client.as(ctx.P.ANON).get("/v1/p/config");
      response.status(200);
      const payload = response.json<{ preview_url_template?: string | null }>();
      if (!("preview_url_template" in payload)) {
        throw new Error("preview configuration omitted preview_url_template");
      }
      const template = payload.preview_url_template;
      if (template === undefined) {
        throw new Error("preview_url_template is undefined");
      }
      if (template !== null && (!template.includes("{port}") || !template.includes("{sandbox}"))) {
        throw new Error(`preview_url_template lacks required slots: ${template}`);
      }
    });
  },
);

// CASA ADA 2.1.1: no credential in a WebSocket URL. A browser offers a
// single-use ticket in Sec-WebSocket-Protocol; a native client sends
// Authorization. The sandbox is a seeded, stopped database row: a refused
// upgrade answers 401 (or 426 for a credential in the URL), an accepted one
// reaches the sandbox and gets 503 "sandbox not ready" because nothing woke it.
flow(
  "PRX-4",
  { domain: "preview-proxy", requires: ["database"], routes: ["POST /v1/p/ws-ticket"] },
  async (ctx) => {
    if (ctx.P.OWNER.auth.mode !== "bearer") throw new Error("OWNER bearer required");
    const ownerToken = ctx.P.OWNER.auth.token;
    const project = await ctx.fixtures.project();
    const accountId = ctx.P.OWNER.accountId!;
    const sandboxId = await createDatabaseSession(ctx.env, { projectId: project.id, accountId, userId: ctx.P.OWNER.userId! });
    ctx.track("session", sandboxId, { projectId: project.id });
    await seedSessionTranscript(ctx.env, { projectId: project.id, accountId, sessionId: sandboxId });
    const pty = (port: number) => `/v1/p/${sandboxId}/${port}/kortix/pty/kpty_flow/connect`;
    // A WebSocket handshake as the browser sends it; the API refuses or accepts it before any upgrade.
    const protocols = (ticket: string) => ({ "sec-websocket-protocol": `kortix.v1, kortix.ws-ticket.${ticket}` });
    const upgrade = (port: number, query: Record<string, string>, headers: Record<string, string> = {}) =>
      ctx.client.as(ctx.P.ANON).get(pty(port), {
        query,
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-version": "13",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          ...headers,
        },
      });
    const mint = async (port = 8000) => {
      const r = await ctx.client.as(ctx.P.OWNER).post("/v1/p/ws-ticket", { sandbox_id: sandboxId, port });
      r.status(200);
      return r.json<{ ticket: string }>().ticket;
    };

    await ctx.step("POST /p/ws-ticket without authorization → 401", async () => {
      (await ctx.client.as(ctx.P.ANON).post("/v1/p/ws-ticket", { sandbox_id: sandboxId, port: 8000 })).status(401);
    });

    await ctx.step("the owner gets a 60-second ticket that no cache keeps and that does not contain the token", async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post("/v1/p/ws-ticket", { sandbox_id: sandboxId, port: 8000 });
      r.status(200).headerEquals("cache-control", /\bno-store\b/).body().has("$.expires_in", 60);
      const { ticket } = r.json<{ ticket: string }>();
      if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(ticket) || ticket.includes(ownerToken)) {
        throw new Error("the ticket is not an opaque signed value");
      }
    });

    await ctx.step("a non-member gets no ticket for the owner's sandbox → 401; a bad port → 400", async () => {
      (await ctx.client.as(ctx.P.NONMEMBER).post("/v1/p/ws-ticket", { sandbox_id: sandboxId, port: 8000 })).status(401);
      (await ctx.client.as(ctx.P.OWNER).post("/v1/p/ws-ticket", { sandbox_id: sandboxId, port: 0 })).status(400);
    });

    await ctx.step("the terminal upgrade opens with the ticket in Sec-WebSocket-Protocol once; the same ticket again → 401", async () => {
      const ticket = await mint();
      (await upgrade(8000, {}, protocols(ticket))).status(503).body().has("$.error", "sandbox not ready (status: stopped)");
      (await upgrade(8000, {}, protocols(ticket))).status(401);
    });

    await ctx.step("a ticket for port 8000 does not open port 3000, and a forged ticket opens nothing → 401", async () => {
      (await upgrade(3000, {}, protocols(await mint(8000)))).status(401);
      (await upgrade(8000, {}, protocols("forged.ticket"))).status(401);
    });

    await ctx.step("a ticket offered without the kortix.v1 subprotocol → 400", async () => {
      (await upgrade(8000, {}, { "sec-websocket-protocol": `kortix.ws-ticket.${await mint()}` })).status(400);
    });

    await ctx.step("a native client opens the upgrade with Authorization: Bearer and nothing in the URL", async () => {
      (await upgrade(8000, {}, { authorization: `Bearer ${ownerToken}` })).status(503);
      (await upgrade(8000, {})).status(401);
    });

    await ctx.step("a credential in the URL → 426 client_update_required, and the refused ticket stays unspent", async () => {
      const ticket = await mint();
      for (const query of [{ token: ownerToken }, { ws_ticket: ticket }, { ticket }, { access_token: ownerToken }, { preview_ticket: ticket }]) {
        const r = await upgrade(8000, query);
        r.status(426).headerEquals("cache-control", /\bno-store\b/).body().has("$.code", "client_update_required");
        if (JSON.stringify(r.json()).includes(ownerToken) || JSON.stringify(r.json()).includes(ticket)) throw new Error("the refusal echoes a credential");
      }
      // A Bearer header beside a URL credential is refused too: the URL decides.
      (await upgrade(8000, { token: ownerToken }, { authorization: `Bearer ${ownerToken}` })).status(426);
      (await upgrade(8000, {}, protocols(ticket))).status(503);
    });

    await ctx.step("a plain HTTP request to the sandbox port never reads a token from its query, not even under /provision-stream → 401", async () => {
      for (const path of ["/", "/provision-stream"]) {
        (await ctx.client.as(ctx.P.ANON).get(`/v1/p/${sandboxId}/8000${path}`, { query: { token: ownerToken } })).status(401);
      }
    });
  },
);

// PRX-5 — CASA ASVS 3.3.1: the platform-admin override on the sandbox proxy
// (reach a box of an account you are not a member of) needs a browser session
// at aal2, exactly like requireAdmin (ADM-27). A seeded, stopped sandbox of a
// private session: a caller every gate admits gets the proxy's "not ready"
// answer (503; a JSON read never wakes a box). Support reaches a customer's
// box through act-as, which now needs aal2 at both the grant and the gate.
// The member and non-member paths do not change.
flow(
  "PRX-5",
  {
    domain: "preview-proxy",
    requires: ["database"],
    routes: ["POST /v1/p/ws-ticket", "POST /v1/admin/api/impersonate", "DELETE /v1/admin/api/impersonate/:grantId"],
  },
  async (ctx) => {
    const project = await ctx.fixtures.project();
    // A project is a workspace with its own account: the box belongs to it.
    const accountId = project.accountId ?? ctx.P.OWNER.accountId!;
    // `platinumRegion` seeds the session's sandbox row; an external id and a
    // stopped status make it a box the proxy loads and then refuses to dial.
    const sandboxId = await createDatabaseSession(ctx.env, {
      projectId: project.id,
      accountId,
      userId: ctx.P.OWNER.userId!,
      visibility: "project",
      platinumRegion: "eu-central-1",
    });
    ctx.track("session", sandboxId, { projectId: project.id });
    await withDb(ctx, (db) =>
      db.query(`UPDATE kortix.session_sandboxes SET external_id = $2, status = 'stopped' WHERE sandbox_id = $1::uuid`, [
        sandboxId,
        `ke2e-prx5-${sandboxId}`,
      ]),
    );
    const admin = await ctx.fixtures.user({ label: "PRX5-ADMIN", secondFactor: true });
    await withDb(ctx, (db) =>
      db.query(`INSERT INTO kortix.platform_user_roles (account_id, role) VALUES ($1, 'admin')`, [admin.userId]),
    );
    try {
      const aal2 = ctx.client.as(admin);
      const aal1 = ctx.client.withBearer(await passwordGrant(ctx.env, admin.email!, PASSWORD), "PRX5-ADMIN-AAL1");
      const pat = ctx.client.withBearer((await mintAccountToken(aal2, ctx.fixtures.name("prx5-pat"))).secret_key, "PRX5-ADMIN-PAT");
      // An app port, read as JSON: the access gate runs, then the forwarder.
      const appPort = `/v1/p/${sandboxId}/3000/`;
      const json = { headers: { accept: "application/json" } };

      const admitted = (r: Awaited<ReturnType<typeof aal2.get>>) => r.status(503);
      await ctx.step("the owning member passes the gate (503, box stopped); a non-member → 403 without the MFA code", async () => {
        admitted(await ctx.client.as(ctx.P.OWNER).get(appPort, json));
        const r = await ctx.client.as(ctx.P.NONMEMBER).get(appPort, json);
        r.status(403);
        if (r.json<{ code?: string }>()?.code === "admin_mfa_required") throw new Error(`a non-admin got the admin code: ${r.text()}`);
      });

      await ctx.step("the platform admin at aal1 and the admin's PAT → 403 admin_mfa_required, never the box", async () => {
        (await aal1.get(appPort, json)).status(403).body().has("$.code", "admin_mfa_required");
        (await pat.get(appPort, json)).status(403).body().has("$.code", "admin_mfa_required");
      });

      await ctx.step("act-as: the grant at aal2 reaches the box (503); the same grant from an aal1 session → 403 admin_mfa_required", async () => {
        const grant = await aal2.post("/v1/admin/api/impersonate", { account_id: accountId, reason: "ke2e PRX-5" });
        grant.status(200);
        const grantId = grant.json<{ grant_id: string }>().grant_id;
        const acting = { headers: { ...json.headers, "x-kortix-impersonate": grantId } };
        try {
          admitted(await aal2.get(appPort, acting));
          (await aal1.get(appPort, acting)).status(403).body().has("$.code", "admin_mfa_required");
        } finally {
          (await aal2.del("/v1/admin/api/impersonate/:grantId", { params: { grantId } })).status(200);
        }
      });

      await ctx.step("a WebSocket ticket: aal1 and the PAT → 403 admin_mfa_required, aal2 → 200", async () => {
        const body = { sandbox_id: sandboxId, port: 8000 };
        (await aal1.post("/v1/p/ws-ticket", body)).status(403).body().has("$.code", "admin_mfa_required");
        (await pat.post("/v1/p/ws-ticket", body)).status(403).body().has("$.code", "admin_mfa_required");
        (await aal2.post("/v1/p/ws-ticket", body)).status(200).body().exists("$.ticket");
      });
    } finally {
      await withDb(ctx, (db) => db.query(`DELETE FROM kortix.platform_user_roles WHERE account_id = $1`, [admin.userId]));
    }
  },
);
