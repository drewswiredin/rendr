# rendr

**Ask anything. The answer takes whatever shape fits it best.**

rendr is a chat assistant whose defining feature is the *interface*. Instead
of a wall of text, the agent chooses the best **form** for each reply — prose,
a comparison table, a chart, a diagram, an interactive simulation, or a
document that lives beside the conversation and gets iterated on. It is a
working demonstration of the current state of **generative UI**: an LLM that
streams user interface, not just words, with the guardrails that make that
safe to ship.

![rendr — a chat about simulation theory on the left; on the stage, an interactive three.js piece the agent built: nested simulated worlds with sliders for sims-per-world and nesting depth, and a "Where am I?" button](docs/screenshot.jpg)

> Try: *"Paris or Rome for three days in October?"* → a side-by-side
> comparison. *"Teach me about simulation theory"* → prose with a structured
> breakdown. *"Visualize it in 3D"* → a three.js piece with sliders, built on
> the fly and pinned to the stage. *"Plan my week"* → a document you both edit.

## What it demonstrates

Generative UI comes in tiers, and rendr has all four, each with its own
mechanism and safety boundary:

| Channel | What it is | How it works | Boundary |
| --- | --- | --- | --- |
| **Prose** | Markdown, code, math, mermaid diagrams | [Streamdown](https://streamdown.ai) renders the stream as it arrives | always on |
| **Inline UI** | Structured components inside a reply: comparisons, key facts, steps, timelines, charts, itineraries, pros/cons, image grids, questions with choices, small forms | [json-render](https://github.com/vercel-labs/json-render): the model streams a JSON spec against a **typed catalog** (`lib/ui/catalog.ts`, Zod-defined shadcn primitives + composites); the client renders it progressively. Forms and Choices answer back through a `reply` action | constrained vocabulary — the model can only compose what the catalog allows |
| **Pieces** | Freeform agent-authored HTML: animations, interactives, simulations, 3D scenes, mini-apps | An [MCP Apps](https://modelcontextprotocol.io) host. The piece runs on a **second origin** behind a strict CSP; the only libraries available are a pinned, load-tested CDN manifest (`lib/pieces/manifest.ts` — three, d3, p5, Chart.js, Plotly, Leaflet, matter-js, Tone.js, …). A small `rendr` API lets the piece talk back (`rendr.send()`, `rendr.setContext()`) so the agent knows what the user did | sandboxed origin + CSP + library allow-list |
| **Artifacts** | Persistent, versioned things: `html` pieces, `mermaid` diagrams, `markdown` documents | The **stage**: a pane of tabs beside the chat. The agent creates and edits through tools (`createArtifact`, `editArtifact`, `rewriteArtifact`, `readArtifact`), or, on models whose tool arguments don't stream (Gemini), as `<rendr-artifact>` tags in the reply that the server lifts into the same tool parts; the user can edit directly; every change is a version | shared workspace with history |

The choice of form is the model's, guided by a prompt rubric
(`lib/ai/prompts.ts`) that is deliberately restrained: most replies are prose;
structure when the content has structure; a piece only when *seeing it move*
teaches more than a picture; the stage only for things worth keeping open.

Other things worth showing:

- **Research via MCP.** Any MCP server's tools are available to the agent
  (`rendr.mcp.json`). Out of the box: DuckDuckGo search + page fetch, no keys.
  Consecutive lookups collapse into one "Looked up …" line; found images go
  into an `Images` piece with captions and source links.
- **Replies survive navigation.** Generation runs to completion server-side;
  leaving and returning to a chat reconnects to the live stream.
- **Four model backends behind one picker.** Claude on a Claude subscription
  (through the Claude Agent SDK), GPT on a ChatGPT subscription (through the
  Codex CLI), Gemini 4 Neon on a Google AI subscription (through the
  Antigravity CLI `agy`) — none of those need an API key — or anything on
  OpenRouter. The same prompt, tools and renderers on all four.
- **Reasoning effort in the composer.** Every model here takes a thinking
  level; the picker offers the rungs that model supports, and "Auto" leaves
  the backend's own default. Model and effort are remembered per chat, so
  reopening one comes back to what it last ran with.
- **What it cost.** Every reply carries its model, its tokens and its price,
  and the composer shows the running total for the conversation. OpenRouter
  turns are money that moved; subscription turns show what the same tokens
  would have cost at list price, marked as not billed. Switch models mid-chat
  and the breakdown splits per model.
- **Attachments.** Any file can be attached (20 MB each). Images and PDFs go
  to the model as themselves, text of any kind (source, data, logs) is
  inlined, and anything else is described by name, type and size.

## Demo script

A ten-minute walk-through that hits every channel, in order of increasing
ambition. Each prompt is a fresh message in the same chat.

1. **Prose** — *"What's the difference between a Roth and a traditional IRA?"*
   Plain markdown. Point out that most answers stay prose on purpose.
2. **Inline UI** — *"Compare them side by side for someone earning $120k."*
   A `Compare` composite streams in. Expand it, pin it to the stage.
3. **Asking back** — *"Help me pick a laptop."* The model asks with `Choices`
   instead of guessing; click one and the answer comes back as a message.
4. **Research** — *"What's the weather like in Lisbon in November, with photos?"*
   Watch the research trail collapse; images land in an `Images` grid.
5. **Diagram** — *"Show me how OAuth's authorization-code flow works."*
   Inline mermaid; then *"Put that on the stage so we can refine it"* → a
   mermaid artifact with version history.
6. **Piece** — *"Show me how a double pendulum becomes chaotic — let me nudge
   the starting angle."* A sandboxed simulation with a slider. Drag it, then
   ask *"What did I just do?"* — the piece reported its state via
   `rendr.setContext()`.
7. **Document** — *"Draft a one-page brief on what we just covered."* A
   markdown artifact. Edit a line yourself, then ask the model to expand a
   section: it reads your edit first.
8. **Navigation** — start a long reply, click another chat, come back. It's
   still streaming.

## Architecture

```
browser ──► /api/chat ──► backend ──► UI message chunk stream ──► json-render transform ──► client
                          │                                        (lifts ```spec JSON into data parts)
                          ├─ Claude Agent SDK  (Claude models, subscription-billed)
                          ├─ Codex CLI         (GPT models, subscription-billed)
                          ├─ Antigravity CLI   (Gemini 4 Neon, Google subscription-billed)
                          └─ AI SDK ToolLoopAgent + OpenRouter  (everything else)
```

- **One stream format.** Every backend produces the AI SDK's UI message chunks
  (`text-delta`, `reasoning-delta`, `tool-input-*`, `tool-output-*`). The
  Claude Agent SDK backend (`lib/ai/claude/stream.ts`) translates the SDK's
  Messages-API events into them, exposes rendr's tools to the SDK as an
  in-process MCP server, and passes research servers straight through. The
  Codex (`lib/ai/codex/stream.ts`) and Antigravity (`lib/ai/agy/stream.ts`)
  backends do the same for their CLIs' JSONL event streams; since neither CLI
  takes in-process JS tools, presentation tools are served back to them for the
  length of one turn from `/api/mcp/rendr/[token]` (`lib/ai/tool-bridge.ts`),
  which executes them in this process — so the UI still gets the full artifact
  snapshot. Both CLIs gate MCP calls behind approval and nobody is at a
  terminal to give it, so rendr's servers are pre-approved in per-turn session
  config.
- **Inline UI is a transform, not a tool.** The model writes a ```` ```spec ````
  fence of JSONL patches inside its prose; `pipeJsonRender` lifts it out of the
  text stream into `data-spec` parts that the client assembles into a spec and
  renders progressively. A repair stage in front of it fixes mis-bracketed
  lines the model occasionally produces on long single-line patches.
- **Pieces are MCP Apps.** The stage hosts each piece in an iframe on a second
  origin (`public/sandbox.html`, proxied), with `public/piece-runtime.js`
  injected to provide the `rendr` bridge over the MCP Apps `AppBridge`.
- **Prompt caching.** On the Claude backend each chat is one SDK session that
  later turns *resume* rather than replay, so the cached prefix is identical
  turn to turn; the system prompt is static and recorded once per session;
  per-turn context (piece state) rides in the user message.
- **Live streams.** `lib/ai/live-streams.ts` tees every reply into an
  in-memory registry; `GET /api/chat/[id]/stream` replays and follows it
  (`useChat({ resume: true })`), `DELETE` stops it.

## Models

Four backends behind one model picker (`lib/ai/models.ts`):

- **Claude, on your subscription** — `claude-opus-5-5` (default),
  `claude-opus-5`, `claude-fable-5-1`, `claude-sonnet-5` run through the
  [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) under
  the Claude Code login on the machine (`claude` → `/login`; Pro/Max plans
  cover SDK usage). No API key; usage draws from the plan's limits.
- **GPT, on your ChatGPT subscription** — `gpt-6-astra`, `gpt-5.6-sol`,
  `gpt-5.6-terra`, `gpt-5.6-luna` run through the
  [Codex SDK](https://www.npmjs.com/package/@openai/codex-sdk), which drives
  the `codex` CLI bundled with the app (`pnpm exec codex login`; Plus/Pro plans
  cover it). No API key; usage draws from the plan's limits.
  `pnpm exec codex debug models` lists what the login can run — that catalog is
  where these ids come from.
- **Gemini, on your Google subscription** — `gemini-4-neon` runs through the
  [Antigravity CLI](https://antigravity.google/docs/cli/headless) (`agy`) under
  your Google AI Pro/Ultra login (`curl -fsSL https://antigravity.google/cli/install.sh | bash`,
  then `agy` to sign in — or silent keyring sign-in if already logged into
  Antigravity on the machine). No API key; usage draws from the plan's limits.
  `agy models` lists what the login can run.
- **OpenRouter** — Claude via API billing, DeepSeek, Gemini, Kimi, GPT, Grok — through
  the AI SDK `ToolLoopAgent`. Needs `OPENROUTER_API_KEY`. Model ids must exist
  on `https://openrouter.ai/api/v1/models`.

Reasoning effort rides the same picker on all three: the Agent SDK's `effort`,
Codex's `modelReasoningEffort`, and OpenRouter's `reasoning.effort` (which
tops out at `xhigh`; the subscription CLIs also take `max`). On OpenRouter a
chosen level replaces the default 8k reasoning-token budget, since the API
takes one or the other.

Chats that predate the table were backfilled from the CLIs' own transcripts —
Claude Code's session JSONL and Codex's rollouts both record real per-turn
token counts (`pnpm db:backfill-usage`, safe to re-run). OpenRouter chats from
before are left blank: nothing local recorded them, and counting the tokens in
the stored messages would miss the system prompt, tool schemas and cached
prefix, which are most of the input.

Cost is recorded per model call (`usage` table). OpenRouter reports what it
charged (usage accounting) and that figure is used as-is; the Codex CLI
reports tokens only and the Claude Agent SDK's own total is cumulative over a
session, so both are priced from OpenRouter's public model list — live, cached
for six hours, with `pricingId` on each catalog entry naming the listing to
price by. Title generation is not counted yet.

## Research (MCP)

`rendr.mcp.json` lists the servers. With no keys it runs DuckDuckGo search +
page fetch via `uvx` (so Python's [`uv`](https://docs.astral.sh/uv/) must be
installed). Set `BRAVE_API_KEY` or `TAVILY_API_KEY` and the keyed provider
replaces DuckDuckGo automatically. Add any other stdio or HTTP server the same
way — Firecrawl, Exa, a database, your own.

Running locally, `RENDR_SHELL=1` adds a `shell` server
(`scripts/shell-mcp.mts`): one `run` tool that executes commands on your
machine as you, with no sandbox. It is for your own machine only; the Docker
image doesn't ship `scripts/`, so it can't load there.

## Running

Requires Node 22+, pnpm, and (for the default research servers) `uv`.

```sh
cp .env.example .env.local   # OPENROUTER_API_KEY for the pay-per-token models
pnpm install
pnpm db:migrate
pnpm dev                     # http://localhost:3000
```

The subscription backends each need one login on the same machine, and none
of them need an API key:

```sh
claude                       # then /login — for the Claude models
pnpm exec codex login        # ChatGPT sign-in — for the GPT models
agy                          # Google AI Pro/Ultra sign-in — for Gemini 4 Neon
```

No accounts in the app itself: a guest cookie scopes chats per browser;
attachments live under `data/uploads`, the SQLite database under `data/`, and
each backend's resumable sessions under `data/claude-sessions`,
`data/codex-threads`, and `data/agy-sessions`.

Pieces need a second origin for their sandbox. In development the app is at
`localhost:3000` and the sandbox at `127.0.0.1:3000` automatically; in
production set `NEXT_PUBLIC_SANDBOX_ORIGIN` (and `RENDR_HOST_ORIGINS` for the
`frame-ancestors` CSP).

## Self-hosting (e.g. on a home network)

rendr runs as one container behind a TLS reverse proxy. The subscription
backends make it cheap to run for yourself: no API keys, usage comes out of
the plans you already pay for. Those plans are personal, which shapes the
setup below.

**1. Pick two hostnames** on the same proxy and container, e.g.
`rendr.example.com` (the app) and `rendr-sandbox.example.com` (the origin
agent-written pieces run on). They must be different origins; that is the
sandbox.

**2. Build the image.** Both names are compiled in (`NEXT_PUBLIC_*` is inlined
into the client bundle, and the sandbox CSP is written at build time):

```sh
docker build -t rendr \
  --build-arg NEXT_PUBLIC_SANDBOX_ORIGIN=https://rendr-sandbox.example.com \
  --build-arg RENDR_HOST_ORIGINS=https://rendr.example.com .
```

The image carries both subscription CLIs and `uv`, so it is large (~3 GB
unpacked). Because it bakes in your hostnames, keep it in a private registry.

**3. Run it.** It listens on 3000 and runs as uid 1000. Everything stateful
goes under `/app/data`, including `HOME`, so logins and sessions survive
restarts and upgrades:

```yaml
services:
  rendr:
    image: rendr
    restart: unless-stopped
    ports: ["3002:3000"]
    mem_limit: 1536m   # ~130 MB idle, ~400 MB after a Claude turn
    environment:
      CLAUDE_CODE_OAUTH_TOKEN: ${CLAUDE_CODE_OAUTH_TOKEN}
      OPENROUTER_API_KEY: ${OPENROUTER_API_KEY:-}   # optional
    volumes:
      - /srv/rendr/data:/app/data   # chown 1000:1000 first
```

**4. Sign in to the subscriptions**, once per server:

- *Claude*: on any machine with a browser, run `claude setup-token` and set
  its output as `CLAUDE_CODE_OAUTH_TOKEN`. It's a separate one-year token for
  headless use. Don't copy `~/.claude/.credentials.json` from your laptop:
  its refresh token changes each time it's used, so whichever copy refreshes
  second gets logged out, possibly your laptop's.
- *ChatGPT*: `docker exec -it <container> node_modules/.bin/codex login
  --device-auth`, then enter the code it prints at the URL it shows. The login
  lands in the data volume and refreshes itself. Don't copy your laptop's
  `~/.codex/auth.json`, for the same reason.
- *Google*: `docker exec -it -e SSH_CONNECTION=1 <container> agy`, open the
  OAuth URL it prints, sign in with your Google AI Pro/Ultra account, and paste
  the authorization code back into the terminal (`/exit` once signed in). The
  session persists under `HOME` on the data volume.

**5. Keep it private.** rendr has no accounts (a cookie keeps each browser's
chats separate), and anyone who can reach it spends your plans. Put both
hostnames behind an IP allow-list for your LAN and VPN subnets at the proxy.
Watch out for a public wildcard DNS record that points everything at your WAN
address. Split-horizon DNS (local overrides pointing at the proxy) plus the
allow-list covers it.

**Proxy notes.** Replies are streamed; the app sends `X-Accel-Buffering: no`,
which nginx-based proxies honour. Other proxies need response buffering off
for these routes. No websockets or special timeouts are needed.

**CI.** `.github/workflows/build-deploy.yml` builds and pushes
`ghcr.io/<owner>/rendr:sha-<commit>` on every push to `main`. It reads the
hostnames from repository secrets, and it can GitOps-deploy by bumping a
pinned tag in another repo (whatever watches that repo does the rollout).
The secrets it expects are listed at the top of the file.

## Stack

Next.js 16 · React 19 · Tailwind 4 · shadcn (Radix) · AI Elements · AI SDK 7 ·
Claude Agent SDK · Codex SDK · OpenRouter · json-render · MCP Apps · Streamdown · drizzle +
libsql (SQLite) · Biome.

## Layout

```
app/api/chat/route.ts        request handler: picks the backend, persists messages
app/api/chat/[id]/stream/    resume (GET) and stop (DELETE) a reply in flight
lib/ai/agent.ts              ToolLoopAgent factory for the OpenRouter backend
lib/ai/claude/               Claude Agent SDK backend: stream bridge + title generation
lib/ai/codex/                Codex CLI backend: stream bridge + title generation
lib/ai/agy/                  Antigravity CLI backend: stream bridge + title generation
lib/ai/tool-bridge.ts        in-process HTTP MCP bridge shared by Codex and Antigravity
app/api/mcp/rendr/[token]/   the presentation tools, served to CLI backends over MCP
lib/ai/live-streams.ts       in-memory registry of in-flight replies
lib/ai/prompts.ts            identity + form-selection rubric, assembled per channel
lib/ai/models.ts             model list and backends
lib/ai/tools/artifacts.ts    createArtifact / editArtifact / rewriteArtifact / readArtifact / listArtifacts
lib/ui/catalog.ts            inline-UI vocabulary (Zod); lib/ui/registry.tsx renders it
lib/ui/spec-repair.ts        repairs mis-bracketed spec lines before json-render sees them
lib/mcp/                     MCP client registry: rendr.mcp.json → agent tools (OpenRouter path)
lib/pieces/manifest.ts       pinned CDN library menu for pieces (also feeds the sandbox CSP)
lib/pieces/host.ts           MCP Apps host (AppBridge over the sandbox proxy)
public/sandbox.{html,js}     the sandbox proxy page (second origin)
public/piece-runtime.js      injected into every piece: bridge + `rendr` API
lib/artifacts/               kinds + server store (versions)
lib/db/                      drizzle schema, queries, migrations
stores/artifacts.ts          client store for the stage (artifacts, drafts, active tab)
components/chat/             chat shell, message part renderers, artifact cards, model picker,
                             history sidebar, research trail, attachments
components/stage/            the stage pane, per-kind views, message-stream sync
components/ai-elements/      AI Elements (shadcn-style, re-addable via the CLI)
```

## Conventions

- Each presentation channel owns a prompt section in `lib/ai/prompts.ts`, its
  tools in `lib/ai/tools/`, and a part renderer in
  `components/chat/message-parts.tsx`.
- AI Elements and shadcn primitives are re-added via their CLIs rather than
  hand-edited.
- `pnpm lint` / `pnpm format` (Biome).
- There is no eval harness by design: form choices are judged by looking at
  them, and the prompt and catalog are iterated on by hand.

## License

Apache-2.0
