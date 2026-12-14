import {inspectMarketplaceWalletSetup,withUnchangedMarketplaceWalletSetup,marketplacePaymentsUsable} from '@attocash/cli/internal-marketplace';
import { defaultMarketplaceHome, walletEnvironment } from './wallet-home.js';
import { earningTarget } from './earning-wallet.js';
import { readWalletMetadata, saveWalletSelection, type WalletSelection, type AttoWalletAccess } from './wallet-preferences.js';
import { ProfileError } from './profile-store.js';
import {ensurePrivateDirectory} from './private-directory.js';
import { requireSetupTerminal, terminalPrompt, yesNo, type Prompt } from './terminal-input.js';
import { takeJsonFlag, terminalFields, terminalText, writeTerminalResult } from './terminal-output.js';

interface AttoStatus {
  initialized: boolean;
  identity: { fingerprint: string } | null;
  settings: { network: string };
  addresses: { index: number; address: string }[];
  mcpAccess: string;
  pool: { indexes: number[] };
  receiveIndexes?: number[];
  resetPending?: boolean;
}

function statusValue(value: unknown): AttoStatus {
  const status = value as AttoStatus;
  if (!status?.initialized || status.resetPending || !status.identity || typeof status.identity.fingerprint !== 'string'
    || !status.settings || !['LIVE','BETA','DEV','LOCAL'].includes(status.settings.network)
    || !Array.isArray(status.addresses) || !Array.isArray(status.pool?.indexes)
    || (status.receiveIndexes !== undefined && !Array.isArray(status.receiveIndexes))
    || !['read-only','spend'].includes(status.mcpAccess)) throw setupRequired();
  return status;
}

export function selectedAttoWallet(env: NodeJS.ProcessEnv, value: unknown): {
  address: string; index: number; network: string;
  permissions: { externalTransfers: boolean; receive: boolean };
} {
  const status = statusValue(value);
  const target = earningTarget(env, 'ATTO');
  const selection = env.MARKETPLACE_MCP_HOME ? readWalletMetadata(env.MARKETPLACE_MCP_HOME) : undefined;
  const network = `atto:${status.settings.network.toLowerCase()}`;
  const directory = env.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR;
  const payer = payerFor(selection, directory, status.identity!.fingerprint, network);
  const account = target?.index !== undefined ? target : payer;
  if (!account?.address || account.index === undefined || account.network !== network
    || (target?.address !== undefined && target.address !== account.address)
    || !status.addresses.some(row => row.index === account.index && row.address === account.address)) throw setupRequired();
  const { address, index } = account;
  const permissions = attoPermissions(payer, address, index,
    status.mcpAccess === 'spend' && status.pool.indexes.includes(index), status.receiveIndexes);
  return { address, index, network, permissions };
}

function payerFor(selection: WalletSelection | undefined, directory: string | undefined, fingerprint: string, network: string) {
  return selection?.attoDirectory === directory && selection?.attoAccess?.fingerprint === fingerprint
    && selection.attoAccess.network === network ? selection.attoAccess : undefined;
}

function attoPermissions(payer: AttoWalletAccess | undefined, address: string, index: number,
  spend: boolean, receiveIndexes: number[] = []) {
  const externalTransfers = payer?.address === address && payer.index === index && payer.externalTransfers && spend;
  return {externalTransfers, receive:externalTransfers || receiveIndexes.includes(index)};
}

/** The earnings target may be a saved payer even when an environment override selects a different wallet for sends. */
export function reviewedAttoPermissions(selection: WalletSelection | undefined,
  native: Awaited<ReturnType<typeof inspectMarketplaceWalletSetup>>) {
  const payer = payerFor(selection, native.directory, native.fingerprint, native.network);
  return attoPermissions(payer, native.address, native.index, marketplacePaymentsUsable(native), native.receiveIndexes);
}

