/**
 * Secure Storage Backend
 *
 * Stores credentials in an encrypted file at ~/.craft-agent/credentials.enc
 * Uses AES-256-GCM for authenticated encryption.
 *
 * Encryption key is derived from OS-native hardware UUID using PBKDF2:
 * - macOS: IOPlatformUUID (tied to logic board, never changes)
 * - Windows: MachineGuid from registry (set at OS install)
 * - Linux: /var/lib/dbus/machine-id (set at OS install)
 *
 * This is more stable than the previous hostname-based derivation, which could
 * change with network/DHCP. Legacy credentials are auto-migrated on first load.
 *
 * Key versions (the label string is part of the PBKDF2 input, so it can never change in place):
 *   v3 (current): magic "MUSKEG1\0", label 'muskeg-hub-v3'. Every write uses this.
 *   v2 (migration-only): magic "CRAFT01\0", label 'craft-agent-v2'.
 *   v1 (migration-only): magic "CRAFT01\0", hostname-based, label 'craft-agent-v1'.
 * A v2/v1 file that decrypts is re-encrypted as v3 on load, after a one-time backup of the original
 * bytes next to it (`credentials.enc.legacy-craft-v2.bak` / `-v1.bak`, mode 0600, never overwritten).
 *
 * File format:
 *   [Header - 64 bytes]
 *   ├── Magic: "MUSKEG1\0" (8 bytes; legacy files: "CRAFT01\0")
 *   ├── Flags: uint32 LE (4 bytes) - reserved for future use
 *   ├── Salt: 32 bytes (PBKDF2 salt)
 *   ├── Reserved: 20 bytes
 *   [Encrypted Payload]
 *   ├── IV: 12 bytes (random per write)
 *   ├── Auth Tag: 16 bytes (GCM authentication)
 *   └── Ciphertext: variable (encrypted JSON)
 */

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  pbkdf2Sync,
  createHash,
} from 'crypto';
import { execSync } from 'child_process';
import {
  existsSync, readFileSync, mkdirSync, unlinkSync, copyFileSync, chmodSync,
  openSync, writeSync, fsyncSync, closeSync, renameSync, linkSync, fstatSync,
  readdirSync, statSync, realpathSync, constants,
} from 'fs';
import { hostname, userInfo, homedir } from 'os';
import { join, dirname, basename } from 'path';

import type { CredentialBackend } from './types.ts';
import type { CredentialId, StoredCredential } from '../types.ts';
import { credentialIdToAccount, accountToCredentialId } from '../types.ts';
import { CONFIG_DIR, DEFAULT_CONFIG_DIR_NAME } from '../../config/paths.ts';
import { recordReplacedProtectedFile } from '../../utils/protected-identities.ts';

// File location
const CREDENTIALS_FILE = join(CONFIG_DIR, 'credentials.enc');

// One-time migration: v0.13.5 always stored credentials in ~/.craft-agent even
// when CRAFT_CONFIG_DIR was set. Copy on first start so credentials survive.
const LEGACY_CREDENTIALS_FILE = join(homedir(), DEFAULT_CONFIG_DIR_NAME, 'credentials.enc');
function migrateCredentialsIfNeeded(): void {
  if (CREDENTIALS_FILE === LEGACY_CREDENTIALS_FILE) return;
  if (existsSync(CREDENTIALS_FILE) || !existsSync(LEGACY_CREDENTIALS_FILE)) return;
  try {
    mkdirSync(dirname(CREDENTIALS_FILE), { recursive: true, mode: 0o700 });
    copyFileSync(LEGACY_CREDENTIALS_FILE, CREDENTIALS_FILE);
    chmodSync(CREDENTIALS_FILE, 0o600);
  } catch {
    // Best-effort: proceed with empty store rather than crashing startup.
  }
}

// File format constants
const MAGIC_BYTES = Buffer.from('MUSKEG1\0');
const LEGACY_MAGIC_BYTES = Buffer.from('CRAFT01\0');
const HEADER_SIZE = 64;
const MAGIC_SIZE = 8;
const FLAGS_SIZE = 4;
const SALT_SIZE = 32;
const IV_SIZE = 12;
const AUTH_TAG_SIZE = 16;
const KEY_SIZE = 32;

