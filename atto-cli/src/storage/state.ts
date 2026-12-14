import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { AttoError } from '../domain/errors.js';
import { createHash } from 'node:crypto';
import { assertPrivateDatabases } from './private-permissions.js';

function ensureDatabaseFile(path: string): void {
  // Closing any raw descriptor for an existing SQLite file drops this process's
  // POSIX locks, even when a different connection still owns the lease.
  try { closeSync(openSync(path, 'ax', 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  if (process.platform !== 'win32') chmodSync(path, 0o600);
}

export function defaultDataDirectory(): string {
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Atto MCP');
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Atto MCP');
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'atto-mcp');
}

export const STATE_SCHEMA_VERSION = 2;

export interface ReadOnlyState {
  readonly userVersion: number;
  hasSettingsTable(): boolean;
  get<T>(key: string, maxChars?: number): T | undefined;
  pendingSendCount(): number;
  close(): void;
}

/** Read-only snapshot access owned by StateStore without initialization, migration, or chmod. */
export function openReadOnlyState(directory: string, options: {
  busyTimeoutMs?: number;
  beginTransaction?: boolean;
  holdLifecycleLease?: boolean;
} = {}): ReadOnlyState {
  const root = resolve(directory);
  const lifecycle = options.holdLifecycleLease
    ? new DatabaseSync(join(root, 'lifecycle.sqlite'), { readOnly: true })
    : undefined;
  let state: DatabaseSync | undefined;
  try {
    if (lifecycle) lifecycle.exec('PRAGMA busy_timeout = 0; BEGIN; SELECT COUNT(*) FROM lease;');
    state = new DatabaseSync(join(root, 'state.sqlite'), { readOnly: true });
    if (options.busyTimeoutMs !== undefined) state.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs};`);
    if (options.beginTransaction) state.exec('BEGIN;');
    const userVersion = Number(state.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    const db = state;
    return {
      userVersion,
      hasSettingsTable(): boolean {
        return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'settings'").get());
      },
      get<T>(key: string, maxChars?: number): T | undefined {
        const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
        if (!row) return undefined;
        if (typeof row.value !== 'string' || (maxChars !== undefined && row.value.length > maxChars)) {
          throw new Error('Invalid state value');
        }
        return JSON.parse(row.value) as T;
      },
      pendingSendCount(): number {
        const row = db.prepare("SELECT COUNT(*) AS count FROM settings, json_each(settings.value) WHERE settings.key = 'spending.records' AND json_extract(json_each.value, '$.status') IN ('reserved', 'signed', 'unknown')").get();
        return Number(row?.count ?? 0);
      },
      close(): void {
        try { db.close(); } finally { lifecycle?.close(); }
      },
    };
  } catch (error) {
    try { state?.close(); } finally { lifecycle?.close(); }
    throw error;
  }
}

/** Public wallet state only. Recovery material belongs exclusively in SecretStore. */
export class StateStore {
  readonly directory: string;
  private readonly state: DatabaseSync;
  private readonly coordination: DatabaseSync;
  private readonly lifecycle: DatabaseSync;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private lockRequests = 0;
  private exclusiveReset = false;
  private auxiliaryLocks = 0;

  get busy(): boolean { return this.lockRequests !== 0 || this.exclusiveReset; }

  constructor(directory: string) {
    this.directory = resolve(directory);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const connections: DatabaseSync[] = [];
    const open = (name: string) => {
      const path = join(this.directory, name);
      ensureDatabaseFile(path);
      const connection = new DatabaseSync(path);
      connections.push(connection);
      return connection;
    };
    try {
      // A lifetime read lease prevents reset while another wallet session exists.
      // This separate database must use rollback journaling: WAL readers do not
      // exclude writers. Acquire the lease before opening any wallet state.
      this.lifecycle = open('lifecycle.sqlite');
      this.lifecycle.exec('PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE; CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY); BEGIN; SELECT COUNT(*) FROM lease;');
      this.state = open('state.sqlite');
      this.state.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      const version = this.state.prepare('PRAGMA user_version').get()?.user_version;
      if (version !== 0 && version !== 1 && version !== 2) throw new AttoError('STATE_VERSION', 'This wallet state requires a newer Atto CLI.');
      if (version === 1) {
        // x402 adds durable request semantics that older binaries must not
        // reinterpret. Migrate only when no process already owns this profile.
        this.lifecycle.exec('ROLLBACK;');
        try { this.lifecycle.exec('BEGIN EXCLUSIVE;'); }
        catch (error) {
          const code = (error as { errcode?: number }).errcode;
          if (code === 5 || code === 6) throw new AttoError('WALLET_BUSY', 'Close other sessions using this wallet before upgrading its payment journal.');
          throw error;
        }
        try { this.state.exec('PRAGMA user_version = 2;'); }
        finally { this.lifecycle.exec('COMMIT; BEGIN; SELECT COUNT(*) FROM lease;'); }
      } else if (version === 0) {
        this.state.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); PRAGMA user_version = 2;');
      } else {
        this.state.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
      }
      this.coordination = open('coordination.sqlite');
      this.coordination.exec('PRAGMA busy_timeout = 0;');
    } catch (error) {
      for (const connection of connections.reverse()) {
        try { connection.close(); } catch { /* Preserve the startup failure. */ }
      }
      const code = (error as { errcode?: number }).errcode;
      if (code === 5 || code === 6) throw new AttoError('WALLET_BUSY', 'The wallet is busy. Wait for reset or other wallet operations to finish.');
      throw error;
    }
  }

  get<T>(key: string): T | undefined {
    this.requireOpen();
    const row = this.state.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? JSON.parse(row.value as string) as T : undefined;
  }

  entries<T>(prefix: string): Array<{ key: string; value: T }> {
    this.requireOpen();
    return this.state.prepare('SELECT key, value FROM settings WHERE key >= ? AND key < ? ORDER BY key')
      .all(prefix, `${prefix}\uffff`).map(row => ({ key: row.key as string, value: JSON.parse(row.value as string) as T }));
  }

  set(key: string, value: unknown): void {
    this.requireOpen();
    const json = JSON.stringify(value);
    if (json === undefined) throw new AttoError('INVALID_STATE', 'Persistent state must be JSON serializable.');
    this.state.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, json);
  }

  /** Only synchronous state work belongs here; network work uses withWalletLock. */
  transaction<T>(fn: () => T): T {
    this.requireOpen();
    this.state.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.state.exec('COMMIT');
      return result;
    } catch (error) {
      this.state.exec('ROLLBACK');
      throw error;
    }
  }

  /** Terminal-only lifecycle operation. Once the shared lease is released this
   * store closes, even if another session prevents acquiring exclusivity. */
  async withExclusiveReset<T>(fn: () => Promise<T>): Promise<T> {
    this.requireOpen();
    if (this.lockRequests !== 0 || this.auxiliaryLocks !== 0 || this.exclusiveReset) throw new AttoError('WALLET_BUSY', 'Wait for wallet operations before resetting this profile.');
    try {
      this.lifecycle.exec('ROLLBACK;');
      try { this.lifecycle.exec('BEGIN EXCLUSIVE;'); }
      catch (error) {
        const code = (error as { errcode?: number }).errcode;
        if (code === 5 || code === 6) throw new AttoError('WALLET_BUSY', 'Stop other sessions using this wallet before resetting.');
        throw error;
      }
      this.exclusiveReset = true;
      return await fn();
    } finally { this.close(); }
  }

  /** Keep database and lock file identities intact; caller owns the transaction. */
  clearForReset(): void {
    this.requireOpen();
    if (!this.exclusiveReset) throw new AttoError('LOCAL_APPROVAL_REQUIRED', 'Clearing wallet state requires an exclusive local reset.');
    this.state.exec('DELETE FROM settings;');
  }

  private requireOpen(): void {
    if (this.closed) throw new AttoError('STATE_CLOSED', 'The wallet state is closed.');
  }

  async withWalletLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) throw new AttoError('STATE_CLOSED', 'The wallet state is closed.');
    this.lockRequests++;
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolveQueue) => { release = resolveQueue; });
    await previous;
    let locked = false;
    try {
      // Separate coordination lets short reservations commit durably without
      // keeping the state database transaction open during other async work.
      for (;;) {
        try {
          this.coordination.exec('BEGIN IMMEDIATE');
          locked = true;
          break;
        } catch (error) {
          const code = (error as { errcode?: number }).errcode;
          if (code !== 5 && code !== 6) throw error;
          await delay(25);
        }
      }
      return await fn();
    } finally {
      try {
        if (locked) this.coordination.exec('ROLLBACK');
      } finally {
        this.lockRequests--;
        release();
      }
    }
  }

  /** Never wait for account locks while holding the wallet lock. This immediate
   * attempt is safe during short wallet selection/reservation transactions. */
  tryAccountLocks(indexes: readonly number[]): (() => void) | undefined {
    if (this.closed) throw new AttoError('STATE_CLOSED', 'The wallet state is closed.');
    if (!Array.isArray(indexes) || indexes.length < 1 || indexes.length > 100
      || indexes.some(index => !Number.isSafeInteger(index) || index < 0 || index > 0x7fff_ffff)) {
      throw new AttoError('INVALID_INDEX', 'Account locks require between 1 and 100 valid wallet indexes.');
    }
    const directory = join(this.directory, 'account-locks');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const connections: DatabaseSync[] = [];
    const closeConnections = () => {
      let failure: unknown;
      for (const connection of connections.reverse()) {
        try { connection.close(); } catch (error) { failure ??= error; }
      }
      connections.length = 0;
      if (failure) throw failure;
    };
    try {
      // Sorted acquisition prevents cycles when payments consolidate accounts.
      for (const index of [...new Set(indexes)].sort((left, right) => left - right)) {
        const file = join(directory, `${index}.sqlite`);
        ensureDatabaseFile(file);
        const connection = new DatabaseSync(file);
        connections.push(connection);
        connection.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;');
      }
    } catch (error) {
      closeConnections();
      const code = (error as { errcode?: number }).errcode;
      if (code === 5 || code === 6) return undefined;
      throw error;
    }
    this.lockRequests++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      try { closeConnections(); } finally { this.lockRequests--; }
    };
  }

  /** Acquire locks for an arbitrary number of wallet accounts in sorted order. */
  tryAllAccountLocks(indexes: readonly number[]): (() => void) | undefined {
    if (this.closed) throw new AttoError('STATE_CLOSED', 'The wallet state is closed.');
    const unique = [...new Set(indexes)].sort((left, right) => left - right);
    const releases: Array<() => void> = [];
    const releaseAll = () => {
      let failure: unknown;
      for (const release of releases.reverse()) {
        try { release(); } catch (error) { failure ??= error; }
      }
      releases.length = 0;
      if (failure) throw failure;
    };
    try {
      for (let offset = 0; offset < unique.length; offset += 100) {
        const release = this.tryAccountLocks(unique.slice(offset, offset + 100));
        if (!release) {
          releaseAll();
          return undefined;
        }
        releases.push(release);
      }
    } catch (error) {
      releaseAll();
      throw error;
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      releaseAll();
    };
  }

  /** Acquire account locks first; short wallet reservations may run inside fn.
   * Closing the connection (including process death) releases every lock. */
  async withAccountLocks<T>(indexes: readonly number[], fn: () => Promise<T>): Promise<T> {
    if (this.closed) throw new AttoError('STATE_CLOSED', 'The wallet state is closed.');
    this.lockRequests++;
    let release: (() => void) | undefined;
    try {
      while (!(release = this.tryAccountLocks(indexes))) await delay(25);
      return await fn();
    } finally {
      try { release?.(); } finally { this.lockRequests--; }
    }
  }

  /** A process lifetime lock.  Unlike the wallet mutation lock this has no
   * bearing on ordinary commands, and SQLite releases it if the owner dies. */
  tryProcessLock(name: string, mode: 'immediate' | 'exclusive' = 'immediate'): (() => void) | undefined {
    if (!/^[a-z0-9-]{1,64}$/i.test(name)) throw new AttoError('INVALID_LOCK', 'Invalid process lock name.');
    return this.tryAuxiliaryLock('process-locks', name, mode);
  }

  /** Computation locks never share the wallet/account mutation databases. */
  tryWorkLock(target: string): (() => void) | undefined {
    return this.tryAuxiliaryLock('work-locks', createHash('sha256').update(target).digest('hex'));
  }

  private tryAuxiliaryLock(folder: string, name: string, mode: 'immediate' | 'exclusive' = 'immediate'): (() => void) | undefined {
    this.requireOpen();
    const directory = join(this.directory, folder);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, `${name}.sqlite`);
    ensureDatabaseFile(file);
    const connection = tryLockFile(file, mode);
    if (!connection) return undefined;
    this.auxiliaryLocks++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      try { connection.close(); } finally { this.auxiliaryLocks--; }
    };
  }

  close(): void {
    if (this.closed) return;
    if (this.lockRequests !== 0 || this.auxiliaryLocks !== 0) throw new AttoError('WALLET_BUSY', 'Wait for wallet operations before closing state.');
    this.coordination.close();
    this.state.close();
    this.lifecycle.close();
    this.closed = true;
  }
}

function tryLockFile(file: string, mode: 'immediate' | 'exclusive'): DatabaseSync | undefined {
  const connection = new DatabaseSync(file);
  // A new receiver may briefly overlap a read-only status query during startup.
  try { connection.exec(mode === 'exclusive'
    ? 'PRAGMA busy_timeout = 1000; BEGIN EXCLUSIVE;'
    : 'PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;'); }
  catch (error) {
    connection.close();
    const code = (error as { errcode?: number }).errcode;
    if (code === 5 || code === 6) return undefined;
    throw error;
  }
  return connection;
}

/** A reserved lock held by an older receiver is indistinguishable from an idle file to readers. */
export function inspectReceiverLease(directory: string): true | undefined {
  const locks = join(directory, 'process-locks');
  const name = 'receive-daemon.sqlite';
  try {
    assertPrivateDatabases(locks, name);
    const connection = new DatabaseSync(join(locks, name), { readOnly: true });
    try { connection.prepare('SELECT count(*) FROM sqlite_schema').get(); }
    catch (error) {
      if ((error as { errcode?: number }).errcode === 5) return true;
    } finally { connection.close(); }
  } catch { /* Missing, unsafe or unreadable lease files cannot establish liveness. */ }
}
