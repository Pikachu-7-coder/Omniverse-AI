/* Omniverse AI — zero-build dashboard */

const state = {
  boot: null,
  tab: 'overview',
  wizard: { step: 1, provider: null, key: '', baseUrl: '', test: true, detected: null },
  logFilter: 'all',
  chat: {
    sessionId: null,
    messages: [],
    modelHint: 'auto',
    streaming: false,
    simulateFirst: false,
    currentModel: null,
    switches: [],
    lastResponse: null,
  },
  sse: null,
  guide: null,
  guideEditing: false,
  guideDraft: '',
  virtualKeys: [],
  chains: [],
};

const TABS = [
  { id: 'overview', label: 'Overview', icon: '◈', desc: 'Active model, health and failover activity' },
  { id: 'setup', label: 'Setup & Keys', icon: '⚿', desc: 'Paste API keys — encrypted locally' },
  { id: 'vkeys', label: 'Virtual API Keys', icon: '⚡', desc: 'Generate unique keys for OpenCode, Codex and any app' },
  { id: 'guide', label: 'Free Models Guide', icon: '✧', desc: 'Free-tier providers, one-click chains and editable notes' },
  { id: 'models', label: 'Models & Priority', icon: '☰', desc: 'Drag to reorder, test and configure models' },
  { id: 'chat', label: 'Chat Playground', icon: '✦', desc: 'Stream responses and watch seamless failover' },
  { id: 'activity', label: 'Activity & Usage', icon: '◷', desc: 'Event timeline, tokens and estimated cost' },
  { id: 'integrations', label: 'Integrations', icon: '⌘', desc: 'CLI, OpenAI-compatible API and MCP server' },
];

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const fmtNum = (n) => Number(n || 0).toLocaleString();
const fmtUsd = (n) => '$' + Number(n || 0).toFixed(4);
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const shortModel = (id) => String(id || '').split(':').slice(1).join(':') || id;

function toast(message, type = '') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  $('#toast-root').append(el);
  setTimeout(() => el.remove(), 4200);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
    body: options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body,
  });
  let data;
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok) throw new Error(data?.error?.message || data?.message || `HTTP ${res.status}`);
  return data;
}

async function refresh() {
  const [boot, guide, vkeys] = await Promise.all([
    api('/api/bootstrap'),
    api('/api/guide').catch(() => null),
    api('/api/vkeys').catch(() => null),
  ]);
  state.boot = boot;
  if (guide) state.guide = guide;
  if (vkeys) {
    state.virtualKeys = vkeys.keys;
    state.chains = vkeys.chains;
  }
  render();
}

function detectProvider(key) {
  if (/^sk-ant-/.test(key)) return 'anthropic';
  if (/^AIza/.test(key)) return 'gemini';
  if (/^sk-or-/.test(key)) return 'openrouter';
  if (/^gsk_/.test(key)) return 'groq';
  if (/^sk-/.test(key)) return 'openai';
  return null;
}

function tabMeta(id) { return TABS.find((t) => t.id === id) || TABS[0]; }

function render() {
  if (!state.boot) return;
  renderNav();
  renderTopbar();
  const content = $('#content');
  const renderers = {
    overview: renderOverview,
    setup: renderSetup,
    vkeys: renderVkeys,
    guide: renderGuide,
    models: renderModels,
    chat: renderChat,
    activity: renderActivity,
    integrations: renderIntegrations,
  };
  content.innerHTML = (renderers[state.tab] || renderOverview)();
  if (state.tab === 'chat') bindChat();
  if (state.tab === 'setup') bindSetup();
  if (state.tab === 'models') bindModels();
  if (state.tab === 'integrations') bindIntegrations();
}

function renderNav() {
  const ready = state.boot.health.filter((h) => h.status === 'ready' || h.status === 'half_open').length;
  const keys = state.boot.keys.length;
  $('#nav').innerHTML = TABS.map((t) => {
    const badge = t.id === 'setup' ? keys : t.id === 'models' ? ready : t.id === 'guide' ? (state.guide?.providers?.length ?? '')
      : t.id === 'vkeys' ? state.virtualKeys.filter((k) => k.status === 'active').length : '';
    return `<button class="nav-item ${state.tab === t.id ? 'active' : ''}" data-tab="${t.id}">
      <span class="icon">${t.icon}</span><span>${t.label}</span>
      ${badge !== '' ? `<span class="nav-badge">${badge}</span>` : ''}
    </button>`;
  }).join('');
  const s = state.boot.stats;
  $('#sidebar-footer').innerHTML = `
    <div class="vault-line"><span class="dot ${s.activeModelId ? 'green' : 'yellow'}"></span> Local server · 127.0.0.1</div>
    <div>Keys: ${esc(state.boot.vaultProtection)}</div>
    <div style="margin-top:4px">v${esc(state.boot.version)} · ${ready}/${s.totalModels} models ready</div>`;
}

function renderTopbar() {
  const meta = tabMeta(state.tab);
  $('#page-title').textContent = meta.label;
  $('#page-desc').textContent = meta.desc;
  const active = state.boot.stats.activeModelId;
  const demoOn = state.boot.models.some((m) => m.provider === 'mock' && m.enabled);
  $('#topbar-actions').innerHTML = `
    <span class="badge ${active ? 'green' : 'yellow'}"><span class="dot ${active ? 'green' : 'yellow'}"></span> ${active ? esc(active) : 'No ready model'}</span>
    <button class="btn sm ${demoOn ? 'primary' : ''}" data-action="toggle-demo" title="Toggle zero-cost offline demo models">${demoOn ? 'Demo ON' : 'Try Demo'}</button>
    <button class="btn sm primary" data-action="go-chat">✦ New Chat</button>`;
}

function statusBadge(h) {
  if (!h) return '<span class="badge">unknown</span>';
  const map = {
    ready: 'green', cooldown: 'yellow', no_key: 'yellow', disabled: '', half_open: 'cyan', budget: 'yellow',
  };
  const labels = {
    ready: 'READY', cooldown: 'COOLDOWN', no_key: 'NO KEY', disabled: 'DISABLED', half_open: 'PROBE', budget: 'BUDGET LIMIT',
  };
  let text = labels[h.status] || h.status;
  if (h.status === 'cooldown' && h.cooldownUntil) {
    const secs = Math.max(0, Math.ceil((h.cooldownUntil - Date.now()) / 1000));
    text += ` ${secs}s`;
  }
  return `<span class="badge ${map[h.status] || ''}">${text}</span>`;
}

function renderOverview() {
  const b = state.boot;
  const s = b.stats;
  const health = [...b.health].sort((a, x) => {
    const ma = b.models.find((m) => m.id === a.modelId);
    const mx = b.models.find((m) => m.id === x.modelId);
    return (ma?.priority ?? 999) - (mx?.priority ?? 999);
  });
  const hasKeys = b.keys.some((k) => k.provider !== 'mock');
  const events = b.events.slice(0, 14);
  const switches = b.events.filter((e) => e.type === 'switch').length;
  const totalAttempts = b.events.filter((e) => e.type === 'success' || e.type === 'attempt').length;
  const successRate = totalAttempts ? Math.round((b.events.filter((e) => e.type === 'success').length / totalAttempts) * 100) : null;

  return `
    <div class="hero">
      <div class="active-pill"><span class="dot green"></span> ${s.activeModelId ? `Active route: ${esc(s.activeModelId)}` : 'Router ready — waiting for a model'}</div>
      <h2>${hasKeys ? 'Your tasks keep running when a model hits its limit.' : 'Get started in under 60 seconds.'}</h2>
      <p>${hasKeys
        ? 'Paste keys once. The router watches rate limits, quotas and timeouts, then silently moves your conversation — history and tool context included — to the next healthy model.'
        : 'Paste any provider API key (OpenAI, Anthropic, Gemini, DeepSeek…). Keys are encrypted locally. Or turn on zero-cost Demo Mode to see automatic failover in action right now.'}</p>
      <div class="hero-actions">
        ${hasKeys ? '' : '<button class="btn primary" data-action="go-setup">⚿ Add your first API key</button>'}
        <button class="btn" data-action="failover-demo">⚡ Run failover demo (free)</button>
        <button class="btn" data-action="go-chat">✦ Open Chat Playground</button>
        <button class="btn ghost" data-action="reset-cooldowns">↻ Reset cooldowns</button>
      </div>
    </div>

    <div class="grid grid-4 mt-16">
      <div class="stat"><div class="stat-label">Requests today</div><div class="stat-value">${fmtNum(s.requests)}</div><div class="stat-foot">${fmtNum(s.promptTokens + s.completionTokens)} tokens</div></div>
      <div class="stat"><div class="stat-label">Automatic switches</div><div class="stat-value" style="color:var(--yellow)">${fmtNum(s.switches)}</div><div class="stat-foot">${s.failures} failed attempts today</div></div>
      <div class="stat"><div class="stat-label">Success rate</div><div class="stat-value" style="color:var(--green)">${successRate !== null ? successRate + '%' : '—'}</div><div class="stat-foot">avg ${s.avgLatencyMs || '—'} ms</div></div>
      <div class="stat"><div class="stat-label">Estimated spend</div><div class="stat-value">${fmtUsd(s.costUsd)}</div><div class="stat-foot">${s.configuredProviders} provider keys · ${s.readyModels}/${s.totalModels} ready</div></div>
    </div>

    <div class="grid grid-2 mt-16">
      <div class="card">
        <div class="card-head"><div><h3 class="card-title">Model health & priority</h3><div class="card-sub">First healthy model in line serves the next request</div></div>
          <button class="btn sm ghost" data-action="go-models">Manage →</button></div>
        <div>${health.map((h) => {
          const m = b.models.find((x) => x.id === h.modelId);
          return `<div class="health-row">
            <div class="model-rank">${m?.priority ?? '–'}</div>
            <div class="model-info">
              <div class="model-name">${esc(m?.label || h.modelId)} ${statusBadge(h)}</div>
              <div class="model-meta"><span>${esc(m?.provider)}</span>${h.successRate !== undefined ? `<span>${h.successRate}% ok</span>` : ''}${h.avgLatencyMs ? `<span>${h.avgLatencyMs}ms</span>` : ''}</div>
              ${h.dailyCostUsd ? `<div class="bar"><i style="width:${Math.min(100, h.dailyBudgetUsd ? (h.dailyCostUsd / h.dailyBudgetUsd) * 100 : 35)}%"></i></div>` : ''}
            </div>
          </div>`;
        }).join('') || '<div class="muted">No models configured.</div>'}</div>
      </div>
      <div class="card">
        <div class="card-head"><div><h3 class="card-title">Live failover activity</h3><div class="card-sub">Updates in real time — no refresh needed</div></div>
          <button class="btn sm ghost" data-action="go-activity">All events →</button></div>
        <div class="timeline">${events.map((e) => `
          <div class="tl-item">
            <div class="tl-time">${fmtTime(e.ts)}</div>
            <div class="tl-dot ${e.type}"></div>
            <div class="tl-body"><div class="tl-type">${esc(e.type)}</div><div>${esc(e.message)}</div></div>
          </div>`).join('') || '<div class="muted small">No activity yet. Send a message in Chat Playground.</div>'}</div>
      </div>
    </div>`;
}

