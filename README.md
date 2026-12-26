# Omniverse AI

**Omniverse AI** is a desktop multi-model AI router based on [Multi-Model-Router-Discussion.md](../Documents/Multi-Model-Router-Discussion.md), with free-tier setup powered by [free_ai_models_api_productivity_guide.md](D:\free_ai_models_api_productivity_guide.md).

Paste API keys once. Omniverse AI uses your highest-priority healthy model, detects **429 rate limits, quota exhaustion, timeouts, empty responses and API errors**, then **automatically switches to the next model without interrupting the running task**. Conversation history, function-calling context and user state travel with the request across every switch.

---

## Quick start (Windows)

Requirements: **Node.js 22.5+** (Node 24 recommended).

```powershell
cd C:\Users\ABC\Omniverse-AI
npm install
npm start
```

The dashboard opens automatically at **http://127.0.0.1:4310** (if port 4310 is busy, the next free port is used automatically).

### Desktop app (native Windows window)
* **From Desktop:** run `npm run shortcut` once → **Omniverse AI** shortcut appears on your Desktop and Start Menu; double-click it anytime.
* **Without installing a shortcut:** `npm run desktop` (starts server + native Electron window) or `npm run electron` (standalone Electron app with embedded server).
* **Installer / standalone EXE:** `npm run package` builds `release\Omniverse-AI-1.0.0-x64.exe` (NSIS installer with Desktop + Start Menu shortcuts). A ready-to-run unpacked app also exists at `release\win-unpacked\Omniverse AI.exe`, which is what the Desktop shortcut uses. `npm run portable` builds a single self-extracting portable EXE (compression takes several minutes).

The desktop app has a custom icon, single-instance behavior (a second launch focuses the existing window), remembers window size, and uses **your existing keys** in `%APPDATA%\OmniverseAI`.

Browser mode is still available via **`Start-Omniverse-AI.bat`** or `npm start`.

---

## First 3 minutes

0. **Free Models Guide** (new tab) → click **Apply Free Zero-Cost Chain** for the guide's recommended setup (Gemini Flash → Groq → `openrouter/free`), or pick **High-Throughput Coding** / **Local & Private**. You can also edit the guide's Markdown and discussion notes right in the app.
1. **Setup & Keys** → pick a provider (OpenAI, Anthropic, Gemini, DeepSeek, Groq, OpenRouter, Mistral, xAI, Ollama, LM Studio, Cloudflare Workers AI, Cerebras, Cohere, SambaNova, NVIDIA NIM, or any OpenAI-compatible endpoint) and paste your API key.
   - Provider is auto-detected from the key prefix (`sk-`, `sk-ant-`, `AIza`, `gsk_`, `sk-or-`).
   - "Test connection" immediately verifies the key with a tiny prompt.
   - You can also import keys from a `.env` file with one click.
2. **Models & Priority** → drag rows (or use ↑ ↓) to choose the order. Enable/disable models, edit pricing/context window/daily budget, or click **⬇ Discover models from provider** to pull the live model list from the provider API.
3. **Chat Playground** → send a prompt. Turn on **⚡ Simulate first-model failure** to watch a zero-cost failover happen live, or click **Run failover demo (free)** on the Overview to try the whole flow before adding any API key.

---

## What happens on a failure

```
Request + full conversation/tool context
        │
        ▼
Highest-priority healthy model ── OK ──▶ normalized response ──▶ session state updated
        │
        ├─ 429 rate limit  → cooldown 60s (honors Retry-After), switch to next model
        ├─ quota / billing → cooldown 15m, switch to next model
        ├─ auth (401/403)  → cooldown 30m, switch to next model
        ├─ timeout/5xx     → short backoff + retry, then switch
        ├─ empty response  → cooldown 30s, switch
        └─ context too big → skip model automatically, try larger-context model
```

* Streaming responses fail over **before the first token** invisibly. If a model dies mid-stream, the dashboard discards the partial answer and re-renders the complete answer from the next model, showing a switch note.
* Cooldowns use exponential backoff for transient errors and a **half-open probe** when expired.
* Every attempt, switch, cooldown and success is written to SQLite and shown live on the dashboard.

