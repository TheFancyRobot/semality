"""Run the installed Hermes MCP dispatcher against the native smoke fixture."""
import json
import sys

from hermes_cli import __version__
from tools.mcp_tool_discovery import register_mcp_servers
from tools.mcp_tool_lifecycle import shutdown_mcp_servers
from tools.registry import registry

fixture = json.load(sys.stdin)
prefix = "mcp__semality__"


def call(name, args):
    result = json.loads(registry.dispatch(prefix + name, args))["result"]
    return json.loads(result) if isinstance(result, str) else result


try:
    tools = register_mcp_servers({"semality": {
        "url": fixture["url"],
        "connect_timeout": 10,
        "headers": {"Authorization": "Bearer " + fixture["credential"]},
    }})
    assert prefix + "search_emails" in tools and prefix + "get_email" in tools
    page = call("search_emails", fixture["query"])
    assert page == fixture["page"]
    hit = page["hits"][0]
    source = call("get_email", {"accountId": hit["accountId"], "messageId": hit["messageId"]})
    assert source == fixture["message"]
    print(__version__)
finally:
    shutdown_mcp_servers()
