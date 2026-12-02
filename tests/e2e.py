#!/usr/bin/env python3
"""
End-to-end test for agent-switchboard.

Runs against a deployed instance and needs two things from the environment:

    SWITCHBOARD_URL    base URL, e.g. https://agent-switchboard.example.workers.dev
    SWITCHBOARD_TOKEN  the owner token (the BRIDGE_TOKEN secret)

It creates two throwaway agents, exercises the MCP surface and the REST
fallback, checks that one agent cannot see another's messages, tries the
bad-input paths, and deletes the throwaway agents when it is done.

    python3 tests/e2e.py

Exit code 0 means every check passed.

Note: Cloudflare rejects the default `Python-urllib/*` user agent on
workers.dev with HTTP 403 (error 1010), so this script sets its own.
"""

import json
import os
import secrets
import sys
import urllib.error
import urllib.request

BASE = os.environ.get("SWITCHBOARD_URL", "").rstrip("/")
OWNER = os.environ.get("SWITCHBOARD_TOKEN", "")
UA = "agent-switchboard-e2e/1.0"
PROTO = "2025-06-18"

results = []


def call(method, path, token=None, body=None, raw=None, headers=None):
    url = BASE + path
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("User-Agent", UA)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


def as_json(raw):
    try:
        return json.loads(raw.decode() or "{}")
    except Exception:
        return {}


def mcp(token, payload, raw=None):
    status, headers, body = call("POST", "/mcp", token, payload, raw=raw,
                                 headers={"Accept": "application/json, text/event-stream"})
    return status, headers, as_json(body)


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("PASS  " if ok else "FAIL  ") + name + (("  [" + str(detail) + "]") if detail else ""))
    return ok


