# Providers

Zest is provider-neutral: any chat model can orchestrate and
design. A provider is an entry under `providers` in the configuration; a model
is named `provider/model`. Five providers are built in, and any
OpenAI-compatible server can be added. Nothing is contacted unless a model
role names it.

| Provider id | Type | Endpoint | Credential |
|---|---|---|---|
| `anthropic` | `anthropic` | Anthropic's API | `ant auth login`, `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` |
| `openai` | `openai-compatible` | `https://api.openai.com/v1` | `OPENAI_API_KEY` |
| `gemini` | `gemini` | `https://generativelanguage.googleapis.com/v1beta` | `GEMINI_API_KEY` |
| `ollama` | `openai-compatible` | `http://localhost:11434/v1` | none (local) |
| `juice` | `juice` | `https://api.tryjuice.ai/v1` | `JUICE_API_KEY` |

`zest models` shows which model fills each role and where its credential
comes from; `zest doctor --live` checks credentials with free requests only.

## Credentials

Zest looks for a provider's key in its `apiKeyEnv` environment variable, then
in the operating system's credential store. To save a key in the store:

```sh
zest auth openai            # asks for the key (hidden), or reads it from stdin
zest auth                   # where each credential comes from (never its value)
zest auth openai --remove
```

Keys never go in configuration files, logs or sessions, and `zest config set`
refuses values that look like keys. Dev servers and commands never see the
credential variables, and an MCP server sees one only when its `env` names it.

For Anthropic, the simplest sign-in is the browser one:

```sh
ant auth login              # or set ANTHROPIC_API_KEY
```

Zest picks up the `ant` sign-in through the Anthropic SDK and never opens its
credentials file.

## Model roles

| Role | Does | Needs | `auto` |
|---|---|---|---|
| orchestration | plans, calls tools, edits files (agent mode) | tool calling | Claude Opus 5.5 when an Anthropic credential is present |
| design | writes whole pages | text output | the orchestration model; without one, a design service that has a credential |
| vision | critiques screenshots | image input | the orchestration model when it accepts images |
| engineering | engineering work | tool calling | the orchestration model |

Set a role for one run with `--model`, `--design-model` or `--vision-model`,
or for every run:

```sh
zest config set models.orchestration openai/<model>
zest config set models.design gemini/<model>
zest config set models.vision none        # automated checks only
```

When a model lacks a capability a feature uses (images for references and
critique, seeds, hosted assets), Zest says so and continues without it; it
never assumes one.

## Local servers

Ollama is built in: start it, pull a model, and name it.

```sh
zest --model ollama/<model> design "A landing page for a bakery"
```

Any other OpenAI-compatible server (a local one, a gateway, or a hosted
service) is one entry in your user configuration file (`zest config path`).
Servers on `localhost`, `127.0.0.1` or `[::1]` need no key; for others, name
the variable that holds it in `apiKeyEnv`:

```json
{
  "providers": {
    "local": {
      "type": "openai-compatible",
      "baseUrl": "http://localhost:8080/v1",
      "models": {
        "<model>": { "contextWindow": 128000, "maxOutputTokens": 16000, "toolCalling": true, "imageInput": false }
      }
    },
    "gateway": {
      "type": "openai-compatible",
      "baseUrl": "https://gateway.example.com/v1",
      "apiKeyEnv": "GATEWAY_API_KEY",
      "headers": { "X-Team": "design" }
    }
  },
  "models": { "orchestration": "local/<model>" }
}
```

Zest does not know what an unknown server's models can do, so it assumes a
32k context window, 4096 output tokens, tool calling and no images. A design
model writes a whole page in one response: declare a larger
`maxOutputTokens` when the model supports it, or pages may be cut off (Zest
warns when a page ends early). A project's `.zest/config.json` may add
providers only after you trust the workspace (`zest trust`).

## Cost

Zest ships no prices. To let `--max-cost` and the run summary count cost,
declare the prices you pay:

```json
{
  "providers": {
    "openai": {
      "type": "openai-compatible",
      "baseUrl": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "pricing": { "<model>": { "inputPerMTok": 0, "outputPerMTok": 0 } }
    }
  }
}
```

(Replace the zeros with your prices in USD per million tokens. Design services
priced per job use `perGenerationUsd`.) Without pricing, budgets still count
tokens, generations, tool calls and time.

## Design services

A design service generates pages from a brief instead of chatting. Juice-1 is
one, and fills the design role only (a chat model still orchestrates, if you
want agent mode):

```sh
zest auth juice                           # or set JUICE_API_KEY
zest config set models.design juice/juice-1
zest design "A landing page for a bakery" --pipeline --seed 7
```

What Zest uses is what the Juice API documents
(`https://api.tryjuice.ai/v1/openapi.json`): up to 4 reference images
(`--image`), up to 5 earlier designs to build on (refinements), up to 4
variants per brief, a seed for repeatable output, and cancellation. Pages
use images Juice hosts; `--assets local` downloads them next to the page.
Juice is paid from prepaid credits and publishes no per-request price; set
`pricing.juice-1.perGenerationUsd` under the `juice` provider to let
budgets count cost.