---

## Key security

| Layer | Implementation |
|---|---|
| At rest | AES-256-GCM encrypted `vault.json.enc` |
| Master key | On Windows, protected with **DPAPI (`CurrentUser`)**, tied to your account; stored with `0600` permissions |
| Optional passphrase | Set `OMNIVERSE_VAULT_PASSPHRASE` (or `MMR_VAULT_PASSPHRASE`) to derive the encryption key from a passphrase instead |
| Env fallback | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `MISTRAL_API_KEY`, `XAI_API_KEY`, `CLOUDFLARE_API_TOKEN`, `CEREBRAS_API_KEY`, `COHERE_API_KEY`, `SAMBANOVA_API_KEY`, `NVIDIA_API_KEY`, `CUSTOM_AI_API_KEY` |
| Display / logs | Keys are always masked (`sk-…abcd`), stripped from all event logs and error messages (`redactSecrets`) |
| Network | Local server binds to `127.0.0.1` only. Optionally set `OMNIVERSE_API_TOKEN` (or `MMR_API_TOKEN`) to require a bearer token |

Data location: `%APPDATA%\OmniverseAI` (override with `OMNIVERSE_DATA_DIR`).

---

## Virtual API Key Gateway (OpenCode, Codex, Cursor, …)

This is the easiest way to use Omniverse AI everywhere:

1. Paste **all** your upstream provider keys once in **Setup & Keys** (free keys from Google AI Studio, Groq, OpenRouter, Cerebras, etc. — see **Free Models Guide**).
2. Open **Virtual API Keys** → click **Generate new unique key** (give it a name like `OpenCode` or `Codex`, pick the *Free Zero-Cost Chain*).
3. Every click creates a **brand-new cryptographically random `omni_…` key** — never a duplicate of any previous key. The key is shown **once** with copyable configs; only its **SHA-256 hash** is stored in SQLite (never plaintext, never in logs).
4. Paste that key into any OpenAI-compatible app:

| App | Base URL | API Key | Model |
|---|---|---|---|
| OpenCode (`opencode.json`) | `http://127.0.0.1:4310/v1` | `omni_…` | `auto` |
| Codex CLI (`~/.codex/config.toml`) | `http://127.0.0.1:4310/v1` | `OMNIVERSE_API_KEY` env | `auto` |
| Cursor / VS Code / Cline | `http://127.0.0.1:4310/v1` | `omni_…` | `auto` |
| Any OpenAI SDK | `http://127.0.0.1:4310/v1` | `omni_…` | `auto` |

Requests arriving through an `omni_…` key follow that key's **fallback chain** (e.g. Gemini Flash → Groq → `openrouter/free`), switching automatically on 429/quota/timeout with full conversation continuity. Each key tracks its own requests, switches, tokens and cost, and supports **per-key daily spend cap, rate limit, expiry, disable, rotate (revoke + fresh unique key), and revoke**.

CLI shortcuts: `npm run keygen -- --name OpenCode --chain free-starter`, `npm run vkeys`, `npm run cli -- vkeys rotate <id>`.

---

## Interfaces

### 1. Dashboard (built-in)
Overview · Setup & Keys · **Virtual API Keys** · **Free Models Guide** · Models & Priority · Chat Playground · Activity & Usage · Integrations.
Live updates via `/api/events/stream` (SSE).

**Free Models Guide tab** reads `D:\free_ai_models_api_productivity_guide.md` into an editable copy at `data/free-ai-guide.md`:
* One-click fallback chains (free starter / high-throughput / local-private) that reorder and enable models for you.
* Curated provider table with free limits, credit-card requirement, "Get key" links and "+ Models" buttons.
* **Edit Markdown** to add free models, rate limits or discussion notes; **Reload from source**, **Open .md in editor**, and automatic `.bak` backups.

