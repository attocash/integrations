import { personalNameSchema } from '../labels/personal.js';
import { z } from 'zod';
import { AttoError } from '../domain/errors.js';
import { paymentMetadataSchema } from '../spending/journal.js';
import { recipientAllowlistSchema } from '../spending/destination.js';

const index = z.number().int().min(0).max(2_147_483_647);
const signingIndexes = z.array(index).max(100).refine(indexes => new Set(indexes).size === indexes.length, 'Message-signing indexes must be unique.');
const address = z.string().min(1).max(128).describe('Atto address.');
const addresses = z.array(address).min(1).max(100);
const hash = z.string().regex(/^[a-fA-F0-9]{64}$/).describe('64-character hexadecimal transaction hash.');
const integer = z.string().regex(/^\d+$/).max(40);
const decimal = z.string().regex(/^\d+(?:\.\d+)?$/).max(80).describe('Exact decimal amount; never a JSON number.');
const quoteCurrency = z.enum(['USD', 'ATTO']);
const priceQuoteInput = z.strictObject({
  amount: decimal,
  from: quoteCurrency.optional().describe('Currency of the input amount.'),
  to: quoteCurrency.optional().describe('Currency to convert to.'),
}).refine(({ from, to }) => (from === undefined) === (to === undefined), 'Supply both from and to, or omit both for USD to ATTO.')
  .refine(({ from, to }) => from === undefined || from !== to, 'Choose two different currencies.');
const unit = z.enum(['ATTO', 'RAW']);
const cursor = z.string().min(1).max(16_384);
const limit = z.number().int().min(1).max(1000).describe('Maximum returned records; defaults to 100.');
const timeoutMs = z.number().int().min(100).max(30_000).describe('Scan window in milliseconds; list queries default to 3000.');
const endpoint = z.url().max(2048).refine(value => {
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
}, 'Use an HTTP(S) endpoint without credentials, query parameters, or fragments.');
export const walletSettingsSchema = z.object({
  network: z.enum(['LIVE', 'BETA', 'DEV', 'LOCAL']), nodeUrl: endpoint,
  nodeBatchSize: z.number().int().min(1).max(1000).nullable().optional(),
  workerUrl: endpoint, representative: address, autoReceive: z.boolean(), minReceiveRaw: integer,
});
const amount = z.strictObject({ amount: decimal, unit });
const signedMessageInput = z.object({
  message: z.string().refine(value => Buffer.byteLength(value, 'utf8') <= 65_536, 'Message UTF-8 bytes must not exceed 65536.').optional(),
  messageHex: z.string().max(131_072).regex(/^(?:[a-fA-F0-9]{2})*$/, 'Message hex must contain complete bytes.').optional(),
}).strict().refine(value => (value.message !== undefined) !== (value.messageHex !== undefined), 'Supply exactly one of message or messageHex.');
const signingMessage = signedMessageInput.extend({ index });
const verificationMessage = signedMessageInput.extend({
  address: address.optional(),
  publicKey: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  signature: z.string().regex(/^[a-fA-F0-9]{128}$/),
}).refine(value => (value.address !== undefined) !== (value.publicKey !== undefined), 'Supply exactly one of address or publicKey.');
const policy = z.strictObject({
  perRequest: amount.nullable(),
  rolling: z.array(amount.extend({ days: z.number().int().positive().max(36_500) })).max(100),
});
const pool = z.strictObject({
  indexes: z.array(index).min(1).max(100).refine(indexes => new Set(indexes).size === indexes.length, 'Pool indexes must be unique.'),
  consolidate: z.boolean(),
});
const streamFields = {
  addresses: addresses.optional(),
  hash: hash.optional(),
  fromHeight: integer.optional(),
  toHeight: integer.optional(),
  minAmountRaw: integer.optional(),
};
const listFields = { limit: limit.optional(), timeoutMs: timeoutMs.optional(), cursor: cursor.optional() };
const labelTarget = { address: address.optional(), index: index.optional() };
const oneLabelTarget = (value: { address?: string; index?: number }) => (value.address !== undefined) !== (value.index !== undefined);
const accountFields = { index: index.optional(), addresses: addresses.optional() };
function singleSelection(value: { index?: number; addresses?: string[]; all?: boolean; networkWide?: boolean; hash?: string }): boolean {
  return [value.index !== undefined, value.addresses !== undefined, value.all === true, value.networkWide === true, value.hash !== undefined].filter(Boolean).length <= 1;
}

