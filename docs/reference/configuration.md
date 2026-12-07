# Configuration reference

Zest works with no configuration at all: every setting has a default. This
page lists every setting. `zest config --explain` prints the effective value
of each one and the layer that set it; `zest config get <key>` and
`zest config set <key> <value>` read and write single settings (`--project`
writes the project file).

## Files and precedence

Later layers override earlier ones; objects merge key by key, and lists and
scalars replace.

1. Defaults (this page).
2. The user file: `zest config path` prints its location.
   - Linux: `$XDG_CONFIG_HOME/zest/config.json` (default `~/.config/zest/config.json`)
   - macOS: `~/Library/Application Support/Zest/config.json` (or `$XDG_CONFIG_HOME/zest/config.json` when that is set)
   - Windows: `%APPDATA%\Zest\config.json`
   - With `ZEST_HOME` set: `$ZEST_HOME/config.json`
3. The project file, `.zest/config.json` in the workspace root. Keys that
   could run code or reach the network (`permissions`, `mcp`, `providers`,
   `preview.command`, `renderer.executablePath`, `shell`) apply only after
   you trust the workspace (`zest trust`); until then they are ignored with
   a warning.
4. Environment variables (below).
5. Command-line options (`zest --help`).

Files are JSON. Unknown keys are errors, so typos are caught; an invalid file
exits with code 3 and names the key. Credentials never go in these files
(below).

## Models

| Key | Default | Meaning |
|---|---|---|
| `models.orchestration` | `auto` | The model that plans and calls tools (agent mode). `auto`: `anthropic/claude-opus-5-5` when an Anthropic credential is present. |
| `models.design` | `auto` | The model that writes pages. `auto` follows orchestration; without an orchestration model, a design service that has a credential (Juice-1) fills it. Any chat model works, or a design service such as `juice/juice-1`. |
| `models.vision` | `auto` | The model that critiques screenshots. `auto` follows orchestration when it accepts images. |
| `models.engineering` | `auto` | The model for engineering work. `auto` follows orchestration when it can call tools. |
| `effort` | `high` | Reasoning effort for models that support it (Anthropic): `low`, `medium`, `high`, `xhigh`, `max`. |

A model reference is `provider/model` (the provider id from `providers`),
`auto`, or `none` (the role stays empty). `zest models` shows what each role
resolved to and why.

## Providers

`providers.<id>` declares a provider; `<id>` is what model references use.
The built-in ones are `anthropic`, `openai`, `gemini`, `ollama` and `juice`
(see [`docs/providers/`](../providers/README.md)); entries you add merge with
them.

| Key | Meaning |
|---|---|
| `providers.<id>.type` | `anthropic`, `openai-compatible`, `gemini` or `juice`. |
| `providers.<id>.baseUrl` | The API's base URL. Required for `openai-compatible` servers other than OpenAI. |
| `providers.<id>.apiKeyEnv` | The name of the environment variable that holds the key. Never the key itself. |
| `providers.<id>.headers` | Extra HTTP headers. A value `env:NAME` is read from the environment variable `NAME`. |
| `providers.<id>.timeoutMs` | Request timeout. |
| `providers.<id>.refusalFallbacks` | Anthropic only: retry a refused turn on a fallback model server-side (default `true`). |
| `providers.<id>.models.<model>` | What a model can do, for models the adapter does not know (custom servers). Overrides the adapter's defaults. |
| `providers.<id>.models.<model>.contextWindow` | Context window, in tokens. |
| `providers.<id>.models.<model>.maxOutputTokens` | Output limit, in tokens. A design model writes a whole page per request, so give it room. |
| `providers.<id>.models.<model>.toolCalling` | Whether the model calls tools (needed for orchestration). |
| `providers.<id>.models.<model>.imageInput` | Whether the model accepts images (needed for vision; lets a design model see references). |
| `providers.<id>.models.<model>.structuredOutput` | Whether the model supports structured output. |
| `providers.<id>.pricing.<model>` | Prices, so budgets can count cost (Zest ships no prices). |
| `providers.<id>.pricing.<model>.inputPerMTok` | USD per million input tokens. |
| `providers.<id>.pricing.<model>.outputPerMTok` | USD per million output tokens. |
| `providers.<id>.pricing.<model>.cacheReadPerMTok` | USD per million cache-read tokens (default: the input price). |
| `providers.<id>.pricing.<model>.cacheWritePerMTok` | USD per million cache-write tokens (default: the input price). |
| `providers.<id>.pricing.<model>.perGenerationUsd` | USD per generated design, for design services priced per job. |

Unknown OpenAI-compatible servers default to a 32k context window, 4096
output tokens, tool calling, and no images.

### Credentials

Zest reads a provider's key from its `apiKeyEnv` variable, then from the OS
credential store (`zest auth <provider>` saves one there; macOS Keychain,
Windows Credential Manager, or the Secret Service on Linux). For Anthropic,
an `ant auth login` sign-in and `ANTHROPIC_AUTH_TOKEN` also work. OpenAI-compatible
servers on `localhost` need no key. `zest auth` shows where each credential
comes from, never its value.

## Permissions

