import { type AttoBlock, AttoOpenBlock, AttoReceiveBlock, AttoSeed, AttoSendBlock, AttoTransaction } from '@attocash/commons-core';
import { parseAddress } from '../domain/address.js';
import { amountOutput, amountRaw } from '../domain/amount.js';
import { AttoError } from '../domain/errors.js';
import { NodeReader, publicModel } from '../network/reader.js';
import type { StateStore } from '../storage/state.js';
import { publishTransaction, signingWallet } from './signing.js';
import type { ReceiveRequest, WalletAddress, WalletSettings } from './types.js';
import type { WalletWork } from './work.js';

interface ReceiveRecord {
  hash: string;
  index: number;
  blockHash: string;
  sourceAddress?: string;
  network?: string;
  amountAtomic?: string;
  transactionJson?: string;
  result?: unknown;
}

function matchesReceive(block: AttoBlock, address: string, network: string, hash: string): boolean {
  return (block instanceof AttoOpenBlock || block instanceof AttoReceiveBlock)
    && block.address.value === address && block.network.name === network && block.sendHash.toString() === hash;
}

/** Owns receive candidates, recovery, and the account fence shared with payments. */
export class WalletReceiver {
  constructor(private readonly context: {
    store: StateStore;
    settings: () => WalletSettings;
    address: (index: number, requireActive?: boolean) => WalletAddress;
    reader: () => NodeReader;
    seed: () => Promise<AttoSeed>;
    requireReceive: (index: number, representative?: string, block?: AttoBlock) => void;
    requireAccountAvailable: (index: number) => void;
    work: WalletWork;
    receivingAllowed: () => boolean;
    internalMarketplaceReceiveSafety: boolean;
  }) {}

  private result(transaction: AttoTransaction, status = 'published') {
    return { status, hash: transaction.hash.toString(), transaction: publicModel(transaction) };
  }

  requireReceivesResolved(indexes: number[], allowedHash?: string): void {
    if (!this.context.internalMarketplaceReceiveSafety) return;
    const prefix = `receive.${this.context.settings().network}.`;
    for (const { key, value } of this.context.store.entries<ReceiveRecord>(prefix)) {
      if (!value || !Number.isSafeInteger(value.index) || value.index < 0 || value.index > 0x7fff_ffff
        || !/^[A-F0-9]{64}$/.test(value.hash) || !/^[A-F0-9]{64}$/.test(value.blockHash) || key !== `${prefix}${value.hash}`) {
        throw new AttoError('INVALID_STATE', 'The saved receive candidate is invalid. Preserve and restore its original wallet state.');
      }
      if (indexes.includes(value.index) && !value.result && value.hash !== allowedHash) {
        throw new AttoError('SOURCE_FENCED', 'Recover the original pending RECEIVE before creating another native operation.');
      }
    }
  }

  private privateReceiveBinding(record: ReceiveRecord, index: number, hash: string) {
    const network = this.context.settings().network;
    const address = this.context.address(index).address;
    const hasPrivateBinding = record.sourceAddress !== undefined || record.network !== undefined || record.transactionJson !== undefined;
    if (record.hash !== hash || record.index !== index || !/^[A-F0-9]{64}$/.test(record.blockHash)
      || hasPrivateBinding && (record.sourceAddress !== address || record.network !== network)) {
      throw new AttoError('INVALID_STATE', 'The saved receive candidate does not match this wallet account and network.');
    }
    return { hash: record.blockHash, index, sendHash: hash, sourceAddress: address, network };
  }

