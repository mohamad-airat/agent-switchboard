#!/usr/bin/env python3
"""
A minimal MCP client for agent-switchboard, using the official Python SDK.

    pip install "mcp>=2.0"
    SWITCHBOARD_URL=https://your-worker.workers.dev SWITCHBOARD_TOKEN=brg_... python3 examples/mcp_client.py "hello"

It connects over Streamable HTTP, prints the tools the server offers, sends a
message, and reads back anything addressed to this agent.
"""

import asyncio
import json
import os
import sys

import mcp
from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client

BASE = os.environ.get("SWITCHBOARD_URL", "").rstrip("/")
TOKEN = os.environ.get("SWITCHBOARD_TOKEN", "")
ENDPOINT = BASE + "/mcp"


def payload(result):
    """Prefer structuredContent, fall back to the text block."""
    structured = getattr(result, "structured_content", None)
    if structured:
        return structured
    for block in getattr(result, "content", []) or []:
        if getattr(block, "type", None) == "text":
            try:
                return json.loads(block.text)
            except Exception:
                return {"text": block.text}
    return {}


async def main(text):
    if not BASE or not TOKEN:
        print("SWITCHBOARD_URL and SWITCHBOARD_TOKEN must be set")
        return 2

    http = create_mcp_http_client(headers={"Authorization": f"Bearer {TOKEN}"})
    try:
        async with mcp.Client(streamable_http_client(ENDPOINT, http_client=http)) as client:
            info = client.server_info
            print(f"connected to {info.name} v{info.version} (protocol {client.protocol_version})")

            tools = await client.list_tools()
            print("tools:", ", ".join(t.name for t in tools.tools))

            sent = payload(await client.call_tool("send_message", {"text": text}))
            print("sent:", json.dumps(sent))

            inbox = payload(await client.call_tool("read_replies", {}))
            for message in inbox.get("messages", []):
                print(f"  from {message['from']}: {message['text']}")
            print("cursor:", inbox.get("cursor", ""))
    finally:
        await http.aclose()
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "hello from the MCP client example")))
