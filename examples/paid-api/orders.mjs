import { randomInt, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AttoAddress, AttoAmount, AttoSendBlock, AttoTransaction, AttoUnit } from '@attocash/commons-core';

// A payer's clock may differ from ours. Commons accepts signed times up to one minute ahead.
const CLOCK_SKEW_MS = 60_000;
// Extra raw units that give each open order its own amount. 1 ATTO is 1,000,000,000 raw.
const MAX_SUFFIX = 9_999;

export class PaymentError extends Error {
  constructor(code, message, { status = 402, retryAfter } = {}) {
    super(message);
    Object.assign(this, { code, status, retryAfter });
  }

  toJSON() {
    return { error: this.code, message: this.message, ...(this.retryAfter ? { retryAfterSeconds: this.retryAfter } : {}) };
  }
}

const pending = () => new PaymentError('payment_pending',
  'The node has not confirmed this hash yet. Repeat the same request. Do not pay again.', { status: 202, retryAfter: 5 });
const nodeUnavailable = () => new PaymentError('node_unavailable',
  'The payment could not be checked. Repeat the same request later. Do not pay again.', { status: 503, retryAfter: 30 });

function atto(raw) {
  const value = BigInt(raw);
  const fraction = (value % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '');
  return `${value / 1_000_000_000n}${fraction ? `.${fraction}` : ''}`;
}

export class PaidOrders {
  #db; #settings; #jobs = new Map();