### 2. Unified CLI
```powershell
npm run cli -- status                 # health, active model, today's stats
npm run cli -- setup                  # interactive key wizard
npm run cli -- chat "Hello"           # single prompt
npm run cli -- chat -i                # interactive conversation
npm run cli -- keys                   # masked key list
npm run cli -- models test openai:gpt-5
npm run cli -- simulate openai:gpt-5 rate_limit
npm run cli -- reset-cooldowns
npm run cli -- events 30
npm run cli -- guide                  # free models guide & one-click chains
npm run cli -- free-setup             # apply recommended free fallback chain
npm run cli -- doctor                 # system check
npm run cli -- export                 # settings/usage JSON (never keys)
```

### 3. OpenAI-compatible local API
Any client that speaks OpenAI Chat Completions can use one endpoint and one static key:

```
POST http://127.0.0.1:4310/v1/chat/completions
GET  http://127.0.0.1:4310/v1/models
```

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:4310/v1", api_key="local")
r = client.chat.completions.create(
    model="auto",  # or a model ID to try first, with automatic fallback
    messages=[{"role": "user", "content": "Hello!"}],
)
print(r.choices[0].message.content)
print(r.router)  # {"routeModelId": ..., "switches": [...]}
```

Streaming (`stream: true`) is supported on both `/v1/chat/completions` and `/api/router/chat`.

### 4. MCP server (for editors & AI tools)
Tools: `chat`, `list_models`, `router_status`, `test_failover`, `test_model`, `reset_cooldowns`.
Resources: `router://status`, `router://models`.

```json
{
  "mcpServers": {
    "omniverse-ai": {
      "command": "npx",
      "args": ["tsx", "src/main.ts", "--mcp"],
      "cwd": "C:\\Users\\ABC\\Omniverse-AI"
    }
  }
}
```
Or run directly: `npm run mcp`.

---

## Improvements beyond the discussion document

| Area | Added improvement |
|---|---|
| Free-tier productivity | `D:\free_ai_models_api_productivity_guide.md` integrated as an editable **Free Models Guide** tab with parsed 8-provider catalog, 3 one-click fallback chains, privacy warnings, and 7 additional free/local provider presets |
| First run | Guided 3-step setup wizard, key-prefix auto-detection, `.env` file import, live "Test connection", live model discovery from provider APIs |
| Zero-cost testing | Offline **Demo Mode** (two mock models) + one-click **Run failover demo** + one-shot failure injection per model |
| Usability | Drag-and-drop / ↑↓ priority, enable toggles, health badges with cooldown countdowns, clear switch reasons in chat, toasts, real-time SSE updates, auto port fallback, `Start-Omniverse-AI.bat` |
| Routing | Context-window-aware model skipping, per-model daily budget, global daily spend cap, 4 strategies (priority / cost / latency / round-robin), `Retry-After` support, half-open probes |
| Task continuity | Persistent SQLite sessions preserving full message history, `tool_calls` and `tool` results across switches; streaming pre-first-token failover and clean mid-stream recovery |
| Security | Windows DPAPI-wrapped AES-256-GCM vault, log/response secret redaction, optional `OMNIVERSE_API_TOKEN`, local-only bind |
| Interfaces | Native Electron shell, browser dashboard, CLI, OpenAI-compatible API, MCP server, live events SSE, JSON export |
| Reliability | Built-in self-test suite (`npm test`), `doctor` command, zero native SQLite dependency (`node:sqlite`) |

---

## Configuration & tuning

Settings live in `%APPDATA%\OmniverseAI\config.json` and can be edited in **Integrations → Routing settings**:

| Setting | Default | Meaning |
|---|---|---|
| `strategy` | `priority` | `priority`, `cost`, `latency`, or `round_robin` |
| `defaultTimeoutMs` | `60000` | Per-attempt timeout |
| `maxRetriesPerModel` | `1` | Extra retries on transient timeout/5xx/network/empty errors before switching |
| `retryBackoffMs` | `800` | Base backoff for same-model retries |
| `dailySpendCapUsd` | `0` | Global daily stop-loss (0 = unlimited) |
| `autoOpenDashboard` | `true` | Open browser on `npm start` |