// PBKDF2 iterations (balance security vs startup time)
const PBKDF2_ITERATIONS = 100000;

/** Magic bytes of a current (v3) credentials.enc. Never change: pinned by a known-answer test. */
export const CREDENTIALS_FILE_MAGIC: Buffer = MAGIC_BYTES;

/** Magic bytes of a legacy (v2/v1) file. Migration-only: such files are read, never written. */
export const LEGACY_CREDENTIALS_FILE_MAGIC: Buffer = LEGACY_MAGIC_BYTES;

/**
 * v3 key (current): PBKDF2(sha256(machineId || 'muskeg-hub-v3'), salt).
 * The 'muskeg-hub-v3' literal is part of every user's key: changing it makes credentials.enc
 * undecryptable, and an undecryptable file is deleted. Pinned by
 * `__tests__/secure-storage-known-answer.test.ts`.
 */
export function deriveCredentialKeyV3(machineId: string, salt: Buffer): Buffer {
  const stableMachineId = createHash('sha256')
    .update(machineId)
    .update('muskeg-hub-v3')
    .digest();
  return pbkdf2Sync(stableMachineId, salt, PBKDF2_ITERATIONS, KEY_SIZE, 'sha256');
}

/**
 * v2 key (MIGRATION-ONLY, read path for files written before the rename):
 * PBKDF2(sha256(machineId || 'craft-agent-v2'), salt). The literal is part of every existing
 * user's key, so it must not change. Pinned by `__tests__/secure-storage-known-answer.test.ts`.
 */
export function deriveCredentialKeyV2(machineId: string, salt: Buffer): Buffer {
  const stableMachineId = createHash('sha256')
    .update(machineId)
    .update('craft-agent-v2') // Bumped version for new key derivation
    .digest();
  return pbkdf2Sync(stableMachineId, salt, PBKDF2_ITERATIONS, KEY_SIZE, 'sha256');
}

/** v1 key (MIGRATION-ONLY, hostname-based), kept only to migrate old files. Same pinning rule as v2. */
export function deriveCredentialKeyV1(host: string, username: string, home: string, salt: Buffer): Buffer {
  const legacyMachineId = createHash('sha256')
    .update(host)
    .update(username)
    .update(home)
    .update('craft-agent-v1')
    .digest();
  return pbkdf2Sync(legacyMachineId, salt, PBKDF2_ITERATIONS, KEY_SIZE, 'sha256');
}

/**
 * Get stable machine identifier using OS-native hardware UUID.
 * This is far more stable than hostname which can change with network/DHCP.
 * Falls back to username + homedir if hardware UUID unavailable.
 */
export function getStableMachineId(): string {
  try {
    if (process.platform === 'darwin') {
      // macOS: IOPlatformUUID - tied to logic board, never changes
      const output = execSync(
        'ioreg -rd1 -c IOPlatformExpertDevice | grep IOPlatformUUID',
        { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }
      );
      const match = output.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (match?.[1]) return match[1];
    } else if (process.platform === 'win32') {
      // Windows: MachineGuid from registry - set at OS install
      const output = execSync(
        'reg query HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography /v MachineGuid',
        { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }
      );
      const match = output.match(/MachineGuid\s+REG_SZ\s+(\S+)/);
      if (match?.[1]) return match[1];
    } else {
      // Linux: dbus machine-id - set at OS install
      const machineIdPath = '/var/lib/dbus/machine-id';
      const altPath = '/etc/machine-id';
      if (existsSync(machineIdPath)) {
        return readFileSync(machineIdPath, 'utf-8').trim();
      } else if (existsSync(altPath)) {
        return readFileSync(altPath, 'utf-8').trim();
      }
    }
  } catch {
    // Fall through to fallback
  }

  // Fallback: username + homedir (stable enough for most cases)
  return `${userInfo().username}:${homedir()}`;
}

/** Internal credential store structure */
interface CredentialStore {
  version: 1;
  credentials: Record<string, StoredCredential>;
  metadata: {
    createdAt: number;
    updatedAt: number;
  };
}