  /** A local signature authorizes observation only. It is never evidence of publication. */
  private async recoverPrivateReceive(key: string, prior: ReceiveRecord, index: number, hash: string) {
    const binding = this.privateReceiveBinding(prior, index, hash);
    const savedAmount = this.savedReceiveAmount(prior);
    const mismatch = () => new AttoError('TRANSACTION_MISMATCH', 'The transaction does not match the original receive candidate.');
    const validate = async (transaction: AttoTransaction) => {
      if (transaction.hash.toString() !== prior.blockHash || !matchesReceive(transaction.block, binding.sourceAddress, binding.network, hash)
        || !await transaction.isValid()) throw mismatch();
    };
    let candidate: AttoTransaction | undefined;
    if (prior.transactionJson !== undefined) {
      try { candidate = AttoTransaction.fromJson(prior.transactionJson); }
      catch { throw mismatch(); }
      if (candidate.toJson() !== prior.transactionJson || savedAmount === undefined) throw mismatch();
      await validate(candidate);
    }
    let transaction: AttoTransaction | null;
    if (prior.result) {
      const result = prior.result as { hash?: unknown; transaction?: unknown };
      if (typeof result.hash !== 'string' || result.hash.toUpperCase() !== prior.blockHash) throw mismatch();
      try { transaction = AttoTransaction.fromJson(JSON.stringify(result.transaction)); }
      catch { throw mismatch(); }
    } else {
      const reader = this.context.reader();
      try {
        transaction = await reader.transaction(prior.blockHash);
        // Only the original Marketplace path can reauthorize a retained broadcast.
        // Another receiver must never sign a replacement or bypass the host grant.
        if (!transaction && candidate && this.context.internalMarketplaceReceiveSafety) {
          const block = candidate.block;
          const current = await reader.account(binding.sourceAddress);
          const extendsFrontier = block instanceof AttoOpenBlock ? !current
            : block instanceof AttoReceiveBlock && current?.address.value === binding.sourceAddress
              && current.network.name === binding.network && current.lastTransactionHash.toString() === block.previous.toString();
          if (extendsFrontier && BigInt(block.balance.toString()) - BigInt(current?.balance.toString() ?? '0') === BigInt(savedAmount!)) {
            await publishTransaction(candidate, this.context.settings(), () => this.context.store.withWalletLock(async () => {
              this.context.requireReceive(index, undefined, block);
              this.context.requireAccountAvailable(index);
              if (this.context.settings().network !== binding.network || this.context.address(index).address !== binding.sourceAddress) throw mismatch();
            }));
            transaction = candidate;
          }
        }
      } catch {
        // Unavailable evidence, withdrawn authority and uncertain publication all preserve the candidate.
        transaction = null;
      }
    }
    if (transaction) await validate(transaction);
    const amount = savedAmount ?? await this.recoverReceiveAmount(hash, binding.sourceAddress);
    if (!transaction) return { status: 'unknown', ...binding, amountAtomic: amount };
    if (prior.result) {
      return (prior.result as { amount?: unknown }).amount === undefined
        ? { ...(prior.result as Record<string, unknown>), amount: amountOutput(amount) } : prior.result;
    }
    const result = { ...this.result(transaction, 'received'), index, amount: amountOutput(amount) };
    this.context.store.set(key, { ...prior, result });
    return result;
  }

  private savedReceiveAmount(record: ReceiveRecord): string | undefined {
    const checked = (value: unknown): string => {
      try {
        if (typeof value !== 'string' || amountRaw(value, 'RAW') !== value) throw new Error();
        return value;
      } catch { throw new AttoError('INVALID_STATE', 'The saved receive amount is invalid.'); }
    };
    const candidate = record.amountAtomic === undefined ? undefined : checked(record.amountAtomic);
    let completed: string | undefined;
    if (record.result !== undefined) {
      if (!record.result || typeof record.result !== 'object' || Array.isArray(record.result)) {
        throw new AttoError('INVALID_STATE', 'The saved receive result is invalid.');
      }
      const amount = (record.result as { amount?: unknown }).amount;
      if (amount !== undefined) {
        if (!amount || typeof amount !== 'object' || Array.isArray(amount)) {
          throw new AttoError('INVALID_STATE', 'The saved receive amount is invalid.');
        }
        completed = checked((amount as { raw?: unknown }).raw);
      }
    }
    if (candidate !== undefined && completed !== undefined && candidate !== completed) {
      throw new AttoError('INVALID_STATE', 'The saved receive amounts disagree.');
    }
    return candidate ?? completed;
  }

