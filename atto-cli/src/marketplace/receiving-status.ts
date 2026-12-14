import { isAbsolute, resolve } from 'node:path';
import { walletSettingsSchema } from '../application/operations.js';
import { parseAddress } from '../domain/address.js';
import { amountRaw } from '../domain/amount.js';
import { AttoError } from '../domain/errors.js';
import { readAccountPool, readMcpAccess, readSpendingPolicy } from '../spending/authority.js';
import { assertPrivateDatabases } from '../storage/private-permissions.js';
import { inspectReceiverLease, openReadOnlyState, type ReadOnlyState, STATE_SCHEMA_VERSION } from '../storage/state.js';
import { backgroundReceiveStatus } from '../wallet/background-receive.js';
import { receiveIndexes } from '../wallet/receive-grants.js';
import type { WalletAddress, WalletIdentity } from '../wallet/types.js';

const receivingSettings = walletSettingsSchema.pick({ network: true, autoReceive: true, minReceiveRaw: true });

/** Both inspections release the lifecycle lease and snapshot before any network lookup. */
export function withReceivingState<T>(directory: string,
  read: (state: ReadOnlyState, identity: WalletIdentity, addresses: WalletAddress[]) => T): T | undefined {
  if (!isAbsolute(directory)) return;
  assertPrivateDatabases(directory, 'lifecycle.sqlite', 'state.sqlite');
  const state = openReadOnlyState(directory, { holdLifecycleLease: true, beginTransaction: true, busyTimeoutMs: 1000 });
  try {
    if (state.userVersion !== STATE_SCHEMA_VERSION || !state.hasSettingsTable() || state.get('wallet.reset') !== undefined) return;
    const identity = state.get<WalletIdentity>('identity');
    const addresses = state.get<WalletAddress[]>('addresses');
    if (!identity || !/^[0-9a-f]{64}$/.test(identity.fingerprint) || !Array.isArray(addresses)
      || addresses.find(row => row.index === 0)?.address !== identity.address
      || new Set(addresses.map(row => row.index)).size !== addresses.length) return;
    for (const row of addresses) {
      if (!row || typeof row.address !== 'string' || typeof row.publicKey !== 'string' || parseAddress(row.address).value !== row.address
        || !Number.isSafeInteger(row.index) || row.index < 0 || row.index > 0x7fff_ffff || typeof row.active !== 'boolean'
        || parseAddress(row.address).publicKey.toString() !== row.publicKey.toUpperCase()) return;
    }
    return read(state, identity, addresses);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError
      || error instanceof AttoError && ['INVALID_ADDRESS', 'INVALID_AMOUNT'].includes(error.code)) return;
    throw error;
  } finally { state.close(); }
}

/** Avoid application startup, credential access, automatic receiving and journal reconciliation. */
export function inspectReceivingStatus(directory: string) {
  const snapshot = withReceivingState(directory, (state, identity, addresses) => {
    const parsed = receivingSettings.safeParse(state.get('settings'));
    if (!parsed.success) return;
    const settings = parsed.data;
    amountRaw(settings.minReceiveRaw, 'RAW');
    const background = backgroundReceiveStatus(state, () => inspectReceiverLease(directory));
    return {
      initialized: true, identity, settings, addresses,
      policy: readSpendingPolicy(state), mcpAccess: readMcpAccess(state), pool: readAccountPool(state),
      receiveIndexes: receiveIndexes({ directory: resolve(directory), get: state.get }),
      backgroundReceive: { state: background.state, lastError: background.lastError?.code ?? null },
    };
  });
  if (!snapshot) throw new AttoError('WALLET_SETUP_REQUIRED', 'Review the selected wallet in the local terminal.');
  return snapshot;
}
