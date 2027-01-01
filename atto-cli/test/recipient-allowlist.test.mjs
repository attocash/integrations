import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { fixture, gate, until } from './support/payments.mjs';
import { cli, credentialEnvironment } from './support/detached.mjs';
import { offer, terms, paymentId } from '../../test/support/relay.mjs';

const execute = promisify(execFile);
const packageDirectory = process.env.ATTO_TEST_CLI_PACKAGE_DIR ?? fileURLToPath(new URL('../', import.meta.url));
const { parseOperation } = await import(pathToFileURL(join(packageDirectory, 'dist/application/operations.js')).href);
const { StateStore } = await import(pathToFileURL(join(packageDirectory, 'dist/storage/state.js')).href);
const { SpendLedger } = await import(pathToFileURL(join(packageDirectory, 'dist/spending/ledger.js')).href);
const cliMain = join(packageDirectory, 'dist/cli/main.js');
const unlimited = { perRequest: null, rolling: [] };

async function approveRecipients(app, recipientAllowlist) {
  const current = await app.call('limits_get');
  const { proposal } = await app.call('limits_propose', {
    policy: current.policy, access: current.mcpAccess, recipientAllowlist,
  });
  await app.approveLimitsProposal(proposal.id);
  return proposal;
}

test('missing recipient lists keep existing profiles unrestricted and malformed proposals are rejected', t => {
  const directory = mkdtempSync(join(tmpdir(), 'atto-recipient-ledger-'));
  const store = new StateStore(directory);
  const ledger = new SpendLedger(store);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const wallet = { directory, walletFingerprint: 'synthetic-wallet', network: 'LOCAL' };

  assert.equal(ledger.recipientAllowlist(), null);
  ledger.assertRecipientAllowed('atto_any_destination');
  assert.equal(ledger.usage().recipientAllowlist, null);

  const omitted = ledger.proposePolicy(unlimited, 'spend', wallet);
  assert.equal(omitted.recipientAllowlist, null);
  ledger.approveProposal(omitted.id, wallet);
  assert.equal(ledger.recipientAllowlist(), null);

  assert.throws(() => parseOperation('limits_propose', { policy: unlimited, recipientAllowlist: ['atto_test'] }), { code: 'INVALID_INPUT' });
  assert.throws(() => parseOperation('limits_propose', { policy: unlimited, recipientAllowlist: ['atto_one', 'atto_one'] }), { code: 'INVALID_INPUT' });
  assert.throws(() => parseOperation('limits_propose', { policy: unlimited, recipientAllowlist: Array.from({ length: 101 }, (_, index) => `atto_${index}`) }), { code: 'INVALID_INPUT' });
  assert.throws(() => ledger.proposePolicy(unlimited, 'spend', wallet, undefined, undefined, ['not-an-address']), { code: 'INVALID_POLICY' });
});

test('malformed saved recipient lists fail closed for reads and sends', async t => {
  const f = await fixture(t, [10]);
  f.app.store.set('spending.recipientAllowlist', ['not-a-canonical-address']);
  await assert.rejects(f.app.call('limits_get'), { code: 'INVALID_STATE' });
  await assert.rejects(f.app.call('send', f.request('malformed-list')), { code: 'INVALID_STATE' });
  assert.equal(f.state.publications.length, 0);

  f.app.store.set('spending.recipientAllowlist', { addresses: [f.recipient.address] });
  await assert.rejects(f.app.call('send', f.request('malformed-object')), { code: 'INVALID_STATE' });
  assert.equal(f.state.publications.length, 0);
});