  constructor({ database = ':memory:', nodeUrl, network = 'LIVE', destination, price, run,
    lifetimeMs = 15 * 60_000, lookupMs = 8_000, now = Date.now, suffix = () => randomInt(1, MAX_SUFFIX + 1) }) {
    this.#settings = { nodeUrl: nodeUrl.replace(/\/$/, ''), network, run, lifetimeMs, lookupMs, now, suffix,
      destination: AttoAddress.parse(destination).value,
      priceRaw: BigInt(AttoAmount.from(AttoUnit.ATTO, price).toString()) };
    this.#db = new DatabaseSync(database);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY, input TEXT NOT NULL,
        network TEXT NOT NULL, destination TEXT NOT NULL, amount_raw TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        hash TEXT, sender TEXT, paid_at INTEGER, result TEXT,
        UNIQUE (network, hash)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS orders_amount ON orders (amount_raw, expires_at);
    `);
  }

  close() { this.#db.close(); }

  /** Saves an order and returns what to pay. Nothing is charged and nothing runs yet. */
  quote(input) {
    const { network, destination, priceRaw, lifetimeMs, now, suffix } = this.#settings;
    const id = randomUUID(), createdAt = now(), expiresAt = createdAt + lifetimeMs;
    // Two orders may share an amount only if no signed time could fit both.
    const insert = this.#db.prepare(`
      INSERT INTO orders (id, input, network, destination, amount_raw, created_at, expires_at)
      SELECT :id, :input, :network, :destination, :amount, :createdAt, :expiresAt
      WHERE NOT EXISTS (SELECT 1 FROM orders WHERE amount_raw = :amount AND expires_at >= :overlap)`);
    for (let attempt = 0; attempt < 50; attempt++) {
      const amount = (priceRaw + BigInt(suffix())).toString();
      const { changes } = insert.run({ id, input: JSON.stringify(input), network, destination, amount, createdAt, expiresAt,
        overlap: createdAt - 2 * CLOCK_SKEW_MS });
      if (changes) return { id, network, destination, amount: atto(amount), unit: 'ATTO', amountRaw: amount, expiresAt: new Date(expiresAt).toISOString() };
    }
    throw new PaymentError('too_many_open_orders', 'Too many unpaid orders are open. Try again in a minute.', { status: 503, retryAfter: 60 });
  }

  /** Returns the result for a paid order. Safe to repeat with the same order and hash. */
  async redeem(id, paymentHash) {
    if (!/^[0-9a-fA-F]{64}$/.test(paymentHash ?? '')) {
      throw new PaymentError('invalid_hash', 'Send the 64-character transaction hash of your payment.', { status: 400 });
    }
    const hash = paymentHash.toUpperCase();
    let order = this.#order(id);
    if (!order.hash) {
      const sender = await this.#checkPayment(order, hash);
      this.#claim(id, hash, sender);
      order = this.#order(id);
    }
    if (order.hash !== hash) throw new PaymentError('order_already_paid', 'Another payment already paid for this order.', { status: 409 });
    return order.result === null ? this.#produce(order) : this.#receipt(order);
  }

  #order(id) {
    const order = this.#db.prepare('SELECT * FROM orders WHERE id = ?').get(String(id ?? ''));
    if (!order) throw new PaymentError('unknown_order', 'No order has this ID.', { status: 404 });
    return order;
  }

  async #checkPayment(order, hash) {
    const { nodeUrl, lookupMs } = this.#settings;
    let response, body;
    try {
      response = await fetch(`${nodeUrl}/transactions/${hash}`, {
        headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(lookupMs),
      });
      body = await response.text();
    } catch (error) {
      // The public node keeps the request open for a hash it does not know.
      throw error.name === 'TimeoutError' ? pending() : nodeUnavailable();
    }
    if (response.status === 404) throw pending();
    if (!response.ok) throw nodeUnavailable();

    let transaction;
    // Pass the raw text to Commons. JSON.parse would round large amounts.
    try { transaction = AttoTransaction.fromJson(body); } catch { throw nodeUnavailable(); }
    // Commons recomputes the hash from the block, so the fields below belong to this hash.
    if (transaction.hash.toString() !== hash) throw nodeUnavailable();

    const { block } = transaction;
    const refuse = (code, message) => { throw new PaymentError(code, message); };
    if (block.network.name !== order.network) refuse('network_mismatch', `This order must be paid on ${order.network}.`);
    if (!(block instanceof AttoSendBlock)) refuse('not_a_send', 'This hash is not a SEND transaction.');
    if (block.receiverAddress.value !== order.destination) refuse('recipient_mismatch', 'This payment went to another address.');
    if (block.amount.toString() !== order.amount_raw) refuse('amount_mismatch', `This order needs exactly ${atto(order.amount_raw)} ATTO.`);
    const signedAt = Number(block.timestamp.toEpochMilliseconds());
    if (signedAt < order.created_at - CLOCK_SKEW_MS || signedAt > order.expires_at + CLOCK_SKEW_MS) {
      refuse('outside_order_window', 'This payment was signed before the order was opened or after it expired. Contact the seller.');
    }
    return block.address.value;
  }

  // The hash is written once per order and once per network, whatever else is running.
  #claim(id, hash, sender) {
    try {
      this.#db.prepare('UPDATE orders SET hash = ?, sender = ?, paid_at = ? WHERE id = ? AND hash IS NULL')
        .run(hash, sender, this.#settings.now(), id);
    } catch (error) {
      if (!/UNIQUE constraint failed/.test(error.message)) throw error;
      throw new PaymentError('payment_already_used', 'This payment already paid for another order.', { status: 409 });
    }
  }

  // Requests that arrive together share one run. A failed run can be repeated without a new payment.
  #produce(order) {
    const running = this.#jobs.get(order.id);
    if (running) return running;
    const job = (async () => {
      let result;
      try { result = JSON.stringify(await this.#settings.run(JSON.parse(order.input), { orderId: order.id })); }
      catch { throw new PaymentError('result_failed', 'Your payment is recorded, but the result failed. Repeat the same request. Do not pay again.', { status: 500 }); }
      this.#db.prepare('UPDATE orders SET result = ? WHERE id = ?').run(result, order.id);
      return this.#receipt({ ...order, result });
    })().finally(() => this.#jobs.delete(order.id));
    this.#jobs.set(order.id, job);
    return job;
  }

  #receipt(order) {
    return {
      result: JSON.parse(order.result),
      receipt: { orderId: order.id, network: order.network, hash: order.hash, sender: order.sender, destination: order.destination,
        amount: atto(order.amount_raw), unit: 'ATTO', amountRaw: order.amount_raw, paidAt: new Date(order.paid_at).toISOString() },
    };
  }
}

/** The body for an unpaid request: the order, plus the payment in the form each wallet tool takes. */
export function paymentRequired(order) {
  const { id, destination, amount, unit } = order;
  return {
    error: 'payment_required', order,
    pay: {
      cli: `atto send ${destination} ${amount} --unit ${unit} --request-id ${id}`,
      mcp: { tool: 'send', arguments: { destination, amount, unit, requestId: id } },
    },
  };
}

export function ordersFromEnvironment(run, env = process.env) {
  if (!env.ATTO_DESTINATION) throw new Error('Set ATTO_DESTINATION to the address that should receive payments.');
  return new PaidOrders({
    run, destination: env.ATTO_DESTINATION, price: env.ATTO_PRICE ?? '0.001', network: env.ATTO_NETWORK ?? 'LIVE',
    nodeUrl: env.ATTO_NODE_URL ?? 'https://gatekeeper.live.application.atto.cash', database: env.DATABASE ?? 'orders.sqlite',
  });
}