  /** Older standalone records retain their shape; signed SEND history supplies missing metadata. */
  private async recoverReceiveAmount(hash: string, address: string): Promise<string> {
    const unavailable = () => new AttoError('RECEIVE_RECOVERY_UNAVAILABLE',
      'The original SEND amount is unavailable. Retry receive with the same incoming SEND hash; its candidate is unchanged.');
    let source: AttoTransaction | null;
    try { source = await this.context.reader().transaction(hash); }
    catch (error) {
      if (error instanceof AttoError && error.code === 'INVALID_NODE_RESPONSE') {
        throw new AttoError('TRANSACTION_MISMATCH', 'The original SEND history is invalid.');
      }
      if (error instanceof AttoError && ['NODE_UNAVAILABLE', 'NODE_TIMEOUT', 'NODE_HTTP_ERROR', 'CANCELLED'].includes(error.code)) {
        throw unavailable();
      }
      throw error;
    }
    if (!source) throw unavailable();
    const block = source.block;
    if (source.hash.toString() !== hash || !await source.isValid() || !(block instanceof AttoSendBlock)
      || block.network.name !== this.context.settings().network || block.receiverAddress.value !== address) {
      throw new AttoError('TRANSACTION_MISMATCH', 'The original SEND does not match this receive.');
    }
    return amountRaw(block.amount.toString(), 'RAW');
  }

