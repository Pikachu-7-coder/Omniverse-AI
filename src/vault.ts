import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PRESET_BY_ID, VAULT_DIR, ensureDataDirs, maskKey } from './config.js';
import type { ProviderId, VaultKeyRecord } from './types.js';

const MASTER_KEY_PATH = path.join(VAULT_DIR, 'master.key');
const VAULT_FILE = path.join(VAULT_DIR, 'vault.json.enc');
const DPAPI_PREFIX = 'DPAPI:';

interface VaultPayload {
  keys: Partial<Record<ProviderId, { apiKey: string; baseUrl?: string; addedAt: number }>>;
}

function dpapiProtect(data: Buffer): string | null {
  if (process.platform !== 'win32') return null;
  const script =
    'Add-Type -AssemblyName System.Security; ' +
    '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
    '$p=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,' +
    '[System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
    '[Convert]::ToBase64String($p)';
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      input: data.toString('base64'),
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    });
    if (r.status === 0 && r.stdout?.trim()) return r.stdout.trim();
    return null;
  } catch {
    return null;
  }
}

function dpapiUnprotect(base64: string): Buffer | null {
  if (process.platform !== 'win32') return null;
  const script =
    'Add-Type -AssemblyName System.Security; ' +
    '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
    '$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,' +
    '[System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
    '[Convert]::ToBase64String($p)';
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      input: base64,
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    });
    if (r.status === 0 && r.stdout?.trim()) return Buffer.from(r.stdout.trim(), 'base64');
    return null;
  } catch {
    return null;
  }
}

function loadOrCreateMasterKey(): Buffer {
  const passphrase = process.env.OMNIVERSE_VAULT_PASSPHRASE || process.env.MMR_VAULT_PASSPHRASE;
  if (passphrase) {
    const saltPath = path.join(VAULT_DIR, 'vault.salt');
    if (!fs.existsSync(saltPath)) fs.writeFileSync(saltPath, crypto.randomBytes(16), { mode: 0o600 });
    return crypto.scryptSync(passphrase, fs.readFileSync(saltPath), 32);
  }

  ensureDataDirs();
  if (fs.existsSync(MASTER_KEY_PATH)) {
    const stored = fs.readFileSync(MASTER_KEY_PATH, 'utf8');
    if (stored.startsWith(DPAPI_PREFIX)) {
      const unwrapped = dpapiUnprotect(stored.slice(DPAPI_PREFIX.length));
      if (unwrapped && unwrapped.length === 32) return unwrapped;
    } else {
      const buf = Buffer.from(stored.trim(), 'base64');
      if (buf.length === 32) {
        // Upgrade existing plaintext-stored master key to DPAPI on Windows.
        const protectedB64 = dpapiProtect(buf);
        if (protectedB64) fs.writeFileSync(MASTER_KEY_PATH, DPAPI_PREFIX + protectedB64, { mode: 0o600 });
        return buf;
      }
    }
  }
  const key = crypto.randomBytes(32);
  const protectedB64 = dpapiProtect(key);
  fs.writeFileSync(MASTER_KEY_PATH, protectedB64 ? DPAPI_PREFIX + protectedB64 : key.toString('base64'), {
    mode: 0o600,
  });
  return key;
}

export class KeyVault {
  private readonly masterKey: Buffer;
  private payload: VaultPayload;
  readonly protection: 'dpapi+aes-256-gcm' | 'aes-256-gcm' | 'passphrase+aes-256-gcm';

  constructor() {
    this.masterKey = loadOrCreateMasterKey();
    this.protection = (process.env.OMNIVERSE_VAULT_PASSPHRASE || process.env.MMR_VAULT_PASSPHRASE)
      ? 'passphrase+aes-256-gcm'
      : fs.existsSync(MASTER_KEY_PATH) &&
          fs.readFileSync(MASTER_KEY_PATH, 'utf8').startsWith(DPAPI_PREFIX)
        ? 'dpapi+aes-256-gcm'
        : 'aes-256-gcm';
    this.payload = this.read();
  }

