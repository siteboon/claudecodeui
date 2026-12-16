"""Hermes tools for the CloudCLI Agent API."""

import json
from functools import partial

from .client import CloudCLI, PluginError


def string(description):
    return {"type": "string", "description": description, "minLength": 1}


MESSAGE = string("Instructions for this turn.")
SESSION = string("CloudCLI sessionId returned by cloudcli_run.")
TOOLS = {
    "capabilities": (
        "List configured project aliases and available provider modes.",
        {},
        [],
    ),
    "run": (
        "Start one coding task. Return a runId for result lookup and a session link when available. Never retry an uncertain submission.",
        {
            "project": string("Configured project alias from cloudcli_capabilities."),
            "provider": string("Configured provider from cloudcli_capabilities."),
            "message": MESSAGE,
            "model": string("Optional model supported by this provider."),
        },
        ["project", "provider", "message"],
    ),
    "continue": (
        "Send another turn to a known CloudCLI session. This creates a new runId.",
        {"sessionId": SESSION, "message": MESSAGE},
        ["sessionId", "message"],
    ),
    "status": (
        "Check whether a session is processing any turn. Use cloudcli_result for the outcome.",
        {"sessionId": SESSION},
        ["sessionId"],
    ),
    "result": (
        "Read a specific run's saved outcome and assistant reply, including after a later turn. An unknown result requires inspection in CloudCLI.",
        {"runId": string("The runId returned by cloudcli_run or cloudcli_continue.")},
        ["runId"],
    ),
}


def invoke(ctx, action, params, **kwargs):
    _, properties, required = TOOLS[action]
    try:
        if (
            not isinstance(params, dict)
            or params.keys() - properties.keys()
            or not set(required) <= params.keys()
            or any(not isinstance(v, str) or not v.strip() for v in params.values())
        ):
            raise PluginError(
                "Check the required arguments and use only the documented fields."
            )
        return json.dumps(CloudCLI(ctx).call(action, params), ensure_ascii=False)
    except PluginError as exc:
        return json.dumps({"error": str(exc)})
    except Exception:
        # Transport exceptions may contain URLs, headers or server output.
        return json.dumps(
            {"error": "CloudCLI configuration or storage error. Check before retrying."}
        )


def register(ctx):
    for action, (description, properties, required) in TOOLS.items():
        name = f"cloudcli_{action}"
        ctx.register_tool(
            name=name,
            toolset="cloudcli",
            handler=partial(invoke, ctx, action),
            schema={
                "name": name,
                "description": description,
                "parameters": {
                    "type": "object",
                    "properties": properties,
                    "required": required,
                    "additionalProperties": False,
                },
            },
        )