  async receive(request: ReceiveRequest, automatic = false) {
    if (automatic && !this.context.receivingAllowed()) throw new AttoError('AUTO_RECEIVE_DISABLED', 'Automatic receiving is stopping.');
    const index = request.index ?? 0;
    const operation = async () => {
      const hash = request.hash.toUpperCase();
      const privateReceive = this.context.internalMarketplaceReceiveSafety;
      const { network, key, prior } = await this.context.store.withWalletLock(async () => {
        const network = this.context.settings().network;
        const key = `receive.${network}.${hash}`;
        const prior = this.context.store.get<ReceiveRecord>(key);
        // Only a retained private candidate can be reconciled after revoke. Standalone and
        // legacy journals keep their original approval requirements.
        const observation = privateReceive && prior?.index === index && prior.hash === hash
          && typeof prior.transactionJson === 'string' && request.representative === undefined;
        if (!observation) this.context.requireReceive(index, request.representative);
        this.context.requireAccountAvailable(index);
        this.requireReceivesResolved([index], hash);
        return { network, key, prior };
      });
      if (automatic && !this.context.settings().autoReceive) throw new AttoError('AUTO_RECEIVE_DISABLED', 'Automatic receiving is disabled.');
      const address = this.context.address(index, automatic);
      if (prior && prior.index !== index) throw new AttoError('WRONG_RECEIVER', 'This receivable belongs to a different address.');
      if (prior && (privateReceive || prior.transactionJson !== undefined)) return this.recoverPrivateReceive(key, prior, index, hash);
      if (prior?.result) return prior.result;
      if (prior) {
        const transaction = await this.context.reader().transaction(prior.blockHash);
        if (transaction && transaction.hash.toString() === prior.blockHash && await transaction.isValid()) {
          const result = this.result(transaction, 'received');
          this.context.store.set(key, { ...prior, result });
          this.context.work.prepareConfirmed(transaction.block);
          return result;
        }
        // Refresh pending state below: an unconsumed send permits retrying receive
        // against the current frontier without risking a second debit.
      }
      const receivable = await this.context.reader().findPendingReceivable(address.address, hash, { throwOnTimeout: true });
      if (!receivable) throw new AttoError('RECEIVABLE_NOT_PENDING', 'The payment is not pending for this address; it may already have been received.');
      if (receivable.receiverAddress.value !== address.address) throw new AttoError('WRONG_RECEIVER', 'The payment belongs to a different address.');
      const checkAutomatic = () => {
        if (!automatic) return;
        const settings = this.context.settings();
        if (!this.context.receivingAllowed() || !settings.autoReceive) throw new AttoError('AUTO_RECEIVE_DISABLED', 'Automatic receiving is disabled.');
        this.context.address(index, true);
        if (BigInt(receivable.amount.toString()) < BigInt(settings.minReceiveRaw)) {
          throw new AttoError('RECEIVABLE_BELOW_MINIMUM', 'The payment is below the current automatic receiving minimum.');
        }
      };
      checkAutomatic();
      const checkReceive = (block: AttoBlock) => {
        this.context.requireReceive(index, request.representative, block);
        this.context.requireAccountAvailable(index);
        checkAutomatic();
        if (!matchesReceive(block, address.address, network, hash) || network !== this.context.settings().network) {
          throw new AttoError('TRANSACTION_MISMATCH', 'The transaction does not match the requested receive.');
        }
      };
      const record = (transaction: AttoTransaction): ReceiveRecord => ({
        hash, index, blockHash: transaction.hash.toString(),
        ...(privateReceive ? { sourceAddress: address.address, network, amountAtomic: receivable.amount.toString(),
          transactionJson: transaction.toJson() } : {}),
      });
      const seed = await this.context.seed();
      let wallet: Awaited<ReturnType<typeof signingWallet>>['wallet'] | undefined;
      try {
        const execution = await signingWallet(seed, index, this.context.settings(), checkReceive,
          this.context.work.worker(), undefined, transaction => this.context.store.withWalletLock(async () => {
            // All receivers share this journal. Failed work cannot have published a transaction.
            checkReceive(transaction.block);
            this.context.store.set(key, record(transaction));
          }), sign => this.context.store.withWalletLock(sign));
        wallet = execution.wallet;
        const transaction = await wallet.receive(receivable, parseAddress(request.representative ?? this.context.settings().representative), null);
        const result = { ...this.result(transaction, 'received'), index, amount: amountOutput(receivable.amount.toString()) };
        this.context.store.set(key, { ...record(transaction), result });
        this.context.work.prepareConfirmed(transaction.block);
        return result;
      } catch (error) {
        if (privateReceive) {
          const candidate = this.context.store.get<ReceiveRecord>(key);
          if (candidate && !candidate.result) {
            const binding = this.privateReceiveBinding(candidate, index, hash);
            const amount = this.savedReceiveAmount(candidate) ?? await this.recoverReceiveAmount(hash, address.address);
            return { status: 'unknown', ...binding, amountAtomic: amount };
          }
        }
        throw error;
      } finally { wallet?.close(); seed.value.fill(0); }
    };
    if (!automatic) return this.context.store.withAccountLocks([index], operation);
    // A busy account must not stall receiving for the rest of the wallet or
    // prevent this session from stopping. The receiver will retry this item.
    const release = this.context.store.tryAccountLocks([index]);
    if (!release) throw new AttoError('WALLET_BUSY', 'This account is busy. Automatic receiving will retry it.');
    try { return await operation(); }
    finally { release(); }
  }

  async receiveAll(input: { index?: number; limit?: number; timeoutMs?: number; representative?: string }) {
    const index = input.index ?? 0;
    const address = this.context.address(index).address;
    const list = await this.context.reader().list({ event: 'receivable', addresses: [address], limit: input.limit ?? 100, timeoutMs: input.timeoutMs ?? 2000 });
    const results: unknown[] = [];
    for (const item of list.items) {
      results.push(await this.receive({ index, hash: (item as { hash: string }).hash, representative: input.representative }));
    }
    return { results, timedOut: list.timedOut, ...(list.limitReached ? { limitReached: true } : {}) };
  }

}