test('locally approved recipient lists allow listed destinations and refuse others on CLI and MCP sends', { timeout: 30_000 }, async t => {
  const f = await fixture(t, [20]);
  const other = await f.app.call('address_derive', { index: 2 });
  const mcp = f.open('mcp');
  assert.equal((await mcp.call('limits_get')).recipientAllowlist, null);

  const unrestricted = await f.app.call('send', f.request('missing-list-cli', '1', { index: 0 }));
  assert.equal(unrestricted.status, 'published');

  const proposed = await mcp.call('limits_propose', {
    policy: (await mcp.call('limits_get')).policy, access: 'spend', recipientAllowlist: [f.recipient.address],
  });
  assert.deepEqual(proposed.approval.changes.recipientAllowlist, { from: null, to: [f.recipient.address] });
  assert.equal((await mcp.call('limits_get')).recipientAllowlist, null);
  await assert.rejects(mcp.approveLimitsProposal(proposed.proposal.id), { code: 'LOCAL_APPROVAL_REQUIRED' });
  await f.app.approveLimitsProposal(proposed.proposal.id);
  assert.deepEqual((await mcp.call('limits_get')).recipientAllowlist, [f.recipient.address]);

  const allowed = await mcp.call('send', f.request('allowed-mcp', '1', { index: 0 }));
  assert.equal(allowed.status, 'published');
  await assert.rejects(mcp.call('send', { destination: other.address, amount: '1', unit: 'RAW', requestId: 'refused-mcp', index: 0 }), { code: 'RECIPIENT_NOT_APPROVED' });
  await assert.rejects(f.app.call('send', { destination: other.address, amount: '1', unit: 'RAW', requestId: 'refused-cli', index: 0 }), { code: 'RECIPIENT_NOT_APPROVED' });

  const env = await credentialEnvironment(t, f.mnemonic());
  const cliAllowed = await cli(f.directory, ['send', f.recipient.address, '1', '--unit', 'RAW', '--request-id', 'allowed-cli-process'], env);
  assert.equal(cliAllowed.status, 'published');
  await assert.rejects(cli(f.directory, ['send', other.address, '1', '--unit', 'RAW', '--request-id', 'refused-cli-process'], env), /RECIPIENT_NOT_APPROVED/);
  assert.equal(f.state.publications.length, 3);
});

test('empty recipient lists pause outgoing payments while confirmed receipts stay recoverable', { timeout: 30_000 }, async t => {
  const f = await fixture(t, [10]);
  const paid = await f.app.call('send', f.request('confirmed-before-pause', '1', { index: 0 }));
  await approveRecipients(f.app, []);
  assert.deepEqual((await f.app.call('limits_get')).recipientAllowlist, []);
  await assert.rejects(f.app.call('send', f.request('paused-send', '1', { index: 0 })), { code: 'RECIPIENT_NOT_APPROVED' });
  await assert.rejects(f.open('mcp').call('send', f.request('paused-mcp', '1', { index: 0 })), { code: 'RECIPIENT_NOT_APPROVED' });
  assert.deepEqual(await f.app.call('send', f.request('confirmed-before-pause', '1', { index: 0 })), paid);
  await assert.rejects(f.app.call('receive', { hash: 'a'.repeat(64) }), error => error.code !== 'RECIPIENT_NOT_APPROVED');
  assert.equal(f.state.publications.length, 1);
});

test('amount-only proposals preserve recipients and label payments check the resolved address', { timeout: 30_000 }, async t => {
  const f = await fixture(t, [20]);
  const other = await f.app.call('address_derive', { index: 2 });
  await f.app.call('labels_set', { address: f.recipient.address, label: 'Merchant' });
  await approveRecipients(f.app, [f.recipient.address]);

  const current = await f.app.call('limits_get');
  const amountOnly = await f.app.call('limits_propose', {
    policy: { perRequest: { amount: '50', unit: 'RAW' }, rolling: current.policy.rolling },
    access: current.mcpAccess,
  });
  assert.deepEqual(amountOnly.proposal.recipientAllowlist, [f.recipient.address]);
  assert.equal(amountOnly.approval.changes.recipientAllowlist, undefined);
  await f.app.approveLimitsProposal(amountOnly.proposal.id);
  assert.deepEqual((await f.app.call('limits_get')).recipientAllowlist, [f.recipient.address]);

  const labeled = await f.app.call('send', { destinationLabel: 'Merchant', amount: '1', unit: 'RAW', requestId: 'label-allowed', index: 0 });
  assert.equal(labeled.destination, f.recipient.address);
  await f.app.call('labels_remove', { address: f.recipient.address });
  await f.app.call('labels_set', { address: other.address, label: 'Merchant' });
  await assert.rejects(f.app.call('send', { destinationLabel: 'Merchant', amount: '1', unit: 'RAW', requestId: 'label-refused', index: 0 }), { code: 'RECIPIENT_NOT_APPROVED' });
  const recovered = await f.app.call('send', { destinationLabel: 'Merchant', amount: '1', unit: 'RAW', requestId: 'label-allowed', index: 0 });
  assert.equal(recovered.hash, labeled.hash);
  assert.equal(recovered.destination, f.recipient.address);
});

