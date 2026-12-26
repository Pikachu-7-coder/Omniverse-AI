import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { DB_PATH, ensureDataDirs } from './config.js';
import type { ErrorClass, ModelConfig, ModelHealth, ProviderId, RouterEvent, Session, SwitchInfo, TokenUsage, VirtualKeyInfo } from './types.js';

export class Store {
  readonly db: DatabaseSync;

  constructor(dbPath = DB_PATH) {
    ensureDataDirs();
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS models (
        id TEXT PRIMARY KEY,
        config TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        type TEXT NOT NULL,
        model_id TEXT,
        provider TEXT,
        error_class TEXT,
        message TEXT NOT NULL,
        duration_ms INTEGER,
        usage TEXT,
        switches TEXT,
        key_name TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts DESC);
      CREATE TABLE IF NOT EXISTS health (
        model_id TEXT PRIMARY KEY,
        cooldown_until INTEGER NOT NULL DEFAULT 0,
        cooldown_reason TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_error_class TEXT,
        last_used_at INTEGER,
        success_count INTEGER NOT NULL DEFAULT 0,
        failure_count INTEGER NOT NULL DEFAULT 0,
        total_latency_ms INTEGER NOT NULL DEFAULT 0,
        last_latency_ms INTEGER
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        messages TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_model_id TEXT,
        switches TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS daily_usage (
        date TEXT NOT NULL,
        model_id TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (date, model_id)
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS virtual_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL,
        key_suffix TEXT NOT NULL,
        chain_id TEXT NOT NULL DEFAULT 'priority',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        expires_at INTEGER,
        revoked_at INTEGER,
        daily_limit_usd REAL NOT NULL DEFAULT 0,
        rate_limit_rpm INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        switches INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        daily_date TEXT,
        daily_cost_usd REAL NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_virtual_keys_hash ON virtual_keys(key_hash);
    `);
    // Migrate existing databases created before key_name column.
    try { this.db.exec('ALTER TABLE events ADD COLUMN key_name TEXT'); } catch { /* already present */ }
  }

  // --- Settings ---
  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  // --- Models ---
  getModels(): ModelConfig[] {
    const rows = this.db.prepare("SELECT config FROM models ORDER BY CAST(json_extract(config, '$.priority') AS INTEGER) ASC, id ASC").all() as Array<{ config: string }>;
    return rows.map((r) => JSON.parse(r.config) as ModelConfig);
  }

  saveModel(model: ModelConfig): void {
    this.db.prepare('INSERT INTO models(id, config) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config')
      .run(model.id, JSON.stringify(model));
  }

  saveModels(models: ModelConfig[]): void {
    this.db.exec('BEGIN');
    try {
      this.db.exec('DELETE FROM models');
      const stmt = this.db.prepare('INSERT INTO models(id, config) VALUES (?, ?)');
      for (const m of models) stmt.run(m.id, JSON.stringify(m));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  deleteModel(id: string): void {
    this.db.prepare('DELETE FROM models WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM health WHERE model_id = ?').run(id);
  }

  // --- Health ---
  getHealth(modelId: string): ModelHealth | null {
    const r = this.db.prepare('SELECT * FROM health WHERE model_id = ?').get(modelId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      modelId,
      cooldownUntil: Number(r.cooldown_until ?? 0),
      cooldownReason: (r.cooldown_reason as ErrorClass) || undefined,
      consecutiveFailures: Number(r.consecutive_failures ?? 0),
      lastError: (r.last_error as string) || undefined,
      lastErrorClass: (r.last_error_class as ErrorClass) || undefined,
      lastUsedAt: r.last_used_at ? Number(r.last_used_at) : undefined,
      successCount: Number(r.success_count ?? 0),
      failureCount: Number(r.failure_count ?? 0),
      totalLatencyMs: Number(r.total_latency_ms ?? 0),
      lastLatencyMs: r.last_latency_ms != null ? Number(r.last_latency_ms) : undefined,
      status: 'ready',
    };
  }

  getAllHealth(): Map<string, ModelHealth> {
    const rows = this.db.prepare('SELECT * FROM health').all() as Array<Record<string, unknown>>;
    const map = new Map<string, ModelHealth>();
    for (const r of rows) {
      const modelId = String(r.model_id);
      map.set(modelId, {
        modelId,
        cooldownUntil: Number(r.cooldown_until ?? 0),
        cooldownReason: (r.cooldown_reason as ErrorClass) || undefined,
        consecutiveFailures: Number(r.consecutive_failures ?? 0),
        lastError: (r.last_error as string) || undefined,
        lastErrorClass: (r.last_error_class as ErrorClass) || undefined,
        lastUsedAt: r.last_used_at ? Number(r.last_used_at) : undefined,
        successCount: Number(r.success_count ?? 0),
        failureCount: Number(r.failure_count ?? 0),
        totalLatencyMs: Number(r.total_latency_ms ?? 0),
        lastLatencyMs: r.last_latency_ms != null ? Number(r.last_latency_ms) : undefined,
        status: 'ready',
      });
    }
    return map;
  }

  saveHealth(h: ModelHealth): void {
    this.db.prepare(`
      INSERT INTO health (model_id, cooldown_until, cooldown_reason, consecutive_failures, last_error,
        last_error_class, last_used_at, success_count, failure_count, total_latency_ms, last_latency_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(model_id) DO UPDATE SET
        cooldown_until = excluded.cooldown_until,
        cooldown_reason = excluded.cooldown_reason,
        consecutive_failures = excluded.consecutive_failures,
        last_error = excluded.last_error,
        last_error_class = excluded.last_error_class,
        last_used_at = excluded.last_used_at,
        success_count = excluded.success_count,
        failure_count = excluded.failure_count,
        total_latency_ms = excluded.total_latency_ms,
        last_latency_ms = excluded.last_latency_ms
    `).run(
      h.modelId, h.cooldownUntil, h.cooldownReason ?? null, h.consecutiveFailures, h.lastError ?? null,
      h.lastErrorClass ?? null, h.lastUsedAt ?? null, h.successCount, h.failureCount, h.totalLatencyMs,
      h.lastLatencyMs ?? null,
    );
  }

  resetCooldowns(modelId?: string): void {
    if (modelId) {
      this.db.prepare('UPDATE health SET cooldown_until = 0, cooldown_reason = NULL, consecutive_failures = 0 WHERE model_id = ?').run(modelId);
    } else {
      this.db.prepare('UPDATE health SET cooldown_until = 0, cooldown_reason = NULL, consecutive_failures = 0').run();
    }
  }

  // --- Events ---
  logEvent(e: Omit<RouterEvent, 'id'>): RouterEvent {
    const r = this.db.prepare(`
      INSERT INTO events (ts, type, key_name, model_id, provider, error_class, message, duration_ms, usage, switches)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      e.ts, e.type, e.keyName ?? null, e.modelId ?? null, e.provider ?? null, e.errorClass ?? null, e.message,
      e.durationMs ?? null, e.usage ? JSON.stringify(e.usage) : null, e.switches ? JSON.stringify(e.switches) : null,
    );
    return { ...e, id: Number(r.lastInsertRowid) };
  }

  listEvents(limit = 100): RouterEvent[] {
    const rows = this.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      ts: Number(r.ts),
      type: r.type as RouterEvent['type'],
      keyName: (r.key_name as string) || undefined,
      modelId: (r.model_id as string) || undefined,
      provider: (r.provider as ProviderId) || undefined,
      errorClass: (r.error_class as ErrorClass) || undefined,
      message: String(r.message ?? ''),
      durationMs: r.duration_ms != null ? Number(r.duration_ms) : undefined,
      usage: r.usage ? (JSON.parse(String(r.usage)) as TokenUsage) : undefined,
      switches: r.switches ? (JSON.parse(String(r.switches)) as SwitchInfo[]) : undefined,
    }));
  }

  clearEvents(): void {
    this.db.exec('DELETE FROM events');
  }

  pruneEvents(retentionDays: number): void {
    if (retentionDays <= 0) return;
    const cutoff = Date.now() - retentionDays * 86_400_000;
    this.db.prepare('DELETE FROM events WHERE ts < ?').run(cutoff);
  }

  // --- Sessions ---
  getSession(id: string): Session | null {
    const r = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id,
      title: String(r.title),
      messages: JSON.parse(String(r.messages)),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      lastModelId: (r.last_model_id as string) || undefined,
      switches: JSON.parse(String(r.switches || '[]')) as SwitchInfo[],
    };
  }

  listSessions(limit = 50): Array<Pick<Session, 'id' | 'title' | 'createdAt' | 'updatedAt' | 'lastModelId'>> {
    const rows = this.db.prepare('SELECT id, title, created_at, updated_at, last_model_id FROM sessions ORDER BY updated_at DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      lastModelId: (r.last_model_id as string) || undefined,
    }));
  }

  saveSession(s: Session): void {
    this.db.prepare(`
      INSERT INTO sessions (id, title, messages, created_at, updated_at, last_model_id, switches)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title, messages = excluded.messages, updated_at = excluded.updated_at,
        last_model_id = excluded.last_model_id, switches = excluded.switches
    `).run(s.id, s.title, JSON.stringify(s.messages), s.createdAt, s.updatedAt, s.lastModelId ?? null, JSON.stringify(s.switches));
  }

  deleteSession(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  // --- Daily usage ---
  private today(): string {
    return new Date().toISOString().slice(0, 10);
  }

  recordUsage(modelId: string, opts: { promptTokens?: number; completionTokens?: number; costUsd?: number; failed?: boolean }): void {
    this.db.prepare(`
      INSERT INTO daily_usage (date, model_id, requests, failures, prompt_tokens, completion_tokens, cost_usd)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(date, model_id) DO UPDATE SET
        requests = requests + excluded.requests,
        failures = failures + excluded.failures,
        prompt_tokens = prompt_tokens + excluded.prompt_tokens,
        completion_tokens = completion_tokens + excluded.completion_tokens,
        cost_usd = cost_usd + excluded.cost_usd
    `).run(
      this.today(), modelId, opts.failed ? 0 : 1, opts.failed ? 1 : 0,
      opts.promptTokens ?? 0, opts.completionTokens ?? 0, opts.costUsd ?? 0,
    );
  }

  getDailyUsage(): Array<{ date: string; modelId: string; requests: number; failures: number; promptTokens: number; completionTokens: number; costUsd: number }> {
    const rows = this.db.prepare('SELECT * FROM daily_usage WHERE date = ?').all(this.today()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      date: String(r.date),
      modelId: String(r.model_id),
      requests: Number(r.requests),
      failures: Number(r.failures),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      costUsd: Number(r.cost_usd),
    }));
  }

  getTodaySpend(modelId?: string): number {
    const rows = this.getDailyUsage();
    return rows.filter((r) => !modelId || r.modelId === modelId).reduce((sum, r) => sum + r.costUsd, 0);
  }

  getTodayRequests(): { requests: number; failures: number; promptTokens: number; completionTokens: number; costUsd: number } {
    return this.getDailyUsage().reduce(
      (acc, r) => ({
        requests: acc.requests + r.requests,
        failures: acc.failures + r.failures,
        promptTokens: acc.promptTokens + r.promptTokens,
        completionTokens: acc.completionTokens + r.completionTokens,
        costUsd: acc.costUsd + r.costUsd,
      }),
      { requests: 0, failures: 0, promptTokens: 0, completionTokens: 0, costUsd: 0 },
    );
  }

  // --- Virtual API keys (gateway) ---
  private toVirtualKey(r: Record<string, unknown>): VirtualKeyInfo {
    const now = Date.now();
    const expiresAt = r.expires_at ? Number(r.expires_at) : undefined;
    const dailyLimitUsd = Number(r.daily_limit_usd ?? 0);
    const today = new Date().toISOString().slice(0, 10);
    const dailyDate = (r.daily_date as string) || undefined;
    const dailyCostUsd = dailyDate === today ? Number(r.daily_cost_usd ?? 0) : 0;
    let status: VirtualKeyInfo['status'] = 'active';
    if (r.revoked_at) status = 'revoked';
    else if (!r.enabled) status = 'disabled';
    else if (expiresAt && expiresAt <= now) status = 'expired';
    else if (dailyLimitUsd > 0 && dailyCostUsd >= dailyLimitUsd) status = 'limit_reached';
    return {
      id: String(r.id),
      name: String(r.name),
      keyPrefix: String(r.key_prefix),
      keySuffix: String(r.key_suffix),
      chainId: String(r.chain_id || 'priority'),
      enabled: !!r.enabled,
      createdAt: Number(r.created_at),
      lastUsedAt: r.last_used_at ? Number(r.last_used_at) : undefined,
      expiresAt,
      dailyLimitUsd,
      rateLimitRpm: Number(r.rate_limit_rpm ?? 0),
      requests: Number(r.requests ?? 0),
      failures: Number(r.failures ?? 0),
      switches: Number(r.switches ?? 0),
      totalTokens: Number(r.total_tokens ?? 0),
      costUsd: Number(r.cost_usd ?? 0),
      dailyDate,
      dailyCostUsd,
      status,
    };
  }

  createVirtualKey(record: {
    id: string;
    name: string;
    keyHash: string;
    keyPrefix: string;
    keySuffix: string;
    chainId: string;
    dailyLimitUsd: number;
    rateLimitRpm: number;
    expiresAt?: number;
  }): VirtualKeyInfo {
    this.db.prepare(`
      INSERT INTO virtual_keys (id, name, key_hash, key_prefix, key_suffix, chain_id, enabled,
        created_at, expires_at, daily_limit_usd, rate_limit_rpm)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `).run(
      record.id, record.name, record.keyHash, record.keyPrefix, record.keySuffix, record.chainId,
      Date.now(), record.expiresAt ?? null, record.dailyLimitUsd, record.rateLimitRpm,
    );
    return this.getVirtualKey(record.id)!;
  }

  getVirtualKey(id: string): VirtualKeyInfo | null {
    const r = this.db.prepare('SELECT * FROM virtual_keys WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.toVirtualKey(r) : null;
  }

  getVirtualKeyByHash(hash: string): VirtualKeyInfo | null {
    const r = this.db.prepare('SELECT * FROM virtual_keys WHERE key_hash = ?').get(hash) as Record<string, unknown> | undefined;
    return r ? this.toVirtualKey(r) : null;
  }

  listVirtualKeys(includeRevoked = false): VirtualKeyInfo[] {
    const rows = (includeRevoked
      ? this.db.prepare('SELECT * FROM virtual_keys ORDER BY created_at DESC').all()
      : this.db.prepare('SELECT * FROM virtual_keys WHERE revoked_at IS NULL ORDER BY created_at DESC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.toVirtualKey(r));
  }

  updateVirtualKey(id: string, patch: { name?: string; enabled?: boolean; chainId?: string; dailyLimitUsd?: number; rateLimitRpm?: number }): VirtualKeyInfo | null {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (patch.name !== undefined) { sets.push('name = ?'); values.push(patch.name); }
    if (patch.enabled !== undefined) { sets.push('enabled = ?'); values.push(patch.enabled ? 1 : 0); }
    if (patch.chainId !== undefined) { sets.push('chain_id = ?'); values.push(patch.chainId); }
    if (patch.dailyLimitUsd !== undefined) { sets.push('daily_limit_usd = ?'); values.push(patch.dailyLimitUsd); }
    if (patch.rateLimitRpm !== undefined) { sets.push('rate_limit_rpm = ?'); values.push(patch.rateLimitRpm); }
    if (!sets.length) return this.getVirtualKey(id);
    this.db.prepare(`UPDATE virtual_keys SET ${sets.join(', ')} WHERE id = ?`).run(...(values as Array<string | number | null>), id);
    return this.getVirtualKey(id);
  }

  revokeVirtualKey(id: string): boolean {
    const r = this.db.prepare('UPDATE virtual_keys SET revoked_at = ?, enabled = 0 WHERE id = ? AND revoked_at IS NULL').run(Date.now(), id);
    return Number(r.changes) > 0;
  }

  recordVirtualKeyUsage(id: string, usage: { tokens?: number; costUsd?: number; failed?: boolean; switches?: number }): void {
    const today = new Date().toISOString().slice(0, 10);
    this.db.prepare(`
      UPDATE virtual_keys SET
        requests = requests + ?,
        failures = failures + ?,
        switches = switches + ?,
        total_tokens = total_tokens + ?,
        cost_usd = cost_usd + ?,
        last_used_at = ?,
        daily_date = CASE WHEN daily_date = ? THEN daily_date ELSE ? END,
        daily_cost_usd = CASE WHEN daily_date = ? THEN daily_cost_usd + ? ELSE ? END
      WHERE id = ?
    `).run(
      usage.failed ? 0 : 1,
      usage.failed ? 1 : 0,
      usage.switches ?? 0,
      usage.tokens ?? 0,
      usage.costUsd ?? 0,
      Date.now(),
      today, today,
      today, usage.costUsd ?? 0, usage.costUsd ?? 0,
      id,
    );
  }

  close(): void {
    this.db.close();
  }
}
