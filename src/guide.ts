import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  GUIDE_COPY_PATH,
  GUIDE_SOURCE_PATH,
  PRESET_BY_ID,
  ensureDataDirs,
  modelId as makeModelId,
} from './config.js';
import type { ModelRouter } from './router.js';
import type { ProviderId } from './types.js';

const EMBEDDED_GUIDE = `# Discussion: Best Free AI Models & API Keys for Maximum Productivity (2026)

This document serves as a collaborative guide and discussion board for leveraging free-tier AI models and APIs to maximize daily productivity in coding, automation, research, and workflows—without incurring API costs.

---

## 1. Curated Free AI Model & API Providers

| Provider | Best Free Models | Free Rate Limits | Credit Card Required? | Best Productivity Use Case |
| :--- | :--- | :--- | :--- | :--- |
| **Google AI Studio (Gemini API)** | Gemini Flash, Gemini Flash-Lite, Gemma 4, Embeddings | Generous project-based limits (shown in AI Studio) | **No** | **Best Overall:** Fast coding, large document analysis, and everyday app integration. |
| **OpenRouter** | NVIDIA Nemotron 3.5 Super VL, Nemotron 3 Ultra, Prime Intellect INTELLECT-4, Z.ai GLM 5.3 | 20 req/min; **50 req/day** (or 1,000/day with a one-time $10 credit) | **No** | **Most Versatile:** One single API key gives access to 12+ rotating free models with tool-calling support. |
| **Groq** | \`gpt-oss-120b\`, \`gpt-oss-20b\`, Qwen 3.8 27B | ~10–30 req/min, 200,000 tokens/day per model | **No** | **Blazing Speed:** Near-instant text generation, real-time assistants, and quick scripts. |
| **Cloudflare Workers AI** | Open-source catalog (Llama, Qwen, Mistral, etc.) | **10,000 Neurons/day** | **No** | **Edge Automation:** Lightweight bots, summarization, and background tasks on Cloudflare. |
| **Cerebras** | \`gpt-oss-120b\`, Qwen 3.8 27B | Up to 1M tokens/day on \`gpt-oss-120b\` + $5/30-day trial credit | **Yes** (verification) | **High-Throughput Coding:** Huge daily token allowances at extreme inference speeds. |
| **Cohere** | Command models, Embeddings, Rerank | 20 req/min, **1,000 API calls/month** | **No** | **RAG & Search:** Testing document search, retrieval, and reranking workflows. |
| **SambaNova Cloud** | \`gpt-oss-120b\`, Gemma 4 31B | 20 req/min, **20 req/day** per model (200k tokens/day) | **No** | **Quick Benchmarking:** Testing massive open models before committing to a paid tier. |
| **NVIDIA NIM** | Hosted NVIDIA & open-weight models | Free Developer Program prototyping tier | **No** | **R&D & Prototyping:** Exploring enterprise-grade open models for personal projects. |

---

## 2. Strategies for Maximum Free Productivity

### A. Build a "Fallback Chain" (Zero Downtime)
Free tiers have strict daily request caps. Instead of relying on a single API key:
1. Use a tool supporting OpenAI-compatible endpoints (e.g., **VS Code with Kilo Code / Roo Code**, **n8n**, or **LiteLLM**).
2. Set **Google Gemini API** as your primary driver.
3. Configure **Groq** for low-latency/high-speed tasks.
4. Add **OpenRouter (\`openrouter/free\`)** as your automatic fallback when limits are hit.

### B. Go Local for Unlimited, Private Work
If you hit rate limits or need to process sensitive data:
* Download **Ollama** or **LM Studio**.
* Run open-weight models like **Qwen 3.5-9B** or **gpt-oss-20b** completely offline.
* Zero API keys, zero rate limits, and 100% data privacy.

---

## 3. Data Privacy & Security Considerations

> **Warning:** Many free-tier APIs (including Google's free Gemini API tier) state that prompts and data may be used to improve their models.
> * **Never** send passwords, API secrets, client contracts, or proprietary company code to free API tiers.
> * Use local models (Ollama/LM Studio) or paid enterprise tiers for confidential workloads.

---

## 4. Open Discussion Points

Feel free to add notes, team decisions, or updates below:

- **Primary Stack Choice:** Which provider combination works best for our current projects?
  - *Notes:*
- **Rate Limit Bottlenecks:** Are we hitting daily caps on OpenRouter or Groq? Should we consider a one-time $10 OpenRouter deposit to unlock 1,000 req/day?
  - *Notes:*
- **Local Hardware Check:** Do we have machines capable of running quantized \`20b\` models smoothly via Ollama?
  - *Notes:*
- **New Free Models to Test:** Keep track of newly released free endpoints here.
  - *Notes:*
`;

