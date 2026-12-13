import { isDeepStrictEqual } from 'node:util';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonical, loadConfiguration, sha256, type NanoWalletConfiguration } from './configuration.js';
import { fail } from './errors.js';
import { privateJournalFiles } from './journal.js';
import { writePrivateNew } from './private-files.js';

// Keep wallet.json readable and writable by clients with the original strict grant schema.
function binding(directory: string, config: NanoWalletConfiguration): string {
    const { sourceAddress, derivationIndex, network, keySource, origin, audience } = config;
    return sha256(canonical({ directory: resolve(directory), sourceAddress, derivationIndex, network, keySource, origin, audience }));
}

function openGrant(path: string, readOnly: boolean): DatabaseSync {
    privateJournalFiles(path);
    const db = new DatabaseSync(path, { readOnly, defensive: true });
    try {
        db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF;');
        return db;
    } catch (error) { db.close(); throw error; }
}

/** Hold the shared SQLite lock through the synchronous signature. A revocation either
 * precedes that check or commits after the signature. Never create state on inspection. */
export function withNanoReceivePermission<T>(directory: string, config: NanoWalletConfiguration,
    action: (allowed: boolean) => T): T {
    if (config.grants.externalTransfers) return action(true);
    const path = join(directory, 'receive.sqlite3');
    if (!existsSync(path)) return action(false);
    const db = openGrant(path, true);
    try {
        db.exec('BEGIN');
        // Initial creation can be interrupted before SQLite commits the table.
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='receive_grant'").get()) return action(false);
        const row = db.prepare('SELECT binding FROM receive_grant WHERE singleton=1').get();
        return action(row?.binding === binding(directory, config));
    } finally { db.close(); }
}

export function nanoReceiveAllowed(directory: string, config: NanoWalletConfiguration): boolean {
    return withNanoReceivePermission(directory, config, allowed => allowed);
}

/** Terminal-only. Revocation must also work if the signing key is offline. */
export function setNanoReceiveGrant(options: {
    directory: string; address: string; index: number; network: string; enabled: boolean; terminalConfirmed: true;
    expected?: { config: NanoWalletConfiguration; receive: boolean };
}, beforeSave?: () => void): void {
    if (options.terminalConfirmed !== true) fail('TERMINAL_REQUIRED');
    const { directory, address, index, network, enabled } = options;
    if (typeof enabled !== 'boolean') fail('INVALID_REQUEST');
    const reviewed = () => {
        const config = loadConfiguration(directory);
        if (config.sourceAddress !== address || config.derivationIndex !== index || config.network !== network
            || (options.expected && !isDeepStrictEqual(config, options.expected.config)))
            fail('WALLET_CONFIGURATION_CHANGED');
        return binding(directory, config);
    };
    const expected = reviewed();
    const path = join(directory, 'receive.sqlite3');
    if (!existsSync(path)) {
        if (!enabled) { beforeSave?.(); return; }
        try { writePrivateNew(path, Buffer.alloc(0)); }
        catch (error) { if (!existsSync(path)) throw error; }
    }
    const db = openGrant(path, false);
    try {
        db.exec(`PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS receive_grant (
                singleton INTEGER PRIMARY KEY CHECK(singleton=1), binding TEXT NOT NULL)`);
        if (reviewed() !== expected) fail('WALLET_CONFIGURATION_CHANGED');
        if (options.expected) {
            const row = db.prepare('SELECT binding FROM receive_grant WHERE singleton=1').get();
            const allowed = options.expected.config.grants.externalTransfers || row?.binding === expected;
            if (allowed !== options.expected.receive) fail('WALLET_CONFIGURATION_CHANGED');
        }
        beforeSave?.();
        if (enabled) db.prepare('INSERT OR REPLACE INTO receive_grant(singleton,binding) VALUES(1,?)').run(expected);
        else db.exec('DELETE FROM receive_grant');
        db.exec('COMMIT');
    } finally { db.close(); }
}