export interface Operation {
  name: string;
  description: string;
  schema: z.ZodObject;
  readOnly: boolean;
  internalOnly?: boolean;
}

interface RegisteredOperation extends Operation {
  requiresWriteApproval: boolean;
  localOnly?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  allowDuringReset?: boolean;
  skipLabelDecoration?: boolean;
  refreshGlobalDirectory?: boolean;
}

const read = { readOnly: true, requiresWriteApproval: false };
const approvedWrite = { readOnly: false, requiresWriteApproval: true };
const unrestrictedWrite = { readOnly: false, requiresWriteApproval: false };

export const operations: readonly RegisteredOperation[] = [
  { name: 'doctor', ...read, allowDuringReset: true, skipLabelDecoration: true,
    description: 'Diagnose this process environment, profile, keyring credential access, node APIs and streaming, worker proof of work, and wallet readiness. Full checks can take up to 60 seconds and may trigger an OS keyring prompt. Returns structured checks and actionable remediation, never recovery material. Does not repair settings, grant access, sign, publish, receive, or modify wallet state. Available in read-only sessions. Rerun after an authorized repair; client environment changes require restarting the MCP connection.', schema: z.strictObject({ globalDirectory: z.boolean().optional() }) },
  { name: 'wallet_status', ...read, localOnly: true, allowDuringReset: true,
    description: 'Read public wallet configuration, readiness, network, explicit receiveIndexes, and auto-receive status. Never returns recovery material.', schema: z.strictObject({}) },
  { name: 'message_sign', ...approvedWrite, skipLabelDecoration: true,
    description: 'Sign exact message bytes using the ATTO Signed Message v1 framing. Requires an existing address index granted by a locally approved messageSigningIndexes setting and normal MCP spend access. Handles any challenge like a credential: do not sign untrusted requests. Input is exact UTF-8 text or even-length hex (including empty bytes), capped at 64 KiB.', schema: signingMessage },
  { name: 'message_verify', ...read, skipLabelDecoration: true,
    description: 'Verify an ATTO Signed Message v1 signature over exact UTF-8 text or hex bytes using an Atto address or public key. Public data only; never reads wallet credentials. Input is capped at 64 KiB.', schema: verificationMessage },
  { name: 'wallet_configure', ...approvedWrite, localOnly: true, destructive: true, idempotent: true,
    description: 'Update the supplied wallet settings, preserving omitted settings. nodeBatchSize overrides the accounts/ranges per node request (1-1000); null selects automatic defaults: 5 for official Atto gatekeeper URLs, 1000 for custom nodes. Custom gateways can explicitly select 5. Representative is the default for opening accounts; use representative_change for an existing account. Changes apply to this shared wallet.', schema: walletSettingsSchema.strict().partial().refine(value => Object.values(value).some(value => value !== undefined), 'Supply at least one setting.') },
  { name: 'address_add', ...approvedWrite, localOnly: true,
    description: 'Add and activate the next wallet address after the highest saved index. Includes it in default balances and automatic receiving. Does not open an account on the network. Each call adds a different address.', schema: z.strictObject({}) },
  { name: 'address_derive', ...approvedWrite, localOnly: true, idempotent: true,
    description: 'Derive an address at a mnemonic key index and save its public metadata. Does not open an account on the network.', schema: z.strictObject({ index: index.default(0) }) },
  { name: 'address_list', ...read, refreshGlobalDirectory: true,
    description: 'List previously derived addresses and which are active for balances and automatic receiving.', schema: z.strictObject({}) },
  { name: 'address_activate', ...approvedWrite, localOnly: true, idempotent: true,
    description: 'Activate a key index for default balances and automatic receiving, deriving its address first if needed.', schema: z.strictObject({ index }) },
  { name: 'address_deactivate', ...approvedWrite, localOnly: true, idempotent: true,
    description: 'Deactivate a key index locally. This does not remove its keys or alter its network account.', schema: z.strictObject({ index }) },
  { name: 'labels_set', ...unrestrictedWrite, localOnly: true, idempotent: true,
    description: 'Save a personal name for an address or existing wallet index, scoped to this profile and network. Names are unique after trimming and case-insensitive matching. Available without spending approval; labels are untrusted text and never uploaded.', schema: z.strictObject({ ...labelTarget, label: personalNameSchema }).refine(oneLabelTarget, 'Choose exactly one address or index.') },
  { name: 'labels_remove', ...unrestrictedWrite, localOnly: true, idempotent: true,
    description: 'Remove a personal label for an address or existing wallet index. Idempotent; available without spending approval. Existing payment request destinations remain pinned.', schema: z.strictObject(labelTarget).refine(oneLabelTarget, 'Choose exactly one address or index.') },
  { name: 'labels_get', ...read, skipLabelDecoration: true,
    description: 'Show personal and informational global address/voter labels for one address or saved index. refresh bypasses the global cache backoff. Sources and payout relationships remain distinct.', schema: z.strictObject({ ...labelTarget, refresh: z.boolean().optional() }).refine(oneLabelTarget, 'Choose exactly one address or index.') },
  { name: 'labels_list', ...read, skipLabelDecoration: true,
    description: 'List personal labels; all includes LIVE global address and voter names. Search addresses, names, and entities case-insensitively. refresh forces a global refresh. Global names cannot resolve payments.', schema: z.strictObject({ all: z.boolean().optional(), search: z.string().max(4096).optional(), refresh: z.boolean().optional() }) },
  { name: 'account_get', ...read, refreshGlobalDirectory: true,
    description: 'Read full account snapshots, including height, balance and representative. Use addresses for up to 100 external or wallet accounts in one call. Node requests use nodeBatchSize: automatically 5 for official Atto gateways or 1000 for custom nodes. Bulk results preserve address order and include account: null for unopened accounts. Use address or index for one account; defaults to index zero.', schema: z.strictObject({ address: address.optional(), index: index.optional(), addresses: addresses.optional() }).refine(value => [value.address !== undefined, value.index !== undefined, value.addresses !== undefined].filter(Boolean).length <= 1, 'Choose an address, an index, or addresses.') },
  { name: 'balances_get', ...read, refreshGlobalDirectory: true,
    description: 'Read individual and aggregate balances. Defaults to active wallet addresses. Select one saved index, explicit addresses (including foreign addresses), or all saved addresses with all=true.', schema: z.strictObject({ ...accountFields, all: z.boolean().optional() }).refine(singleSelection, 'Choose one account selection.') },
  { name: 'transaction_get', ...read, refreshGlobalDirectory: true,
    description: 'Read the raw signed protocol transaction by hash, including block, signature and work. Use entry_get for action history; transactions are needed for protocol fields such as a receive block\'s sendHash.', schema: z.strictObject({ hash }) },
  { name: 'receipt_get', ...read, skipLabelDecoration: true,
    description: 'Check one native SEND without receiving funds. Search the last 100 recipient heights, or supply receiveHash to verify one exact OPEN/RECEIVE instead. CREDITED requires a matching credit, PENDING_RECEIPT a matching receivable. UNKNOWN is inconclusive, never proof of nonpayment. Do not retry a payment based on this result.',
    schema: z.strictObject({ sendHash: hash, receiveHash: hash.optional() }) },
  { name: 'entry_get', ...read, refreshGlobalDirectory: true,
    description: 'Read an action-oriented account entry by transaction hash. address is the account owner; subjectAddress and subjectRole identify the receiver for SEND, sender for OPEN/RECEIVE, or new representative for CHANGE. Transfers include exact amount.raw and amount.atto; representative changes do not transfer funds.', schema: z.strictObject({ hash }) },
  { name: 'payment_verify', ...read, skipLabelDecoration: true,
    description: 'Check a confirmed native SEND hash on the configured network against a recipient, exact positive ATTO or RAW amount, and optional sender. A match can be checked again. Store each matched network and hash once per invoice settlement.', schema: z.strictObject({ hash, recipient: address, amount: decimal, unit: unit.default('ATTO'), sender: address.optional() }) },
  { name: 'representative_weight', ...read, refreshGlobalDirectory: true,
    description: 'Read a representative address voting weight.', schema: z.strictObject({ address }) },
  { name: 'history_list', ...read, refreshGlobalDirectory: true,
    description: 'Read action-oriented entries by default; use event=transaction for raw signed protocol records and receive sendHash linkage. Entries expose owner address, subjectAddress, subjectRole and exact transfer amount. Supply up to 100 addresses together for batched reads, or index for one saved account; defaults to active accounts. Results follow address order and ascending height. Limit is at most 1000 records. Reuse nextCursor with the same filters to continue frozen account heights without rescanning earlier pages; timedOut may return a partial page.', schema: z.strictObject({ event: z.enum(['transaction', 'entry']).default('entry'), ...accountFields, fromHeight: integer.optional(), toHeight: integer.optional(), last: z.number().int().positive().optional().describe('Read the last N heights of each selected account within the inclusive height range. The page limit still applies across accounts.'), ...listFields }).refine(singleSelection, 'Choose an index or addresses.') },
  { name: 'receivables_list', ...read, refreshGlobalDirectory: true,
    description: 'Scan pending incoming payments, defaulting to active wallet addresses. Select a saved index or explicit addresses, including foreign accounts. This is a bounded scan, without continuation cursors; timedOut means the scan window ended and more payments may exist.', schema: z.strictObject({ ...accountFields, minAmountRaw: integer.optional(), limit: limit.optional(), timeoutMs: timeoutMs.optional() }).refine(singleSelection, 'Choose an index or addresses.') },
  { name: 'send', ...approvedWrite, destructive: true, idempotent: true,
    description: 'Send funds to exactly one destination address, saved destinationIndex, or personal destinationLabel, subject to shared spending limits. Omit index to select an account from the approved pool. Explicit MCP indexes must belong to that pool and hold the full amount. Approved consolidation may combine pool funds only when index is omitted. Metadata is optional local journal data (up to 4096 UTF-8 bytes) and is never published on the network. USD uses an indicative price and requires accepted terms. Reuse requestId for retries; the original account, metadata, and USD conversion are preserved. Omit metadata to retain it; changed metadata is rejected.', schema: z.strictObject({ index: index.optional(), destination: address.optional(), destinationLabel: personalNameSchema.optional().describe('Exact personal name; global-only names fail locally. The original label and resolved address are pinned per request ID before network access.'), destinationIndex: index.optional().describe('Existing saved destination account index, instead of destination.'), amount: decimal, unit: z.enum(['ATTO', 'RAW', 'USD']).default('ATTO'), requestId: z.string().min(1).max(128), metadata: paymentMetadataSchema.optional() }).refine(value => [value.destination, value.destinationIndex, value.destinationLabel].filter(value => value !== undefined).length === 1, 'Choose exactly one destination address, destination index, or personal label.') },
  { name: 'pool_get', ...read,
    description: 'Read the approved send pool, its account balances, and readiness for payments. Does not reserve an account or move funds.', schema: z.strictObject({}) },
  { name: 'journal_list', ...read, localOnly: true,
    description: 'List local payment journal records, newest first, with an optional status filter. Includes caller metadata and recorded payment progress; metadata is not an authenticated statement from the network.', schema: z.strictObject({ limit: z.number().int().min(1).max(100).default(50), cursor: cursor.optional(), status: z.enum(['reserved', 'signed', 'published', 'unknown', 'failed']).optional() }) },
  { name: 'journal_get', ...read, localOnly: true,
    description: 'Read a local payment journal record by its request ID, including caller metadata and recorded payment progress.', schema: z.strictObject({ requestId: z.string().min(1).max(128) }) },
  { name: 'metrics_get', ...read,
    description: 'Read public Atto market metrics and their observation date. Market prices are indicative, not executable exchange quotes.', schema: z.strictObject({}) },
  { name: 'price_quote', ...read,
    description: 'Convert an exact decimal amount between USD and ATTO using the public indicative price. Supply both from and to, or omit both for USD to ATTO. ATTO to USD returns the unrounded estimate. Returns the observation date and rejects prices older than 72 hours.',
    schema: priceQuoteInput },
  { name: 'terms_get', ...read, localOnly: true,
    description: 'Read the current terms and version for USD-priced payments. Present the terms to the user before requesting acknowledgement.', schema: z.strictObject({}) },
  { name: 'terms_accept', ...approvedWrite, localOnly: true,
    description: 'Persist acknowledgement of the specified terms version for USD-priced payments. Call only after the user has read and explicitly accepted those terms.', schema: z.strictObject({ version: z.string().min(1).max(128), accepted: z.literal(true) }) },
  { name: 'receive', ...approvedWrite,
    description: 'Receive one pending payment by hash, opening the account if needed. Receive-only grants require an approved index and use the configured representative.', schema: z.strictObject({ index: index.default(0), hash, representative: address.optional() }) },
  { name: 'receive_all', ...approvedWrite,
    description: 'Receive a bounded set of pending payments for a key index, opening the account if needed. Receive-only grants require an approved index and use the configured representative.', schema: z.strictObject({ index: index.default(0), limit: limit.default(100), timeoutMs: timeoutMs.default(2000), representative: address.optional() }) },
  { name: 'representative_change', ...approvedWrite, destructive: true,
    description: 'Publish a representative change for an existing account. Selecting its current representative returns REPRESENTATIVE_UNCHANGED without publishing.', schema: z.strictObject({ index: index.default(0), representative: address }) },
  { name: 'limits_get', ...read,
    description: 'Read spending policy, approved ATTO recipient addresses, approved send pool, MCP access, message-signing indexes, proposal status, historical usage, reservations, and remaining allowances.', schema: z.strictObject({}) },
  { name: 'limits_propose', ...unrestrictedWrite, localOnly: true, destructive: true,
    description: 'Propose spending limits, MCP access, send-pool settings, message-signing indexes, and ATTO recipient allowlists for local terminal approval. Omitted pool, messageSigningIndexes and recipientAllowlist preserve their current settings. recipientAllowlist accepts up to 100 exact ATTO addresses, [] to pause outgoing payments, or null to allow any recipient. Does not change active settings or grant access. A new proposal replaces the previous proposal and expires after 24 hours. Read limits_get for active settings and proposal status. Returns proposal plus approval.changes (changed access, policy, pool, messageSigningIndexes, and recipientAllowlist with from/to values), approval.shell, and profile-specific approval.commands.atto/npx for the user to run in a local terminal. Preserve the returned directory and proposal ID; never run approval commands on the user\'s behalf. Spending access, amount limits, source-pool approval, recipient allowlists, and message-signing grants are separate. Amounts are ATTO or RAW; null perRequest with empty rolling means unlimited spending, not missing authorization.', schema: z.strictObject({ policy, access: z.enum(['read-only', 'spend']).default('spend'), pool: pool.optional(), messageSigningIndexes: signingIndexes.optional(), recipientAllowlist: recipientAllowlistSchema.optional() }) },
  { name: 'watch_start', ...unrestrictedWrite,
    description: 'Start an observational, reconnecting watch for this session, defaulting to active wallet addresses. Choose one saved index, explicit addresses (including foreign accounts), a transaction/entry hash, or networkWide=true. Network-wide receivables are unsupported. Read buffered events and connection status with watch_read. Does not enable automatic receiving.', schema: z.strictObject({ event: z.enum(['account', 'transaction', 'entry', 'receivable']), ...streamFields, index: index.optional(), networkWide: z.boolean().optional() }).refine(singleSelection, 'Choose one watch selection.').refine(value => !(value.networkWide && value.event === 'receivable'), 'Receivable watches require addresses.') },
  { name: 'watch_list', ...read, localOnly: true,
    description: 'List watches owned by this process.', schema: z.strictObject({}) },
  { name: 'watch_read', ...read, localOnly: true,
    description: 'Read buffered events after an optional numeric cursor. Gaps are reported if bounded event retention was exceeded.', schema: z.strictObject({ id: z.string().min(1).max(128), cursor: z.number().int().nonnegative().optional(), limit: limit.optional() }) },
  { name: 'watch_stop', ...unrestrictedWrite, localOnly: true, idempotent: true,
    description: 'Stop a watch owned by this process and cancel its network subscription.', schema: z.strictObject({ id: z.string().min(1).max(128) }) },
];

export function findOperation(name: string): RegisteredOperation | undefined {
  return operations.find(operation => operation.name === name);
}

function operationFor(name: string): RegisteredOperation {
  const operation = findOperation(name);
  if (!operation) throw new AttoError('UNKNOWN_OPERATION', 'Unknown Atto operation.');
  return operation;
}

export function parseOperation(operationOrName: string | Operation, input: unknown = {}): Record<string, unknown> {
  const operation = typeof operationOrName === 'string' ? operationFor(operationOrName) : operationOrName;
  const parsed = operation.schema.safeParse(input);
  if (!parsed.success) {
    // Do not echo invalid values: callers may accidentally supply a secret.
    const selectionError = parsed.error.issues.find(issue => issue.code === 'custom' && issue.path.length === 0);
    throw new AttoError('INVALID_INPUT', selectionError?.message ?? 'Invalid operation input. Inspect the operation schema or CLI help.', {
      fields: [...new Set(parsed.error.issues.map(issue => {
        const field = String(issue.path[0] ?? 'input');
        return Object.hasOwn(operation.schema.shape, field) ? field : 'input';
      }))],
    });
  }
  return parsed.data;
}
