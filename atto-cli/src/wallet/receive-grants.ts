import type { StateStore } from '../storage/state.js';
import type { WalletAddress, WalletIdentity, WalletSettings } from './types.js';

interface ReceiveGrant {
  directory: string;
  fingerprint: string;
  network: string;
  index: number;
  address: string;
}

// Separate from both spending settings and the receive.<network>.<hash> journal.
const key = 'wallet.receiveGrants';

export function receiveIndexes(store: Pick<StateStore, 'directory' | 'get'>): number[] {
  const grants = store.get<ReceiveGrant[]>(key);
  if (!Array.isArray(grants) || !grants.length) return [];
  const identity = store.get<WalletIdentity>('identity');
  if (!identity || store.get('wallet.reset')) return [];
  const network = store.get<WalletSettings>('settings')!.network;
  const addresses = store.get<WalletAddress[]>('addresses') ?? [];
  return addresses.filter(account => grants.some(grant =>
    grant?.directory === store.directory && grant.fingerprint === identity.fingerprint && grant.network === network
    && grant.index === account.index && grant.address === account.address)).map(account => account.index);
}

/** The caller holds the wallet lock and has checked the reviewed account. */
export function saveReceiveGrant(store: StateStore, grant: ReceiveGrant, enabled: boolean): void {
  const grants = (store.get<ReceiveGrant[]>(key) ?? []).filter(saved =>
    saved.network !== grant.network || saved.index !== grant.index);
  if (enabled) grants.push(grant);
  store.set(key, grants);
}
