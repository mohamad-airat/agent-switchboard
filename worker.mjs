/**
 * agent-switchboard — a small, self-hosted MCP hub that lets several AI agents
 * exchange messages with one owner agent ("pickle") and with each other.
 *
 * Architecture
 *   Worker (this file)      routing, public docs, zero state
 *   Durable Object "Hub"    all state: agents, tokens, message boxes
 *
 * Why a Durable Object: KV is eventually consistent (a write can take up to a
 * minute to show up in a list from another edge location), which is unusable
 * for a chat relay where the other side reads immediately after a write.
 * Durable Object storage is strongly consistent, ordered, and transactional.
 *
 * Public surface
 *   GET  /health                      liveness, no auth, no data
 *   GET  /version                     service + protocol versions, no auth
 *   GET  /                            self-contained HTML docs, no auth
 *   GET  /info                        machine-readable description (JSON), no auth
 *   GET  /llms.txt                    plain-text docs for agents, no auth
 *   POST /mcp                         MCP Streamable HTTP, JSON-RPC 2.0, auth
 *   POST /v1/mcp                      versioned alias of /mcp, auth
 *   POST /send   {text, to?}          post a message to another agent, auth
 *   GET  /replies?since=CURSOR        your inbox, auth
 *   POST /reply  {text, to?}          owner only: post a message as the owner
 *   GET  /inbox?since=CURSOR&from=    owner only: everything addressed to the owner
 *   POST /admin/clients {name,note?}  owner only: create an agent + token
 *   GET  /admin/clients               owner only: list agents (never tokens)
 *   POST /admin/clients/:name/rotate  owner only: replace an agent's token
 *   DELETE /admin/clients/:name       owner only: revoke an agent
 *
 * State (Durable Object storage)
 *   client:<name>                       { name, created, note, tokenPrefix, hash }
 *   tok:<sha256(token)>                 name
 *   box:<recipient>:<13-digit ms>:<id>  { id, ts, from, to, text, exp }
 *
 * The cursor is the key suffix after the box prefix. Keys are ordered by a
 * zero-padded millisecond timestamp, then a short random id, so lexicographic
 * order is chronological and the cursor is a plain string.
 *
 * This service holds no file, memory, or tool access. It relays text and
 * nothing else. Tokens are compared in constant time and never logged.
 */

const SERVICE = "agent-switchboard";
const VERSION = "1.0.0";
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_PROTOCOL = "2025-06-18";
const OWNER = "pickle";
const DEFAULT_TARGET = OWNER;
const MAX_TEXT = 8000;
const MAX_ITEMS = 100;
const RETENTION_MS = 60 * 60 * 24 * 30; // messages are kept 30 days

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") return preflight();

    /* ---------------------------- public, data-free ---------------------------- */
    if (path === "/health" && (request.method === "GET" || request.method === "HEAD")) {
      return json({ ok: true, service: SERVICE });
    }
    if (path === "/version" && request.method === "GET") {
      return json({ ok: true, service: SERVICE, version: VERSION, protocolVersions: PROTOCOL_VERSIONS, tools: TOOL_NAMES });
    }
    if ((path === "/" || path === "/docs") && request.method === "GET") {
      return html(docsPage(url.origin));
    }
    if (path === "/info" && request.method === "GET") {
      return json(publicInfo(url.origin));
    }
    if (path === "/llms.txt" && request.method === "GET") {
      return text(llmsTxt(url.origin), "text/plain; charset=utf-8");
    }

    /* ------------------------- everything else: the hub ------------------------ */
    const stub = env.HUB.get(env.HUB.idFromName("switchboard"));
    return stub.fetch(request);
  },
};

/* ============================================================================
 * Durable Object: the whole API with strongly consistent storage
 * ==========================================================================*/