/* ---------- Virtual API Keys Gateway ---------- */
function appSnippets(key, baseUrl) {
  return {
    'OpenCode (opencode.json)': JSON.stringify({
      provider: {
        omniverse: {
          npm: '@ai-sdk/openai-compatible',
          options: { baseURL: baseUrl, apiKey: key },
          models: { auto: { name: 'Omniverse AI · Free Auto Failover' } },
        },
      },
      model: 'omniverse/auto',
    }, null, 2),
    'Codex CLI (~/.codex/config.toml)': `[model_providers.omniverse]
name = "Omniverse AI"
base_url = "${baseUrl}"
env_key = "OMNIVERSE_API_KEY"
wire_api = "chat"

model = "auto"
model_provider = "omniverse"

# Then set: $env:OMNIVERSE_API_KEY = "${key}"`,
    'Cursor / VS Code / Cline': `Base URL: ${baseUrl}
API Key:  ${key}
Model:    auto`,
    'curl / any OpenAI-compatible client': `curl ${baseUrl}/chat/completions \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello!"}]}'`,
  };
}

function vkeyRevealModal(created) {
  const baseUrl = `${location.origin}/v1`;
  const snippets = appSnippets(created.key, baseUrl);
  openModal(`<h3>✓ New unique Omniverse AI key created</h3>
    <div class="notice">This key is <b>shown only once</b>. It is never stored in plain text — only its SHA-256 hash is saved. Copy it into OpenCode, Codex, Cursor or any OpenAI-compatible app.</div>
    <div class="code-head mt-12"><span>${esc(created.info.name)} · ${esc(created.info.chainId)}</span>
      <button class="btn sm primary" data-action="copy-code" data-code="${esc(created.key)}">Copy key</button></div>
    <div class="code">${esc(created.key)}</div>
    <div class="notice mt-12">Base URL: <span class="mono">${esc(baseUrl)}</span> · Model: <span class="mono">auto</span></div>
    ${Object.entries(snippets).map(([title, code]) => codeBox(title, code)).join('')}
    <div class="modal-actions"><button class="btn primary" data-action="close-modal">Done</button></div>`);
}

function vkeyConfigsModal(key, name) {
  const baseUrl = `${location.origin}/v1`;
  const snippets = appSnippets(key, baseUrl);
  openModal(`<h3>Connect "${esc(name)}" to Omniverse AI</h3>
    <div class="muted small">Use this key (or paste your own generated key) as the API key in any OpenAI-compatible app. Model: <span class="mono">auto</span>.</div>
    ${Object.entries(snippets).map(([title, code]) => codeBox(title, code)).join('')}
    <div class="modal-actions"><button class="btn" data-action="close-modal">Close</button></div>`);
}

function renderVkeys() {
  const keys = state.virtualKeys;
  const chains = state.chains;
  const active = keys.filter((k) => k.status === 'active');
  const totalReqs = keys.reduce((s, k) => s + k.requests, 0);
  const totalSwitches = keys.reduce((s, k) => s + k.switches, 0);
  const chainOptions = [
    '<option value="free-starter">Free Zero-Cost Chain (Gemini → Groq → OpenRouter free)</option>',
    '<option value="high-throughput">High-Throughput Coding (Cerebras → Groq → Gemini)</option>',
    '<option value="local-private">Local & Private (Ollama / LM Studio)</option>',
    '<option value="priority">Use my global priority list</option>',
  ].join('');
  return `
    <div class="hero">
      <div class="active-pill"><span class="dot green"></span> Gateway mode · unique keys on every generation</div>
      <h2>One Omniverse AI key for OpenCode, Codex and every other tool.</h2>
      <p>Paste all your provider keys once in <b>Setup & Keys</b>. Then generate a brand-new <span class="mono">omni_…</span> key for each app. Point that app at <span class="mono">${esc(location.origin)}/v1</span> with model <span class="mono">auto</span> — free models switch automatically on limits with zero interruption.</p>
      <div class="hero-actions">
        <button class="btn primary" data-action="generate-vkey">⚡ Generate new unique key</button>
        <button class="btn" data-action="go-setup">⚿ Add upstream provider keys</button>
        <button class="btn" data-action="go-guide">✧ Apply free model chain</button>
      </div>
    </div>

    <div class="grid grid-4 mt-16">
      <div class="stat"><div class="stat-label">Generated keys</div><div class="stat-value">${keys.length}</div><div class="stat-foot">${active.length} active</div></div>
      <div class="stat"><div class="stat-label">Gateway requests</div><div class="stat-value">${fmtNum(totalReqs)}</div><div class="stat-foot">through virtual keys</div></div>
      <div class="stat"><div class="stat-label">Automatic switches</div><div class="stat-value" style="color:var(--yellow)">${fmtNum(totalSwitches)}</div><div class="stat-foot">zero interruptions</div></div>
      <div class="stat"><div class="stat-label">Base URL</div><div class="stat-value mono" style="font-size:15px">${esc(location.origin)}/v1</div><div class="stat-foot">OpenAI-compatible endpoint</div></div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><div><h3 class="card-title">Generate a brand-new unique API key</h3><div class="card-sub">Every click creates a fresh random key — never a duplicate of any previous key</div></div>
        <span class="badge purple">SHA-256 hashed at rest</span></div>
      <div class="grid grid-3">
        <div class="field"><label>Key name / app</label><input class="input" id="vk-name" placeholder="e.g. OpenCode, Codex, Cursor" /></div>
        <div class="field"><label>Model chain for this key</label><select class="input" id="vk-chain">${chainOptions}</select></div>
        <div class="field"><label>Daily spend cap (USD, 0 = off)</label><input class="input" type="number" id="vk-cap" value="0" min="0" step="1" /></div>
      </div>
      <div class="grid grid-3 mt-12">
        <div class="field"><label>Rate limit (requests/min, 0 = off)</label><input class="input" type="number" id="vk-rpm" value="0" min="0" /></div>
        <div class="field"><label>Expiry in days (0 = never)</label><input class="input" type="number" id="vk-days" value="0" min="0" /></div>
        <div class="field" style="justify-content:flex-end"><button class="btn primary" data-action="generate-vkey">⚡ Generate new unique key</button></div>
      </div>
      <div class="notice mt-12">🔒 Generated keys are displayed <b>once</b> and stored only as SHA-256 hashes. Each key can have its own free-model chain, spend cap and rate limit. Revoke or rotate any key instantly.</div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><div><h3 class="card-title">Your generated keys</h3><div class="card-sub">These are Omniverse AI keys — not your upstream provider keys</div></div>
        <button class="btn sm" data-action="vkey-configs">📋 Connect apps</button></div>
      <div class="table-wrap"><table>
        <thead><tr><th>Name</th><th>Key (masked)</th><th>Chain</th><th>Usage</th><th>Status</th><th>Last used</th><th>Actions</th></tr></thead>
        <tbody>${keys.map((k) => `<tr>
          <td><b>${esc(k.name)}</b><div class="tiny dim">${new Date(k.createdAt).toLocaleDateString()}</div></td>
          <td class="mono">${esc(k.keyPrefix)}••••${esc(k.keySuffix)}</td>
          <td><span class="badge cyan">${esc(k.chainId)}</span></td>
          <td class="small">${fmtNum(k.requests)} req · ${k.switches} sw · ${fmtUsd(k.costUsd)}</td>
          <td><span class="badge ${k.status === 'active' ? 'green' : k.status === 'limit_reached' || k.status === 'expired' ? 'yellow' : 'red'}">${esc(k.status)}</span></td>
          <td class="small dim">${k.lastUsedAt ? fmtTime(k.lastUsedAt) : 'never'}</td>
          <td><div class="row" style="gap:5px">
            <button class="btn sm" data-action="vkey-configs" data-id="${esc(k.id)}" data-name="${esc(k.name)}">Configs</button>
            <button class="btn sm" data-action="toggle-vkey" data-id="${esc(k.id)}" ${k.status === 'revoked' ? 'disabled' : ''}>${k.enabled ? 'Disable' : 'Enable'}</button>
            <button class="btn sm" data-action="rotate-vkey" data-id="${esc(k.id)}" title="Revoke this key and generate a new unique one">Rotate</button>
            <button class="btn sm danger" data-action="revoke-vkey" data-id="${esc(k.id)}">Revoke</button>
          </div></td>
        </tr>`).join('') || '<tr><td colspan="7" class="muted">No keys yet. Click <b>Generate new unique key</b> above to create your first one.</td></tr>'}</tbody>
      </table></div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><div><h3 class="card-title">Connect OpenCode, Codex & other apps</h3><div class="card-sub">One local endpoint, model <span class="mono">auto</span>, automatic free-model failover</div></div></div>
      ${Object.entries(appSnippets('<YOUR_OMNIVERSE_KEY>', `${location.origin}/v1`)).map(([title, code]) => codeBox(title, code)).join('')}
    </div>`;
}

