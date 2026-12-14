import { AttoOpenBlock, AttoReceiveBlock, AttoSendBlock, AttoTransaction } from '@attocash/commons-core';
import { walletSettingsSchema } from '../application/operations.js';
import { AttoError } from '../domain/errors.js';
import { NodeReader } from '../network/reader.js';
import { withReceivingState } from './receiving-status.js';

const receiptSettings = walletSettingsSchema.pick({ network: true, nodeUrl: true, nodeBatchSize: true });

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
function receiptSource({ directory, index, address, network, sendHash }: Omit<ReceiptInput,'amountAtomic' | 'sendHash'> & {sendHash?:string}) {
  return withReceivingState(directory, (state, _identity, addresses) => {
    const parsed = receiptSettings.safeParse(state.get('settings'));
    if (!parsed.success || `atto:${parsed.data.network.toLowerCase()}` !== network
      || !addresses.some(item => item.index === index && item.address === address)) return;
    const settings = parsed.data;
    const hint = sendHash ? state.get<{ blockHash: string }>(`receive.${settings.network}.${sendHash}`) : undefined;
    return { reader: new NodeReader(settings), candidate: hint?.blockHash };
  });
}

/** Recipient reads never initialize an application, migrate a wallet or touch a journal. */
export async function readMarketplaceAttoAccount(input: Pick<ReceiptInput,'directory' | 'address' | 'index' | 'network'>,
  operation: 'balance.get' | 'receivable.list', limit = 50) {
  const source = receiptSource(input);
  if (!source) throw new AttoError('WALLET_SETUP_REQUIRED', 'Review the earnings account in the local terminal.');
  const { address, index } = input;
  if (operation === 'receivable.list') {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new AttoError('INVALID_REQUEST', 'Invalid receivable limit.');
    return source.reader.list({event:'receivable', addresses:[address], limit});
  }
  const account = await source.reader.account(address);
  if (account && (account.address.value !== address || account.network.name !== source.reader.settings.network)) {
    throw new AttoError('INVALID_NODE_RESPONSE', 'The node returned an unexpected account.');
  }
  return {balances:[{address, index, balance:{raw:account?.balance.toString() ?? '0'}}]};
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