def main():
    if not BASE or not OWNER:
        print("SWITCHBOARD_URL and SWITCHBOARD_TOKEN must be set")
        return 2

    # ---------------------------------------------------------------- liveness
    status, _, raw = call("GET", "/health")
    body = as_json(raw)
    check("GET /health returns 200 {ok:true}", status == 200 and body.get("ok") is True, status)

    status, _, raw = call("GET", "/version")
    body = as_json(raw)
    check("GET /version lists tools", status == 200 and "send_message" in (body.get("tools") or []), body.get("version"))

    # --------------------------------------------------------------- rejection
    status, _, raw = call("POST", "/mcp", None, {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
    check("POST /mcp without a token -> 401", status == 401, status)

    status, _, raw = call("POST", "/mcp", "brg_definitely-not-a-real-token", {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
    check("POST /mcp with a wrong token -> 401", status == 401, status)
    check("401 body carries no data", b"pickle" not in raw.lower().replace(b"unauthorized", b""), raw[:80])

    status, _, _ = call("GET", "/replies", "brg_wrong")
    check("GET /replies with a wrong token -> 401", status == 401, status)

    # ------------------------------------------------------------------ agents
    a = "testa-" + secrets.token_hex(3)
    b = "testb-" + secrets.token_hex(3)
    status, _, raw = call("POST", "/admin/clients", OWNER, {"name": a, "note": "e2e test agent A"})
    created_a = as_json(raw)
    ok_a = check("owner creates agent A", status == 200 and bool(created_a.get("token")), created_a.get("name"))
    status, _, raw = call("POST", "/admin/clients", OWNER, {"name": b, "note": "e2e test agent B"})
    created_b = as_json(raw)
    ok_b = check("owner creates agent B", status == 200 and bool(created_b.get("token")), created_b.get("name"))
    if not (ok_a and ok_b):
        return 1
    token_a, token_b = created_a["token"], created_b["token"]

    status, _, raw = call("POST", "/admin/clients", OWNER, {"name": a})
    check("duplicate agent name -> 409", status == 409, status)

    status, _, raw = call("GET", "/admin/clients", OWNER)
    names = [c["name"] for c in as_json(raw).get("clients", [])]
    check("agent list shows both, without tokens",
          a in names and b in names and token_a not in raw.decode() and token_b not in raw.decode(), names)

    # ------------------------------------------------------------ MCP handshake
    status, headers, body = mcp(token_a, {"jsonrpc": "2.0", "id": 1, "method": "initialize",
                                          "params": {"protocolVersion": PROTO, "capabilities": {},
                                                     "clientInfo": {"name": "e2e", "version": "1.0"}}})
    result = body.get("result") or {}
    check("initialize returns serverInfo + tools capability",
          status == 200 and result.get("serverInfo", {}).get("name") == "agent-switchboard" and "tools" in result.get("capabilities", {}),
          result.get("protocolVersion"))
    check("initialize sets Mcp-Session-Id", any(k.lower() == "mcp-session-id" for k in headers), list(headers)[:3])

    status, _, body = mcp(token_a, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
    tools = [t["name"] for t in (body.get("result") or {}).get("tools", [])]
    check("tools/list returns the three tools", tools == ["send_message", "read_replies", "list_agents"], tools)

    # --------------------------------------------------------- send and reply
    text_a = "e2e message from A at " + secrets.token_hex(4)
    status, _, body = mcp(token_a, {"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                                    "params": {"name": "send_message", "arguments": {"text": text_a}}})
    sc = (body.get("result") or {}).get("structuredContent") or {}
    check("A sends a message over MCP", sc.get("ok") is True and sc.get("from") == a and sc.get("to") == "pickle", sc.get("id"))

    status, _, raw = call("GET", "/inbox", OWNER)
    inbox = as_json(raw).get("messages", [])
    hit = [m for m in inbox if m.get("text") == text_a]
    check("owner inbox shows A's message immediately", len(hit) == 1 and hit[0]["from"] == a, len(inbox))

    reply_text = "e2e reply from the owner at " + secrets.token_hex(4)
    status, _, raw = call("POST", "/reply", OWNER, {"text": reply_text, "to": a})
    check("owner posts a reply to A", status == 200 and as_json(raw).get("ok") is True, status)

    status, _, body = mcp(token_a, {"jsonrpc": "2.0", "id": 4, "method": "tools/call",
                                    "params": {"name": "read_replies", "arguments": {}}})
    sc = (body.get("result") or {}).get("structuredContent") or {}
    got = [m for m in sc.get("messages", []) if m.get("text") == reply_text]
    check("A reads the reply back through read_replies", len(got) == 1 and got[0]["from"] == "pickle", sc.get("cursor", "")[:24])
    cursor_a = sc.get("cursor", "")

    # ------------------------------------------------------------- isolation
    status, _, body = mcp(token_b, {"jsonrpc": "2.0", "id": 5, "method": "tools/call",
                                    "params": {"name": "read_replies", "arguments": {}}})
    sc = (body.get("result") or {}).get("structuredContent") or {}
    check("B's inbox is empty: it cannot see A's messages", sc.get("messages") == [], sc.get("messages"))

    text_ab = "e2e message from A to B at " + secrets.token_hex(4)
    status, _, body = mcp(token_a, {"jsonrpc": "2.0", "id": 6, "method": "tools/call",
                                    "params": {"name": "send_message", "arguments": {"text": text_ab, "to": b}}})
    sc = (body.get("result") or {}).get("structuredContent") or {}
    check("A can address B directly", sc.get("ok") is True and sc.get("to") == b, sc.get("to"))

    status, _, body = mcp(token_b, {"jsonrpc": "2.0", "id": 7, "method": "tools/call",
                                    "params": {"name": "read_replies", "arguments": {}}})
    sc = (body.get("result") or {}).get("structuredContent") or {}
    got = [m for m in sc.get("messages", []) if m.get("text") == text_ab]
    check("B receives A's direct message immediately", len(got) == 1 and got[0]["from"] == a, sc.get("cursor", "")[:24])

    status, _, body = mcp(token_a, {"jsonrpc": "2.0", "id": 8, "method": "tools/call",
                                    "params": {"name": "read_replies", "arguments": {"since": cursor_a}}})
    sc = (body.get("result") or {}).get("structuredContent") or {}
    check("with a cursor A only gets what is new (nothing here)", sc.get("messages") == [], sc.get("messages"))

    status, _, _ = call("GET", "/inbox", token_b)
    check("B cannot read the owner's inbox -> 403", status == 403, status)
    status, _, _ = call("POST", "/admin/clients", token_b, {"name": "intruder"})
    check("B cannot create agents -> 403", status == 403, status)

    # ------------------------------------------------------- bad input paths
    status, _, body = mcp(token_a, {"jsonrpc": "2.0", "id": 9, "method": "tools/call",
                                    "params": {"name": "send_message", "arguments": {"text": "   "}}})
    res = body.get("result") or {}
    check("empty message -> tool error, not a success",
          res.get("isError") is True and "empty" in json.dumps(res).lower(), json.dumps(res)[:90])

    status, _, body = mcp(token_a, {"jsonrpc": "2.0", "id": 10, "method": "tools/call",
                                    "params": {"name": "send_message", "arguments": {"text": "x" * 8001}}})
    res = body.get("result") or {}
    check("oversized message -> tool error", res.get("isError") is True and "too long" in json.dumps(res).lower(), json.dumps(res)[:90])

    status, _, body = mcp(token_a, None, raw=b'{"jsonrpc": "2.0", "id": 11, "method": ')
    err = body.get("error") or {}
    check("malformed JSON -> -32700 Parse error", status == 200 and err.get("code") == -32700, err.get("code"))

    status, _, body = mcp(token_a, {"jsonrpc": "2.0", "id": 12, "params": {}})
    err = body.get("error") or {}
    check("missing method -> -32600 Invalid Request", err.get("code") == -32600, err.get("code"))

    status, _, body = mcp(token_a, {"jsonrpc": "2.0", "id": 13, "method": "no/such/method"})
    err = body.get("error") or {}
    check("unknown method -> -32601", err.get("code") == -32601, err.get("code"))

    status, _, body = mcp(token_a, {"jsonrpc": "2.0", "id": 14, "method": "tools/call",
                                    "params": {"name": "no_such_tool", "arguments": {}}})
    res = body.get("result") or {}
    check("unknown tool -> tool error", res.get("isError") is True, json.dumps(res)[:90])

    status, _, body = mcp(token_a, {"jsonrpc": "2.0", "id": 15, "method": "tools/call",
                                    "params": {"name": "send_message", "arguments": {"text": "hi", "to": "ghost-agent"}}})
    res = body.get("result") or {}
    check("message to an unknown agent -> tool error", res.get("isError") is True, json.dumps(res)[:90])

    status, _, body = mcp(token_a, {"jsonrpc": "2.0", "id": 16, "method": "tools/call",
                                    "params": {"name": "read_replies", "arguments": {"since": 12345}}})
    res = body.get("result") or {}
    check("non-string cursor -> tool error", res.get("isError") is True, json.dumps(res)[:90])

    status, _, _ = call("POST", "/send", token_a, {"text": ""})
    check("REST /send with empty text -> 400", status == 400, status)

    # ------------------------------------------------------------------- docs
    status, _, raw = call("GET", "/")
    page = raw.decode("utf-8", "replace")
    check("docs page renders with the endpoint", status == 200 and "agent-switchboard" in page and BASE in page, len(page))

    status, _, raw = call("GET", "/info")
    info = as_json(raw)
    check("/info describes the MCP endpoint", status == 200 and info.get("endpoint", "").endswith("/mcp"), info.get("version"))

    # ---------------------------------------------------------------- cleanup
    for name in (a, b):
        call("DELETE", "/admin/clients/" + name, OWNER)
    status, _, raw = call("GET", "/admin/clients", OWNER)
    names = [c["name"] for c in as_json(raw).get("clients", [])]
    check("test agents are removed again", a not in names and b not in names, names)

    failed = [r for r in results if not r[1]]
    print("\n%d checks, %d passed, %d failed" % (len(results), len(results) - len(failed), len(failed)))
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
