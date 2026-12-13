import { join, resolve } from 'node:path';
import { parseOperation } from '../application/operations.js';
import { AttoError } from '../domain/errors.js';
import { readSpendingPolicy } from '../spending/authority.js';
import { assertPrivatePermissionsBatch } from '../storage/private-permissions.js';
import { hasProcessLease, openReadOnlyState, STATE_SCHEMA_VERSION } from '../storage/state.js';
import { backgroundReceiveStatus } from '../wallet/background-receive.js';
import { receiveIndexes } from '../wallet/receive-grants.js';
import type { AccountPool, WalletAddress, WalletIdentity, WalletSettings } from '../wallet/types.js';

/** Avoid application startup, credential access, automatic receiving and journal reconciliation. */
export function inspectReceivingStatus(path: string) {
  const directory = resolve(path);
  assertPrivatePermissionsBatch([
    { path: directory, kind: 'directory' },
    ...['lifecycle.sqlite', 'state.sqlite'].map(file => ({ path: join(directory, file), kind: 'file' as const })),
  ]);
  const state = openReadOnlyState(directory, { holdLifecycleLease: true, beginTransaction: true, busyTimeoutMs: 1000 });
  try {
    const identity = state.get<WalletIdentity>('identity');
    if (!identity || state.userVersion !== STATE_SCHEMA_VERSION || state.get('wallet.reset')) {
      throw new AttoError('WALLET_SETUP_REQUIRED', 'Review the selected wallet in the local terminal.');
    }
    const settings = parseOperation('wallet_configure', state.get('settings')) as unknown as WalletSettings;
    const background = backgroundReceiveStatus(state, () => hasProcessLease(directory, 'receive-daemon'));
    return {
      initialized: true, identity, settings, addresses: state.get<WalletAddress[]>('addresses') ?? [],
      policy: readSpendingPolicy(state),
      mcpAccess: state.get<string>('spending.mcpAccess') ?? 'read-only',
      pool: state.get<AccountPool>('spending.pool') ?? { indexes: [0], consolidate: false },
      receiveIndexes: receiveIndexes({ directory, get: state.get }),
      backgroundReceive: { state: background.state, lastError: background.lastError?.code ?? null },
    };
  } finally { state.close(); }
}