/* ---------- Free Models Guide (editable Markdown) ---------- */
function inlineMd(text) {
  return esc(text)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/`([^`]+)`/g, '<code class="mono" style="background:var(--bg);padding:1px 5px;border-radius:4px">$1</code>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1 ↗</a>');
}

function renderMarkdown(md) {
  const lines = String(md || '').split(/\r?\n/);
  let html = '';
  let table = [];
  const flushTable = () => {
    if (!table.length) return;
    const rows = table.filter((r) => r.trim().startsWith('|')).map((r) => r.trim().split('|').slice(1, -1).map((c) => c.trim()));
    const bodyRows = rows.filter((r) => !r.every((c) => /^:?-+:?$/.test(c)));
    if (bodyRows.length) {
      html += '<div class="table-wrap mt-12"><table><thead><tr>' +
        bodyRows[0].map((c) => `<th>${inlineMd(c)}</th>`).join('') +
        '</tr></thead><tbody>' +
        bodyRows.slice(1).map((r) => `<tr>${r.map((c) => `<td>${inlineMd(c)}</td>`).join('')}</tr>`).join('') +
        '</tbody></table></div>';
    }
    table = [];
  };
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith('|')) { table.push(line); continue; }
    flushTable();
    if (!t) continue;
    if (/^---+$/.test(t)) { html += '<hr style="border:0;border-top:1px solid var(--border);margin:16px 0" />'; continue; }
    if (t.startsWith('>')) { html += `<div class="notice warn mt-8">${inlineMd(t.replace(/^>\s?/, ''))}</div>`; continue; }
    if (/^#{1,4}\s/.test(t)) {
      const level = t.match(/^#+/)[0].length;
      const text = inlineMd(t.replace(/^#+\s*/, ''));
      html += `<h${Math.min(level + 1, 4)} style="margin:18px 0 8px;font-size:${level === 1 ? 19 : 15}px">${text}</h${Math.min(level + 1, 4)}>`;
      continue;
    }
    if (/^[-*]\s/.test(t)) { html += `<div class="small" style="padding-left:16px">• ${inlineMd(t.replace(/^[-*]\s*/, ''))}</div>`; continue; }
    html += `<p class="small muted" style="margin:7px 0">${inlineMd(t)}</p>`;
  }
  flushTable();
  return html;
}

function renderGuide() {
  const g = state.guide;
  if (!g) return '<div class="loading"><span class="spinner"></span> Loading guide…</div>';
  const keys = new Set(state.boot.keys.map((k) => k.provider));
  const freeStarter = g.chains.find((c) => c.id === 'free-starter');
  const warning = g.content.split(/\r?\n/).find((l) => l.startsWith('>')) || '';

  return `
    <div class="hero">
      <div class="active-pill"><span class="dot green"></span> Zero-cost productivity · guide-driven setup</div>
      <h2>Free models, one-click fallback chains, editable guide.</h2>
      <p>Paste free API keys from Google AI Studio, Groq and OpenRouter, apply the recommended fallback chain, and let Omniverse AI switch automatically when a daily cap is hit. You can edit the guide and notes right here.</p>
      <div class="hero-actions">
        <button class="btn primary" data-action="apply-chain" data-chain="free-starter">⚡ Apply Free Zero-Cost Chain</button>
        <button class="btn" data-action="go-setup">⚿ Paste free API keys</button>
        <button class="btn" data-action="guide-edit">✎ Edit guide & notes</button>
        <button class="btn ghost" data-action="guide-open">↗ Open .md in editor</button>
      </div>
    </div>

    <div class="notice warn mt-16">${inlineMd(warning.replace(/^>\s?/, '')) || 'Never send passwords, API secrets or confidential code to free-tier APIs. Use Ollama or LM Studio for private workloads.'}</div>

    <div class="card mt-16">
      <div class="card-head"><div><h3 class="card-title">One-click fallback chains</h3><div class="card-sub">From Section 2 of the guide — reorders and enables models for you</div></div>
        <span class="badge purple">${g.chains.length} chains</span></div>
      <div class="grid grid-3">${g.chains.map((ch) => `
        <div class="card" style="padding:16px;background:var(--panel-2)">
          <div class="badge cyan">${esc(ch.badge)}</div>
          <h4 style="margin:10px 0 5px;font-size:15px">${esc(ch.name)}</h4>
          <div class="small muted" style="min-height:42px">${esc(ch.description)}</div>
          <div class="stack mt-12" style="gap:6px">${ch.steps.map((s, i) => {
            const hasKey = !s.requiresKey || keys.has(s.presetId);
            return `<div class="row" style="justify-content:space-between;gap:6px">
              <div class="small"><span class="dim">${i + 1}.</span> ${esc(s.label)}</div>
              ${hasKey ? '<span class="badge green">READY</span>' : `<a class="badge yellow" href="${esc(s.keyUrl || '')}" target="_blank" rel="noopener">GET KEY ↗</a>`}
            </div>`;
          }).join('')}</div>
          <button class="btn ${ch.id === 'free-starter' ? 'primary' : ''} sm mt-12" style="width:100%" data-action="apply-chain" data-chain="${ch.id}">Apply this chain →</button>
        </div>`).join('')}</div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><div><h3 class="card-title">Curated free providers</h3><div class="card-sub">Parsed directly from the editable guide — add models with one click</div></div>
        <span class="badge">${g.providers.length} providers</span></div>
      <div class="table-wrap"><table>
        <thead><tr><th>Provider</th><th>Free models</th><th>Free limits</th><th>Card?</th><th>Best use case</th><th>Actions</th></tr></thead>
        <tbody>${g.providers.map((p) => `<tr>
          <td><b>${esc(p.provider)}</b>${p.presetId && keys.has(p.presetId) ? ' <span class="badge green">KEY</span>' : ''}</td>
          <td class="small">${inlineMd(p.bestFreeModels)}</td>
          <td class="small">${inlineMd(p.freeRateLimits)}</td>
          <td><span class="badge ${/yes/i.test(p.creditCard) ? 'yellow' : 'green'}">${esc(p.creditCard)}</span></td>
          <td class="small muted">${esc(p.useCase.slice(0, 110))}</td>
          <td><div class="row" style="gap:5px">
            ${p.presetId ? `<button class="btn sm" data-action="add-guide-provider" data-provider="${p.presetId}">+ Models</button>` : ''}
            ${p.presetId && !keys.has(p.presetId) && p.requiresKey ? `<button class="btn sm primary" data-action="guide-setup-provider" data-provider="${p.presetId}">Setup</button>` : ''}
            ${p.keyUrl ? `<a class="btn sm ghost" href="${esc(p.keyUrl)}" target="_blank" rel="noopener">Get key ↗</a>` : ''}
          </div></td>
        </tr>`).join('')}</tbody>
      </table></div>
    </div>

    <div class="card mt-16">
      <div class="card-head">
        <div><h3 class="card-title">Guide document & discussion notes</h3><div class="card-sub small mono">${esc(g.editablePath)}</div></div>
        <div class="row">
          <button class="btn sm ${state.guideEditing ? '' : 'primary'}" data-action="guide-read">Read</button>
          <button class="btn sm ${state.guideEditing ? 'primary' : ''}" data-action="guide-edit">✎ Edit Markdown</button>
          ${state.guideEditing
            ? `<button class="btn sm primary" data-action="guide-save">Save</button><button class="btn sm" data-action="guide-cancel">Cancel</button>`
            : `<button class="btn sm" data-action="guide-reload">↻ Reload from source</button>`}
          <button class="btn sm ghost" data-action="guide-open">Open file ↗</button>
        </div>
      </div>
      ${state.guideEditing
        ? `<div class="field"><label>Edit the guide — add new free models, rate limits or discussion notes</label>
            <textarea class="input mono" id="guide-editor" style="min-height:460px;font-size:12px;line-height:1.6">${esc(state.guideDraft)}</textarea>
          </div>
          <div class="row mt-12"><button class="btn primary" data-action="guide-save">Save guide</button>
            <span class="tiny dim">Backup saved automatically at ${esc(g.editablePath)}.bak</span></div>`
        : `<div>${renderMarkdown(g.content)}</div>`}
    </div>`;
}

function bindGuide() {
  const editor = $('#guide-editor');
  if (editor) editor.addEventListener('input', (e) => { state.guideDraft = e.target.value; });
}

function renderSetup() {
  const b = state.boot;
  const w = state.wizard;
  const presets = b.presets.filter((p) => p.id !== 'mock');
  const stepHtml = [
    `<div class="wizard-steps">
      <div class="wizard-step ${w.step === 1 ? 'active' : w.step > 1 ? 'done' : ''}"><b>1</b>Choose provider</div>
      <div class="wizard-step ${w.step === 2 ? 'active' : w.step > 2 ? 'done' : ''}"><b>2</b>Paste API key</div>
      <div class="wizard-step ${w.step === 3 ? 'active' : ''}"><b>3</b>Test & finish</div>
    </div>`,
  ];

  let body = '';
  if (w.step === 1) {
    body = `<div class="provider-grid">${presets.map((p) => `
      <button class="provider-card" data-action="pick-provider" data-provider="${p.id}">
        <div class="provider-name">${esc(p.name)} ${b.keys.some((k) => k.provider === p.id) ? '<span class="badge green">KEY SET</span>' : ''}</div>
        <div class="provider-desc">${esc(p.description)}</div>
        <div class="tiny ${p.keyUrl ? '' : 'dim'}">${p.keyUrl ? `Get key ↗` : 'No key needed'}</div>
      </button>`).join('')}</div>
      <div class="notice mt-16">💡 Don't know your provider yet? Paste a key on the next step and we'll auto-detect it. Keys are encrypted with <b>${esc(b.vaultProtection)}</b> and never shown in full or written to logs.</div>`;
  } else if (w.step === 2) {
    const preset = presets.find((p) => p.id === w.provider);
    body = `<div class="stack">
      <div class="row-between"><div><b>${esc(preset?.name || w.provider)}</b> <span class="muted small">API key</span></div>
        ${preset?.keyUrl ? `<a href="${esc(preset.keyUrl)}" target="_blank" rel="noopener">Get a key from ${esc(preset.name)} ↗</a>` : ''}</div>
      <div class="field"><label>API key (paste here — auto-detected)</label>
        <div class="key-box"><input class="input" id="setup-key" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(preset?.keyPrefix || 'sk-…')}…" value="${esc(w.key)}" />
        <button class="btn sm" data-action="toggle-key-visibility">Show</button></div>
        ${w.detected && w.detected !== w.provider ? `<div class="tiny" style="color:var(--yellow)">Detected ${esc(w.detected)} key — click <a href="#" data-action="use-detected">switch to ${esc(w.detected)}</a></div>` : ''}
      </div>
      <div class="field"><label>Base URL (optional — leave blank for official endpoint)</label>
        <input class="input mono" id="setup-base-url" value="${esc(w.baseUrl || preset?.defaultBaseUrl || '')}" placeholder="https://api.example.com/v1" />
        ${preset?.baseUrlHint ? `<div class="tiny" style="color:var(--yellow)">${esc(preset.baseUrlHint)}</div>` : ''}</div>
      <label class="check"><input type="checkbox" id="setup-test" ${w.test ? 'checked' : ''} /> Test connection immediately after saving</label>
      <div class="row">
        <button class="btn" data-action="wizard-back">← Back</button>
        <button class="btn primary" data-action="save-key">Save encrypted key →</button>
      </div>
    </div>`;
  } else {
    body = `<div class="stack">
      <div class="notice">✓ Key saved securely. Your default models for this provider are now in the priority list and ready to route.</div>
      <div class="row"><button class="btn primary" data-action="go-models">Review priority list →</button>
        <button class="btn" data-action="go-chat">Try a chat →</button>
        <button class="btn ghost" data-action="wizard-add-another">Add another provider</button></div>
    </div>`;
  }

  return `${stepHtml.join('')}
  <div class="card"><div class="card-head"><h3 class="card-title">Step-by-step key setup</h3></div>${body}</div>

  <div class="card">
    <div class="card-head"><div><h3 class="card-title">Stored API keys</h3><div class="card-sub">Masked in UI; encrypted at rest with ${esc(b.vaultProtection)}</div></div>
      <button class="btn sm" data-action="import-env">Import from .env</button></div>
    <div class="table-wrap"><table>
      <thead><tr><th>Provider</th><th>Key</th><th>Source</th><th>Base URL</th><th>Actions</th></tr></thead>
      <tbody>${b.keys.map((k) => `<tr>
        <td><b>${esc(k.provider)}</b></td>
        <td class="mono">${esc(k.masked)}</td>
        <td><span class="badge ${k.source === 'vault' ? 'purple' : 'cyan'}">${esc(k.source)}</span></td>
        <td class="mono dim">${esc(k.baseUrl || 'default')}</td>
        <td class="row">
          <button class="btn sm" data-action="test-provider" data-provider="${k.provider}">Test</button>
          ${k.source === 'vault' ? `<button class="btn sm danger" data-action="remove-key" data-provider="${k.provider}">Remove</button>` : ''}
        </td></tr>`).join('') || '<tr><td colspan="5" class="muted">No keys stored yet. Use the wizard above, or set environment variables like OPENAI_API_KEY.</td></tr>'}</tbody>
    </table></div>
  </div>`;
}

function renderModels() {
  const b = state.boot;
  const hMap = new Map(b.health.map((h) => [h.modelId, h]));
  const sorted = [...b.models].sort((a, x) => a.priority - x.priority);
  return `
    <div class="row" style="margin-bottom:16px">
      <button class="btn primary" data-action="add-model">+ Add custom model</button>
      <button class="btn" data-action="fetch-models">⬇ Discover models from provider</button>
      <button class="btn" data-action="reset-cooldowns">↻ Reset all cooldowns</button>
      <button class="btn ${b.models.some((m) => m.provider === 'mock' && m.enabled) ? 'primary' : ''}" data-action="toggle-demo">${b.models.some((m) => m.provider === 'mock' && m.enabled) ? 'Disable Demo Mode' : 'Enable Demo Mode (free)'}</button>
      <button class="btn ghost" data-action="clear-simulations">Clear simulations</button>
    </div>
    <div class="card">
      <div class="card-head"><div><h3 class="card-title">Priority order</h3><div class="card-sub">Drag rows or use ↑ ↓ — the router always tries the highest-priority healthy model first</div></div>
        <span class="badge purple">Strategy: ${esc(b.config.strategy)}</span></div>
      <div id="model-list">${sorted.map((m, i) => {
        const h = hMap.get(m.id);
        return `<div class="model-row ${m.enabled ? '' : 'disabled'}" draggable="true" data-model-id="${esc(m.id)}">
          <span class="drag-handle" title="Drag to reorder">⋮⋮</span>
          <div class="model-rank">${m.priority}</div>
          <button class="switch-btn ${m.enabled ? 'on' : ''}" data-action="toggle-model" data-id="${esc(m.id)}" title="Enable/disable"></button>
          <div class="model-info">
            <div class="model-name">${esc(m.label)} ${statusBadge(h)} <span class="badge">${esc(m.tier)}</span>${m.provider === 'mock' ? '<span class="badge cyan">DEMO</span>' : ''}</div>
            <div class="model-meta"><span class="mono">${esc(m.id)}</span>
              ${h?.successRate !== undefined ? `<span>${h.successRate}% ok (${h.successCount + h.failureCount})</span>` : ''}
              ${h?.avgLatencyMs ? `<span>avg ${h.avgLatencyMs}ms</span>` : ''}
              ${h?.dailyCostUsd ? `<span>${fmtUsd(h.dailyCostUsd)} today</span>` : ''}
              ${h?.lastError && h.status === 'cooldown' ? `<span style="color:var(--yellow)">${esc(h.lastError.slice(0, 90))}</span>` : ''}
            </div>
          </div>
          <div class="model-actions">
            <button class="btn sm icon" data-action="move-up" data-id="${esc(m.id)}" ${i === 0 ? 'disabled' : ''} title="Move up">↑</button>
            <button class="btn sm icon" data-action="move-down" data-id="${esc(m.id)}" ${i === sorted.length - 1 ? 'disabled' : ''} title="Move down">↓</button>
            <button class="btn sm" data-action="test-model" data-id="${esc(m.id)}">Test</button>
            <button class="btn sm" data-action="simulate-model" data-id="${esc(m.id)}" title="Queue a simulated rate limit on this model">⚡</button>
            <button class="btn sm" data-action="edit-model" data-id="${esc(m.id)}">Edit</button>
            <button class="btn sm danger" data-action="delete-model" data-id="${esc(m.id)}">✕</button>
          </div>
        </div>`;
      }).join('')}</div>
    </div>
    <div class="notice mt-16">ℹ️ Models with a missing key, active cooldown or exceeded daily budget are automatically skipped. Cooldowns are tuned per error type (429 → 60s, quota → 15m, auth → 30m) with exponential backoff for transient errors.</div>`;
}

function renderChat() {
  const b = state.boot;
  const c = state.chat;
  const options = ['<option value="auto">Auto · follow priority list</option>',
    ...b.models.filter((m) => m.enabled).map((m) => `<option value="${esc(m.id)}" ${c.modelHint === m.id ? 'selected' : ''}>Start with ${esc(m.label)}</option>`)].join('');
  return `<div class="chat-layout">
    <div class="chat-main">
      <div class="chat-bar">
        <button class="btn sm primary" data-action="new-chat">+ New chat</button>
        <select class="input" id="chat-session" style="max-width:220px">
          <option value="">New conversation</option>
          ${b.sessions.map((s) => `<option value="${esc(s.id)}" ${c.sessionId === s.id ? 'selected' : ''}>${esc(s.title.slice(0, 34))}</option>`).join('')}
        </select>
        <select class="input" id="chat-model">${options}</select>
        <label class="check small"><input type="checkbox" id="chat-stream" checked /> Stream</label>
        <label class="check small" title="Queue a simulated 429 rate limit on the first model for this request"><input type="checkbox" id="chat-simulate" ${c.simulateFirst ? 'checked' : ''} /> ⚡ Simulate first-model failure</label>
        <button class="btn sm ghost" data-action="export-chat" style="margin-left:auto">Export</button>
      </div>
      <div class="chat-messages" id="chat-messages">${renderChatMessages()}</div>
      <div class="chat-composer">
        <textarea class="input" id="chat-input" placeholder="Ask anything… Conversation history and tool context are preserved across model switches. (Enter to send, Shift+Enter for newline)"></textarea>
        <div class="composer-footer">
          <span class="tiny dim" id="chat-status">${c.streaming ? 'Streaming…' : `Session: ${c.sessionId || 'new'} · history preserved across switches`}</span>
          <div class="row">
            <button class="btn sm" data-action="stop-chat" ${c.streaming ? '' : 'disabled'}>■ Stop</button>
            <button class="btn primary" data-action="send-chat" id="send-chat-btn">Send ✦</button>
          </div>
        </div>
      </div>
    </div>
  </div>`;
}

function renderChatMessages() {
  const c = state.chat;
  if (!c.messages.length) {
    return `<div class="empty-chat"><div class="big">✦</div><div><b>One conversation, many models.</b></div>
      <div class="small mt-8">Send a message and watch the router switch models automatically if the active one hits a limit — without losing your conversation. Enable “Simulate first-model failure” to test it for free.</div></div>`;
  }
  return c.messages.map((m) => {
    const isUser = m.role === 'user';
    return `<div class="msg ${isUser ? 'user' : 'assistant'}">
      <div class="msg-avatar">${isUser ? 'U' : '✦'}</div>
      <div class="msg-body">
        <div class="msg-text">${esc(m.content || (m.toolCalls?.length ? '[tool calls]' : ''))}</div>
        ${m.switches?.length ? m.switches.map((sw) => `<div class="switch-note">⚡ Switched ${esc(shortModel(sw.from))} → ${esc(shortModel(sw.to))} (${esc(sw.reason)})</div>`).join('') : ''}
        ${!isUser && m.meta ? `<div class="msg-meta"><span class="badge cyan">${esc(shortModel(m.meta.model))}</span><span>${m.meta.latencyMs}ms</span>${m.meta.usage ? `<span>${fmtNum(m.meta.usage.totalTokens)} tokens</span>` : ''}</div>` : ''}
      </div>
    </div>`;
  }).join('');
}

function renderActivity() {
  const b = state.boot;
  const filters = [['all', 'All'], ['switch', 'Switches'], ['error', 'Errors'], ['cooldown', 'Cooldowns'], ['success', 'Success'], ['test', 'Tests']];
  const events = b.events.filter((e) => state.logFilter === 'all' || e.type === state.logFilter);
  const usage = b.stats;
  return `
    <div class="row" style="margin-bottom:16px">
      <div class="pill-group">${filters.map(([id, label]) => `<button class="pill ${state.logFilter === id ? 'active' : ''}" data-action="filter-events" data-filter="${id}">${label}</button>`).join('')}</div>
      <div style="margin-left:auto" class="row">
        <button class="btn sm" data-action="export-events">⬇ Export JSON</button>
        <button class="btn sm danger" data-action="clear-events">Clear log</button>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h3 class="card-title">Routing timeline</h3><span class="muted small">${events.length} events</span></div>
      <div class="table-wrap"><table>
        <thead><tr><th style="width:90px">Time</th><th style="width:100px">Type</th><th>Message</th><th style="width:110px">Duration</th><th style="width:130px">Tokens / Cost</th></tr></thead>
        <tbody>${events.map((e) => `<tr>
          <td class="mono dim">${fmtTime(e.ts)}</td>
          <td><span class="badge ${e.type === 'success' ? 'green' : e.type === 'switch' || e.type === 'cooldown' ? 'yellow' : e.type === 'error' ? 'red' : ''}">${esc(e.type)}</span></td>
          <td>${esc(e.message)}</td>
          <td class="mono dim">${e.durationMs ? e.durationMs + 'ms' : '—'}</td>
          <td class="mono dim">${e.usage ? `${fmtNum(e.usage.totalTokens)} · ${fmtUsd(e.usage.costUsd || 0)}` : '—'}</td>
        </tr>`).join('') || '<tr><td colspan="5" class="muted">No events match this filter.</td></tr>'}</tbody>
      </table></div>
    </div>
    <div class="card">
      <div class="card-head"><h3 class="card-title">Today's usage</h3><span class="muted small">Estimated costs from configurable model pricing</span></div>
      <div class="grid grid-4">
        <div class="stat"><div class="stat-label">Requests</div><div class="stat-value">${fmtNum(usage.requests)}</div></div>
        <div class="stat"><div class="stat-label">Failures</div><div class="stat-value" style="color:var(--red)">${fmtNum(usage.failures)}</div></div>
        <div class="stat"><div class="stat-label">Tokens</div><div class="stat-value">${fmtNum(usage.promptTokens + usage.completionTokens)}</div></div>
        <div class="stat"><div class="stat-label">Est. cost</div><div class="stat-value">${fmtUsd(usage.costUsd)}</div></div>
      </div>
    </div>`;
}

function codeBox(title, code) {
  return `<div class="mt-12"><div class="code-head"><span>${esc(title)}</span><button class="btn sm ghost" data-action="copy-code" data-code="${esc(code)}">Copy</button></div>
    <div class="code">${esc(code)}</div></div>`;
}

function renderIntegrations() {
  const b = state.boot;
  const cfg = b.config;
  const url = `${location.protocol}//${location.host}`;
  const mcpConfig = JSON.stringify({ mcpServers: { 'omniverse-ai': { command: 'npx', args: ['tsx', 'src/main.ts', '--mcp'], cwd: b.projectRoot } } }, null, 2);
  return `
    <div class="grid grid-2">
      <div class="card">
        <div class="card-head"><h3 class="card-title">Routing settings</h3></div>
        <div class="stack">
          <div class="field"><label>Strategy</label><select class="input" id="cfg-strategy">
            ${[['priority', 'Priority (doc default) — highest healthy model'], ['cost', 'Lowest estimated cost'], ['latency', 'Fastest recent response'], ['round_robin', 'Round-robin load spread']]
              .map(([v, l]) => `<option value="${v}" ${cfg.strategy === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select></div>
          <div class="grid grid-2">
            <div class="field"><label>Request timeout (ms)</label><input class="input" type="number" id="cfg-timeout" value="${cfg.defaultTimeoutMs}" min="5000" step="1000" /></div>
            <div class="field"><label>Retries per model</label><input class="input" type="number" id="cfg-retries" value="${cfg.maxRetriesPerModel}" min="0" max="5" /></div>
          </div>
          <div class="grid grid-2">
            <div class="field"><label>Retry backoff (ms)</label><input class="input" type="number" id="cfg-backoff" value="${cfg.retryBackoffMs}" min="100" step="100" /></div>
            <div class="field"><label>Global daily spend cap (USD, 0 = off)</label><input class="input" type="number" id="cfg-cap" value="${cfg.dailySpendCapUsd}" min="0" step="1" /></div>
          </div>
          <label class="check"><input type="checkbox" id="cfg-autoopen" ${cfg.autoOpenDashboard ? 'checked' : ''} /> Open dashboard automatically on start</label>
          <button class="btn primary" data-action="save-config">Save settings</button>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h3 class="card-title">Protocol & endpoints</h3></div>
        <div class="stack small">
          <div class="row-between"><span>Base URL</span><span class="mono">${esc(url)}</span></div>
          <div class="row-between"><span>Dashboard</span><span class="mono">${esc(url)}/</span></div>
          <div class="row-between"><span>OpenAI-compatible API</span><span class="mono">/v1/chat/completions</span></div>
          <div class="row-between"><span>Model list</span><span class="mono">/v1/models</span></div>
          <div class="row-between"><span>Live event stream</span><span class="mono">/api/events/stream</span></div>
          <div class="row-between"><span>MCP server (stdio)</span><span class="mono">npm run mcp</span></div>
          <div class="row-between"><span>Local API token</span><span class="mono">OMNIVERSE_API_TOKEN env</span></div>
        </div>
        <div class="notice mt-16">🔒 Server binds to <b>127.0.0.1</b> only. Set <b>OMNIVERSE_API_TOKEN</b> if other local apps should authenticate. API keys never leave the encrypted vault except in provider requests.</div>
      </div>
    </div>

    <div class="card mt-16">
      <div class="card-head"><h3 class="card-title">Use from any app or CLI</h3><div class="card-sub">Point any OpenAI-compatible client at one local endpoint — model switching happens behind the scenes</div></div>
      ${codeBox('curl', `curl ${url}/v1/chat/completions \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"auto","messages":[{"role":"user","content":"Hello!"}]}'`)}
      ${codeBox('Python (openai library)', `from openai import OpenAI\nclient = OpenAI(base_url="${url}/v1", api_key="local")\nr = client.chat.completions.create(\n    model="auto",\n    messages=[{"role": "user", "content": "Explain failover"}],\n)\nprint(r.choices[0].message.content)`)}
      ${codeBox('Command line', `npm start                       # start dashboard + local API\nnpm run cli -- status           # health & priority list\nnpm run cli -- setup            # paste API keys interactively\nnpm run cli -- chat "Hello"     # unified generate()\nnpm run cli -- simulate openai:gpt-5 rate_limit\nnpm run desktop                 # native Electron window`)}
    </div>

    <div class="card mt-16">
      <div class="card-head"><h3 class="card-title">MCP server for editors & AI tools</h3><div class="card-sub">Exposes chat, list_models, router_status, test_failover, test_model and reset_cooldowns</div></div>
      ${codeBox('Claude Desktop / MCP client config', mcpConfig)}
    </div>`;
}

/* ---------- Setup handlers ---------- */
function bindSetup() {
  const keyInput = $('#setup-key');
  if (keyInput) {
    keyInput.addEventListener('input', (e) => {
      state.wizard.key = e.target.value;
      const detected = detectProvider(e.target.value);
      if (detected && detected !== state.wizard.provider) {
        state.wizard.detected = detected;
        const preset = state.boot.presets.find((p) => p.id === detected);
        if (preset && !$('#setup-base-url')?.dataset.touched) {
          state.wizard.baseUrl = preset.defaultBaseUrl || '';
          if ($('#setup-base-url')) $('#setup-base-url').value = state.wizard.baseUrl;
        }
        render();
        $('#setup-key')?.focus();
      }
    });
  }
  const baseInput = $('#setup-base-url');
  if (baseInput) baseInput.addEventListener('input', (e) => {
    e.target.dataset.touched = '1';
    state.wizard.baseUrl = e.target.value;
  });
  const testInput = $('#setup-test');
  if (testInput) testInput.addEventListener('change', (e) => { state.wizard.test = e.target.checked; });
}

/* ---------- Models handlers (drag & drop) ---------- */
function bindModels() {
  let dragging = null;
  $$('#model-list .model-row').forEach((row) => {
    row.addEventListener('dragstart', (e) => {
      dragging = row.dataset.modelId;
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      $$('#model-list .model-row').forEach((r) => r.classList.remove('drag-over'));
      dragging = null;
    });
    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      row.classList.add('drag-over');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
    row.addEventListener('drop', async (e) => {
      e.preventDefault();
      row.classList.remove('drag-over');
      if (!dragging || dragging === row.dataset.modelId) return;
      const ids = $$('#model-list .model-row').map((r) => r.dataset.modelId);
      const from = ids.indexOf(dragging);
      const to = ids.indexOf(row.dataset.modelId);
      ids.splice(from, 1);
      ids.splice(to, 0, dragging);
      try {
        await api('/api/models/reorder', { method: 'POST', body: { ids } });
        await refresh();
        toast('Priority order updated', 'ok');
      } catch (err) { toast(err.message, 'err'); }
    });
  });
}

/* ---------- Chat ---------- */
let chatAbort = null;

function bindChat() {
  const streamBox = $('#chat-stream');
  if (streamBox) streamBox.addEventListener('change', () => { /* read on send */ });
  const simBox = $('#chat-simulate');
  if (simBox) simBox.addEventListener('change', (e) => { state.chat.simulateFirst = e.target.checked; });
  const input = $('#chat-input');
  if (input) input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendChat();
    }
  });
  const messagesEl = $('#chat-messages');
  if (messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
}

function appendChatMessage(msg) {
  state.chat.messages.push(msg);
  const container = $('#chat-messages');
  if (!container) return;
  if (state.chat.messages.length === 1) container.innerHTML = '';
  const div = document.createElement('div');
  div.className = `msg ${msg.role === 'user' ? 'user' : 'assistant'}`;
  div.dataset.msgIndex = String(state.chat.messages.length - 1);
  div.innerHTML = `
    <div class="msg-avatar">${msg.role === 'user' ? 'U' : '✦'}</div>
    <div class="msg-body"><div class="msg-text">${esc(msg.content || '')}</div>
      <div class="notes"></div>
      <div class="msg-meta"></div>
    </div>`;
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
  return div;
}

function updateChatMessage(el, msg) {
  if (!el) return;
  $('.msg-text', el).textContent = msg.content || '';
  const notes = $('.notes', el);
  notes.innerHTML = (msg.switches || []).map((sw) =>
    `<div class="switch-note">⚡ Switched ${esc(shortModel(sw.from))} → ${esc(shortModel(sw.to))} (${esc(sw.reason)})</div>`).join('');
  const meta = $('.msg-meta', el);
  meta.innerHTML = msg.meta
    ? `<span class="badge cyan">${esc(shortModel(msg.meta.model))}</span><span>${msg.meta.latencyMs}ms</span>${msg.meta.usage ? `<span>${fmtNum(msg.meta.usage.totalTokens)} tokens</span>` : ''}`
    : '<span class="dim">routing…</span>';
  const container = $('#chat-messages');
  if (container) container.scrollTop = container.scrollHeight;
}

async function sendChat() {
  const input = $('#chat-input');
  if (!input || state.chat.streaming) return;
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  const stream = $('#chat-stream')?.checked ?? true;
  const simulate = !!$('#chat-simulate')?.checked;
  const modelHint = $('#chat-model')?.value || 'auto';
  state.chat.modelHint = modelHint;
  state.chat.streaming = true;
  $('#send-chat-btn').disabled = true;
  $('[data-action="stop-chat"]').disabled = false;
  $('#chat-status').textContent = 'Streaming…';

  appendChatMessage({ role: 'user', content: text });
  const assistant = { role: 'assistant', content: '', switches: [], meta: null };
  const el = appendChatMessage(assistant);
  chatAbort = new AbortController();

  const body = {
    messages: [{ role: 'user', content: text }],
    sessionId: state.chat.sessionId || undefined,
    stream,
    preferModelId: modelHint !== 'auto' ? modelHint : undefined,
  };

  // Zero-cost simulation on the first candidate
  if (simulate) {
    const candidates = [...state.boot.models].filter((m) => m.enabled).sort((a, b) => a.priority - b.priority);
    const first = modelHint !== 'auto' ? state.boot.models.find((m) => m.id === modelHint) : candidates[0];
    if (first) await api('/api/router/simulate', { method: 'POST', body: { modelId: first.id, errorClass: 'rate_limit' } });
  }

  if (!stream) {
    try {
      const resp = await api('/api/router/chat', { method: 'POST', body: { ...body, stream: false }, signal: chatAbort.signal });
      assistant.content = resp.content;
      assistant.switches = resp.switches || [];
      assistant.meta = { model: resp.routeModelId, latencyMs: resp.latencyMs, usage: resp.usage };
      updateChatMessage(el, assistant);
      state.chat.sessionId = resp.sessionId;
      await refresh();
    } catch (err) {
      assistant.content = `⚠ ${err.message}`;
      updateChatMessage(el, assistant);
      toast(err.message, 'err');
    } finally {
      state.chat.streaming = false;
      chatAbort = null;
    }
    return;
  }

  try {
    const response = await fetch('/api/router/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: chatAbort.signal,
    });
    if (!response.ok || !response.body) {
      const err = await response.json().catch(() => ({}));
      throw new Error(err?.error?.message || `HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        let event = 'message';
        let data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (!data) continue;
        let payload;
        try { payload = JSON.parse(data); } catch { continue; }
        if (event === 'attempt') {
          assistant.meta = { model: payload.modelId, latencyMs: 0 };
          updateChatMessage(el, assistant);
        } else if (event === 'delta') {
          if (payload.content) assistant.content += payload.content;
          updateChatMessage(el, assistant);
        } else if (event === 'switch') {
          // Discard partial text already streamed by the failed model.
          assistant.content = '';
          assistant.switches.push(payload);
          updateChatMessage(el, assistant);
          toast(`Failover: ${shortModel(payload.from)} → ${shortModel(payload.to)} (${payload.reason})`, 'warn');
        } else if (event === 'done') {
          assistant.content = payload.content;
          assistant.switches = payload.switches || [];
          assistant.meta = { model: payload.routeModelId, latencyMs: payload.latencyMs, usage: payload.usage };
          state.chat.sessionId = payload.sessionId;
          updateChatMessage(el, assistant);
        } else if (event === 'error') {
          assistant.content = `⚠ ${payload.message}`;
          updateChatMessage(el, assistant);
          toast(payload.message, 'err');
        }
      }
    }
    await refresh();
    bindChat();
  } catch (err) {
    if (err.name !== 'AbortError') {
      assistant.content = `⚠ ${err.message}`;
      updateChatMessage(el, assistant);
    }
  } finally {
    state.chat.streaming = false;
    chatAbort = null;
    const sendBtn = $('#send-chat-btn');
    const stopBtn = $('[data-action="stop-chat"]');
    if (sendBtn) sendBtn.disabled = false;
    if (stopBtn) stopBtn.disabled = true;
    const status = $('#chat-status');
    if (status) status.textContent = `Session: ${state.chat.sessionId || 'new'} · history preserved across switches`;
  }
}

