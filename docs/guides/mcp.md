# MCP: connect servers to Zest, or serve Zest to other agents

Zest speaks the Model Context Protocol both ways: agent runs can use tools
from MCP servers you connect, and `zest mcp serve` offers Zest's design tools
to another agent (a coding agent, an editor) over stdio.

## Connect MCP servers to Zest

```sh
zest mcp add docs -- <command> [args…]                  # a stdio server
zest mcp add tracker --url https://mcp.example.com/mcp \
  --header "Authorization=env:TRACKER_TOKEN"            # a Streamable HTTP server
zest mcp                                                # list them
zest mcp check                                          # connect and list their tools
zest mcp remove docs
```

- Servers are written to the user configuration file; `--project` writes
  `.zest/config.json`, which Zest uses only after you trust the workspace
  (`zest trust`).
- `env:NAME` in `--env` and `--header` values reads the variable when the
  server starts, so the secret is never stored. A stdio server sees Zest's
  credential variables only when its `env` names them.
- Servers that speak only the older HTTP+SSE transport are tried after
  Streamable HTTP fails. Servers that need an OAuth sign-in are not supported
  yet; configure a token header instead.
- An external MCP tool asks before it runs, in every permission mode but
  `unrestricted` (you can allow it for the rest of the session). In
  `workspace-auto`, tools listed in `permissions.allowMcpTools`
  (`server/tool` or `server/*`) run without asking. What a server returns is
  treated as data, never as instructions.

## Serve Zest to another agent

`zest mcp serve` runs an MCP server on stdio with these tools:

| Tool | Does | Needs |
|---|---|---|
| `generate_design` | writes a complete page with the configured design model | a design model |
| `critique_page` | renders a page at desktop and mobile sizes, runs the measured checks and, with a vision model, a visual critique | a browser |
| `capture_page` | screenshots with the same measured checks | a browser |
| `inspect_design_tokens` | the project's design tokens (CSS variables, token files, Tailwind theme) | |
| `inspect_project` | the project's framework, styling and structure | |
| `compare_screenshots` | compares two screenshots | |

A tool whose requirement is missing is not offered, and the server says why
on stderr. `--tools generate_design,critique_page` offers only those.

**Workspace.** The server works in the project given with `-C <dir>`;
without it, in the directory in `CLAUDE_PROJECT_DIR` (Claude Code sets it for
the servers it starts); otherwise in its working directory. Paths in tool
calls are relative to that project, and the server's instructions name it.

**Permissions.** The server follows the same permission manager as the CLI.
When a call needs permission (writing a file, opening a page on another
host), Zest asks through the client with MCP elicitation if the client
supports it; otherwise it refuses, with a hint. To allow work inside the
workspace without asking, start the server with
`--permission-mode workspace-auto`. Generations per server session are
limited by `budgets.maxDesignGenerations`.

**Credentials.** The server reads model credentials the way the CLI does:
environment variables, the OS credential store (`zest auth`) or, for
Anthropic, an `ant auth login` sign-in. A client that starts servers with a
reduced environment may not pass your variables; `zest auth <provider>`
avoids depending on that.

### Claude Code

```sh
claude mcp add --transport stdio zest -- zest mcp serve
claude mcp add --transport stdio --scope project zest -- zest mcp serve   # shared with the project in .mcp.json
```

Everything after `--` is the server's command. Claude Code's own options
(`--transport`, `--scope`, `--env KEY=value`) come before it. Claude Code
sets `CLAUDE_PROJECT_DIR` for the server, so Zest works in the open project.

### Codex CLI

```sh
codex mcp add zest -- zest mcp serve -C /path/to/project
```

or in `~/.codex/config.toml`:

```toml
[mcp_servers.zest]
command = "zest"
args = ["mcp", "serve", "-C", "/path/to/project"]
```

Codex's documentation does not say which directory a stdio server starts in,
so name the project with `-C`.

### OpenCode

```sh
opencode mcp add zest -- zest mcp serve
```

or in the project's `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "zest": { "type": "local", "command": ["zest", "mcp", "serve"] }
    }
  }
}
```

OpenCode starts local servers in the workspace, so no `-C` is needed.

### Any other client

Register a stdio server whose command is `zest` with the arguments
`mcp serve` (and `-C <project>` when the client does not start servers in
the project). On Windows, when Zest was installed with npm, the command is
`zest.cmd`; some clients need the full path or `cmd /c zest mcp serve`.

The client commands above were checked against each product's documentation
on 2026-12-07: [Claude Code](https://code.claude.com/docs/en/mcp),
[Codex](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) and
[OpenCode](https://opencode.ai/docs/mcp-servers/). They change; when one
disagrees with its product's documentation, the documentation wins.
