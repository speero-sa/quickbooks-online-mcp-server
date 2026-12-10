// Cloudflare Worker + Container host for Intuit's QuickBooks Online MCP server.
//
//   POST /mcp             MCP Streamable HTTP endpoint (Authorization: Bearer MCP_AUTH_TOKEN)
//   GET  /oauth/start     one-time QuickBooks authorization (?key=MCP_AUTH_TOKEN)
//   GET  /oauth/callback  Intuit redirect target; stores refresh token + realm ID
//   GET  /status          connection status, no secrets
//   GET  /, /disconnect   launch and disconnect pages for Intuit's app settings
//
// One container instance ("default") holds one QuickBooks company. Its Durable
// Object storage keeps the latest refresh token, which Intuit rotates.

import { Container, getContainer } from "@cloudflare/containers";

interface Env {
  QBO: DurableObjectNamespace<QboContainer>;
  MCP_AUTH_TOKEN: string;
  QUICKBOOKS_CLIENT_ID: string;
  QUICKBOOKS_CLIENT_SECRET: string;
  QUICKBOOKS_ENVIRONMENT?: string; // "sandbox" | "production"
  QUICKBOOKS_REFRESH_TOKEN?: string; // optional seed, if you ran `npm run auth` elsewhere
  QUICKBOOKS_REALM_ID?: string; // optional seed
  QUICKBOOKS_DISABLE_WRITE?: string;
  QUICKBOOKS_DISABLE_UPDATE?: string;
  QUICKBOOKS_DISABLE_DELETE?: string;
}

const TOKEN_HEADER = "x-qbo-refresh-token";
const INTUIT_AUTHORIZE = "https://appcenter.intuit.com/connect/oauth2";
const INTUIT_TOKEN = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const SCOPE = "com.intuit.quickbooks.accounting";

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function bearer(req: Request): string {
  const h = req.headers.get("authorization") || "";
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
}

