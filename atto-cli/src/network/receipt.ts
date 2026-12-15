import { AttoOpenBlock, AttoReceiveBlock, AttoSendBlock, AttoTransaction, type AttoAccount } from '@attocash/commons-core';
import { amountOutput } from '../domain/amount.js';
import type { NodeReader } from './reader.js';

interface Transfer {
  sendHash: string;
  senderAddress: string;
  receiverAddress: string;
  amount: ReturnType<typeof amountOutput>;
}

type Credit = { state: 'CREDITED'; receiveHash: string } | { state: 'PENDING_RECEIPT' | 'UNKNOWN' };

export async function readTransfer(reader: NodeReader, sendHash: string, deadline: AbortSignal): Promise<Transfer | undefined> {
  const send = await reader.transaction(sendHash, deadline);
  if (!send || send.hash.toString() !== sendHash || !(send.block instanceof AttoSendBlock) ||
      send.block.network.name !== reader.settings.network || !await send.isValid()) return;
  return { sendHash, senderAddress: send.address.value, receiverAddress: send.block.receiverAddress.value,
    amount: amountOutput(send.block.amount.toString()) };
}

function linked(transaction: AttoTransaction, input: Transfer): boolean {
  const block = transaction.block;
  return (block instanceof AttoOpenBlock || block instanceof AttoReceiveBlock) &&
    block.address.value === input.receiverAddress && block.sendHash.toString() === input.sendHash;
}

async function recentReceipt(reader: NodeReader, input: Transfer, height: bigint, deadline: AbortSignal) {
  const limit = 100n;
  const from = height > limit ? height - limit + 1n : 1n;
  const done = new AbortController();
  let remaining = height - from + 1n;
  let match: AttoTransaction | undefined;
  await reader.stream({
    event: 'transaction', addresses: [input.receiverAddress], fromHeight: String(from), toHeight: String(height),
  }, transaction => {
    if (transaction instanceof AttoTransaction && linked(transaction, input)) {
      const position = BigInt(String(transaction.height));
      if (position >= from && position <= height) match = transaction;
    }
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

/** Require a matching OPEN/RECEIVE, including its exact balance change. A scan miss proves nothing. */
export async function inspectCredit(reader: NodeReader, transfer: Transfer, account: AttoAccount | null,
  deadline: AbortSignal, options: { receiveHash?: string; journalHint?: string } = {}): Promise<Credit> {
  const { receiverAddress, senderAddress, sendHash, amount } = transfer;
  const unknown = { state: 'UNKNOWN' } as const;
  if (account) {
    if (account.address.value !== receiverAddress || account.network.name !== reader.settings.network) return unknown;
    const height = BigInt(String(account.height));
    const candidate = options.receiveHash ?? options.journalHint;
    const saved = candidate ? await reader.transaction(candidate, deadline) : null;
    let receipt = saved && saved.hash.toString() === candidate && linked(saved, transfer) ? saved : undefined;
    // A user-specified pair must match exactly. A stale local hint may fall back to history.
    if (!receipt && !options.receiveHash) receipt = await recentReceipt(reader, transfer, height, deadline);
    if (receipt) {
      const receiveHash = receipt.hash.toString();
      const position = BigInt(String(receipt.height));
      if (position > height || (position === height &&
          (receiveHash !== account.lastTransactionHash.toString() || receipt.block.balance.toString() !== account.balance.toString())) ||
          await confirmedAmount(reader, receipt, deadline) !== amount.raw) return unknown;
      return { state: 'CREDITED', receiveHash };
    }
  }
  if (deadline.aborted || options.receiveHash) return unknown;
  const pending = await reader.findPendingReceivable(receiverAddress, sendHash, { requireReceiverMatch: true });
  if (pending && pending.network.name === reader.settings.network && pending.address.value === senderAddress &&
      pending.amount.toString() === amount.raw) return { state: 'PENDING_RECEIPT' };
  return unknown;
}

/** Public node reads only. Never open a wallet, consume a receivable or infer payment from a balance. */
export async function readReceipt(reader: NodeReader, hash: string, receiveHash?: string) {
  const sendHash = hash.toUpperCase();
  const deadline = AbortSignal.timeout(10_000);
  let transfer: Transfer | undefined;
  try {
    transfer = await readTransfer(reader, sendHash, deadline);
    if (transfer) {
      const account = await reader.account(transfer.receiverAddress, deadline);
      const credit = await inspectCredit(reader, transfer, account, deadline, { receiveHash: receiveHash?.toUpperCase() });
      return { ...credit, ...transfer };
    }
  } catch { /* Missing evidence leaves the credit unresolved. Preserve a verified SEND if available. */ }
  return { state: 'UNKNOWN' as const, ...(transfer ?? { sendHash }) };
}