/** Overrides for tests; production uses the defaults (config dir file, real machine identity). */
export interface SecureStorageOptions {
  file?: string;
  /** Machine id, or a function returning it. Resolved at most once per instance. */
  machineId?: string | (() => string);
  /** Identity inputs of the v1 (hostname-based) key. */
  v1Identity?: { host: string; username: string; home: string };
}

/** Legacy file whose original bytes still need a one-time backup before it is rewritten as v3. */
interface LegacyOriginal {
  bytes: Buffer;
  version: 'v1' | 'v2';
}

/** Why a credentials file was quarantined. */
type CorruptReason = 'short' | 'unknown-magic' | 'no-key';

/** link() errors on filesystems without hard links (FAT/exFAT, some network mounts). */
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV']);
/** Stray `*.tmp` files (crashed writes) older than this are removed on load. */
const STALE_TEMP_MS = 60 * 60 * 1000;

export class SecureStorageBackend implements CredentialBackend {
  readonly name = 'secure-storage';
  readonly priority = 100;

  private cachedStore: CredentialStore | null = null;
  /** v3 key with the salt it was derived for: a file with another salt needs another key. */
  private keyCache: { salt: Buffer; key: Buffer } | null = null;
  private salt: Buffer | null = null;
  private legacyOriginal: LegacyOriginal | null = null;
  private machineId: string | null = null;
  private readonly configuredFile: string;

  constructor(private readonly options: SecureStorageOptions = {}) {
    this.configuredFile = options.file ?? CREDENTIALS_FILE;
  }

  /**
   * The file to read and write, with symlinks resolved so the temp file, the backup and the rename
   * all sit next to the real file (a symlinked credentials.enc keeps working, and stays a link).
   */
  private get file(): string {
    try {
      return realpathSync(this.configuredFile);
    } catch {
      return this.configuredFile;
    }
  }

  /** Machine id, read once per instance so decrypt and re-encrypt use the same value. */
  private getMachineId(): string {
    if (this.machineId === null) {
      const configured = this.options.machineId;
      this.machineId = typeof configured === 'string' ? configured : (configured ?? getStableMachineId)();
    }
    return this.machineId;
  }

  async isAvailable(): Promise<boolean> {
    // File backend is always available - we can always write to filesystem
    return true;
  }

  async get(id: CredentialId): Promise<StoredCredential | null> {
    const store = await this.loadStore();
    if (!store) return null;

    const key = credentialIdToAccount(id);
    return store.credentials[key] || null;
  }