/* ---------- Modals ---------- */
function openModal(html) {
  $('#modal-root').innerHTML = `<div class="modal-backdrop" data-action="close-modal"><div class="modal" data-stop="1">${html}</div></div>`;
}
function closeModal() { $('#modal-root').innerHTML = ''; }

function modelForm(model = null) {
  const m = model || { provider: 'openai', model: '', label: '', tier: 'fallback', priority: state.boot.models.length + 1, enabled: true };
  return `<h3>${model ? 'Edit model' : 'Add custom model'}</h3>
    <div class="grid grid-2">
      <div class="field"><label>Provider</label><select class="input" name="provider">
        ${state.boot.presets.map((p) => `<option value="${p.id}" ${m.provider === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
      </select></div>
      <div class="field"><label>Tier</label><select class="input" name="tier">
        ${['primary', 'fallback', 'budget'].map((t) => `<option value="${t}" ${m.tier === t ? 'selected' : ''}>${t}</option>`).join('')}
      </select></div>
    </div>
    <div class="field mt-12"><label>Model ID (exact name used by the provider)</label><input class="input mono" name="model" value="${esc(m.model)}" placeholder="e.g. gpt-5-mini" /></div>
    <div class="field mt-12"><label>Display label</label><input class="input" name="label" value="${esc(m.label)}" placeholder="e.g. GPT-5 Mini" /></div>
    <div class="field mt-12"><label>Base URL override (optional)</label><input class="input mono" name="baseUrl" value="${esc(m.baseUrl || '')}" placeholder="https://api.example.com/v1" /></div>
    <div class="grid grid-4 mt-12">
      <div class="field"><label>Context window</label><input class="input" type="number" name="contextWindow" value="${m.contextWindow || ''}" /></div>
      <div class="field"><label>Max output</label><input class="input" type="number" name="maxOutputTokens" value="${m.maxOutputTokens || ''}" /></div>
      <div class="field"><label>$/1M input</label><input class="input" type="number" step="0.01" name="costPer1MIn" value="${m.costPer1MIn ?? ''}" /></div>
      <div class="field"><label>$/1M output</label><input class="input" type="number" step="0.01" name="costPer1MOut" value="${m.costPer1MOut ?? ''}" /></div>
    </div>
    <div class="field mt-12"><label>Daily budget cap per model (USD, 0 = unlimited)</label><input class="input" type="number" step="1" name="dailyBudgetUsd" value="${m.dailyBudgetUsd ?? 0}" /></div>
    <label class="check mt-12"><input type="checkbox" name="enabled" ${m.enabled ? 'checked' : ''} /> Enabled</label>
    <div class="modal-actions"><button class="btn" data-action="close-modal">Cancel</button>
      <button class="btn primary" data-action="submit-model" data-id="${esc(model?.id || '')}">${model ? 'Save changes' : 'Add model'}</button></div>`;
}

async function submitModelForm(btn) {
  const form = $('.modal');
  const val = (name) => $(`[name="${name}"]`, form).value.trim();
  const num = (name) => { const v = val(name); return v === '' ? undefined : Number(v); };
  const provider = val('provider');
  const model = val('model');
  if (!model) return toast('Model ID is required', 'err');
  const payload = {
    provider,
    model,
    label: val('label') || model,
    tier: val('tier'),
    enabled: $('[name="enabled"]', form).checked,
    baseUrl: val('baseUrl') || undefined,
    contextWindow: num('contextWindow'),
    maxOutputTokens: num('maxOutputTokens'),
    costPer1MIn: num('costPer1MIn'),
    costPer1MOut: num('costPer1MOut'),
    dailyBudgetUsd: num('dailyBudgetUsd') || 0,
  };
  if (btn.dataset.id) {
    const existing = state.boot.models.find((m) => m.id === btn.dataset.id);
    await api(`/api/models/${encodeURIComponent(btn.dataset.id)}`, { method: 'PATCH', body: payload });
    void existing;
  } else {
    await api('/api/models', { method: 'POST', body: { ...payload, priority: state.boot.models.length + 1 } });
  }
  closeModal();
  await refresh();
  toast('Model saved', 'ok');
}

async function openFetchModelsModal() {
  openModal(`<h3>Discover models from a provider</h3>
    <div class="muted small">Fetches the live model list from the provider API using your stored key. Select models to add to the priority list.</div>
    <div class="field mt-12"><label>Provider</label><select class="input" id="discover-provider">
      ${state.boot.keys.filter((k) => k.provider !== 'mock').map((k) => `<option value="${k.provider}">${esc(k.provider)}</option>`).join('')}
    </select></div>
    <div class="mt-12"><button class="btn primary" data-action="run-discover">Fetch model list</button></div>
    <div id="discover-result" class="mt-12"></div>
    <div class="modal-actions"><button class="btn" data-action="close-modal">Close</button></div>`);
}

/* ---------- Global event delegation ---------- */
document.addEventListener('click', async (e) => {
  const tabBtn = e.target.closest('[data-tab]');
  if (tabBtn) {
    state.tab = tabBtn.dataset.tab;
    $('#sidebar').classList.remove('open');
    render();
    return;
  }
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  if (action === 'close-modal' && e.target.closest('[data-stop]') && !el.classList.contains('modal-backdrop')) return;
  try {
    switch (action) {
      case 'close-modal': closeModal(); return;
      case 'go-setup': case 'go-models': case 'go-chat': case 'go-activity': case 'go-guide': case 'go-vkeys':
        state.tab = action.replace('go-', '');
        if (state.tab === 'chat') { await refresh(); }
        render(); return;
      case 'mobile-menu': $('#sidebar').classList.toggle('open'); return;
      case 'toggle-demo': {
        const enabled = !state.boot.models.some((m) => m.provider === 'mock' && m.enabled);
        await api('/api/demo', { method: 'POST', body: { enabled } });
        await refresh();
        toast(enabled ? 'Demo Mode enabled — two free offline models added at the bottom' : 'Demo Mode disabled', 'ok');
        return;
      }
      case 'generate-vkey': {
        const created = await api('/api/vkeys', { method: 'POST', body: {
          name: $('#vk-name')?.value || '',
          chainId: $('#vk-chain')?.value || 'free-starter',
          dailyLimitUsd: Number($('#vk-cap')?.value) || 0,
          rateLimitRpm: Number($('#vk-rpm')?.value) || 0,
          expiresInDays: Number($('#vk-days')?.value) || 0,
        } });
        await refresh();
        vkeyRevealModal(created);
        toast('Brand-new unique Omniverse AI key generated', 'ok');
        return;
      }
      case 'toggle-vkey': {
        const k = state.virtualKeys.find((x) => x.id === el.dataset.id);
        if (!k) return;
        await api(`/api/vkeys/${encodeURIComponent(k.id)}`, { method: 'PATCH', body: { enabled: !k.enabled } });
        await refresh();
        toast(k.enabled ? 'Key disabled' : 'Key enabled', 'ok');
        return;
      }
      case 'rotate-vkey': {
        const created = await api(`/api/vkeys/${encodeURIComponent(el.dataset.id)}/rotate`, { method: 'POST', body: {} });
        await refresh();
        vkeyRevealModal(created);
        toast('Old key revoked; new unique key generated', 'ok');
        return;
      }
      case 'revoke-vkey': {
        if (!confirm('Revoke this Omniverse AI key? Apps using it will immediately lose access.')) return;
        await api(`/api/vkeys/${encodeURIComponent(el.dataset.id)}`, { method: 'DELETE' });
        await refresh();
        toast('Key revoked', 'ok');
        return;
      }
      case 'vkey-configs': {
        const k = el.dataset.id ? state.virtualKeys.find((x) => x.id === el.dataset.id) : null;
        vkeyConfigsModal(k ? `${k.keyPrefix}••••${k.keySuffix}` : '<YOUR_OMNIVERSE_KEY>', k?.name || 'your app');
        return;
      }
      case 'apply-chain': {
        const r = await api('/api/guide/apply-chain', { method: 'POST', body: { chainId: el.dataset.chain } });
        await refresh();
        if (r.missingKeys.length) {
          toast(`Applied "${r.name}". Add ${r.missingKeys.length} free key(s) to activate all steps — see Setup.`, 'warn');
        } else toast(`Applied "${r.name}" — all steps ready!`, 'ok');
        return;
      }
      case 'add-guide-provider': {
        const r = await api('/api/guide/add-provider', { method: 'POST', body: { provider: el.dataset.provider } });
        await refresh();
        toast(r.addedModels.length
          ? `Added ${r.addedModels.length} ${r.provider} model(s)${r.baseUrlHint ? ' — check base URL in Models' : ''}`
          : `${r.provider} models are already in your list`, r.addedModels.length ? 'ok' : '');
        return;
      }
      case 'guide-setup-provider': {
        const preset = state.boot.presets.find((p) => p.id === el.dataset.provider);
        state.wizard = {
          step: 2,
          provider: el.dataset.provider,
          key: '',
          baseUrl: preset?.defaultBaseUrl || '',
          test: true,
          detected: null,
        };
        state.tab = 'setup';
        render();
        $('#setup-key')?.focus();
        return;
      }
      case 'guide-edit':
        state.guideEditing = true;
        state.guideDraft = state.guide?.content || '';
        state.tab = 'guide';
        render();
        $('#guide-editor')?.focus();
        return;
      case 'guide-read':
        state.guideEditing = false;
        render();
        return;
      case 'guide-cancel':
        state.guideEditing = false;
        render();
        return;
      case 'guide-save':
        await api('/api/guide', { method: 'PUT', body: { content: state.guideDraft } });
        state.guideEditing = false;
        await refresh();
        toast('Guide saved — backup created', 'ok');
        return;
      case 'guide-reload': {
        const r = await api('/api/guide/reload', { method: 'POST' });
        state.guideDraft = r.content;
        await refresh();
        toast('Guide reloaded from original file', 'ok');
        return;
      }
      case 'guide-open':
        await api('/api/guide/open', { method: 'POST' });
        toast('Opened guide file in your default editor', 'ok');
        return;
      case 'reset-cooldowns': {
        const r = await api('/api/router/reset-cooldowns', { method: 'POST', body: {} });
        await refresh();
        toast(`Cleared ${r.reset} cooldown(s)`, 'ok');
        return;
      }
      case 'failover-demo': {
        state.tab = 'chat';
        render();
        // Enable demo models, queue 429 on demo-primary, send a demo prompt.
        const enabled = state.boot.models.some((m) => m.provider === 'mock' && m.enabled);
        if (!enabled) await api('/api/demo', { method: 'POST', body: { enabled: true } });
        await refresh();
        await api('/api/router/simulate', { method: 'POST', body: { modelId: 'mock:demo-primary', errorClass: 'rate_limit' } });
        state.chat.modelHint = 'mock:demo-primary';
        $('#chat-model').value = 'mock:demo-primary';
        $('#chat-input').value = 'Show me automatic failover in action!';
        await sendChat();
        return;
      }
      case 'pick-provider': {
        state.wizard.step = 2;
        state.wizard.provider = el.dataset.provider;
        state.wizard.key = '';
        state.wizard.detected = null;
        const preset = state.boot.presets.find((p) => p.id === state.wizard.provider);
        state.wizard.baseUrl = preset?.defaultBaseUrl || '';
        render();
        $('#setup-key')?.focus();
        return;
      }
      case 'use-detected': {
        e.preventDefault();
        state.wizard.provider = state.wizard.detected;
        state.wizard.detected = null;
        const preset = state.boot.presets.find((p) => p.id === state.wizard.provider);
        state.wizard.baseUrl = preset?.defaultBaseUrl || '';
        render();
        return;
      }
      case 'toggle-key-visibility': {
        const input = $('#setup-key');
        input.type = input.type === 'password' ? 'text' : 'password';
        el.textContent = input.type === 'password' ? 'Show' : 'Hide';
        return;
      }
      case 'wizard-back': state.wizard.step = 1; render(); return;
      case 'wizard-add-another': state.wizard.step = 1; state.wizard.key = ''; render(); return;
      case 'save-key': {
        const keyInput = $('#setup-key');
        const key = keyInput?.value.trim() || state.wizard.key;
        if (!key) return toast('Paste an API key first', 'warn');
        const baseUrl = $('#setup-base-url')?.value.trim() || undefined;
        const result = await api('/api/keys', { method: 'POST', body: {
          provider: state.wizard.provider, apiKey: key, baseUrl, testConnection: state.wizard.test,
        } });
        state.wizard.key = '';
        state.wizard.step = 3;
        await refresh();
        if (result.test) {
          toast(result.test.ok ? `Connected to ${result.provider} (${result.test.latencyMs}ms)` : `Key saved; test failed: ${result.test.message}`, result.test.ok ? 'ok' : 'warn');
        } else toast(`Saved ${result.provider} key (${result.addedModels.length} models)`, 'ok');
        return;
      }
      case 'remove-key': {
        if (!confirm(`Remove the stored API key for ${el.dataset.provider}?`)) return;
        await api(`/api/keys/${el.dataset.provider}`, { method: 'DELETE' });
        await refresh();
        toast('Key removed from vault', 'ok');
        return;
      }
      case 'test-provider': {
        toast(`Testing ${el.dataset.provider}…`);
        const provider = el.dataset.provider;
        const model = state.boot.models.find((m) => m.provider === provider && m.enabled) || state.boot.models.find((m) => m.provider === provider);
        if (!model) return toast('No model found for this provider', 'warn');
        const result = await api(`/api/models/${encodeURIComponent(model.id)}/test`, { method: 'POST' });
        toast(result.ok ? `${model.label}: OK in ${result.latencyMs}ms` : `${model.label}: ${result.message}`, result.ok ? 'ok' : 'err');
        await refresh();
        return;
      }
      case 'import-env': {
        openModal(`<h3>Import API keys from a .env file</h3>
          <div class="muted small">Choose a local .env file. Recognized keys are encrypted into the vault immediately; the file contents are never displayed or logged.</div>
          <div class="field mt-12"><label>.env file</label><input class="input" type="file" id="env-file" accept=".env,.txt,.properties" /></div>
          <div class="modal-actions"><button class="btn" data-action="close-modal">Cancel</button>
            <button class="btn primary" data-action="run-import-env">Import keys</button></div>`);
        return;
      }
      case 'run-import-env': {
        const file = $('#env-file')?.files?.[0];
        if (!file) return toast('Choose a .env file first', 'warn');
        const text = await file.text();
        const envMap = {};
        for (const line of text.split(/\r?\n/)) {
          const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$/);
          if (m) envMap[m[1].replace(/^["']|["']$/g, '')] = m[2].replace(/^["']|["']$/g, '');
        }
        let added = 0;
        for (const preset of state.boot.presets) {
          for (const envVar of preset.envVars) {
            if (envMap[envVar]) {
              await api('/api/keys', { method: 'POST', body: { provider: preset.id, apiKey: envMap[envVar] } });
              added++;
              break;
            }
          }
        }
        closeModal();
        await refresh();
        toast(added ? `Imported ${added} API key(s) into encrypted vault` : 'No recognized API keys found in that file', added ? 'ok' : 'warn');
        return;
      }
      case 'toggle-model': case 'move-up': case 'move-down': {
        const sorted = [...state.boot.models].sort((a, b) => a.priority - b.priority);
        if (action === 'toggle-model') {
          const m = state.boot.models.find((x) => x.id === el.dataset.id);
          await api(`/api/models/${encodeURIComponent(m.id)}`, { method: 'PATCH', body: { enabled: !m.enabled } });
        } else {
          const ids = sorted.map((m) => m.id);
          const i = ids.indexOf(el.dataset.id);
          const j = action === 'move-up' ? i - 1 : i + 1;
          if (j < 0 || j >= ids.length) return;
          [ids[i], ids[j]] = [ids[j], ids[i]];
          await api('/api/models/reorder', { method: 'POST', body: { ids } });
        }
        await refresh();
        return;
      }
      case 'test-model': {
        toast('Running live connection test…');
        const result = await api(`/api/models/${encodeURIComponent(el.dataset.id)}/test`, { method: 'POST' });
        toast(result.ok ? `✓ OK in ${result.latencyMs}ms` : `✗ ${result.message}`, result.ok ? 'ok' : 'err');
        await refresh();
        return;
      }
      case 'simulate-model': {
        await api('/api/router/simulate', { method: 'POST', body: { modelId: el.dataset.id, errorClass: 'rate_limit' } });
        toast(`Queued simulated 429 for ${shortModel(el.dataset.id)}. Next chat will fail over.`, 'warn');
        return;
      }
      case 'edit-model': {
        openModal(modelForm(state.boot.models.find((m) => m.id === el.dataset.id)));
        return;
      }
      case 'add-model': openModal(modelForm()); return;
      case 'submit-model': return submitModelForm(el);
      case 'delete-model': {
        if (!confirm(`Remove ${el.dataset.id} from the priority list?`)) return;
        await api(`/api/models/${encodeURIComponent(el.dataset.id)}`, { method: 'DELETE' });
        await refresh();
        toast('Model removed', 'ok');
        return;
      }
      case 'fetch-models': return openFetchModelsModal();
      case 'run-discover': {
        const provider = $('#discover-provider').value;
        const box = $('#discover-result');
        box.innerHTML = '<div class="muted small">Fetching…</div>';
        try {
          const r = await api(`/api/providers/${provider}/models`);
          const existing = new Set(state.boot.models.map((m) => `${m.provider}:${m.model}`));
          const fresh = r.models.filter((id) => !existing.has(`${provider}:${id}`));
          box.innerHTML = `<div class="small muted">Found ${r.models.length} models · ${fresh.length} new</div>
            <div class="stack mt-8" style="max-height:240px;overflow:auto">${fresh.slice(0, 80).map((id) => `
              <label class="check"><input type="checkbox" value="${esc(id)}" class="discover-check" /> <span class="mono">${esc(id)}</span></label>`).join('') || '<div class="muted small">All available models are already in your list.</div>'}</div>
            <button class="btn primary sm mt-12" data-action="add-discovered" data-provider="${esc(provider)}">Add selected</button>`;
        } catch (err) { box.innerHTML = `<div class="badge red">${esc(err.message)}</div>`; }
        return;
      }
      case 'add-discovered': {
        const provider = el.dataset.provider;
        const ids = $$('.discover-check:checked').map((c) => c.value);
        for (const id of ids) {
          await api('/api/models', { method: 'POST', body: {
            provider, model: id, label: `${provider}:${shortModel(id)}`, tier: 'fallback',
            enabled: true, priority: state.boot.models.length + 1,
          } });
        }
        closeModal(); await refresh();
        toast(`Added ${ids.length} model(s)`, 'ok');
        return;
      }
      case 'clear-simulations':
        await api('/api/router/simulate', { method: 'POST', body: { clear: true } });
        await refresh(); toast('Simulation settings cleared', 'ok'); return;
      case 'new-chat':
        state.chat.sessionId = null;
        state.chat.messages = [];
        state.chat.simulateFirst = false;
        state.tab = 'chat';
        render(); return;
      case 'export-chat': {
        const blob = new Blob([JSON.stringify(state.chat.messages, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `router-chat-${Date.now()}.json`;
        a.click(); return;
      }
      case 'send-chat': return sendChat();
      case 'stop-chat': chatAbort?.abort(); return;
      case 'filter-events': state.logFilter = el.dataset.filter; render(); return;
      case 'export-events': {
        const blob = new Blob([JSON.stringify(state.boot.events, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = 'router-events.json'; a.click(); return;
      }
      case 'clear-events':
        if (!confirm('Clear all routing events?')) return;
        await api('/api/events', { method: 'DELETE' }); await refresh(); toast('Event log cleared', 'ok'); return;
      case 'copy-code':
        await navigator.clipboard.writeText(el.dataset.code);
        toast('Copied to clipboard', 'ok'); return;
      case 'save-config': {
        await api('/api/config', { method: 'PUT', body: {
          strategy: $('#cfg-strategy').value,
          defaultTimeoutMs: Number($('#cfg-timeout').value),
          maxRetriesPerModel: Number($('#cfg-retries').value),
          retryBackoffMs: Number($('#cfg-backoff').value),
          dailySpendCapUsd: Number($('#cfg-cap').value),
          autoOpenDashboard: $('#cfg-autoopen').checked,
        } });
        await refresh(); toast('Settings saved', 'ok'); return;
      }
    }
  } catch (err) {
    toast(err.message, 'err');
  }
});

document.addEventListener('change', async (e) => {
  if (e.target.id === 'chat-session') {
    const id = e.target.value;
    state.chat.sessionId = id || null;
    if (id) {
      const s = await api(`/api/sessions/${encodeURIComponent(id)}`);
      state.chat.messages = s.messages.map((m) => ({
        role: m.role,
        content: m.content || '',
        switches: [],
        meta: m.role === 'assistant' && s.lastModelId ? { model: s.lastModelId } : null,
      }));
    } else state.chat.messages = [];
    render();
  }
});

// Real-time updates via SSE
function connectEvents() {
  try {
    const es = new EventSource('/api/events/stream');
    state.sse = es;
    es.addEventListener('bootstrap', (e) => {
      const d = JSON.parse(e.data);
      if (state.boot) {
        state.boot.stats = d.stats;
        state.boot.health = d.health;
        renderNav(); renderTopbar();
      }
    });
    es.addEventListener('event', (e) => {
      if (!state.boot) return;
      const event = JSON.parse(e.data);
      state.boot.events.unshift(event);
      if (state.boot.events.length > 200) state.boot.events.pop();
      if (event.type === 'switch') toast(`⚡ ${event.message}`, 'warn');
      if (['success', 'cooldown', 'key', 'config', 'system', 'error', 'test'].includes(event.type)) {
        Promise.all([api('/api/bootstrap'), api('/api/vkeys').catch(() => null)]).then(([boot, vkeys]) => {
          state.boot = boot;
          if (vkeys) state.virtualKeys = vkeys.keys;
          if (state.tab !== 'chat' && state.tab !== 'setup' && !state.guideEditing) render();
          else { renderNav(); renderTopbar(); }
        }).catch(() => {});
      } else if (state.tab === 'activity' || state.tab === 'overview') {
        render();
      }
    });
    es.onerror = () => { /* EventSource reconnects automatically */ };
  } catch { /* Polling fallback */ }
  setInterval(() => {
    if (!state.sse || state.sse.readyState !== 1) {
      api('/api/bootstrap').then((boot) => { state.boot = boot; if (state.tab !== 'chat') render(); }).catch(() => {});
    }
  }, 5000);
}

async function init() {
  try {
    await refresh();
    connectEvents();
  } catch (err) {
    $('#content').innerHTML = `<div class="card"><h3>Could not reach the router server</h3><p class="muted">${esc(err.message)}</p><button class="btn primary" onclick="location.reload()">Retry</button></div>`;
  }
}

$('#mobile-menu')?.addEventListener('click', () => $('#sidebar').classList.toggle('open'));
init();