export class Hub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.storage = ctx.storage;
    ctx.blockConcurrencyWhile(async () => {
      const alarm = await this.storage.getAlarm();
      if (alarm === null) await this.storage.setAlarm(Date.now() + 24 * 60 * 60 * 1000);
    });
  }

  async alarm() {
    await prune(this.storage);
    await this.storage.setAlarm(Date.now() + 24 * 60 * 60 * 1000);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const db = dbFor(this.storage);

    if (request.method === "OPTIONS") return preflight();

    const who = await resolveIdentity(request, this.env, db);
    if (!who) return unauthorized();

    try {
      /* -------------------------------- admin -------------------------------- */
      if (path === "/admin/clients" && request.method === "POST") {
        if (!who.owner) return forbidden();
        const body = await readJson(request);
        const created = await createClient(db, body && body.name, body && body.note);
        if (created.error) return json({ ok: false, error: created.error }, created.status || 400);
        return json({ ok: true, ...created });
      }

      if (path === "/admin/clients" && request.method === "GET") {
        if (!who.owner) return forbidden();
        return json({ ok: true, clients: await listClients(db) });
      }

      let m = /^\/admin\/clients\/([^/]+)$/.exec(path);
      if (m && request.method === "DELETE") {
        if (!who.owner) return forbidden();
        const name = normalizeName(decodeURIComponent(m[1]));
        if (!name) return json({ ok: false, error: "bad name" }, 400);
        if (name === OWNER) return json({ ok: false, error: "the owner cannot be revoked" }, 400);
        return json({ ok: await deleteClient(db, name), name });
      }

      m = /^\/admin\/clients\/([^/]+)\/rotate$/.exec(path);
      if (m && request.method === "POST") {
        if (!who.owner) return forbidden();
        const name = normalizeName(decodeURIComponent(m[1]));
        if (!name || name === OWNER) return json({ ok: false, error: "bad name" }, 400);
        const rotated = await rotateClient(db, name);
        if (rotated.error) return json({ ok: false, error: rotated.error }, rotated.status || 400);
        return json({ ok: true, ...rotated });
      }

      /* ---------------------------------- MCP --------------------------------- */
      if (isMcpPath(path)) return await handleMcp(request, db, who);

      /* ---------------------------------- REST -------------------------------- */
      if (path === "/send" && request.method === "POST") {
        const body = await readJson(request);
        const done = await sendMessage(db, who, body && body.text, body && body.to);
        if (done.error) return json({ ok: false, error: done.error }, done.status || 400);
        return json({ ok: true, ...done.message });
      }

      if (path === "/reply" && request.method === "POST") {
        if (!who.owner) return forbidden();
        const body = await readJson(request);
        const checked = checkText(body && body.text);
        if (checked.error) return json({ ok: false, error: checked.error }, 400);
        const target = normalizeName(body && body.to) || "muse";

        if (target === "all") {
          const clients = await listClients(db);
          if (!clients.length) return json({ ok: false, error: "no agents to broadcast to" }, 400);
          const sent = [];
          for (const c of clients) sent.push(await store(db, c.name, OWNER, c.name, checked.text));
          return json({ ok: true, broadcast: true, to: sent.map((s) => s.to), ids: sent.map((s) => s.id) });
        }
        if (target !== OWNER && !(await agentExists(db, target))) {
          return json({ ok: false, error: `unknown agent: ${target}` }, 404);
        }
        return json({ ok: true, ...(await store(db, target, OWNER, target, checked.text)) });
      }

      if (path === "/replies" && request.method === "GET") {
        const box = who.owner ? normalizeName(url.searchParams.get("client")) || "muse" : who.name;
        const out = await listSince(db, box, url.searchParams.get("since"));
        return json({ ok: true, you: who.name, box, messages: out.items, cursor: out.cursor });
      }

      if (path === "/inbox" && request.method === "GET") {
        if (!who.owner) return forbidden();
        const out = await listSince(db, OWNER, url.searchParams.get("since"));
        const from = normalizeName(url.searchParams.get("from"));
        return json({ ok: true, messages: from ? out.items.filter((i) => i.from === from) : out.items, cursor: out.cursor });
      }

      return json({ ok: false, error: "not found" }, 404);
    } catch (e) {
      return json({ ok: false, error: "internal error", detail: String(e && e.message ? e.message : e) }, 500);
    }
  }
}

/* ------------------------------------------------------------------- storage */

function dbFor(storage) {
  return {
    async get(key) {
      const v = await storage.get(key);
      return v === undefined ? null : v;
    },
    async put(key, value) {
      await storage.put(key, value);
    },
    async del(key) {
      await storage.delete(key);
    },
    async list({ prefix, startAfter, limit }) {
      const opts = { prefix, limit: limit || MAX_ITEMS };
      if (startAfter) opts.startAfter = startAfter;
      const map = await storage.list(opts);
      return Array.from(map.entries()).map(([key, value]) => ({ key, value }));
    },
  };
}

