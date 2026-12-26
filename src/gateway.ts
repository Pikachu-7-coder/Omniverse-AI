import crypto from 'node:crypto';
import { RECOMMENDED_CHAINS } from './guide.js';
import type { ModelRouter } from './router.js';
import type { Store } from './store.js';
import type { ClientContext, VirtualKeyCreated, VirtualKeyInfo } from './types.js';

export interface CreateKeyInput {
  name?: string;
  chainId?: string;
  dailyLimitUsd?: number;
  rateLimitRpm?: number;
  expiresInDays?: number;
}

export interface KeyValidation {
  ok: boolean;
  status?: number;
  reason?: string;
  info?: VirtualKeyInfo;
  context?: ClientContext;
}

function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key.trim()).digest('hex');
}

function maskParts(key: string): { keyPrefix: string; keySuffix: string } {
  const body = key.slice(5); // after 'omni_'
  return {
    keyPrefix: `omni_${body.slice(0, 6)}`,
    keySuffix: body.slice(-4),
  };
}

/**
 * Virtual API key gateway. Users paste upstream provider keys once, then mint
 * unique `omni_...` keys for OpenCode, Codex, Cursor, n8n, etc. Only SHA-256
 * hashes are stored — plaintext keys are returned once at creation.
 */
export class VirtualKeyGateway {
  private readonly store: Store;
  private readonly router: ModelRouter;
  private readonly rpmWindows = new Map<string, number[]>();
  private readonly generatedHashes = new Set<string>();

  constructor(store: Store, router: ModelRouter) {
    this.store = store;
    this.router = router;
  }

  /** Always generates a brand-new cryptographically random key; never repeats one. */
  generateKey(input: CreateKeyInput = {}): VirtualKeyCreated {
    const chainId = input.chainId || 'priority';
    if (chainId !== 'priority' && !RECOMMENDED_CHAINS.some((c) => c.id === chainId)) {
      throw new Error(`Unknown chain: ${chainId}`);
    }
    const dailyLimitUsd = Math.max(0, Number(input.dailyLimitUsd) || 0);
    const rateLimitRpm = Math.max(0, Math.min(10_000, Math.floor(Number(input.rateLimitRpm) || 0)));
    const expiresInDays = Math.max(0, Math.min(3650, Number(input.expiresInDays) || 0));
    const name = (input.name || '').trim().slice(0, 60) || `Key ${new Date().toLocaleString()}`;

    let key = '';
    let hash = '';
    for (let attempt = 0; attempt < 20; attempt++) {
      key = `omni_${crypto.randomBytes(32).toString('base64url')}`;
      hash = hashKey(key);
      if (!this.generatedHashes.has(hash) && !this.store.getVirtualKeyByHash(hash)) break;
      if (attempt === 19) throw new Error('Could not generate a unique API key');
    }
    this.generatedHashes.add(hash);

    const { keyPrefix, keySuffix } = maskParts(key);
    const info = this.store.createVirtualKey({
      id: `vk_${crypto.randomBytes(8).toString('hex')}`,
      name,
      keyHash: hash,
      keyPrefix,
      keySuffix,
      chainId,
      dailyLimitUsd,
      rateLimitRpm,
      expiresAt: expiresInDays > 0 ? Date.now() + expiresInDays * 86_400_000 : undefined,
    });
    this.router.log('key', `Generated new virtual API key "${name}" (${chainId})`, { keyName: name });
    return { key, info };
  }

  validate(rawKey: string): KeyValidation {
    const key = (rawKey || '').trim();
    if (!key.startsWith('omni_') || key.length < 30) {
      return { ok: false, status: 401, reason: 'Invalid Omniverse AI API key (expected omni_…)' };
    }
    const info = this.store.getVirtualKeyByHash(hashKey(key));
    if (!info) return { ok: false, status: 401, reason: 'Unknown or revoked Omniverse AI API key' };
    if (info.status === 'revoked') return { ok: false, status: 401, reason: 'This Omniverse AI API key has been revoked' };
    if (info.status === 'disabled') return { ok: false, status: 403, reason: 'This Omniverse AI API key is disabled' };
    if (info.status === 'expired') return { ok: false, status: 403, reason: 'This Omniverse AI API key has expired' };
    if (info.status === 'limit_reached') return { ok: false, status: 429, reason: 'Daily spend limit reached for this API key' };

    if (info.rateLimitRpm > 0) {
      const now = Date.now();
      const recent = (this.rpmWindows.get(info.id) || []).filter((t) => now - t < 60_000);
      if (recent.length >= info.rateLimitRpm) {
        return { ok: false, status: 429, reason: `Rate limit reached for "${info.name}" (${info.rateLimitRpm} req/min)` };
      }
      recent.push(now);
      this.rpmWindows.set(info.id, recent);
    }

    const chain = RECOMMENDED_CHAINS.find((c) => c.id === info.chainId);
    return {
      ok: true,
      info,
      context: {
        keyId: info.id,
        keyName: info.name,
        chainId: info.chainId,
        chainModelIds: chain?.steps.map((s) => s.modelId).filter(Boolean) as string[] | undefined,
      },
    };
  }

  recordUsage(id: string, usage: { tokens?: number; costUsd?: number; failed?: boolean; switches?: number }): void {
    this.store.recordVirtualKeyUsage(id, usage);
  }

  list(includeRevoked = false): VirtualKeyInfo[] {
    return this.store.listVirtualKeys(includeRevoked);
  }

  update(id: string, patch: { name?: string; enabled?: boolean; chainId?: string; dailyLimitUsd?: number; rateLimitRpm?: number }): VirtualKeyInfo | null {
    if (patch.chainId && patch.chainId !== 'priority' && !RECOMMENDED_CHAINS.some((c) => c.id === patch.chainId)) {
      throw new Error(`Unknown chain: ${patch.chainId}`);
    }
    return this.store.updateVirtualKey(id, patch);
  }

  revoke(id: string): boolean {
    return this.store.revokeVirtualKey(id);
  }

  /** Revokes the old key and mints a fresh unique replacement in one step. */
  rotate(id: string, input: CreateKeyInput = {}): VirtualKeyCreated {
    const existing = this.store.getVirtualKey(id);
    if (!existing) throw new Error('Key not found');
    this.store.revokeVirtualKey(id);
    return this.generateKey({
      name: input.name || existing.name,
      chainId: input.chainId || existing.chainId,
      dailyLimitUsd: input.dailyLimitUsd ?? existing.dailyLimitUsd,
      rateLimitRpm: input.rateLimitRpm ?? existing.rateLimitRpm,
    });
  }
}
