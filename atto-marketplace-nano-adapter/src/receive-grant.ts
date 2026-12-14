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

// Preserve the original table definition recorded by SQLite.
const grantTable = `receive_grant (
                singleton INTEGER PRIMARY KEY CHECK(singleton=1), binding TEXT NOT NULL)`;

function storedBinding(db: DatabaseSync) {
    // A WAL reader would let a concurrent revocation commit during signing.
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') fail('WALLET_CONFIGURATION');
    const objects = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='receive_grant'").all();
    // Initial creation can be interrupted before SQLite commits the table.
    if (!objects.length) return undefined;
    if (objects.length !== 1 || objects[0]!.sql !== `CREATE TABLE ${grantTable}`) fail('WALLET_CONFIGURATION');
    return db.prepare('SELECT binding FROM receive_grant WHERE singleton=1').get()?.binding;
}

function withGrant<T>(directory: string, config: NanoWalletConfiguration, readOnly: boolean,
    action: (allowed: boolean) => T): T {
    const path = join(directory, 'receive.sqlite3');
    if (!existsSync(path)) return action(false);
    let db: DatabaseSync | undefined;
    let allowed: boolean;
    try {
        db = openGrant(path, readOnly);
        db.exec('BEGIN');
        allowed = storedBinding(db) === binding(directory, config);
    } catch (error) {
        db?.close();
        // Unreadable grants confer no permission. A terminal review must surface
        // any failure that SQLite could not repair before asking for approval.
        if (!readOnly) throw error;
        return action(false);
    }
    try { return action(allowed); }
    finally { db.close(); }
}

/** Hold the shared SQLite lock through the synchronous signature. A revocation either
 * precedes that check or commits after the signature. Never create state on inspection. */
export function withNanoReceivePermission<T>(directory: string, config: NanoWalletConfiguration,
    action: (allowed: boolean) => T): T {
    return config.grants.externalTransfers ? action(true) : withGrant(directory, config, true, action);
}

export function nanoReceiveAllowed(directory: string, config: NanoWalletConfiguration): boolean {
    return withNanoReceivePermission(directory, config, allowed => allowed);
}

/** Inspect the explicit grant independently of legacy payment access. Only a terminal review may repair a hot journal. */
export function reviewNanoReceiveGrant(directory: string, config: NanoWalletConfiguration, options: {readOnly?:boolean} = {}): boolean {
    return withGrant(directory, config, options.readOnly === true, allowed => allowed);
}

/** Terminal-only. Revocation must also work if the signing key is offline. */
export function setNanoReceiveGrant(options: {
    directory: string; address: string; index: number; network: string; enabled: boolean; terminalConfirmed: true;
    expected?: { config: NanoWalletConfiguration; receive: boolean; explicit?: boolean };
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
        if (!enabled) {
            if (options.expected && (options.expected.explicit || options.expected.receive !== options.expected.config.grants.externalTransfers))
                fail('WALLET_CONFIGURATION_CHANGED');
            beforeSave?.();
            return;
        }
        try { writePrivateNew(path, Buffer.alloc(0)); }
        catch (error) { if (!existsSync(path)) throw error; }
    }
    const db = openGrant(path, false);
    try {
        db.exec(`PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS ${grantTable}`);
        const current = storedBinding(db);
        if (reviewed() !== expected) fail('WALLET_CONFIGURATION_CHANGED');
        if (options.expected) {
            const allowed = options.expected.config.grants.externalTransfers || current === expected;
            if (allowed !== options.expected.receive || (options.expected.explicit !== undefined && options.expected.explicit !== (current === expected)))
                fail('WALLET_CONFIGURATION_CHANGED');
        }
        beforeSave?.();
        if (enabled) db.prepare('INSERT OR REPLACE INTO receive_grant(singleton,binding) VALUES(1,?)').run(expected);
        else db.exec('DELETE FROM receive_grant');
        db.exec('COMMIT');
    } finally { db.close(); }
}