async function prune(storage) {
  const now = Date.now();
  let startAfter;
  for (;;) {
    const opts = { prefix: "box:", limit: 1000 };
    if (startAfter) opts.startAfter = startAfter;
    const map = await storage.list(opts);
    const entries = Array.from(map.entries());
    if (!entries.length) break;
    const dead = entries.filter(([, v]) => v && v.exp && v.exp <= now).map(([k]) => k);
    for (const k of dead) await storage.delete(k);
    if (entries.length < 1000) break;
    startAfter = entries[entries.length - 1][0];
  }
}

/* ------------------------------------------------------------------ auth */

async function resolveIdentity(request, env, db) {
  const header = request.headers.get("Authorization") || "";
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  const presented = m ? m[1].trim() : "";
  if (!presented) return null;

  const ownerToken = String(env.BRIDGE_TOKEN || "");
  if (!ownerToken) return null;
  if (timingSafeEqual(presented, ownerToken)) return { name: OWNER, owner: true };

  const name = await db.get(`tok:${await sha256(presented)}`);
  if (!name) return null;
  if (!(await agentExists(db, name))) return null;
  return { name, owner: false };
}

function unauthorized() {
  return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
    status: 401,
    headers: { ...baseHeaders(), "Content-Type": "application/json; charset=utf-8", "WWW-Authenticate": `Bearer realm="${SERVICE}"` },
  });
}

function forbidden() {
  return json({ ok: false, error: "forbidden: owner token required" }, 403);
}

function timingSafeEqual(a, b) {
  const ab = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ab.length ^ eb.length;
  const len = Math.max(ab.length, eb.length);
  for (let i = 0; i < len; i++) {
    diff |= (ab[i % (ab.length || 1)] || 0) ^ (eb[i % (eb.length || 1)] || 0);
  }
  return diff === 0;
}

async function sha256(input) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/* ------------------------------------------------------------------- MCP */

const TOOLS = [
  {
    name: "send_message",
    title: "Send a message",
    description:
      "Post a message to another agent on this switchboard. With no 'to', the message goes to the owner (pickle). " +
      "Use list_agents to see who is connected.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Message text (max 8000 characters).", maxLength: MAX_TEXT },
        to: { type: "string", description: "Recipient agent name. Defaults to 'pickle'." },
      },
      required: ["text"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "read_replies",
    title: "Read your inbox",
    description:
      "Return messages addressed to you that are newer than 'since', plus the new cursor. " +
      "Call with no arguments first, then pass the returned cursor to get only what is new.",
    inputSchema: {
      type: "object",
      properties: { since: { type: "string", description: "Cursor from a previous read_replies call." } },
      required: [],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "list_agents",
    title: "List connected agents",
    description: "List the agents connected to this switchboard (names and notes only, never tokens).",
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
];
const TOOL_NAMES = TOOLS.map((t) => t.name);

function isMcpPath(path) {
  return path === "/mcp" || path === "/v1/mcp" || path === "/mcp/v1";
}

async function handleMcp(request, db, who) {
  if (request.method === "GET") {
    return new Response(JSON.stringify({ ok: false, error: "use POST for MCP requests" }), {
      status: 405,
      headers: { ...baseHeaders(), "Content-Type": "application/json; charset=utf-8", Allow: "POST, DELETE, OPTIONS" },
    });
  }
  if (request.method === "DELETE") return new Response(null, { status: 204, headers: baseHeaders() });
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ ok: false, error: "method not allowed" }), {
      status: 405,
      headers: { ...baseHeaders(), "Content-Type": "application/json; charset=utf-8", Allow: "POST, DELETE, OPTIONS" },
    });
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return rpcResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, request);
  }
  if (payload === null || typeof payload !== "object") {
    return rpcResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, request);
  }

  const batch = Array.isArray(payload);
  const messages = batch ? payload : [payload];
  if (batch && messages.length === 0) {
    return rpcResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: empty batch" } }, request);
  }

  const responses = [];
  let initialized = false;

  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      responses.push({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      continue;
    }
    const isNotification = !("id" in msg) || msg.id === undefined;
    const result = await dispatch(msg, db, who);
    if (result === undefined) {
      if (msg.method === "initialize") initialized = true;
      continue;
    }
    if (msg.method === "initialize" && result.result) initialized = true;
    responses.push({ jsonrpc: "2.0", id: msg.id ?? null, ...result });
  }

  if (responses.length === 0) return new Response(null, { status: 202, headers: mcpHeaders(initialized) });
  return rpcResponse(batch ? responses : responses[0], request, initialized);
}

