# Zest in scripts and CI

Every interface action is a command, so Zest runs in scripts and CI without a
terminal. Under CI (`CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `BUILDKITE` or
`TF_BUILD` set), with `--non-interactive`, or when stdin is not a terminal,
Zest never prompts: anything that would ask is refused with a message that
says which setting allows it.

- `--json` prints one JSON document on stdout; progress and warnings go to
  stderr.
- Exit codes are stable (see `zest --help`): `0` success, `2` usage, `3`
  invalid configuration, `4` credentials, `5` permission denied, `6` a
  budget used up, `7` provider error, `8` no browser, `10` the page did not
  pass its checks.
- Rendering needs Chrome, Edge or Chromium. Zest finds them in their standard
  locations; elsewhere, set `ZEST_BROWSER_PATH` or `--browser`.

## Check pages on every pull request

`zest critique` needs no model: it renders each page at desktop and mobile
sizes and runs the measured checks (horizontal overflow, clipped text,
contrast, small text, broken images, console errors and more). It exits `10`
when a finding at or above `--fail-on` (default `error`) remains.

```yaml
name: Design checks
on: pull_request
jobs:
  critique:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: actions/setup-node@v6
        with:
          node-version: 24
      - run: npm ci && npm run build
      - run: npm install --global @z3st-ai/cli
      - run: zest critique dist --json > critique.json
      - uses: actions/upload-artifact@v6
        if: always()
        with:
          name: critique
          path: |
            critique.json
            .zest/screenshots/
```

Useful options: `--viewport desktop,tablet,mobile`, `--ignore small-text`
(kinds that never fail), `--fail-on warning`, `--dev` (render the dev server
instead of the built files). With a vision model configured, the visual
critique is added; `--fail-on-critique major` lets it fail the check, and
`--no-critique` skips it.

The JSON result has `passed`, and for each viewport the screenshot path, the
finding counts by kind, and each finding with its selector, message, position
and measurements.

## Generate designs in CI

Design runs need a model and permission to write files. Pass the key as a
secret, allow changes inside the workspace, and set budgets:

```yaml
      - run: >
          zest design "A pricing page that matches the existing site"
          --permission-mode workspace-auto
          --max-generations 2 --max-duration 10m --json > design.json
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

Any provider works the same way (`OPENAI_API_KEY` with `--model openai/<model>`,
and so on); see [providers](../providers/README.md). In `workspace-auto`,
commands still ask (and are therefore refused) unless
`permissions.allowCommands` lists them, and nothing outside the workspace is
written. A run that hits a budget exits `6` and says which one.

## Sessions and reports

Each run is a session in `.zest/sessions/`. `zest export --format json -o
run.json` writes the latest one (the model's messages, tool calls, files
changed, usage); `zest export` without `--format` writes Markdown.