test('a pre-sign recipient pause fails the original request; a confirmed payment still recovers', { timeout: 30_000 }, async t => {
  const f = await fixture(t, [10]);
  await approveRecipients(f.app, [f.recipient.address]);
  f.state.holdWork = gate();
  const pending = f.app.call('send', f.request('pending-recipient-change', '1', { index: 0 }));
  await until(() => f.state.works.length > 0);
  await approveRecipients(f.app, []);
  f.state.holdWork.release();
  await assert.rejects(pending, { code: 'RECIPIENT_NOT_APPROVED' });
  assert.equal(f.state.publications.length, 0);
  const failed = f.app.ledger.get('pending-recipient-change');
  assert.equal(failed?.status, 'failed');
  assert.equal(failed?.hash, undefined);

  await approveRecipients(f.app, [f.recipient.address]);
  await assert.rejects(f.app.call('send', f.request('pending-recipient-change', '1', { index: 0 })), { code: 'REQUEST_FAILED' });
  assert.equal(f.state.publications.length, 0);
  const original = f.app.ledger.get('pending-recipient-change');
  assert.equal(original?.status, 'failed');
  assert.equal(original?.hash, undefined);

  const paid = await f.app.call('send', f.request('after-recipient-restore', '1', { index: 0 }));
  assert.equal(paid.status, 'published');
  assert.equal(f.state.publications.length, 1);
  assert.deepEqual(await f.app.call('send', f.request('after-recipient-restore', '1', { index: 0 })), paid);
});

test('Marketplace ATTO relays honor the approved recipient list before signing', { timeout: 20_000 }, async t => {
  const f = await fixture(t, ['100']);
  const other = await f.app.call('address_derive', { index: 2 });
  await approveRecipients(f.app, [f.recipient.address]);
  const app = f.open('mcp', { internalMarketplaceAuthorizeWrite: () => {} });
  const allowedTerms = { ...terms('ATTO', f.addresses[0].address, f.recipient.address), baselineFrontier: '01'.repeat(32) };
  const refusedId = '22222222-2222-4222-8222-222222222222';
  const refusedTerms = { ...terms('ATTO', f.addresses[0].address, other.address), paymentId: refusedId, baselineFrontier: '01'.repeat(32) };
  const prepared = await app.marketplaceRelay('payment_prepare', {
    requestId: paymentId, origin: 'https://marketplace.example', audience: 'marketplace', terms: allowedTerms, paymentRequired: offer(allowedTerms), index: 0,
  });
  assert.ok(prepared.hash);
  await assert.rejects(app.marketplaceRelay('payment_prepare', {
    requestId: refusedId, origin: 'https://marketplace.example', audience: 'marketplace',
    terms: refusedTerms, paymentRequired: offer(refusedTerms), index: 0,
  }), { code: 'RECIPIENT_NOT_APPROVED' });
  assert.equal(f.state.publicationAttempts.length, 0);
});

test('CLI recipient flags require a local terminal and document the allowlist options', async t => {
  const help = await execute(process.execPath, [cliMain, 'limits', 'set', '--help'], { timeout: 10_000 });
  assert.match(help.stdout, /--recipients/);
  assert.match(help.stdout, /none to pause outgoing payments/);
  await assert.rejects(
    execute(process.execPath, [cliMain, '--json', 'limits', 'set', '--recipients', 'none'], { timeout: 10_000 }),
    error => JSON.parse(error.stdout).error.code === 'TERMINAL_REQUIRED',
  );
  await assert.rejects(
    execute(process.execPath, [cliMain, '--json', 'limits', 'set', '--recipients', ''], { timeout: 10_000 }),
    error => ['TERMINAL_REQUIRED', 'INVALID_INPUT'].includes(JSON.parse(error.stdout || error.stderr).error?.code) || /Invalid argument/.test(error.stderr),
  );
});