function html(status: number, title: string, body: string): Response {
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
      `<body style="font:16px system-ui;max-width:560px;margin:64px auto;padding:0 16px">` +
      `<h1 style="font-size:22px">${title}</h1><p>${body}</p></body>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } }
  );
}

export class QboContainer extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = "15m";

  // Pick the refresh token to start the container with. A new seed secret
  // (wrangler secret put QUICKBOOKS_REFRESH_TOKEN) wins over the stored value;
  // otherwise the stored value, which follows Intuit's rotations, wins.
  private async credentials(): Promise<{ refreshToken?: string; realmId?: string }> {
    const s = this.ctx.storage;
    const seed = this.env.QUICKBOOKS_REFRESH_TOKEN?.trim();
    const lastSeed = await s.get<string>("seed");
    if (seed && seed !== lastSeed) {
      await s.put({
        seed,
        refresh_token: seed,
        ...(this.env.QUICKBOOKS_REALM_ID ? { realm_id: this.env.QUICKBOOKS_REALM_ID.trim() } : {}),
      });
    }
    return {
      refreshToken: await s.get<string>("refresh_token"),
      realmId: (await s.get<string>("realm_id")) || this.env.QUICKBOOKS_REALM_ID?.trim(),
    };
  }

  private async containerEnv(): Promise<Record<string, string>> {
    const { refreshToken, realmId } = await this.credentials();
    const env: Record<string, string> = {
      QUICKBOOKS_CLIENT_ID: this.env.QUICKBOOKS_CLIENT_ID,
      QUICKBOOKS_CLIENT_SECRET: this.env.QUICKBOOKS_CLIENT_SECRET,
      QUICKBOOKS_ENVIRONMENT: this.env.QUICKBOOKS_ENVIRONMENT || "sandbox",
      QUICKBOOKS_TOKEN_STORE_PATH: "/data/qbo.env",
    };
    if (refreshToken) env.QUICKBOOKS_REFRESH_TOKEN = refreshToken;
    if (realmId) env.QUICKBOOKS_REALM_ID = realmId;
    for (const k of ["QUICKBOOKS_DISABLE_WRITE", "QUICKBOOKS_DISABLE_UPDATE", "QUICKBOOKS_DISABLE_DELETE"] as const) {
      if (this.env[k]) env[k] = this.env[k]!;
    }
    return env;
  }

  private async restart(): Promise<void> {
    if (this.ctx.container?.running) await this.stop();
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/oauth/start") return this.oauthStart(url);
    if (url.pathname === "/oauth/callback") return this.oauthCallback(url);
    if (url.pathname === "/status") {
      const { refreshToken, realmId } = await this.credentials();
      return Response.json({
        connected: Boolean(refreshToken && realmId),
        environment: this.env.QUICKBOOKS_ENVIRONMENT || "sandbox",
        container: this.ctx.container?.running ? "running" : "stopped",
      });
    }

    // Seed changed since the container started? Restart it with the new token.
    const before = await this.ctx.storage.get<string>("seed");
    this.envVars = await this.containerEnv();
    if (before !== (await this.ctx.storage.get<string>("seed"))) await this.restart();

    const upstream = await this.containerFetch(request);

    // Persist a rotated refresh token, then strip it from the response.
    const rotated = upstream.headers.get(TOKEN_HEADER);
    if (rotated && rotated !== (await this.ctx.storage.get<string>("refresh_token"))) {
      await this.ctx.storage.put("refresh_token", rotated);
    }
    const headers = new Headers(upstream.headers);
    headers.delete(TOKEN_HEADER);
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
  }

  private redirectUri(url: URL): string {
    return `${url.origin}/oauth/callback`;
  }

  private async oauthStart(url: URL): Promise<Response> {
    const state = crypto.randomUUID();
    await this.ctx.storage.put(`state:${state}`, Date.now());
    const auth = new URL(INTUIT_AUTHORIZE);
    auth.searchParams.set("client_id", this.env.QUICKBOOKS_CLIENT_ID);
    auth.searchParams.set("response_type", "code");
    auth.searchParams.set("scope", SCOPE);
    auth.searchParams.set("redirect_uri", this.redirectUri(url));
    auth.searchParams.set("state", state);
    return Response.redirect(auth.toString(), 302);
  }

  private async oauthCallback(url: URL): Promise<Response> {
    const state = url.searchParams.get("state") || "";
    const code = url.searchParams.get("code");
    const realmId = url.searchParams.get("realmId");
    const issued = await this.ctx.storage.get<number>(`state:${state}`);
    if (state) await this.ctx.storage.delete(`state:${state}`);
    if (!issued || Date.now() - issued > 10 * 60 * 1000) {
      return html(400, "Link expired", "Start again from /oauth/start.");
    }
    if (url.searchParams.get("error") || !code || !realmId) {
      return html(400, "Authorization cancelled", "QuickBooks did not return an authorization code.");
    }

    const basic = btoa(`${this.env.QUICKBOOKS_CLIENT_ID}:${this.env.QUICKBOOKS_CLIENT_SECRET}`);
    const resp = await fetch(INTUIT_TOKEN, {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.redirectUri(url),
      }),
    });
    if (!resp.ok) {
      console.error("Intuit token exchange failed", resp.status, await resp.text());
      return html(502, "Token exchange failed", `Intuit answered HTTP ${resp.status}. Check the client ID, secret and redirect URI.`);
    }
    const tokens = (await resp.json()) as { refresh_token?: string };
    if (!tokens.refresh_token) return html(502, "Token exchange failed", "Intuit returned no refresh token.");

    await this.ctx.storage.put({ refresh_token: tokens.refresh_token, realm_id: realmId });
    await this.restart();
    return html(200, "QuickBooks connected", `Company (realm ${realmId}) is connected. You can close this tab.`);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const stub = getContainer(env.QBO, "default");

    switch (url.pathname) {
      case "/":
        // Intuit "Launch URL": where users land when they open the app from QuickBooks.
        return html(
          200,
          "Speero QuickBooks connector",
          "This service gives Speero's AI tools read-only access to the connected QuickBooks Online company " +
            "through the Model Context Protocol. It is used internally by Speero staff via Speero's Cloudflare MCP portal."
        );
      case "/disconnect":
        // Intuit "Disconnect URL": shown after the app is disconnected from QuickBooks.
        // Intuit revokes the tokens itself; nothing here changes stored state.
        return html(
          200,
          "QuickBooks disconnected",
          "The Speero QuickBooks connector no longer has access to this company. " +
            "An administrator can reconnect it at any time."
        );
      case "/status":
      case "/oauth/callback":
        return stub.fetch(request);
      case "/oauth/start": {
        const key = url.searchParams.get("key") || "";
        if (!env.MCP_AUTH_TOKEN || !timingSafeEqual(key, env.MCP_AUTH_TOKEN)) {
          return html(401, "Not authorized", "Add ?key=&lt;MCP_AUTH_TOKEN&gt; to this URL.");
        }
        return stub.fetch(request);
      }
      case "/mcp": {
        if (!env.MCP_AUTH_TOKEN || !timingSafeEqual(bearer(request), env.MCP_AUTH_TOKEN)) {
          return Response.json(
            { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null },
            { status: 401, headers: { "www-authenticate": "Bearer" } }
          );
        }
        return stub.fetch(request);
      }
      default:
        return new Response("Not found", { status: 404 });
    }
  },
} satisfies ExportedHandler<Env>;
