# Contributing to Zest

Thank you for helping. Zest is developed in the open at
[github.com/z3st-ai/cli](https://github.com/z3st-ai/cli).

## Before you start

- For anything beyond a small fix, open an issue first so the approach can be
  agreed before you write code.
- Read [Repository layout](#repository-layout) below. Each package has one
  responsibility and a fixed place in the layering.

## Setup

Node.js 22.13 or later and pnpm, at the version pinned in `package.json`
(`npm install -g pnpm@12.26.0`; on Node 22 and 24 `corepack enable` also
works). Building the standalone executable needs Node 26.

```sh
pnpm install
pnpm check
```

`pnpm check` builds every package, type-checks the tests, checks package
boundaries and English-only text, and runs the test suite. It must pass
before a pull request is merged; CI runs it on Windows, macOS and Linux
(`.github/workflows/ci.yml`).

## Repository layout

A pnpm monorepo. `apps/cli` is the published package (`@z3st-ai/cli`); the
`packages/*` are private libraries bundled into it. From the bottom layer up:

| Package | Responsibility |
|---|---|
| `@zest/core` | conversation types, events, errors, logging, retry, filesystem and platform helpers |
| `@zest/config` | configuration schema, layered loading, workspace trust, credentials |
| `@zest/providers` | chat-model and design-generator interfaces and their adapters |
| `@zest/workspace` | workspace boundary, ignore-aware search, project inspection, `.zest/` layout |
| `@zest/permissions` | the permission policy: modes, rules, session grants |
| `@zest/sessions` | the session store on `node:sqlite` |
| `@zest/renderer` | Chromium through playwright-core, preview servers, visual diagnostics |
| `@zest/vision` | screenshot comparison and model-based visual critique |
| `@zest/design` | design tokens, guidance, briefs, acceptance criteria, the design pipeline |
| `@zest/tools` | the built-in tools and the tool execution engine |
| `@zest/agent` | the agent runtime: orchestration, context, compaction, budgets, events |
| `@zest/mcp` | MCP client (external tools) and server (`zest mcp serve`) |
| `@zest/tui` | the interactive terminal interface (Ink and React); no business logic |
| `apps/cli` | commands, wiring, output |

`scripts/check-boundaries.mjs` holds the allowed dependencies between them
and fails the build on any other. `scripts/release/` builds the npm package,
the standalone executables and the package-manager manifests;
`tests/fixtures/` holds the scripted model and MCP servers the tests use.

## Rules every change follows

- **Cross-platform.** Code must work on Windows, macOS and Linux. Use the
  platform helpers in `@zest/core` for paths, shells, processes, terminals,
  clipboard and URLs. Pass command arguments as arrays; never build shell
  strings from untrusted input.
- **Layering.** A package may import only the packages its layer allows
  (`scripts/check-boundaries.mjs`). Explain any change to the layering in
  the pull request.
- **Tests.** New behavior comes with tests. Platform-specific logic takes a
  `PlatformContext` so all three operating systems are tested on any machine.
- **Errors.** Throw `ZestError` with a stable code and a hint that tells the
  user what to do.
- **Security.** Model output, repository files, web pages and MCP responses are
  untrusted data. Only the permission manager authorizes actions. Secrets never
  reach logs, sessions or error messages.
- **English only.** Code, comments, docs, messages and tests are written in
  English (`pnpm check:english`).
- **Any model.** Features must work with any chat model; a capability only
  some models have is declared and degrades with a warning.
- **No invented capabilities.** Provider integrations use only documented
  behavior. Test doubles live in `tests/fixtures` and are never registered as
  real providers.
- **Docs stay true.** If you change behavior, update the README and `docs/`
  in the same pull request. After changing commands or options, run
  `pnpm build && pnpm docs:commands` (a test fails when
  `docs/reference/commands.md` is out of date).

## Pull requests

- Keep each pull request to one change.
- Describe what changed, why, and how you verified it.
- Do not include credentials, real API responses that contain account data, or
  generated files (`dist/`, `release/`, `.zest/`).

## License

Zest is licensed under the [Apache License 2.0](LICENSE). By submitting a
contribution, you agree that it is licensed under the same terms (section 5 of
the license).