/** Terminal-owned purpose grants narrow the existing CLI authority without replacing it. */
export async function approveAttoWalletAccess(options: {
  home: string; directory: string; index: number; prompt?: Prompt;
  grants?: { externalTransfers: boolean };
  json?: boolean;
}): Promise<void> {
  requireSetupTerminal();
  const prompt = options.prompt ?? terminalPrompt;
  const beforeSelection = readWalletMetadata(options.home);
  const before = await inspectMarketplaceWalletSetup({directory:options.directory,index:options.index});
  const previous = beforeSelection?.attoDirectory === options.directory
    && beforeSelection.attoAccess?.fingerprint === before.fingerprint
    && beforeSelection.attoAccess.index === options.index
    && beforeSelection.attoAccess.network === before.network ? beforeSelection.attoAccess : undefined;
  const externalTransfers = options.grants?.externalTransfers
    ?? await yesNo(prompt, 'Allow external Atto transfers from this wallet', previous?.externalTransfers ?? false);
  if(externalTransfers&&!marketplacePaymentsUsable(before))throw new ProfileError('WALLET_SETUP_REQUIRED','Payment access requires native spend access and the selected account in the payment pool. Run wallet setup first.');
  const access: AttoWalletAccess = { address: before.address, index: before.index,
    network: before.network, fingerprint: before.fingerprint, externalTransfers };
  const review = {directory: options.directory, ...access, limits:before.formattedLimits};
  process.stderr.write(`${options.json ? JSON.stringify(review, null, 2) : terminalFields({wallet:before.address,index:before.index,network:before.network,externalTransfers,limits:before.formattedLimits})}\n`
    + 'Marketplace grants narrow this wallet’s existing CLI permissions and shared spending limits.\n'
    + (externalTransfers?'Enable payments for this selected wallet and account within these saved limits.\n':''));
  if (await prompt('Type APPROVE to save this Marketplace wallet access: ') !== 'APPROVE') {
    throw new ProfileError('APPROVAL_DECLINED', 'Marketplace wallet access approval was declined.');
  }
  requireSetupTerminal();
  await withUnchangedMarketplaceWalletSetup({directory:before.directory,index:before.index,expected:before,terminalConfirmed:true},
    ()=>saveWalletSelection(options.home,{attoDirectory:options.directory,attoAccess:access},{expected:beforeSelection}));
}

export async function runAttoWalletAccessCommand(argv: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const output = takeJsonFlag(argv);
  argv = output.argv;
  const command = argv[0];
  const flags = new Set<string>();
  let home: string | undefined;
  let assetSeen = false;
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--asset' && !assetSeen && argv[index + 1] === 'ATTO') { assetSeen = true; index++; continue; }
    if (arg === '--home' && !home && argv[index + 1]) { home = argv[++index]; continue; }
    if (command === 'policy' && ['--allow-external-transfers'].includes(arg ?? '') && !flags.has(arg!)) { flags.add(arg!); continue; }
    throw setupRequired();
  }
  if (!assetSeen) throw setupRequired();
  const selected = walletEnvironment(home ?? env.MARKETPLACE_MCP_HOME ?? defaultMarketplaceHome(env), env);
  const selection = readWalletMetadata(selected.MARKETPLACE_MCP_HOME!);
  if (!selection?.attoAccess || selection.attoDirectory !== selected.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR) throw setupRequired();
  if (command === 'policy') {
    await approveAttoWalletAccess({ home: selected.MARKETPLACE_MCP_HOME!,
      directory: selection.attoDirectory!, index: selection.attoAccess.index,
      grants: { externalTransfers: flags.has('--allow-external-transfers') }, json: output.json });
  } else if (command !== 'status') throw setupRequired();
  const { callWallet } = await import('./wallet-process.js');
  writeTerminalResult(await callWallet(selected, {asset: 'ATTO', operation: 'identity.list', input: {}}), output.json);
}

function setupRequired(): ProfileError {
  return new ProfileError('WALLET_SETUP_REQUIRED', 'Configure the selected Atto account and Marketplace wallet permissions in the local terminal.');
}
