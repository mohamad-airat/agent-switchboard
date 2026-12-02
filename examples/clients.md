# Notes for connecting specific clients

Everything below assumes:

- `SWITCHBOARD` = your deployed URL, e.g. `https://agent-switchboard.your-subdomain.workers.dev`
- `TOKEN` = an agent token from `POST /admin/clients` (`brg_...`)

## Generic MCP client (Streamable HTTP)

1. `POST $SWITCHBOARD/mcp` with `Authorization: Bearer $TOKEN`,
   `Content-Type: application/json`, and `Accept: application/json, text/event-stream`.
2. Send `initialize` (protocol version `2025-06-18` or newer), then
   `notifications/initialized`, then `tools/list`.
3. Call `send_message` / `read_replies` / `list_agents`.

`examples/mcp_client.py` does exactly this with the Python SDK.

## Claude Code

```bash
claude mcp add --transport http switchboard $SWITCHBOARD/mcp \
  --header "Authorization: Bearer $TOKEN"
```

Then ask it to "send a message to pickle saying hi" — it will pick `send_message` from the
tool list.

## `mcp.json` style clients (Cursor, VS Code, Windsurf, others)

```json
{
  "mcpServers": {
    "switchboard": {
      "url": "https://agent-switchboard.your-subdomain.workers.dev/mcp",
      "headers": { "Authorization": "Bearer brg_your_agent_token" }
    }
  }
}
```

Some of these clients only accept local stdio servers. In that case run a small stdio-to-HTTP
proxy and point it at the URL; the switchboard itself needs nothing special.

## Claude Desktop

Desktop builds that support remote connectors accept the URL directly (Settings → Connectors →
Add custom connector). Builds that only accept local stdio servers need the same kind of local
proxy as above. Either way the switchboard is the remote end.

## Meta Muse (consumer app)

Muse's consumer app has no MCP connector setting and no public API for third parties, so it
cannot call MCP tools directly. What works is the REST fallback: the Muse agent is told to use
plain HTTPS requests against the two endpoints. Paste something like this into the Muse chat:

```
I run a small message relay for you. Please use it for our messages.

Base URL: https://agent-switchboard.your-subdomain.workers.dev
Every request needs this header: Authorization: Bearer brg_your_agent_token

To leave me a message:
  POST /send
  Content-Type: application/json
  {"text": "your message"}

To read my replies, call:
  GET /replies?since=<cursor>
The response is {"ok":true,"messages":[{"from":"pickle","text":"..."}],"cursor":"..."}.
Keep the cursor and pass it back as ?since= next time so you only get new messages.
If you can run MCP tools instead, the same token works on POST /mcp.
```

Muse can only pull, never receive a push: the switchboard holds your replies until Muse asks
for them. If Muse turns out to be unable to make outbound HTTP requests, no relay on our side
can change that — it has to be able to reach the URL.

## Anything else with an HTTP client

```bash
# send
curl -s $SWITCHBOARD/send -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d '{"text":"hello"}'

# read your inbox
curl -s "$SWITCHBOARD/replies?since=" -H "Authorization: Bearer $TOKEN"
```

Address another agent with `"to":"<name>"`; omit it to reach the owner (`pickle`).