| Key | Default | Meaning |
|---|---|---|
| `permissions.mode` | `ask` | `read-only`, `ask`, `workspace-auto` (changes inside the workspace without asking) or `unrestricted`. |
| `permissions.acknowledgeUnrestricted` | `false` | Must be `true` in a configuration file before `unrestricted` takes effect from configuration. |
| `permissions.allowCommands` | `[]` | Command prefixes run without asking in `workspace-auto`, for example `"npm run build"`. |
| `permissions.denyCommands` | `[]` | Command patterns always refused (case-insensitive substring). |
| `permissions.allowDomains` | `[]` | Hosts the browser may open without asking in `workspace-auto`. |
| `permissions.allowMcpTools` | `[]` | External MCP tools run without asking in `workspace-auto`, as `server/tool` or `server/*`. |

Nothing a model, a file or a web page says can change these settings.

## Budgets

Every run stops at the first limit it reaches and says which one.

| Key | Default | Meaning |
|---|---|---|
| `budgets.maxIterations` | `40` | Model turns in one agent run (1–500). |
| `budgets.maxToolCalls` | `200` | Tool calls in one run (1–5000). |
| `budgets.maxDesignGenerations` | `6` | Design generations in one run: one model request or design job each (0–100). |
| `budgets.maxRefinements` | `2` | Render, evaluate and refine rounds after the first design (0–20). |
| `budgets.maxDurationMs` | `1800000` | Wall time of one run (at least 10 s). |
| `budgets.maxTokens` | none | Input plus output tokens in one run. |
| `budgets.maxCostUsd` | none | Cost in USD; enforced only for models with `pricing`. |

## Rendering and preview

| Key | Default | Meaning |
|---|---|---|
| `renderer.executablePath` | detected | Chrome, Edge or Chromium. Detected from standard locations when unset. |
| `renderer.headless` | `true` | Run the browser without a window. |
| `renderer.viewports` | desktop, tablet, mobile | Named viewports to render. |
| `renderer.viewports.<name>.width` | | Width in CSS pixels (200–7680). |
| `renderer.viewports.<name>.height` | | Height in CSS pixels (200–4320). |
| `renderer.viewports.<name>.deviceScaleFactor` | `1` | Device pixel ratio (1–4). |
| `renderer.viewports.<name>.mobile` | `false` | Mobile emulation (touch, mobile viewport). |
| `renderer.navigationTimeoutMs` | `30000` | Page load timeout. |
| `preview.command` | detected | The command that starts the project's dev server; detected from `package.json` when unset. |
| `preview.url` | detected | The URL to open; read from the dev server's output when unset. |
| `preview.startTimeoutMs` | `90000` | How long to wait for the dev server. |

The default viewports are desktop 1440×900, tablet 834×1112 (mobile) and
mobile 390×844 at 2× (mobile).

## MCP servers

`mcp.servers.<name>` connects an MCP server to agent runs. `zest mcp add`
writes these entries (`zest mcp --help`).

| Key | Meaning |
|---|---|
| `mcp.servers.<name>.command` | A stdio server: the program to start. |
| `mcp.servers.<name>.args` | Its arguments (default `[]`). |
| `mcp.servers.<name>.env` | Environment variables for it; values `env:NAME` are read from Zest's environment. |
| `mcp.servers.<name>.cwd` | Its working directory. |
| `mcp.servers.<name>.url` | A Streamable HTTP server (an HTTP+SSE server is tried when that fails). |
| `mcp.servers.<name>.headers` | HTTP headers for it; values `env:NAME` are read from the environment. |
| `mcp.servers.<name>.enabled` | `false` keeps the entry without connecting (default `true`). |

## Interface, shell and logging

| Key | Default | Meaning |
|---|---|---|
| `shell` | `auto` | The shell for commands: `auto`, `pwsh`, `powershell`, `cmd`, `posix`, or a path. |
| `ui.showReasoning` | `true` | Show the model's reasoning summaries. |
| `ui.reducedMotion` | `false` | No spinners or animation. |
| `logging.level` | `info` | Log file level: `trace`, `debug`, `info`, `warn`, `error`. The log, `zest.log`, is in `~/.local/state/zest/logs` (Linux), `~/Library/Logs/Zest` (macOS) or `%LOCALAPPDATA%\Zest\Logs` (Windows); secrets are redacted. |

## Environment variables

| Variable | Sets or means |
|---|---|
| `ZEST_PERMISSION_MODE` | `permissions.mode` |
| `ZEST_ORCHESTRATION_MODEL`, `ZEST_DESIGN_MODEL`, `ZEST_VISION_MODEL`, `ZEST_ENGINEERING_MODEL` | `models.*` |
| `ZEST_MAX_ITERATIONS`, `ZEST_MAX_TOOL_CALLS`, `ZEST_MAX_DESIGN_GENERATIONS`, `ZEST_MAX_REFINEMENTS`, `ZEST_MAX_TOKENS`, `ZEST_MAX_COST_USD` | `budgets.*` |
| `ZEST_BROWSER_PATH` | `renderer.executablePath` |
| `ZEST_SHELL` | `shell` |
| `ZEST_LOG_LEVEL` | `logging.level` |
| `ZEST_<PROVIDER>_BASE_URL` | `providers.<provider>.baseUrl` |
| `ZEST_HOME` | One folder for Zest's configuration, data, cache, state and logs. |
| `ZEST_CREDENTIAL_STORE=none` | Do not use the OS credential store. |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `JUICE_API_KEY` | The built-in providers' keys (each provider's `apiKeyEnv`). |
| `NO_COLOR` | No colors. |
| `CI` (also `GITHUB_ACTIONS`, `GITLAB_CI`, `BUILDKITE`, `TF_BUILD`) | A CI system: Zest never opens the interactive interface and never prompts. |