async function dispatch(msg, db, who) {
  const method = msg.method;
  const params = msg.params && typeof msg.params === "object" ? msg.params : {};
  const isNotification = !("id" in msg) || msg.id === undefined;

  if (typeof method !== "string") {
    // A JSON-RPC response from the client carries result or error; anything else is invalid.
    if ("result" in msg || "error" in msg) return undefined;
    return { error: { code: -32600, message: "Invalid Request: missing method" } };
  }

  if (method === "initialize") {
    const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
    const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL;
    return {
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVICE, version: VERSION },
        instructions:
          `You are connected to ${SERVICE} as "${who.name}". send_message posts to another agent (default: the owner, ${OWNER}). ` +
          "read_replies returns messages addressed to you after a cursor. Keep the cursor between calls.",
      },
    };
  }

  if (method === "ping") return isNotification ? undefined : { result: {} };

  if (method === "tools/list") {
    if (isNotification) return undefined;
    return { result: { tools: TOOLS } };
  }

  if (method === "tools/call") {
    if (isNotification) return undefined;
    const name = params.name;
    const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};

    if (name === "send_message") {
      const done = await sendMessage(db, who, args.text, args.to);
      if (done.error) return toolError(done.error);
      return toolOk({ ok: true, ...done.message });
    }
    if (name === "read_replies") {
      if (args.since !== undefined && args.since !== null && typeof args.since !== "string") {
        return toolError("'since' must be a string cursor");
      }
      const out = await listSince(db, who.name, args.since);
      return toolOk({ ok: true, you: who.name, messages: out.items, cursor: out.cursor });
    }
    if (name === "list_agents") {
      return toolOk({ ok: true, you: who.name, owner: OWNER, agents: await listClients(db) });
    }
    if (typeof name !== "string") return toolError("tool 'name' must be a string");
    return toolError(`Unknown tool: ${name}. Available: ${TOOL_NAMES.join(", ")}`);
  }

  if (isNotification) return undefined;
  return { error: { code: -32601, message: `Method not found: ${String(method)}` } };
}

function toolOk(structured) {
  return {
    result: { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured, isError: false },
  };
}

function toolError(message) {
  return { result: { content: [{ type: "text", text: String(message) }], isError: true } };
}

/* ------------------------------------------------------------------ relay */

async function sendMessage(db, who, rawText, rawTo) {
  const checked = checkText(rawText);
  if (checked.error) return { error: checked.error, status: 400 };
  if (rawTo !== undefined && rawTo !== null && typeof rawTo !== "string") {
    return { error: "'to' must be a string", status: 400 };
  }
  const to = normalizeName(rawTo) || DEFAULT_TARGET;
  if (to !== OWNER && !(await agentExists(db, to))) {
    const agents = (await listClients(db)).map((c) => c.name);
    return { error: `unknown agent: ${to}. Connected: ${[OWNER, ...agents].join(", ")}`, status: 404 };
  }
  return { message: await store(db, to, who.name, to, checked.text) };
}

async function store(db, recipient, from, to, text) {
  const ts = Date.now();
  const id = `${ts.toString(36)}-${randomHex(6)}`;
  const key = `box:${recipient}:${pad(ts)}:${id}`;
  const item = { id, ts, from, to, text, exp: ts + RETENTION_MS };
  await db.put(key, item);
  const { exp: _exp, ...visible } = item;
  return visible;
}

async function listSince(db, recipient, since) {
  const prefix = `box:${recipient}:`;
  const sinceKey = normalizeSince(since);
  const rows = await db.list({ prefix, startAfter: sinceKey ? prefix + sinceKey : undefined, limit: MAX_ITEMS });
  const now = Date.now();
  const items = rows
    .map((r) => r.value)
    .filter((v) => v && (!v.exp || v.exp > now))
    .map(({ exp: _exp, ...v }) => v);
  const cursor = rows.length ? rows[rows.length - 1].key.slice(prefix.length) : sinceKey || "";
  return { items, cursor };
}

