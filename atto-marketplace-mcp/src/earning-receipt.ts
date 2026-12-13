import { inspectMarketplaceAttoReceipt } from '@attocash/cli/internal-marketplace';
import { loadConfiguration, NanoRpcClient, rawAmount } from '@attocash/atto-marketplace-nano-adapter';

interface EarningReceipt {
  state: 'CREDITED' | 'PENDING_RECEIPT' | 'UNKNOWN';
  receiveHash?: string;
  balanceAtomic?: string;
}

export async function inspectEarningReceipt(input: {
  asset: 'ATTO' | 'XNO';
  directory: string;
  index: number;
  address: string;
  network: string;
  sendHash: string;
  amountAtomic: string;
}): Promise<EarningReceipt> {
  const unknown: EarningReceipt = { state: 'UNKNOWN' };
  try {
    if (!/^[0-9a-f]{64}$/i.test(input.sendHash) || !/^[1-9][0-9]{0,38}$/.test(input.amountAtomic)) return unknown;
    const sendHash = input.sendHash.toUpperCase();
    if (input.asset === 'ATTO') return await inspectMarketplaceAttoReceipt({ ...input, sendHash });

    const config = loadConfiguration(input.directory, { readOnly: true });
    if (config.network !== input.network || config.sourceAddress !== input.address ||
        config.derivationIndex !== input.index) return unknown;
    const rpc = new NanoRpcClient(config.rpcUrl, config.network);
    await rpc.requirePinnedNetwork();
    const account = await rpc.accountSnapshotOrNotFound(input.address);
    unknown.balanceAtomic = String(account?.confirmedBalance ?? 0n);
    const receipt = await rpc.inspectReceipt(sendHash, input.address, rawAmount(input.amountAtomic));
    if (receipt.state === 'CREDITED' && !account) return unknown;
    return { ...receipt, balanceAtomic: unknown.balanceAtomic };
  } catch {
    // An inaccessible wallet or incomplete native evidence cannot prove settlement.
    return unknown;
  }
}
