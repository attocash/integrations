import { isAbsolute, join } from 'node:path';
import { AttoOpenBlock, AttoReceiveBlock, AttoSendBlock, AttoTransaction } from '@attocash/commons-core';
import { parseOperation } from '../application/operations.js';
import { parseAddress } from '../domain/address.js';
import { NodeReader } from '../network/reader.js';
import { assertPrivatePermissionsBatch } from '../storage/private-permissions.js';
import { openReadOnlyState, STATE_SCHEMA_VERSION } from '../storage/state.js';
import type { WalletAddress, WalletSettings } from '../wallet/types.js';

interface ReceiptInput {
  directory: string;
  index: number;
  address: string;
  network: string;
  sendHash: string;
  amountAtomic: string;
}

interface Receipt {
  state: 'CREDITED' | 'PENDING_RECEIPT' | 'UNKNOWN';
  receiveHash?: string;
  balanceAtomic?: string;
}

// Setup is terminal-only and can initialize state. Read just the existing public
// binding and an optional journal hint, releasing SQLite before contacting the node.
function receiptSource({ directory, index, address, network, sendHash }: ReceiptInput) {
  if (!isAbsolute(directory)) return;
  assertPrivatePermissionsBatch([
    { path: directory, kind: 'directory' },
    ...['lifecycle.sqlite', 'state.sqlite'].map(file => ({ path: join(directory, file), kind: 'file' as const })),
  ]);
  const state = openReadOnlyState(directory, { holdLifecycleLease: true, beginTransaction: true, busyTimeoutMs: 1000 });
  try {
    if (state.userVersion !== STATE_SCHEMA_VERSION || state.get('wallet.reset') || !state.get('identity')) return;
    const settings = parseOperation('wallet_configure', state.get('settings')) as unknown as WalletSettings;
    const selected = state.get<WalletAddress[]>('addresses')?.find(item => item.index === index);
    if (!settings.nodeUrl || !settings.network || `atto:${settings.network.toLowerCase()}` !== network ||
        selected?.address !== address || parseAddress(address).publicKey.toString() !== selected.publicKey.toUpperCase()) return;
    const hint = state.get<{ blockHash: string }>(`receive.${settings.network}.${sendHash}`);
    return { reader: new NodeReader(settings), candidate: hint?.blockHash };
  } finally { state.close(); }
}

function linked(transaction: AttoTransaction, input: ReceiptInput): boolean {
  const block = transaction.block;
  return (block instanceof AttoOpenBlock || block instanceof AttoReceiveBlock) &&
    block.address.value === input.address && block.sendHash.toString() === input.sendHash;
}

async function recentReceipt(reader: NodeReader, input: ReceiptInput, height: bigint, deadline: AbortSignal) {
  const limit = 100n;
  const from = height > limit ? height - limit + 1n : 1n;
  const done = new AbortController();
  let remaining = height - from + 1n;
  let match: AttoTransaction | undefined;
  await reader.stream({
    event: 'transaction', addresses: [input.address], fromHeight: String(from), toHeight: String(height),
  }, transaction => {
    if (transaction instanceof AttoTransaction && linked(transaction, input)) match = transaction;
    if (match || --remaining === 0n) done.abort();
  }, AbortSignal.any([deadline, done.signal, AbortSignal.timeout(3000)]));
  return match;
}

async function confirmedAmount(reader: NodeReader, receipt: AttoTransaction, deadline: AbortSignal) {
  const { block } = receipt;
  if (block.network.name !== reader.settings.network || !await receipt.isValid()) return;
  if (block instanceof AttoOpenBlock) return block.balance.toString();
  if (!(block instanceof AttoReceiveBlock)) return;
  const previous = await reader.transaction(block.previous.toString(), deadline);
  if (!previous || previous.hash.toString() !== block.previous.toString() || previous.address.value !== receipt.address.value ||
      previous.block.network.name !== reader.settings.network || BigInt(String(previous.height)) + 1n !== BigInt(String(receipt.height)) ||
      !await previous.isValid()) return;
  return String(BigInt(block.balance.toString()) - BigInt(previous.block.balance.toString()));
}

/** Only an observed native OPEN/RECEIVE can establish a historical credit. */
export async function inspectMarketplaceAttoReceipt(input: ReceiptInput): Promise<Receipt> {
  const unknown: Receipt = { state: 'UNKNOWN' };
  const source = receiptSource(input);
  if (!source) return unknown;
  const { reader, candidate } = source;
  const { address, sendHash, amountAtomic } = input;
  const deadline = AbortSignal.timeout(10_000);
  const account = await reader.account(address, deadline);
  if (account && (account.address.value !== address || account.network.name !== reader.settings.network)) return unknown;
  const balanceAtomic = account?.balance.toString() ?? '0';
  unknown.balanceAtomic = balanceAtomic;
  try {
    const send = await reader.transaction(sendHash, deadline);
    if (!send || send.hash.toString() !== sendHash || !(send.block instanceof AttoSendBlock) ||
        send.block.receiverAddress.value !== address || send.block.network.name !== reader.settings.network ||
        send.block.amount.toString() !== amountAtomic || !await send.isValid()) return unknown;
    if (account) {
      const height = BigInt(String(account.height));
      const saved = candidate ? await reader.transaction(candidate, deadline) : null;
      const receipt = saved && saved.hash.toString() === candidate && linked(saved, input)
        ? saved : await recentReceipt(reader, input, height, deadline);
      if (receipt) {
        const receiveHash = receipt.hash.toString();
        const position = BigInt(String(receipt.height));
        if (position > height || (position === height &&
            (receiveHash !== account.lastTransactionHash.toString() || receipt.block.balance.toString() !== balanceAtomic)) ||
            await confirmedAmount(reader, receipt, deadline) !== amountAtomic) return unknown;
        return { state: 'CREDITED', receiveHash, balanceAtomic };
      }
    }
    if (deadline.aborted) return unknown;
    const pending = await reader.findPendingReceivable(address, sendHash, { requireReceiverMatch: true });
    if (pending && pending.network.name === reader.settings.network && pending.address.value === send.address.value &&
        pending.amount.toString() === amountAtomic) return { state: 'PENDING_RECEIPT', balanceAtomic };
  } catch { /* Missing native evidence leaves the independent account balance available. */ }
  return unknown;
}
