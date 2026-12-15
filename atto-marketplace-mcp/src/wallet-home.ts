import { join, resolve } from 'node:path';
import { validateWalletPath } from './private-directory.js';
import { assertWalletDirectory } from './profile-store.js';
import { readWalletMetadata, readWalletSelection, type WalletSelection } from './wallet-preferences.js';

export { defaultMarketplaceHome } from './defaults.js';

/** One dedicated native wallet tree per Marketplace MCP home. Explicit paths opt into sharing. */
export function managedWalletEnvironment(home: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const root = resolve(home);
  const selected = walletEnvironmentFrom(root, env, readWalletSelection(root));
  for (const directory of [selected.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR, selected.MARKETPLACE_MCP_NANO_WALLET_DATA_DIR,
    selected.MARKETPLACE_MCP_NANO_CONTROLLER_DATA_DIR]) assertWalletDirectory(directory!, true);
  return selected;
}

/** Resolve roles from metadata. Each operation opens only its required wallets. */
export function walletEnvironment(home: string, env: NodeJS.ProcessEnv) {
  const root = resolve(home);
  return walletEnvironmentFrom(root, env, readWalletMetadata(root));
}

export function walletEnvironmentFrom(root: string, env: NodeJS.ProcessEnv, saved: WalletSelection | undefined): NodeJS.ProcessEnv {
  validateWalletPath(root);
  const nanoDirectory = env.MARKETPLACE_MCP_NANO_WALLET_DATA_DIR ?? saved?.nanoDirectory ?? join(root, 'wallets', 'nano');
  const paths = {
    MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR: env.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR ?? saved?.attoDirectory ?? join(root, 'wallets', 'atto'),
    MARKETPLACE_MCP_NANO_WALLET_DATA_DIR: nanoDirectory,
    MARKETPLACE_MCP_NANO_CONTROLLER_DATA_DIR: env.MARKETPLACE_MCP_NANO_CONTROLLER_DATA_DIR ?? saved?.nanoControllerDirectory ?? nanoDirectory,
  };
  for (const directory of Object.values(paths)) validateWalletPath(directory);
  return { ...env, ...paths, MARKETPLACE_MCP_HOME: root };
}