  async set(id: CredentialId, credential: StoredCredential): Promise<void> {
    let store = await this.loadStore();

    if (!store) {
      // Initialize new store
      store = {
        version: 1,
        credentials: {},
        metadata: {
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      };
    }

    const key = credentialIdToAccount(id);
    store.credentials[key] = credential;
    store.metadata.updatedAt = Date.now();

    await this.saveStore(store);
  }

  async delete(id: CredentialId): Promise<boolean> {
    return this.deleteSync(id);
  }

  deleteSync(id: CredentialId): boolean {
    const store = this.loadStoreSync();
    if (!store) return false;

    const key = credentialIdToAccount(id);
    if (!(key in store.credentials)) return false;

    delete store.credentials[key];
    store.metadata.updatedAt = Date.now();

    this.saveStoreSync(store);
    return true;
  }

  async list(filter?: Partial<CredentialId>): Promise<CredentialId[]> {
    const store = await this.loadStore();
    if (!store) return [];

    const ids = Object.keys(store.credentials)
      .map(accountToCredentialId)
      .filter((id): id is CredentialId => id !== null);

    if (!filter) return ids;

    return ids.filter((id) => {
      if (filter.type && id.type !== filter.type) return false;
      if (filter.workspaceId && id.workspaceId !== filter.workspaceId) return false;
      if (filter.name && id.name !== filter.name) return false;
      return true;
    });
  }

  // ============================================================
  // Private Methods
  // ============================================================

  private async loadStore(): Promise<CredentialStore | null> {
    return this.loadStoreSync();
  }

  private loadStoreSync(retry = true): CredentialStore | null {
    // Return cached store if available
    if (this.cachedStore) return this.cachedStore;

    if (!this.options.file) migrateCredentialsIfNeeded();

    const file = this.file;
    this.sweepStaleTempFiles(file);

    if (!existsSync(file)) return null;

    let fileData: Buffer;
    try {
      fileData = readFileSync(file);
    } catch {
      return null;
    }

    // Validate minimum size
    if (fileData.length < HEADER_SIZE + IV_SIZE + AUTH_TAG_SIZE) {
      return this.quarantineOrReload(file, fileData, 'short', retry);
    }

    // Parse header
    // const flags = fileData.readUInt32LE(MAGIC_SIZE); // Reserved for future use
    const magic = fileData.subarray(0, MAGIC_SIZE);
    const salt = fileData.subarray(MAGIC_SIZE + FLAGS_SIZE, MAGIC_SIZE + FLAGS_SIZE + SALT_SIZE);
    const encryptedData = fileData.subarray(HEADER_SIZE);

    // Current format: MUSKEG1 magic, v3 key.
    if (magic.equals(MAGIC_BYTES)) {
      const store = this.tryDecrypt(encryptedData, this.getEncryptionKey(salt));
      if (store) {
        this.salt = salt;
        this.cachedStore = store;
        return store;
      }
      return this.quarantineOrReload(file, fileData, 'no-key', retry);
    }

    // Legacy format (MIGRATION-ONLY): CRAFT01 magic, v2 key, then v1 key (derived only if needed).
    if (magic.equals(LEGACY_MAGIC_BYTES)) {
      const v1 = this.options.v1Identity ?? { host: hostname(), username: userInfo().username, home: homedir() };
      const attempts: Array<['v2' | 'v1', () => Buffer]> = [
        ['v2', () => deriveCredentialKeyV2(this.getMachineId(), salt)],
        ['v1', () => deriveCredentialKeyV1(v1.host, v1.username, v1.home, salt)],
      ];
      for (const [version, deriveKey] of attempts) {
        const store = this.tryDecrypt(encryptedData, deriveKey());
        if (!store) continue;
        this.salt = salt;
        this.cachedStore = store;
        this.legacyOriginal = { bytes: fileData, version };
        this.migrateLegacyFile(store);
        return store;
      }
      return this.quarantineOrReload(file, fileData, 'no-key', retry);
    }

    return this.quarantineOrReload(file, fileData, 'unknown-magic', retry);
  }

  /**
   * Re-save a legacy file as v3. saveStoreSync backs up the original bytes first. A failure here
   * (read-only dir, disk full) must not lose the credentials we just decrypted: keep them in
   * memory and retry on the next start, because the legacy file is still untouched on disk.
   */
  private migrateLegacyFile(store: CredentialStore): void {
    try {
      this.saveStoreSync(store);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? 'unknown';
      console.warn(`[secure-storage] Could not migrate credentials file to the current format (${code}); will retry on next start`);
    }
  }

  /**
   * Write `data` to a new temp file next to the credentials file (0600): every byte, fsync, then
   * read back and check. Returns the temp path; throws (after removing the temp file) on any
   * failure, including a short write that the OS reported without an error.
   */
  private writeVerifiedTemp(file: string, data: Buffer, verify: (onDisk: Buffer) => boolean): string {
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      const fd = openSync(tmp, 'wx', 0o600);
      try {
        let written = 0;
        while (written < data.length) {
          const n = writeSync(fd, data, written, data.length - written);
          if (n <= 0) throw Object.assign(new Error('short write'), { code: 'ESHORTWRITE' });
          written += n;
        }
        fsyncSync(fd);
        if (fstatSync(fd).size !== data.length) {
          throw Object.assign(new Error('short write'), { code: 'ESHORTWRITE' });
        }
      } finally {
        closeSync(fd);
      }
      const onDisk = readFileSync(tmp);
      if (!onDisk.equals(data) || !verify(onDisk)) {
        throw Object.assign(new Error('verification failed'), { code: 'EVERIFY' });
      }
      return tmp;
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* temp file may not exist */ }
      throw err;
    }
  }

  /**
   * Put the verified temp file at `target` without ever replacing an existing file (EEXIST).
   * Hard link first; on filesystems without hard links, an exclusive copy that is checked byte
   * for byte and removed again if it does not match.
   */
  private publishBackup(tmp: string, target: string, sameBytes: (path: string) => boolean): void {
    try {
      linkSync(tmp, target);
      return;
    } catch (err) {
      if (!LINK_UNSUPPORTED.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
    }
    try {
      copyFileSync(tmp, target, constants.COPYFILE_EXCL);
      const fd = openSync(target, 'r+');
      try { fsyncSync(fd); } finally { closeSync(fd); }
      if (!sameBytes(target)) throw Object.assign(new Error('backup copy differs'), { code: 'EVERIFY' });
    } catch (err) {
      // Only a file this call created may be removed; EEXIST means the target is someone else's.
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        try { unlinkSync(target); } catch { /* not created */ }
      }
      throw err;
    }
  }

  /**
   * One-time backup of a legacy file next to it, e.g. `credentials.enc.legacy-craft-v2.bak`.
   * The bytes go to a verified temp file that is hard-linked into place: link() fails with EEXIST
   * instead of replacing, so an existing backup is never overwritten and a backup is never
   * half-written. If one already exists with other bytes (stale from an earlier upgrade/rollback
   * cycle, or truncated), the backup is written to `credentials.enc.legacy-craft-v2.<sha256[:8]>.bak`.
   */
  private backupLegacyOriginal(file: string): void {
    if (!this.legacyOriginal) return;
    const { bytes, version } = this.legacyOriginal;
    const base = `${file}.legacy-craft-${version}`;
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 8);
    const sameBytes = (path: string): boolean => {
      try { return readFileSync(path).equals(bytes); } catch { return false; }
    };

    const tmp = this.writeVerifiedTemp(file, bytes, () => true);
    try {
      for (const target of [`${base}.bak`, `${base}.${digest}.bak`]) {
        try {
          this.publishBackup(tmp, target, sameBytes);
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
          if (sameBytes(target)) return;
        }
      }
      throw Object.assign(new Error('conflicting backup exists'), { code: 'EEXIST' });
    } finally {
      try { unlinkSync(tmp); } catch { /* already removed */ }
    }
  }

  /**
   * Attempt to decrypt data with given key.
   * Returns parsed store on success, null on failure.
   */
  private tryDecrypt(encryptedData: Buffer, key: Buffer): CredentialStore | null {
    try {
      const iv = encryptedData.subarray(0, IV_SIZE);
      const authTag = encryptedData.subarray(IV_SIZE, IV_SIZE + AUTH_TAG_SIZE);
      const ciphertext = encryptedData.subarray(IV_SIZE + AUTH_TAG_SIZE);

      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return JSON.parse(decrypted.toString('utf8'));
    } catch {
      return null;
    }
  }

  private async saveStore(store: CredentialStore): Promise<void> {
    this.saveStoreSync(store);
  }

  private saveStoreSync(store: CredentialStore): void {
    const file = this.file;
    const dir = dirname(file);
    // Ensure directory exists
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    // Use existing salt or generate new one
    const salt = this.salt || randomBytes(SALT_SIZE);
    this.salt = salt;

    // Get encryption key
    const key = this.getEncryptionKey(salt);

    // Serialize payload
    const plaintext = Buffer.from(JSON.stringify(store), 'utf8');

    // Generate new IV for each write (critical for GCM security)
    const iv = randomBytes(IV_SIZE);

    // Encrypt
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    // Build header
    const header = Buffer.alloc(HEADER_SIZE);
    MAGIC_BYTES.copy(header, 0);
    header.writeUInt32LE(0, MAGIC_SIZE); // Flags (reserved)
    salt.copy(header, MAGIC_SIZE + FLAGS_SIZE);

    // Combine all parts
    const fileData = Buffer.concat([header, iv, authTag, ciphertext]);

    // Never replace a legacy file without a verified backup of its original bytes.
    this.backupLegacyOriginal(file);

    // Atomic write: verified temp file (0600, fully written, fsynced, decrypts) + rename, so a
    // crash or a concurrent reader sees either the old file or the new one, never a torn file.
    const tmp = this.writeVerifiedTemp(file, fileData, (onDisk) =>
      this.tryDecrypt(onDisk.subarray(HEADER_SIZE), key) !== null);
    try {
      recordReplacedProtectedFile(this.configuredFile, { actualPath: file });
      renameSync(tmp, file);
      recordReplacedProtectedFile(this.configuredFile, { actualPath: file, afterReplace: true });
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* temp file may not exist */ }
      throw err;
    }
    this.syncDirectory(dir);
    this.legacyOriginal = null;
    this.cachedStore = store;
  }

  /** Flush the rename itself to disk (POSIX only; best effort). */
  private syncDirectory(dir: string): void {
    if (process.platform === 'win32') return;
    try {
      const fd = openSync(dir, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
    } catch {
      // Not all filesystems allow fsync on a directory.
    }
  }

  /** Remove `credentials.enc.*.tmp` files left by a crashed write, once they are over an hour old. */
  private sweepStaleTempFiles(file: string): void {
    try {
      const prefix = `${basename(file)}.`;
      const dir = dirname(file);
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
        const path = join(dir, name);
        if (Date.now() - statSync(path).mtimeMs > STALE_TEMP_MS) unlinkSync(path);
      }
    } catch {
      // Missing dir or a racing sweeper: nothing to do.
    }
  }

  private getEncryptionKey(salt: Buffer): Buffer {
    if (this.keyCache?.salt.equals(salt)) return this.keyCache.key;

    // v3 key from the hardware UUID, far more stable than a hostname that can change with DHCP
    const key = deriveCredentialKeyV3(this.getMachineId(), salt);
    this.keyCache = { salt: Buffer.from(salt), key };

    return key;
  }

  /**
   * Called when `seen` (the bytes just read from `file`) could not be decrypted. Another process
   * may have replaced the file meanwhile (e.g. finished migrating it): quarantine only if the file
   * on disk is still exactly `seen`, otherwise read the new file instead and leave it alone.
   */
  private quarantineOrReload(file: string, seen: Buffer, reason: CorruptReason, retry: boolean): CredentialStore | null {
    let current: Buffer | null = null;
    try { current = readFileSync(file); } catch { /* gone */ }
    if (current?.equals(seen)) {
      this.quarantineCorruptedFile(file, reason);
      return null;
    }
    // Forget everything derived from the file we just read before reading the new one.
    this.keyCache = null;
    this.salt = null;
    return retry ? this.loadStoreSync(false) : null;
  }

  /**
   * A credentials file that no key version can read (damaged, truncated, other machine, unknown
   * format) is moved aside as `credentials.enc.corrupt-<ISO8601, colons as dashes>-<rand>` (0600)
   * instead of deleted, so it can still be recovered by hand. Quarantined files are never pruned
   * automatically: if the cause keeps flipping (e.g. an unstable machine id), the oldest one may be
   * the only copy of the real credentials. The log line names the reason and path, never contents.
   */
  private quarantineCorruptedFile(file: string, reason: CorruptReason): void {
    this.cachedStore = null;
    this.keyCache = null;
    this.salt = null;
    try {
      const stamp = new Date().toISOString().replace(/:/g, '-');
      const quarantined = `${file}.corrupt-${stamp}-${randomBytes(3).toString('hex')}`;
      renameSync(file, quarantined);
      chmodSync(quarantined, 0o600);
      console.warn(`[secure-storage] Credentials file could not be read (${reason}); moved to ${quarantined}`);
    } catch {
      console.warn(`[secure-storage] Credentials file could not be read (${reason}) and could not be moved aside: ${file}`);
    }
  }

  /** Clear cached data (for testing or forced refresh) */
  clearCache(): void {
    this.cachedStore = null;
    this.keyCache = null;
    this.salt = null;
    this.legacyOriginal = null;
  }
}