  private read(): VaultPayload {
    if (!fs.existsSync(VAULT_FILE)) return { keys: {} };
    try {
      const raw = JSON.parse(fs.readFileSync(VAULT_FILE, 'utf8')) as {
        iv: string;
        tag: string;
        data: string;
      };
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.masterKey, Buffer.from(raw.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(raw.tag, 'base64'));
      const plaintext = Buffer.concat([decipher.update(Buffer.from(raw.data, 'base64')), decipher.final()]);
      return JSON.parse(plaintext.toString('utf8')) as VaultPayload;
    } catch {
      // Never crash on a corrupted vault; surface a clear message instead.
      throw new Error('Encrypted key vault could not be decrypted. Check OMNIVERSE_VAULT_PASSPHRASE or restore vault.json.enc from backup.');
    }
  }

  private write(): void {
    ensureDataDirs();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.masterKey, iv);
    const plaintext = Buffer.from(JSON.stringify(this.payload), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const output = JSON.stringify({
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: encrypted.toString('base64'),
    });
    const tmp = `${VAULT_FILE}.tmp`;
    fs.writeFileSync(tmp, output, { mode: 0o600 });
    fs.renameSync(tmp, VAULT_FILE);
  }

  setKey(provider: ProviderId, apiKey: string, baseUrl?: string): void {
    const trimmed = apiKey.trim();
    if (!trimmed) throw new Error('API key cannot be empty');
    this.payload.keys[provider] = { apiKey: trimmed, baseUrl, addedAt: Date.now() };
    this.write();
  }

  removeKey(provider: ProviderId): boolean {
    if (!this.payload.keys[provider]) return false;
    delete this.payload.keys[provider];
    this.write();
    return true;
  }

  /** Returns stored key or falls back to environment variables. Never logs the key. */
  getKey(provider: ProviderId): VaultKeyRecord | null {
    const stored = this.payload.keys[provider];
    if (stored) return { provider, ...stored, source: 'vault' };
    const preset = PRESET_BY_ID.get(provider);
    for (const envVar of preset?.envVars ?? []) {
      const value = process.env[envVar]?.trim();
      if (value) return { provider, apiKey: value, source: 'env' };
    }
    return null;
  }

  getBaseUrl(provider: ProviderId): string | undefined {
    return this.payload.keys[provider]?.baseUrl || PRESET_BY_ID.get(provider)?.defaultBaseUrl;
  }

  listKeys(): Array<{ provider: ProviderId; masked: string; source: 'vault' | 'env'; addedAt?: number; baseUrl?: string }> {
    const providers = new Set<ProviderId>([
      ...(Object.keys(this.payload.keys) as ProviderId[]),
      ...([...PRESET_BY_ID.values()].filter((p) => p.envVars.some((v) => !!process.env[v])).map((p) => p.id)),
    ]);
    return [...providers].map((provider) => {
      const rec = this.getKey(provider)!;
      return {
        provider,
        masked: maskKey(rec.apiKey),
        source: rec.source,
        addedAt: rec.addedAt,
        baseUrl: this.getBaseUrl(provider),
      };
    });
  }

  /** Collects all secret values known to the vault for log redaction. */
  secrets(): string[] {
    const secrets = Object.values(this.payload.keys).map((k) => k.apiKey);
    for (const preset of PRESET_BY_ID.values()) {
      for (const envVar of preset.envVars) {
        const value = process.env[envVar];
        if (value) secrets.push(value);
      }
    }
    return secrets.filter((s) => s.length >= 6);
  }
}

export function redactSecrets(text: string, vault?: KeyVault): string {
  let output = text;
  if (vault) {
    for (const secret of vault.secrets()) {
      output = output.split(secret).join('***REDACTED***');
    }
  }
  // Generic key patterns so keys from tool-call arguments or headers are never logged.
  output = output.replace(/\b(sk-[A-Za-z0-9_\-]{10,}|sk-ant-[A-Za-z0-9_\-]{10,}|AIza[0-9A-Za-z_\-]{20,}|gsk_[A-Za-z0-9]{10,})\b/g, '***REDACTED***');
  return output;
}
