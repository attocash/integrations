import { walletSettingsSchema } from '../application/operations.js';
import { AttoError } from '../domain/errors.js';
import { NodeReader } from '../network/reader.js';
import { inspectCredit, readTransfer } from '../network/receipt.js';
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
    const transfer = await readTransfer(reader, sendHash, deadline);
    if (!transfer || transfer.receiverAddress !== address || transfer.amount.raw !== amountAtomic) return unknown;
    const credit = await inspectCredit(reader, transfer, account, deadline, { journalHint: candidate });
    return { ...credit, balanceAtomic };
  } catch { /* Missing native evidence leaves the independent account balance available. */ }
  return unknown;
}