export interface GuideProviderRow {
  provider: string;
  presetId?: ProviderId;
  bestFreeModels: string;
  freeRateLimits: string;
  creditCard: string;
  useCase: string;
  keyUrl?: string;
  requiresKey: boolean;
}

export interface ChainStep {
  presetId: ProviderId;
  label: string;
  modelId?: string;
  reason: string;
  keyUrl?: string;
  requiresKey: boolean;
}

export interface RecommendedChain {
  id: string;
  name: string;
  badge: string;
  description: string;
  steps: ChainStep[];
}

const PROVIDER_MAP: Array<{ match: RegExp; presetId: ProviderId }> = [
  { match: /gemini|google ai studio/i, presetId: 'gemini' },
  { match: /openrouter/i, presetId: 'openrouter' },
  { match: /groq/i, presetId: 'groq' },
  { match: /cloudflare/i, presetId: 'cloudflare' },
  { match: /cerebras/i, presetId: 'cerebras' },
  { match: /cohere/i, presetId: 'cohere' },
  { match: /sambanova/i, presetId: 'sambanova' },
  { match: /nvidia nim/i, presetId: 'nvidia' },
];

export const RECOMMENDED_CHAINS: RecommendedChain[] = [
  {
    id: 'free-starter',
    name: 'Free Zero-Cost Chain',
    badge: 'Guide §2A · Recommended',
    description: 'Gemini Flash primary → Groq ultra-fast fallback → OpenRouter free auto-fallback → optional local Ollama.',
    steps: [
      { presetId: 'gemini', label: 'Gemini 2.5 Flash', modelId: 'gemini:gemini-2.5-flash', reason: 'Primary driver — generous free limits', keyUrl: 'https://aistudio.google.com/app/apikey', requiresKey: true },
      { presetId: 'groq', label: 'Groq gpt-oss-120b', modelId: 'groq:openai/gpt-oss-120b', reason: 'Low-latency high-speed fallback', keyUrl: 'https://console.groq.com/keys', requiresKey: true },
      { presetId: 'openrouter', label: 'OpenRouter Free', modelId: 'openrouter:openrouter/free', reason: 'Auto-rotating free models when limits hit', keyUrl: 'https://openrouter.ai/keys', requiresKey: true },
      { presetId: 'ollama', label: 'Ollama Local (opt-in)', modelId: 'ollama:qwen3.5:9b', reason: 'Unlimited & private — run `ollama serve` first', keyUrl: 'https://ollama.com/download', requiresKey: false },
    ],
  },
  {
    id: 'high-throughput',
    name: 'High-Throughput Coding',
    badge: 'Cerebras + Groq',
    description: 'Big free token allowances at extreme inference speeds for long coding sessions.',
    steps: [
      { presetId: 'cerebras', label: 'Cerebras gpt-oss-120b', modelId: 'cerebras:gpt-oss-120b', reason: 'Up to 1M tokens/day free', keyUrl: 'https://cloud.cerebras.ai', requiresKey: true },
      { presetId: 'groq', label: 'Groq gpt-oss-120b', modelId: 'groq:openai/gpt-oss-120b', reason: '200k tokens/day free', keyUrl: 'https://console.groq.com/keys', requiresKey: true },
      { presetId: 'gemini', label: 'Gemini 2.5 Flash', modelId: 'gemini:gemini-2.5-flash', reason: 'Large context fallback', keyUrl: 'https://aistudio.google.com/app/apikey', requiresKey: true },
    ],
  },
  {
    id: 'local-private',
    name: 'Local & Private (Offline)',
    badge: 'Guide §2B · Privacy',
    description: 'Zero API keys, zero rate limits, 100% data privacy. Requires Ollama and/or LM Studio running locally.',
    steps: [
      { presetId: 'ollama', label: 'Ollama · Qwen 3.5 9B', modelId: 'ollama:qwen3.5:9b', reason: 'Unlimited offline local model', keyUrl: 'https://ollama.com/download', requiresKey: false },
      { presetId: 'ollama', label: 'Ollama · gpt-oss 20B', modelId: 'ollama:gpt-oss:20b', reason: 'Larger local model', keyUrl: 'https://ollama.com/download', requiresKey: false },
      { presetId: 'lmstudio', label: 'LM Studio · Local model', modelId: 'lmstudio:local-model', reason: 'GUI-managed local server on port 1234', keyUrl: 'https://lmstudio.ai/download', requiresKey: false },
    ],
  },
];

