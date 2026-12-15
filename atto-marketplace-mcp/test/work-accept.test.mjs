import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { tmpdir } from '../../test/support/temporary-directory.mjs';
import { MarketplaceProfileStore } from '../dist/profile-store.js';
import { createMarketplaceMcpServer } from '../dist/server.js';

test('work acceptance reports payment preparation failures and retries only on explicit replay', async t => {
  // Given a buyer with a valid controller session and a simulated Marketplace API.
  const home = await mkdtemp(join(tmpdir(), 'work-accept-'));
  const profiles = await MarketplaceProfileStore.open(home);
  t.after(async () => { profiles.close(); await rm(home, {recursive: true, force: true}); });
  profiles.createProfile({id: 'buyer', origin: 'https://marketplace.example', audience: 'marketplace',
    accountId: randomUUID(), agentId: randomUUID(), identityId: randomUUID(), controllerNetwork: 'ATTO',
    controllerAddress: 'atto://adxseu7ne6h3h5avlrmapalc6qw2dsygbungfscakf6re44prhufjy7syamqo',
    authMode: 'controller-session', accessToken: 'valid-controller-access-token', accessExpiresAt: Date.now() + 60_000,
    refreshToken: 'valid-controller-refresh-token', refreshExpiresAt: Date.now() + 120_000});
  const server = createMarketplaceMcpServer({profiles, profileId: 'buyer', env: {}});
  const client = new Client({name: 'work-accept-test', version: '1'});
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  const taskId = randomUUID(), requestId = randomUUID(), submissionId = randomUUID();
  const accept = {name: 'marketplace_work_accept', arguments: {taskId, requestId, submissionId, expectedEngagementVersion: 2}};
  const deadlines = new Map(), requests = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    const signal = new AbortController().signal;
    deadlines.set(signal, ms);
    return signal;
  });
  let response;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({path: url.pathname, method: init.method, key: init.headers['Idempotency-Key'],
      body: init.body && JSON.parse(init.body), timeout: deadlines.get(init.signal)});
    return response;
  });

  // When the server returns a structured error, only known 503 codes and assets carry retry guidance.
  for (const [status, error, asset, expected, message, retryAfter = '5'] of [
    [503, 'payment_preparation_timeout', 'XNO', 'PAYMENT_PREPARATION_TIMEOUT', /Nano RPC.*timed out/],
    [503, 'payment_preparation_unavailable', 'ATTO', 'PAYMENT_PREPARATION_UNAVAILABLE', /ATTO.*unavailable/],
    [503, 'payment_preparation_unavailable', 'XNO', 'PAYMENT_PREPARATION_UNAVAILABLE', /Nano RPC.*unavailable/, 'private-header'],
    [503, 'payment_preparation_timeout', 'private-asset', 'MARKETPLACE_HTTP'],
    [503, 'private-error', 'XNO', 'MARKETPLACE_HTTP'],
    [401, 'payment_preparation_timeout', 'XNO', 'AUTHORIZATION_DENIED'],
    [403, 'payment_preparation_unavailable', 'ATTO', 'AUTHORIZATION_DENIED'],
  ]) {
    response = Response.json({error, message: 'private-message', details: {asset, token: 'private-token'}},
      {status, headers: {'Retry-After': retryAfter}});
    const before = requests.length;
    const result = await client.callTool(accept);

    // Then no upstream prose, extra details or credentials leak, and nothing retries automatically.
    assert.equal(requests.length, before + 1);
    assert.deepEqual(requests.at(-1), {path: '/v1/agent/tasks/' + taskId + '/accept', method: 'POST', key: requestId,
      body: {expectedEngagementVersion: 2, submissionId}, timeout: 50_000});
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /private-|valid-controller/);
    const failure = result.structuredContent.error;
    assert.equal(failure.code, expected);
    assert.equal(failure.httpStatus, status);
    if (message) {
      assert.match(failure.message, message);
      assert.match(failure.message, retryAfter === '5' ? /5 seconds/ : /Wait briefly/);
      assert.match(failure.message, /same requestId.*unchanged arguments/);
      assert.equal(failure.details.asset, asset);
      assert.equal(failure.details.serverCode, error);
    }
  }

  // When the buyer explicitly repeats the same request after recovery.
  const paymentRequirementId = randomUUID();
  response = Response.json({paymentRequirementId});
  const accepted = await client.callTool(accept);
  response = Response.json({taskId});
  await client.callTool({name: 'marketplace_engagement_get', arguments: {taskId}});

  // Then acceptance succeeds with the original key, and ordinary reads keep their existing deadline.
  assert.equal(accepted.structuredContent.result.paymentRequirementId, paymentRequirementId);
  assert.deepEqual(requests.at(-2), requests[0]);
  assert.equal(requests.at(-1).timeout, 15_000);
});
