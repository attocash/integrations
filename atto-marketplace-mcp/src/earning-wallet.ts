import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { setMarketplaceReceiveGrant, withUnchangedMarketplaceWalletSetup, type MarketplaceWalletSetupSnapshot } from '@attocash/cli/internal-marketplace';
import { loadConfiguration, withNanoReceivePermission, setNanoReceiveGrant, type NanoWalletConfiguration } from '@attocash/atto-marketplace-nano-adapter';
import { z } from 'zod';
import { attoNetworks, xnoFundingNetworks } from './asset-network.js';
import { isControllerAddress } from './marketplace-validation.js';
import { assertWalletDirectory, MarketplaceProfileStore, ProfileError, type MarketplaceProfile } from './profile-store.js';
import { validateWalletPath } from './private-directory.js';
import { restrictPreferencesAccess, walletMetadataFrom, type WalletSelection } from './wallet-preferences.js';
import { requireSetupTerminal } from './terminal-input.js';
import type { WalletAsset, WalletRequest } from './wallet-host.js';

export type EarningWallet = { asset: WalletAsset; directory: string; index: number; address: string; network: string };

// The original wallet_selection table and its strict access JSON remain owned by payment setup.
const schema = `CREATE TABLE earning_wallets (
  origin TEXT NOT NULL, account_id TEXT NOT NULL, profile_id TEXT NOT NULL, asset TEXT NOT NULL,
  address TEXT NOT NULL, directory TEXT NOT NULL, wallet_index INTEGER NOT NULL, network TEXT NOT NULL,
  selected INTEGER NOT NULL CHECK (selected IN (0,1)),
  PRIMARY KEY(origin,account_id,profile_id,asset,address)
) WITHOUT ROWID`;
const scope = 'origin=? AND account_id=? AND profile_id=? AND asset=?';

function unavailable(): ProfileError {
  return new ProfileError('WALLET_SETUP_REQUIRED', 'Review the earnings wallet for this profile, asset and address in the local terminal.');
}

function hasTable(db: DatabaseSync): boolean {
  const objects = db.prepare("SELECT type,sql FROM sqlite_master WHERE name='earning_wallets' OR tbl_name='earning_wallets'").all();
  if (!objects.length) return false;
  if (objects.length !== 1 || objects[0]!.type !== 'table' || objects[0]!.sql !== schema) throw unavailable();
  return true;
}

function checkWallet(wallet: EarningWallet): void {
  const atto = wallet.asset === 'ATTO';
  if (typeof wallet.directory !== 'string' || !Number.isInteger(wallet.index) || wallet.index < 0
    || wallet.index > (atto ? 0x7fff_ffff : 0xffff_ffff)
    || !(atto ? attoNetworks : xnoFundingNetworks).some(network => network === wallet.network)
    || !isControllerAddress(atto ? 'ATTO' : 'NANO', wallet.address)) throw unavailable();
  validateWalletPath(wallet.directory);
}

export function readEarningWallet(home: string, profile: MarketplaceProfile, asset: WalletAsset, address?: string): EarningWallet | undefined {
  const db = MarketplaceProfileStore.openWalletPreferences(home, true);
  if (!db) return undefined;
  try {
    restrictPreferencesAccess(db, 'earning_wallets');
    return hasTable(db) ? earningFrom(db, profile, asset, address) : undefined;
  } catch { throw unavailable(); }
  finally { db.close(); }
}

function earningFrom(db: DatabaseSync, profile: MarketplaceProfile, asset: WalletAsset, address?: string) {
  const rows = db.prepare(`SELECT address, directory, wallet_index, network FROM earning_wallets
    WHERE ${scope} AND ${address === undefined ? 'selected=1' : 'address=?'} LIMIT 2`)
    .all(profile.origin, profile.accountId, profile.id, asset, ...(address === undefined ? [] : [address]));
  if (rows.length === 0) return undefined;
  if (rows.length !== 1) throw unavailable();
  const row = rows[0]!;
  const wallet = { asset, address: row.address, directory: row.directory, index: row.wallet_index, network: row.network } as EarningWallet;
  // Keep an unavailable wallet identifiable so the operator can replace it.
  checkWallet(wallet);
  return wallet;
}

type SelectionReview = {
  payer: WalletSelection | undefined;
  selected: EarningWallet | undefined;
  destination: {
    wallet: EarningWallet;
    native: {atto?: MarketplaceWalletSetupSnapshot; nano?: NanoWalletConfiguration};
    receive: boolean;
    access: {explicitReceiveGrant: boolean};
  };
};

