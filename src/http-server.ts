// HTTP entry point for the Intuit QuickBooks Online MCP server.
//
// Upstream only speaks stdio. This file serves the same 145 tools over MCP
// Streamable HTTP (stateless, JSON responses) on port 8080 so a Cloudflare
// Worker can front it and Cloudflare's MCP server portal can reach it.
//
// Token handling: the upstream client rotates the QuickBooks refresh token and
// writes the new value to QUICKBOOKS_TOKEN_STORE_PATH. Container disks are
// ephemeral, so every response carries the token currently on disk in the
// x-qbo-refresh-token header; the Worker stores it durably and strips the
// header before anything leaves Cloudflare.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

const PORT = Number(process.env.PORT || 8080);
const STORE = process.env.QUICKBOOKS_TOKEN_STORE_PATH || "/data/qbo.env";
const TOKEN_HEADER = "x-qbo-refresh-token";

// Seed the token store from the env the Worker started us with. Must happen
// before the upstream client module is imported: it reads the store on load.
function seedTokenStore(): void {
  fs.mkdirSync(path.dirname(STORE), { recursive: true });
  const keys = [
    "QUICKBOOKS_CLIENT_ID",
    "QUICKBOOKS_CLIENT_SECRET",
    "QUICKBOOKS_ENVIRONMENT",
    "QUICKBOOKS_REFRESH_TOKEN",
    "QUICKBOOKS_REALM_ID",
  ];
  const lines = keys
    .filter((k) => process.env[k])
    .map((k) => `${k}=${process.env[k]}`);
  fs.writeFileSync(STORE, lines.join("\n") + "\n", { mode: 0o600 });
}

function currentRefreshToken(): string | undefined {
  try {
    return dotenv.parse(fs.readFileSync(STORE)).QUICKBOOKS_REFRESH_TOKEN?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 10 * 1024 * 1024) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

async function main(): Promise<void> {
  if (!process.env.QUICKBOOKS_CLIENT_ID || !process.env.QUICKBOOKS_CLIENT_SECRET) {
    console.error("[http] QUICKBOOKS_CLIENT_ID and QUICKBOOKS_CLIENT_SECRET are required");
    process.exit(1);
  }
  seedTokenStore();

  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { StreamableHTTPServerTransport } = await import(
    "@modelcontextprotocol/sdk/server/streamableHttp.js"
  );
  const { registerAllTools } = await import("./register-all.js");

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://localhost");

    if (url.pathname === "/healthz") {
      return sendJson(res, 200, {
        ok: true,
        authorized: Boolean(currentRefreshToken() && process.env.QUICKBOOKS_REALM_ID),
      });
    }

    if (url.pathname !== "/mcp") return sendJson(res, 404, { error: "Not found" });

    // Stateless server: no sessions, so no SSE stream (GET) or session teardown (DELETE).
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return sendJson(res, 405, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed" },
        id: null,
      });
    }

    // Without a refresh token the upstream client would try to open a local
    // browser for OAuth, which can never complete inside a container.
    if (!currentRefreshToken() || !process.env.QUICKBOOKS_REALM_ID) {
      return sendJson(res, 503, {
        jsonrpc: "2.0",
        error: {
          code: -32001,
          message: "QuickBooks is not connected yet. Visit /oauth/start on this server to authorize.",
        },
        id: null,
      });
    }

    let body: unknown;
    try {
      body = await readBody(req);
    } catch (err) {
      return sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: (err as Error).message },
        id: null,
      });
    }

    // Attach the token on disk at the moment the response is written. With
    // JSON responses that is after the tool call has finished, so a rotation
    // performed during the call is captured.
    const writeHead = res.writeHead.bind(res) as (...a: unknown[]) => http.ServerResponse;
    (res as unknown as { writeHead: (...a: unknown[]) => http.ServerResponse }).writeHead = (
      ...args: unknown[]
    ) => {
      const token = currentRefreshToken();
      if (token && !res.headersSent) res.setHeader(TOKEN_HEADER, token);
      return writeHead(...args);
    };

    const mcp = new McpServer(
      { name: "QuickBooks Online MCP Server", version: "1.0.0" },
      { capabilities: { tools: {} } }
    );
    registerAllTools(mcp);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      transport.close().catch(() => {});
      mcp.close().catch(() => {});
    });

    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      console.error("[http] request failed:", err);
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.error(`[http] QuickBooks MCP listening on :${PORT}/mcp`);
  });
}

main().catch((err) => {
  console.error("[http] fatal:", err);
  process.exit(1);
});