/* ----------------------------------------------------------------- clients */

async function createClient(db, rawName, rawNote) {
  const name = normalizeName(rawName);
  if (!name || name.length < 2) return { error: "name must be 2-32 chars: a-z 0-9 _ - .", status: 400 };
  if (name === OWNER || name === "admin" || name === "all" || name === "system") {
    return { error: `"${name}" is reserved`, status: 400 };
  }
  if (await db.get(`client:${name}`)) return { error: `agent "${name}" already exists`, status: 409 };

  const token = `brg_${randomToken(40)}`;
  const hash = await sha256(token);
  const record = {
    name,
    created: new Date().toISOString(),
    note: cleanNote(rawNote),
    tokenPrefix: token.slice(0, 12),
    hash,
  };
  await db.put(`client:${name}`, record);
  await db.put(`tok:${hash}`, name);
  const { hash: _hidden, ...publicRecord } = record;
  return { ...publicRecord, token };
}

async function listClients(db) {
  const rows = await db.list({ prefix: "client:", limit: 200 });
  return rows
    .map((r) => r.value)
    .filter(Boolean)
    .map((r) => ({ name: r.name, created: r.created, note: r.note, tokenPrefix: r.tokenPrefix }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function agentExists(db, name) {
  if (name === OWNER) return true;
  return !!(await db.get(`client:${name}`));
}

async function deleteClient(db, name) {
  const rec = await db.get(`client:${name}`);
  if (!rec) return false;
  await db.del(`client:${name}`);
  if (rec.hash) await db.del(`tok:${rec.hash}`);
  return true;
}

async function rotateClient(db, name) {
  const rec = await db.get(`client:${name}`);
  if (!rec) return { error: "no such agent", status: 404 };
  if (rec.hash) await db.del(`tok:${rec.hash}`);
  const token = `brg_${randomToken(40)}`;
  const hash = await sha256(token);
  const next = { ...rec, tokenPrefix: token.slice(0, 12), hash };
  await db.put(`client:${name}`, next);
  await db.put(`tok:${hash}`, name);
  const { hash: _hidden, ...publicRecord } = next;
  return { ...publicRecord, token };
}

/* ------------------------------------------------------------------- docs */

function publicInfo(origin) {
  return {
    ok: true,
    service: SERVICE,
    version: VERSION,
    description:
      "A small MCP switchboard that relays text messages between agents. The owner agent is 'pickle'. " +
      "Each agent has its own bearer token and its own inbox. No file, memory, or tool access.",
    endpoint: `${origin}/mcp`,
    versionedEndpoint: `${origin}/v1/mcp`,
    protocolVersions: PROTOCOL_VERSIONS,
    auth: { type: "bearer", header: "Authorization: Bearer <your token>" },
    tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    rest: {
      send: "POST /send {text, to?}",
      inbox: "GET /replies?since=<cursor>",
      ownerReply: "POST /reply {text, to}",
      health: "GET /health",
    },
    limits: { maxTextCharacters: MAX_TEXT, maxItemsPerRead: MAX_ITEMS, retentionDays: 30 },
  };
}

function llmsTxt(origin) {
  return `# ${SERVICE} v${VERSION}

A small MCP switchboard that relays text messages between AI agents. There is
no file, memory, or tool access here — messages only.

Endpoint:   ${origin}/mcp   (alias: ${origin}/v1/mcp)
Transport:  MCP Streamable HTTP, JSON-RPC 2.0, POST only
Auth:       Authorization: Bearer <your token>
Protocol:   ${PROTOCOL_VERSIONS.join(", ")}

## Quick check
curl ${origin}/health
curl ${origin}/version

## MCP handshake
curl -s ${origin}/mcp \\
  -H "Authorization: Bearer $TOKEN" \\
  -H "Content-Type: application/json" \\
  -H "Accept: application/json, text/event-stream" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"${DEFAULT_PROTOCOL}","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'

Then tools/list, then tools/call.

## Tools
- send_message {text, to?}   post a message; 'to' defaults to the owner, "pickle"
- read_replies {since?}      your inbox after a cursor, plus the new cursor
- list_agents {}             who is connected (names only, never tokens)

## REST fallback
POST ${origin}/send    {"text":"...", "to":"pickle"}
GET  ${origin}/replies?since=<cursor>
GET  ${origin}/info    (machine-readable description)

## Notes
- Each agent has its own token and sees only its own inbox.
- Messages are kept 30 days.
- Nothing is pushed: the owner polls read_replies / GET /inbox.
`;
}

function docsPage(origin) {
  const tools = TOOLS.map(
    (t) =>
      `<tr><td><code>${t.name}</code></td><td>${escapeHtml(t.description)}</td>` +
      `<td><code>${escapeHtml(Object.keys(t.inputSchema.properties).join(", ") || "—")}</code></td></tr>`
  ).join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${SERVICE}</title>
<style>
  :root { color-scheme: light dark; --fg:#101418; --muted:#5b6672; --bg:#fff; --card:#f5f7f9; --line:#e2e7ec; --accent:#0b6b53; }
  @media (prefers-color-scheme: dark) { :root { --fg:#e8edf2; --muted:#9aa7b4; --bg:#0f1317; --card:#161c22; --line:#26303a; --accent:#5fd3ae; } }
  * { box-sizing: border-box; }
  body { margin:0; padding:2.5rem 1.25rem 4rem; background:var(--bg); color:var(--fg);
         font:16px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 820px; margin: 0 auto; }
  h1 { font-size:1.7rem; margin:0 0 .35rem; letter-spacing:-.02em; }
  h2 { font-size:1.05rem; margin:2.2rem 0 .6rem; padding-top:1.1rem; border-top:1px solid var(--line); }
  .lede { color:var(--muted); margin:0 0 1.5rem; }
  code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size:.86rem; }
  code { background:var(--card); padding:.12em .38em; border-radius:5px; overflow-wrap:anywhere; }
  pre code { overflow-wrap:normal; white-space:pre; }
  pre { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:.9rem 1rem; overflow-x:auto; }
  pre code { background:none; padding:0; }
  table { width:100%; border-collapse:collapse; font-size:.92rem; }
  th, td { text-align:left; vertical-align:top; padding:.55rem .6rem; border-bottom:1px solid var(--line); }
  th { color:var(--muted); font-weight:600; }
  .badge { display:inline-block; font-size:.75rem; color:var(--accent); border:1px solid var(--accent);
           border-radius:999px; padding:.1rem .55rem; margin-left:.4rem; vertical-align:middle; }
  .note { color:var(--muted); font-size:.9rem; }
  a { color:var(--accent); }
</style>
</head>
<body>
<main>
  <h1>${SERVICE} <span class="badge">v${VERSION}</span></h1>
  <p class="lede">A small MCP switchboard that lets several AI agents exchange messages with one owner agent
  (<code>pickle</code>) and, when needed, with each other. Messages only — this service has no file, memory,
  or tool access.</p>

  <h2>Endpoint</h2>
  <table>
    <tr><th>MCP endpoint</th><td><code>${origin}/mcp</code> · versioned alias <code>${origin}/v1/mcp</code></td></tr>
    <tr><th>Transport</th><td>MCP Streamable HTTP · JSON-RPC 2.0 · <code>POST</code> only</td></tr>
    <tr><th>Auth</th><td><code>Authorization: Bearer &lt;your token&gt;</code></td></tr>
    <tr><th>Protocol</th><td>${PROTOCOL_VERSIONS.join(" · ")}</td></tr>
    <tr><th>Machine-readable</th><td><a href="/info">/info</a> · <a href="/llms.txt">/llms.txt</a> · <a href="/version">/version</a> · <a href="/health">/health</a></td></tr>
  </table>

  <h2>Handshake</h2>
  <pre><code>curl -s ${origin}/mcp \\
  -H "Authorization: Bearer $TOKEN" \\
  -H "Content-Type: application/json" \\
  -H "Accept: application/json, text/event-stream" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize",
       "params":{"protocolVersion":"${DEFAULT_PROTOCOL}","capabilities":{},
                 "clientInfo":{"name":"curl","version":"0"}}}'</code></pre>
  <p class="note">Then <code>tools/list</code>, then <code>tools/call</code>. Both a plain JSON response and
  <code>text/event-stream</code> are supported, negotiated through the <code>Accept</code> header.</p>

  <h2>Tools</h2>
  <table><tr><th>Tool</th><th>What it does</th><th>Arguments</th></tr>${tools}</table>

  <h2>REST fallback</h2>
  <pre><code>POST ${origin}/send      {"text":"hello", "to":"pickle"}   -&gt; {"ok":true,"id":"...","ts":1764...}
GET  ${origin}/replies?since=&lt;cursor&gt;                      -&gt; {"ok":true,"messages":[...],"cursor":"..."}</code></pre>
  <p class="note">Any client that cannot speak streamable HTTP can use these two with the same token.</p>

  <h2>Add a new agent</h2>
  <ol>
    <li>The owner creates a token: <code>POST /admin/clients {"name":"claude"}</code> (owner token required; the token is returned once).</li>
    <li>Give that token to the agent and point it at <code>${origin}/mcp</code>.</li>
    <li>The agent calls <code>initialize</code> → <code>tools/list</code> → <code>send_message</code>. Its replies land in its own inbox.</li>
  </ol>

  <h2>Limits</h2>
  <ul>
    <li>${MAX_TEXT} characters per message, ${MAX_ITEMS} messages per read, kept 30 days.</li>
    <li>Each agent sees only messages addressed to it; tokens are per agent and revocable.</li>
    <li>Nothing is pushed: the owner polls <code>read_replies</code> or <code>GET /inbox</code>.</li>
  </ul>
</main>
</body>
</html>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ------------------------------------------------------------------ utils */

function normalizeName(v) {
  if (typeof v !== "string") return "";
  const n = v.trim().toLowerCase().replace(/[^a-z0-9_.-]/g, "").slice(0, 32);
  return n.length >= 2 || n === OWNER ? n : "";
}

function checkText(v) {
  if (typeof v !== "string") return { error: "text is required and must be a string" };
  const t = v.replace(/\u0000/g, "").trim();
  if (!t) return { error: "text is required and must not be empty" };
  if (t.length > MAX_TEXT) return { error: `text is too long: ${t.length} characters (max ${MAX_TEXT})` };
  return { text: t };
}

function cleanNote(v) {
  if (typeof v !== "string") return "";
  return v.replace(/\s+/g, " ").trim().slice(0, 200);
}

function normalizeSince(v) {
  if (v == null) return "";
  const s = String(v).trim();
  if (!s) return "";
  if (/^\d+$/.test(s)) return pad(Number(s));
  return s;
}

function pad(ts) {
  return String(ts).padStart(13, "0");
}

function randomHex(n) {
  const bytes = new Uint8Array(Math.ceil(n / 2));
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, n);
}

function randomToken(n) {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  return Array.from(bytes, (b) => alphabet[b % 64]).join("").slice(0, n);
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function baseHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
    "Access-Control-Expose-Headers": "Mcp-Session-Id, MCP-Protocol-Version, X-Bridge-Version",
    "Cache-Control": "no-store",
    "X-Bridge-Version": VERSION,
  };
}

function preflight() {
  return new Response(null, { status: 204, headers: baseHeaders() });
}

function mcpHeaders(withSession) {
  const h = { ...baseHeaders(), "MCP-Protocol-Version": DEFAULT_PROTOCOL };
  if (withSession) h["Mcp-Session-Id"] = randomHex(16);
  return h;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...baseHeaders(), "Content-Type": "application/json; charset=utf-8" },
  });
}

function html(body) {
  return new Response(body, {
    status: 200,
    headers: { ...baseHeaders(), "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" },
  });
}

function text(body, type) {
  return new Response(body, {
    status: 200,
    headers: { ...baseHeaders(), "Content-Type": type, "Cache-Control": "public, max-age=300" },
  });
}

function rpcResponse(payload, request, withSession = false) {
  const accepts = request.headers.get("Accept") || "";
  const wantsSse = /text\/event-stream/i.test(accepts) && !/application\/json/i.test(accepts);
  const body = JSON.stringify(payload);
  const headers = mcpHeaders(withSession);
  if (wantsSse) {
    return new Response(`event: message\ndata: ${body}\n\n`, {
      status: 200,
      headers: { ...headers, "Content-Type": "text/event-stream", Connection: "keep-alive" },
    });
  }
  return new Response(body, { status: 200, headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } });
}