export async function saveEarningWallet({home, profile}: {home:string; profile:MarketplaceProfile}, review: SelectionReview,
  {enabled, terminalConfirmed}: {enabled: boolean; terminalConfirmed: true}): Promise<void> {
  requireSetupTerminal();
  if (terminalConfirmed !== true || typeof enabled !== 'boolean') throw new ProfileError('TERMINAL_REQUIRED', 'Confirm receive access in the local terminal.');
  const {wallet, native, receive, access} = review.destination;
  checkWallet(wallet);
  assertWalletDirectory(wallet.directory);
  const { asset, directory, index, address, network } = wallet;
  const grant = { directory, index, address, network, enabled, terminalConfirmed };
  const key = [profile.origin, profile.accountId, profile.id, asset];
  // Acquire the native lock before the profile transaction, as in ordinary wallet setup.
  // Commit the selection first so a profile failure can never leave a new grant behind.
  function saveSelection() {
    const db = MarketplaceProfileStore.openWalletPreferences(home, false)!;
    try {
      restrictPreferencesAccess(db, 'earning_wallets');
      db.exec('BEGIN IMMEDIATE');
      // BEGIN IMMEDIATE excludes another terminal changing either selection until commit.
      const exists = hasTable(db);
      const selected = exists ? earningFrom(db,profile,asset) : undefined;
      if (!isDeepStrictEqual(review.selected, selected)
        || !isDeepStrictEqual(review.payer, walletMetadataFrom(db))
        || (!enabled && (!exists || !isDeepStrictEqual(wallet, earningFrom(db,profile,asset,address))))) {
        throw new ProfileError('WALLET_CONFIGURATION_CHANGED', 'The wallet selection changed during approval. Review it again.');
      }
      // Keep previous addresses reachable for frozen work. Revoking a historical
      // grant must not select that wallet again.
      if (enabled) {
        if (!exists) db.exec(schema);
        else db.prepare(`UPDATE earning_wallets SET selected=0 WHERE ${scope} AND selected=1`).run(...key);
        db.prepare(`INSERT OR REPLACE INTO earning_wallets
          (origin,account_id,profile_id,asset,address,directory,wallet_index,network,selected)
          VALUES(?,?,?,?,?,?,?,?,1)`).run(...key, address, directory, index, network);
      }
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally { db.close(); }
  }

  const selectionOnly = enabled && receive;
  if (asset === 'ATTO' && native.atto) {
    if (selectionOnly) {
      await withUnchangedMarketplaceWalletSetup({...grant,expected:native.atto}, async () => saveSelection());
    } else await setMarketplaceReceiveGrant({...grant,expected:native.atto}, saveSelection);
  } else if (asset === 'XNO' && native.nano) {
    if (selectionOnly) {
      const current = loadConfiguration(directory);
      if (!isDeepStrictEqual(current,native.nano)) throw unavailable();
      withNanoReceivePermission(directory,current,allowed => {
        if (!allowed) throw unavailable();
        saveSelection();
      });
    } else {
      setNanoReceiveGrant({...grant,expected:{config:native.nano,receive,explicit:access.explicitReceiveGrant}}, saveSelection);
    }
  } else throw unavailable();
}

// Only public selection data crosses stdio. The agent supplies neither a path nor an index.
const pin = z.strictObject({
  asset: z.enum(['ATTO', 'XNO']), address: z.string().optional(), index: z.number().int().optional(), network: z.string().optional(),
  origin: z.string(), audience: z.string(),
});

export function earningWalletEnvironment(env: NodeJS.ProcessEnv, profile: MarketplaceProfile,
  asset: WalletAsset, address?: string): NodeJS.ProcessEnv {
  const home = env.MARKETPLACE_MCP_HOME;
  if (!home) throw unavailable();
  const wallet = readEarningWallet(home, profile, asset, address);
  const selected = { ...env };
  if (wallet) {
    assertWalletDirectory(wallet.directory);
    selected[asset === 'ATTO' ? 'MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR' : 'MARKETPLACE_MCP_NANO_WALLET_DATA_DIR'] = wallet.directory;
  }
  selected.MARKETPLACE_MCP_EARNING_WALLET = JSON.stringify({
    asset, origin: profile.origin, audience: profile.audience,
    address: wallet?.address ?? address, index: wallet?.index, network: wallet?.network,
  });
  return selected;
}

export function earningTarget(env: NodeJS.ProcessEnv, asset: WalletAsset): z.infer<typeof pin> | undefined {
  const saved = env.MARKETPLACE_MCP_EARNING_WALLET;
  if (saved === undefined) return undefined;
  try {
    const target = pin.parse(JSON.parse(saved));
    if (target.asset !== asset || (target.index === undefined) !== (target.network === undefined)
      || (target.index !== undefined && !target.address)) throw unavailable();
    return target;
  } catch { throw unavailable(); }
}

export function matchesNanoTarget(config: NanoWalletConfiguration, target: Omit<z.infer<typeof pin>, 'asset'>) {
  return config.origin === target.origin && config.audience === target.audience
    && (target.address === undefined || config.sourceAddress === target.address)
    && (target.index === undefined || (config.derivationIndex === target.index && config.network === target.network));
}

export function requireBundledHost(env: NodeJS.ProcessEnv) {
  if (env.MARKETPLACE_MCP_WALLET_HOST_COMMAND) throw new ProfileError('WALLET_SETUP_REQUIRED',
    'Earnings require the bundled wallet host to verify the selected recipient. Use a separate local session without MARKETPLACE_MCP_WALLET_HOST_COMMAND.');
}

export function checkEarningOperation(env: NodeJS.ProcessEnv, request: WalletRequest) {
  const target = earningTarget(env, request.asset);
  if (target) requireBundledHost(env);
  if (target && !['identity.list', 'balance.get', 'receivable.list', 'receive'].includes(request.operation)) {
    throw new ProfileError('PERMISSION_DENIED', 'The earnings wallet supports only account reads and receiving.');
  }
  return target;
}