Per-model settings (editable in the Models tab): label, model ID, tier, priority, base URL, context window, max output tokens, `$/1M` input/output pricing, daily budget cap.

---

## Tests & troubleshooting

```powershell
npm test              # 12 core tests (vault, failover, sessions, streaming, guide)
npm run stress        # 22 adversarial tests (fake OpenAI/Anthropic/Gemini HTTP servers,
                      #   12-model failover cascade, cooldowns, budgets, concurrency, security)
npm run stress:advanced  # 9 deep tests (Retry-After, mid-stream socket drops, 1 MB prompts,
                      #   local API token, MCP tools, CLI, 100 concurrent HTTP requests)
npm run test:all      # run all 51 tests (incl. 8 virtual-key gateway tests)
npm run doctor        # check keys, ready models, vault and endpoints
npm run build         # TypeScript type-check + compile to dist/
```

**What the stress testing verified & fixed:**
* Real HTTP protocol probes against fake OpenAI / Anthropic / Gemini servers — auth headers, SSE split across arbitrary byte chunks, tool-call deltas, system/tool_result conversion, `Retry-After`, and error classification.
* 12-model sequential failure cascade, cooldown expiry / half-open recovery, per-model & global spend caps, context-window guard, all 4 routing strategies.
* 25 concurrent requests sharing 5 sessions → caught and fixed a session-overwrite race in concurrent writes.
* Mid-stream socket drop → verified `interrupted` switch flag and clean recovery with complete answer; client abort no longer creates false cooldowns.
* Secret hygiene → caught and fixed an unredacted provider error message in `testModel`; verified keys never appear in vault file, event log or HTTP responses.
* Guide chain safety → applying a free chain no longer enables an unconfigured local Ollama server or disables demo mode when no real keys exist.
* Added `GET /api/config`, config range/strategy validation, provider validation, `413` for oversized bodies, SQLite `busy_timeout`, and 100-request mixed streaming load test (~1.9s, zero errors).

* **"No ready model"** → add at least one API key in Setup, or click **Reset cooldowns**.
* **A model always fails immediately** → click **Test** on that row to see the exact provider error; check the model ID with **Discover models from provider**.
* **Electron window won't open** → run `npm install-scripts approve electron && npm install`, or just use `npm start` (browser dashboard).
* **Port already in use** → the app automatically picks the next free port and saves it.
* **Want a fresh start** → stop the server and delete `%APPDATA%\OmniverseAI` (this removes keys, logs and sessions).

---

## Project structure

```
Omniverse-AI/
├─ Start-Omniverse-AI.bat   # browser-mode launcher
├─ assets/icon.ico          # desktop app icon (infinity/sphere mark)
├─ assets/icon-source.png   # high-resolution source for icon generation
├─ scripts/
│  ├─ create-desktop-shortcut.ps1
│  ├─ bundle-backend.mjs    # bundles server for packaged Electron app
│  └─ make-icon.ps1         # regenerates icon.png / icon.ico from icon-source.png
├─ data/free-ai-guide.md    # editable copy of the free models guide
├─ src/
│  ├─ gateway.ts             # unique virtual API key generation, hashing, limits
│  ├─ guide.ts               # guide parser, editable copy, one-click fallback chains
│  ├─ main.ts                # app launcher (dashboard / Electron / MCP)
│  ├─ cli.ts                 # unified CLI
│  ├─ mcp.ts                 # MCP stdio server
│  ├─ server.ts              # local HTTP API + OpenAI-compatible endpoint + static UI
│  ├─ router.ts              # core failover engine, health, cooldowns, state manager
│  ├─ config.ts              # provider presets, defaults, paths
│  ├─ vault.ts               # AES-256-GCM + DPAPI key vault, secret redaction
│  ├─ store.ts               # SQLite (node:sqlite) persistence
│  ├─ adapters/              # openai, anthropic, gemini, mock + unified normalization
│  ├─ dashboard/             # zero-build HTML/CSS/JS dashboard
│  └─ electron-main.cjs      # native desktop window
├─ tests/router.test.ts      # automated self-tests
└─ README.md
```