function cleanCell(cell: string): string {
  return cell.trim().replace(/\*\*/g, '').replace(/`/g, '').trim();
}

export function parseGuideProviders(content: string): GuideProviderRow[] {
  const rows: GuideProviderRow[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const cells = trimmed.split('|').slice(1, -1).map(cleanCell);
    if (cells.length < 5) continue;
    if (/^:?-+:?$/.test(cells[0]) || /provider/i.test(cells[0])) continue;
    const match = PROVIDER_MAP.find((m) => m.match.test(cells[0]));
    const presetId = match?.presetId;
    const preset = presetId ? PRESET_BY_ID.get(presetId) : undefined;
    rows.push({
      provider: cells[0],
      presetId,
      bestFreeModels: cells[1],
      freeRateLimits: cells[2],
      creditCard: cells[3],
      useCase: cells[4],
      keyUrl: preset?.keyUrl,
      requiresKey: preset?.requiresKey ?? true,
    });
  }
  return rows;
}

/** Initializes an editable copy from the original guide file (or embedded fallback). */
export function loadGuide(): {
  content: string;
  editablePath: string;
  sourcePath: string;
  sourceAvailable: boolean;
  updatedAt: string;
  providers: GuideProviderRow[];
  chains: RecommendedChain[];
} {
  ensureDataDirs();
  let sourceAvailable = fs.existsSync(GUIDE_SOURCE_PATH);
  if (!fs.existsSync(GUIDE_COPY_PATH)) {
    if (sourceAvailable) {
      try {
        fs.copyFileSync(GUIDE_SOURCE_PATH, GUIDE_COPY_PATH);
      } catch {
        fs.writeFileSync(GUIDE_COPY_PATH, EMBEDDED_GUIDE, 'utf8');
      }
    } else {
      fs.writeFileSync(GUIDE_COPY_PATH, EMBEDDED_GUIDE, 'utf8');
    }
  }
  const content = fs.readFileSync(GUIDE_COPY_PATH, 'utf8');
  return {
    content,
    editablePath: GUIDE_COPY_PATH,
    sourcePath: GUIDE_SOURCE_PATH,
    sourceAvailable,
    updatedAt: new Date(fs.statSync(GUIDE_COPY_PATH).mtimeMs).toISOString(),
    providers: parseGuideProviders(content),
    chains: RECOMMENDED_CHAINS,
  };
}

export function saveGuide(content: string): void {
  ensureDataDirs();
  if (typeof content !== 'string' || content.trim().length < 20) {
    throw new Error('Guide content looks empty');
  }
  const backup = `${GUIDE_COPY_PATH}.bak`;
  if (fs.existsSync(GUIDE_COPY_PATH) && !fs.existsSync(backup)) {
    fs.copyFileSync(GUIDE_COPY_PATH, backup);
  }
  const tmp = `${GUIDE_COPY_PATH}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, GUIDE_COPY_PATH);
}

export function reloadGuideFromSource(): { reloaded: boolean; content: string; sourcePath: string } {
  ensureDataDirs();
  if (!fs.existsSync(GUIDE_SOURCE_PATH)) {
    throw new Error(`Original guide not found at ${GUIDE_SOURCE_PATH}`);
  }
  const content = fs.readFileSync(GUIDE_SOURCE_PATH, 'utf8');
  saveGuide(content);
  return { reloaded: true, content, sourcePath: GUIDE_SOURCE_PATH };
}

