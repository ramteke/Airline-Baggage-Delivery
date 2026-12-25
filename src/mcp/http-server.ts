import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { createMcpServer, startNotificationDispatcher } from "./server.js";

const port = Number(process.env.GATECARRY_MCP_HTTP_PORT ?? 1456);
const endpointPath = "/mcp";

function isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address?.startsWith("::ffff:127.") === true;
}

function isAllowedOrigin(value: string): boolean {
  try {
    const origin = new URL(value);
    return origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  } catch {
    return false;
  }
}

function reject(response: ServerResponse, status: number, message: string): void {
  const body = JSON.stringify({ error: message });
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store"
  });
  response.end(body);
}

async function writeWebResponse(webResponse: Response, response: ServerResponse): Promise<void> {
  response.writeHead(webResponse.status, Object.fromEntries(webResponse.headers.entries()));
  if (!webResponse.body) {
    response.end();
    return;
  }
  await pipeline(Readable.fromWeb(webResponse.body as import("node:stream/web").ReadableStream), response);
}

function createWebRequest(request: IncomingMessage): Request {
  const host = request.headers.host ?? "127.0.0.1:" + port;
  const url = new URL(request.url ?? endpointPath, "http://" + host);
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(", "));
  }
  const method = request.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  const init = {
    method,
    headers,
    ...(hasBody ? { body: Readable.toWeb(request) as ReadableStream<Uint8Array>, duplex: "half" as const } : {})
  };
  return new Request(url, init as RequestInit);
}

type McpSession = {
  mcp: ReturnType<typeof createMcpServer>;
  transport: WebStandardStreamableHTTPServerTransport;
};
const sessions = new Map<string, McpSession>();
const notificationDispatcher = startNotificationDispatcher();

async function createSession(): Promise<McpSession> {
  const mcp = createMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    enableJsonResponse: true,
    maxRequestBodySize: 1_000_000
  });
  await mcp.connect(transport);
  return { mcp, transport };
}

const httpServer = createServer(async (request, response) => {
  if (!isLoopbackAddress(request.socket.remoteAddress)) {
    reject(response, 403, "The MCP endpoint only accepts loopback connections.");
    return;
  }
  if (new URL(request.url ?? "/", "http://localhost").pathname !== endpointPath) {
    reject(response, 404, "MCP endpoint not found.");
    return;
  }

  const host = (request.headers.host ?? "").toLowerCase();
  const allowedHosts = new Set(["127.0.0.1:" + port, "localhost:" + port, "[::1]:" + port]);
  if (!allowedHosts.has(host)) {
    reject(response, 421, "MCP endpoint host must be localhost.");
    return;
  }
  const origin = request.headers.origin;
  if (origin && !isAllowedOrigin(origin)) {
    reject(response, 403, "MCP endpoint origin must be localhost.");
    return;
  }

  const sessionId = request.headers["mcp-session-id"];
  let session: McpSession | undefined;
  let newSession = false;
  if (typeof sessionId === "string") {
    session = sessions.get(sessionId);
    if (!session) {
      reject(response, 404, "MCP session not found. Start a new MCP connection.");
      return;
    }
  } else {
    session = await createSession();
    newSession = true;
  }

  try {
    const webRequest = createWebRequest(request);
    const webResponse = await session.transport.handleRequest(webRequest);
    const establishedSessionId = session.transport.sessionId;
    if (establishedSessionId && !sessions.has(establishedSessionId)) {
      sessions.set(establishedSessionId, session);
      session.transport.onclose = () => { sessions.delete(establishedSessionId); };
    }
    await writeWebResponse(webResponse, response);
  } catch (error) {
    if (newSession) {
      try { await session.transport.close(); } catch { /* clean up the failed initialization session */ }
      try { await session.mcp.close(); } catch { /* clean up the failed initialization session */ }
    }
    if (!response.headersSent) reject(response, 500, error instanceof Error ? error.message : "MCP request failed.");
    else response.destroy(error instanceof Error ? error : undefined);
  }
});

httpServer.listen(port, "127.0.0.1", () => {
  console.error("GateCarry Streamable HTTP MCP endpoint listening at http://127.0.0.1:" + port + endpointPath);
});

async function shutdown(): Promise<void> {
  notificationDispatcher();
  httpServer.close();
  await Promise.all([...sessions.values()].map(async session => {
    try { await session.transport.close(); } catch { /* continue closing other MCP sessions */ }
    try { await session.mcp.close(); } catch { /* continue closing other MCP sessions */ }
  }));
  sessions.clear();
  process.exit(0);
}

process.on("SIGINT", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });
