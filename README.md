<p align="center">
  <img src="docs/assets/logo.svg" width="96" height="96" alt="Zest logo">
</p>

<h1 align="center">zest.</h1>

<p align="center">The design-native agent harness. Open source; bring any model.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@z3st-ai/cli"><code>@z3st-ai/cli</code></a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

Zest is an open-source, provider-neutral command-line agent for frontend
design work: what open coding agents are for code, Zest is for design. It
turns design requirements into real frontend files in your project, renders
them in Chromium, inspects the result with deterministic checks (overflow,
clipped text, broken images, contrast, missing labels, console errors) and
model-based critique, and refines until the requirements are met or the
budget runs out. It runs on macOS, Windows and Linux, with no WSL requirement.

Bring any model. One chat model with tool calling (Anthropic, OpenAI, Gemini,
or any OpenAI-compatible server, local ones such as Ollama included) does
everything: it plans, designs, critiques and edits. Each role can also use a
different model, and a dedicated design generator such as Juice-1 can fill
the design role.

> [!IMPORTANT]
> **Zest is pre-release.** `@z3st-ai/cli` has not been published to npm yet;
> build it from source to try the `zest` command. So far it has been tested on
> Linux, and against scripted model servers rather than live model APIs.

## Installation

No release has been published yet. Once the first one is, Zest installs with
any of these:

| Channel | Install | Needs |
|---|---|---|
| npm | `npm install -g @z3st-ai/cli` | Node.js 22.13 or later |
| Homebrew (macOS, Linux) | `brew install z3st-ai/tap/zest` | (installs Node.js) |
| Scoop (Windows) | `scoop bucket add z3st-ai https://github.com/z3st-ai/scoop-bucket` then `scoop install z3st-ai/zest` | nothing |
| WinGet (Windows) | `winget install --id z3st-ai.zest` | nothing; available once the manifest is accepted into winget-pkgs |
| Standalone archive | download `zest-<version>-<os>-<arch>` from [GitHub Releases](https://github.com/z3st-ai/cli/releases) | nothing |

Standalone archives exist for Linux, macOS and Windows on x64 and arm64. Keep
the `zest` executable and the `lib` folder beside it together, and put the
folder on your `PATH`; `SHA256SUMS` lists every archive's checksum. The
executables are not yet signed: Windows SmartScreen warns about them, and
macOS blocks a downloaded copy until you allow it in System Settings →
Privacy & Security (or install with npm or Homebrew instead).

Rendering uses a Chrome, Edge or Chromium already on your machine; Zest
downloads no browser. `zest doctor` checks everything, and `zest update`
tells you the upgrade command for the way you installed it.

## Usage

Run `zest` in a project to open the interactive interface: describe what you
want to design, and follow up in plain words; the session continues. Type `/`
for commands (`/design`, `/critique`, `/refine`, `/preview`, `/model`,
`/permissions`, `/resume`, …) and `@` to mention a file. Enter sends; Ctrl+J
or Alt+Enter adds a line; Esc interrupts; Ctrl+C twice quits; `/help` lists
the rest.

Every interface action is also a command, for scripts and CI:

```sh
zest init                                  # .zest/ and a ZEST.md for project instructions
zest doctor --live                         # browser, credentials (free checks), configuration
zest design "A pricing page for a note-taking app"
zest design "Design a modern aviation operations dashboard" --non-interactive --json
zest refine "Larger headline on mobile"    # continue the latest session
zest critique ./src --json                 # render, measure, critique; exit 10 if it fails
zest screenshot dist/index.html --viewport desktop,mobile
zest preview --open                        # the project's dev server, or a static server
zest tokens                                # the project's design tokens
zest sessions · zest resume · zest export  # sessions are stored per workspace
zest config --explain                      # every setting and where it comes from
```

`zest design` runs in **agent mode** when an orchestration model is available
(the model plans and works through the tools: it edits files directly, or
writes whole pages with `generate_design`) and as the **design pipeline**
otherwise or with `--pipeline` (the design model generates; Zest renders,
checks and refines). Results go to stdout (`--json`
for one JSON document); progress goes to stderr. `zest --help` lists every
option and the exit codes. Without a terminal (a pipe, CI, `--json`), bare
`zest` prints the help.

## Permissions and budgets

Zest asks before it acts, and only its permission manager decides; nothing a
model, a file, a web page or an MCP server says can change the mode.

| Mode | Without asking | Asks | Refused |
|---|---|---|---|
| `read-only` | reading in the workspace, rendering, critiquing | external MCP tools, other hosts | file changes, deletions, commands, page scripts |
| `ask` (default) | reading in the workspace, rendering local pages | file changes, commands, page scripts, other hosts, external MCP tools, each deletion | |
| `workspace-auto` | changes inside the workspace; commands, hosts and MCP tools on your allow lists | everything else, each deletion | |
| `unrestricted` | everything | | |

Choose a mode with `--permission-mode` (`-p`) or `permissions.mode`.
`unrestricted` set in a configuration file needs
`permissions.acknowledgeUnrestricted: true` too; `permissions.denyCommands`
refuses matching commands in every mode. In the interactive interface,
`/permissions` changes the mode and prompts offer "allow for this session".

Every run has budgets: model turns (40), tool calls (200), design generations
(6), refinement rounds (2), time (30 minutes) and, when you set them, tokens
and cost (cost needs the prices you pay: Zest ships none). A run stops at
the first limit and says which one (exit code 6). Set them per run
(`--max-generations 2 --max-duration 10m`) or in `budgets.*`. All settings:
[`docs/reference/configuration.md`](docs/reference/configuration.md).

## Providers

Credentials are read from the environment or from the operating system's
credential store (`zest auth <provider>` stores a key; `zest auth` shows where
each credential comes from). They are never written to configuration files or
logs. For Anthropic, `ant auth login` (a browser sign-in, no key to manage) is
picked up automatically.

| Provider id | Models | Credential |
|---|---|---|
| `anthropic` | `anthropic/<model>`; `auto` uses Claude Opus 5.5 | `ant auth login`, or `ANTHROPIC_API_KEY` |
| `openai` | `openai/<model>` | `OPENAI_API_KEY` |
| `gemini` | `gemini/<model>` | `GEMINI_API_KEY` |
| `ollama` | `ollama/<model>`, a local Ollama server at `http://localhost:11434/v1` | none |
| any id you add | any OpenAI-compatible server (`"type": "openai-compatible"`, your `baseUrl`) | the variable you name in `apiKeyEnv`, or none |
| `juice` | `juice/juice-1`, a dedicated design generator (design role only) | `JUICE_API_KEY` |

Zest has four model roles: **orchestration** (plans and calls tools),
**design** (writes pages), **vision** (critiques screenshots) and
**engineering**. Each defaults to `auto`: orchestration uses Claude Opus 5.5
when an Anthropic credential is present, and the other roles follow
orchestration when that model can do the job. Any role can name any model:

```sh
zest --model openai/<model> design "A pricing page"   # one run
zest config set models.orchestration ollama/<model>    # every run
```

Any other OpenAI-compatible server is one entry in your user configuration
file (`zest config path` prints where it is; a project's `.zest/config.json`
may add providers only after you trust the workspace). Declare what the model
can do when the defaults for unknown servers (32k context, 4096 output
tokens, no images) are too small; a whole page needs room to be written:

```json
{
  "providers": {
    "my-server": {
      "type": "openai-compatible",
      "baseUrl": "http://localhost:8080/v1",
      "models": { "<model>": { "contextWindow": 128000, "maxOutputTokens": 16000, "imageInput": true } }
    }
  },
  "models": { "orchestration": "my-server/<model>" }
}
```

Zest uses only capabilities each provider documents. The Juice-1 integration
is built from its official API reference
(`https://api.tryjuice.ai/v1/openapi.json`). Local servers,
gateways, credentials and pricing: [`docs/providers/`](docs/providers/README.md).

## Principles

- **Real files, real rendering.** Output is source code in your project,
  checked in a real browser at desktop, tablet and mobile sizes.
- **No fake scores.** Measurable problems are measured. Model critique is
  reported as critique, never as a number.
- **You stay in control.** Four permission modes (read-only, ask,
  workspace auto-approve, explicit unrestricted). Files, web pages and model
  output can never change the permission mode.
- **Budgets.** Iterations, tool calls, design generations, time, tokens and,
  where you configure pricing, cost.
- **Private by default.** No telemetry.

## Building from source

```sh
git clone https://github.com/z3st-ai/cli.git zest
cd zest
npm install -g pnpm@12.26.0   # the version pinned in package.json
pnpm install
pnpm check                    # build, type check, boundaries, English, tests
```

After `pnpm build`, run the CLI with `pnpm zest <command>` (or
`node apps/cli/dist/bin.js`). The repository is a pnpm monorepo:
`packages/*` are internal libraries, `apps/cli` is the published package. See
[`CONTRIBUTING.md`](CONTRIBUTING.md) for the layout and the rules every
change follows.

## Documentation

- [`docs/reference/commands.md`](docs/reference/commands.md): every command and option.
- [`docs/reference/configuration.md`](docs/reference/configuration.md): every setting and environment variable.
- [`docs/providers/README.md`](docs/providers/README.md): providers, credentials, local servers, model roles, cost.
- [`docs/guides/mcp.md`](docs/guides/mcp.md): MCP servers in Zest, and Zest in Claude Code, Codex and OpenCode.
- [`docs/guides/ci.md`](docs/guides/ci.md): scripts and CI, with GitHub Actions examples.

## Security

Please report vulnerabilities privately; see [`SECURITY.md`](SECURITY.md).

## License

[Apache License 2.0](LICENSE). See also [`NOTICE`](NOTICE).
