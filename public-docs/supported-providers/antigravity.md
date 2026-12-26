---
title: Antigravity
description: Run Antigravity through the native Hub RPC on your host.
nav: Antigravity
order: 23
category: Providers
---

# Antigravity

This fork runs the installed Antigravity CLI as a native Hub. It connects directly to the Hub's
RPC service and uses Antigravity's native conversations, tools and branches.

## Getting started

Install the [official Antigravity CLI](https://antigravity.google/docs/cli/) on your daemon host.
This integration targets versions **1.5.20–1.6.4**. It does not provide an ACP fallback or support
older RPC versions.

Sign in with `agy login` (or `agy login --no-browser` on a remote/headless host). When the Hub has
no active sign-in, Paseo automatically reuses the CLI's saved OAuth token
(`~/.gemini/antigravity-cli/antigravity-oauth-token-unified` on AGY 1.6+, or
`antigravity-oauth-token` on 1.5.x). If you prefer to sign into the Hub directly, start a setup Hub
in your terminal:

```bash
AGY_ENABLE_HUB=1 agy --hub --hub-port=51524 --app_data_dir=antigravity-cli
```

Open the local link it prints and follow its sign-in flow. If the host is remote, forward that
port over SSH. Treat the printed bootstrap link as a credential. Close this setup Hub after
sign-in; Paseo starts and owns one shared Hub for its sessions.

Choose **Antigravity** when you create an agent. If `agy` is outside the daemon's PATH, set a
[command override](/docs/custom-providers#custom-binary) to its binary path. Do not include
`acp`; Paseo supplies the Hub arguments.

## Models and reasoning

Choose a model and one of the reasoning levels the Hub offers for it. If the model can
plan work in **Orchestrator**, turn it on to choose an **Executor** and its reasoning
level. The main model and its reasoning level still control planning and review.
Turning Orchestrator off keeps your main selection. Fixed Orchestrator presets without
a standalone planner stay in the model list.

## Permissions and input

**Full access** remains the default permission preset. You can select **Ask**, **Accept edits**,
or **Plan**. Plan adds an instruction to propose a plan first; it is not a filesystem sandbox.
User configuration remains in Antigravity. Paseo supplies session instructions and MCP servers
for the current agent without rewriting global configuration.

Enter inserts a newline. Ctrl/Cmd+Enter sends or steers; Tab queues input. Stop cancels the
current execution and its background work. AGY may consume a steer at its next invocation;
its turn semantics differ from Codex's live turn steering.

## History and branches

You can import native CLI conversations and browse archived history. To discuss another topic
while a background task runs, fork a completed reply. The task stays with the source conversation.
Both branches share the working directory. Forking leaves workspace files alone.

Rewind moves the conversation to a new branch before a user turn and keeps the previous branch
available for recovery. Wait for pending messages and background tasks to finish before rewinding.
Closing the client does not stop the agent. Closing or recycling an owned runtime keeps the native
history and artifacts.

## Troubleshooting

Open **Settings → Providers → Antigravity** for the native transport diagnostic and refresh the
model catalogue after changing sign-in or updating the CLI. A successful OAuth exchange does not
establish that the account is eligible to use Antigravity. If Antigravity reports a region or
account restriction, resolve that restriction through the account service.

CLI and Hub authentication may differ even though their conversations use the same
`antigravity-cli` store. Check the Hub's sign-in when the terminal works but native catalogue
requests report that it is not logged in.
