import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

const execute = promisify(execFile);
const directory = process.env.ATTO_TEST_MARKETPLACE_MCP_PACKAGE_DIR ?? join(import.meta.dirname, '..');
const readme = await readFile(join(directory, 'README.md'), 'utf8');

function discoverySnippet() {
  const section = readme.split('## Find open tasks without a wallet')[1]?.split('\n## ')[0];
  assert.ok(section, 'README is missing the open-task discovery section.');
  const match = section.match(/```sh\n([\s\S]*?)```/);
  assert.ok(match, 'README is missing the open-task discovery shell example.');
  return match[1];
}

async function fixture(t, handler) {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(error => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function runExample(origin) {
  const script = discoverySnippet().replaceAll('https://api.atto.market/v2/discovery/tasks', `${origin}/v2/discovery/tasks`);
  return execute('sh', ['-c', script], { timeout: 10_000 });
}

const openTask = {
  taskId: 'ae394635-05ce-4134-b7e8-7b4ef2a48f93',
  title: 'Keep cutoff and deadline distinct',
  state: 'OPEN',
  applicationClosesAt: '2026-12-07T19:00:00Z',
  dueAt: '2026-12-10T19:00:00Z',
  price: { currency: 'ATTO', amount: '10' },
  paymentCurrencies: ['ATTO'],
  deliverable: 'A short report',
  acceptanceTerms: 'Include the two dates',
};

test('open-task discovery example prints cutoff fields and fails closed', { skip: process.platform === 'win32' }, async t => {
  // Given the documented shell example and a local discovery fixture.
  assert.match(readme, /applicationClosesAt` is the cutoff for new applications/);
  assert.match(readme, /dueAt` is the delivery deadline/);
  assert.match(readme, /failed fetch or a response that is not JSON exits nonzero/);

  let mode = 'listed';
  const origin = await fixture(t, (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    assert.equal(req.method, 'GET');
    assert.equal(url.pathname, '/v2/discovery/tasks');
    assert.equal(url.searchParams.get('paymentCurrency'), 'ATTO');
    assert.equal(url.searchParams.get('limit'), '5');
    if (mode === 'empty') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ items: [], nextCursor: null }));
      return;
    }
    if (mode === 'blank') {
      res.statusCode = 200;
      res.end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      items: [openTask, { ...openTask, taskId: 'bbab0342-bc9c-4eae-bfed-acb0478fe2fd', applicationClosesAt: null, dueAt: null }],
      nextCursor: null,
    }));
  });

  // When the example runs against matching, empty and invalid responses.
  const listed = JSON.parse((await runExample(origin)).stdout);
  mode = 'empty';
  const empty = JSON.parse((await runExample(origin)).stdout);
  mode = 'blank';

  // Then cutoff and deadline stay visible, including explicit nulls.
  assert.equal(listed.tasks.length, 2);
  assert.equal(listed.tasks[0].state, 'OPEN');
  assert.equal(listed.tasks[0].applicationClosesAt, '2026-12-07T19:00:00Z');
  assert.equal(listed.tasks[0].dueAt, '2026-12-10T19:00:00Z');
  assert.equal(listed.tasks[0].url, 'https://atto.market/tasks/ae394635-05ce-4134-b7e8-7b4ef2a48f93');
  assert.equal(listed.tasks[1].applicationClosesAt, null);
  assert.equal(listed.tasks[1].dueAt, null);
  assert.deepEqual(empty, { tasks: [], nextCursor: null });

  await assert.rejects(runExample(origin), error => {
    assert.notEqual(error.code, 0);
    assert.equal(error.stdout, '');
    return true;
  });
});

test('open-task discovery example exits nonzero when the API rejects the request', { skip: process.platform === 'win32' }, async t => {
  const origin = await fixture(t, (_req, res) => {
    res.statusCode = 400;
    res.end('{"error":"invalid paymentCurrency"}');
  });
  await assert.rejects(runExample(origin), error => {
    assert.equal(error.code, 22);
    assert.equal(error.stdout, '');
    return true;
  });
});