export function openGuideInEditor(): void {
  ensureDataDirs();
  const file = GUIDE_COPY_PATH;
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', file], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [file], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [file], { detached: true, stdio: 'ignore' }).unref();
  }
}

function ensurePresetModels(router: ModelRouter, provider: ProviderId): string[] {
  const preset = PRESET_BY_ID.get(provider);
  if (!preset) throw new Error(`Unknown provider: ${provider}`);
  const existing = router.getModels();
  const added: string[] = [];
  for (const m of preset.models) {
    const id = makeModelId(provider, m.model);
    if (!existing.some((e) => e.id === id)) {
      router.addOrUpdateModel({ ...m, id, priority: existing.length + added.length + 1 });
      added.push(id);
    }
  }
  return added;
}

/** Applies a guide chain: puts its models at the top of priority and enables them. */
export function applyChain(router: ModelRouter, chainId: string): {
  chainId: string;
  name: string;
  orderedModelIds: string[];
  missingKeys: Array<{ provider: ProviderId; name: string; keyUrl?: string }>;
  ready: boolean;
} {
  const chain = RECOMMENDED_CHAINS.find((c) => c.id === chainId);
  if (!chain) throw new Error(`Unknown chain: ${chainId}`);
  const remaining = [...router.getModels()].sort((a, b) => a.priority - b.priority);
  const ordered: typeof remaining = [];
  const usedIds = new Set<string>();

  for (const step of chain.steps) {
    // Optional local steps are opt-in: never auto-enable a local server that
    // might not be running (avoids spurious 404s before real provider models).
    if (chainId !== 'local-private' && !step.requiresKey && (step.presetId === 'ollama' || step.presetId === 'lmstudio')) {
      continue;
    }
    ensurePresetModels(router, step.presetId);
    const candidates = router.getModels();
    const target = candidates.find((m) => m.id === step.modelId) ||
      candidates.find((m) => m.provider === step.presetId && m.enabled) ||
      candidates.find((m) => m.provider === step.presetId);
    if (target && !usedIds.has(target.id)) {
      ordered.push({ ...target, enabled: true });
      usedIds.add(target.id);
    }
  }
  for (const m of remaining) {
    if (!usedIds.has(m.id)) ordered.push(m);
  }
  // Only retire the offline demo pair when at least one real provider in the
  // chain actually has a key configured; otherwise keep demo usable.
  const keys = router.listKeys();
  const chainHasKey = chain.steps.some(
    (s) => s.requiresKey && keys.some((k) => k.provider === s.presetId),
  );
  const finalList = chainId === 'local-private' || !chainHasKey
    ? ordered
    : ordered.map((m) =>
        m.id === 'mock:demo-primary' || m.id === 'mock:demo-fallback'
          ? { ...m, enabled: false }
          : m,
      );
  router.saveModels(finalList.map((m, i) => ({ ...m, priority: i + 1 })));

  const missingKeys = chain.steps
    .filter((s) => s.requiresKey && !router.listKeys().some((k) => k.provider === s.presetId))
    .map((s) => ({
      provider: s.presetId,
      name: PRESET_BY_ID.get(s.presetId)?.name || s.presetId,
      keyUrl: s.keyUrl || PRESET_BY_ID.get(s.presetId)?.keyUrl,
    }));

  // Refresh health cache for newly enabled models.
  router.resetCooldowns();
  return {
    chainId,
    name: chain.name,
    orderedModelIds: ordered.map((m) => m.id),
    missingKeys,
    ready: missingKeys.length === 0,
  };
}

/** Adds a guide-listed provider's free models to the priority list. */
export function addGuideProvider(router: ModelRouter, provider: ProviderId): {
  provider: ProviderId;
  addedModels: string[];
  hasKey: boolean;
  keyUrl?: string;
  baseUrlHint?: string;
} {
  const preset = PRESET_BY_ID.get(provider);
  if (!preset) throw new Error(`Unknown provider: ${provider}`);
  const addedModels = ensurePresetModels(router, provider);
  return {
    provider,
    addedModels,
    hasKey: !!router.listKeys().find((k) => k.provider === provider),
    keyUrl: preset.keyUrl,
    baseUrlHint: preset.baseUrlHint,
  };
}
