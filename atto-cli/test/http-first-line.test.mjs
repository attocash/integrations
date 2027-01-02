import test from 'node:test';
import assert from 'node:assert/strict';
import { readBoundedText } from '../dist/network/http.js';

const read = async (chunks, firstLineOnly = true) => {
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(Buffer.from(chunk));
      controller.close();
    },
  }));
  try {
    return await readBoundedText(response, {
      firstLineOnly, maxBytes: 5, fatalUtf8: true,
      onTooLarge() { throw new Error('too large'); },
    });
  } finally {
    assert.equal(response.body.locked, false);
  }
};

test('first event is independent of delivery boundaries', async () => {
  const data = Buffer.from('"é"\n123456\n');
  for (let i = 1; i <= data.length; i++) {
    assert.equal(await read([data.subarray(0, i), data.subarray(i)]), '"é"');
  }
});
test('later events are not decoded', async () => {
  assert.equal(await read([[49, 10, 255]]), '1');
});
test('oversized first event and whole body still fail', async () => {
  await assert.rejects(read(['123', '456\n']), /too large/);
  await assert.rejects(read(['1\n1234'], false), /too large/);
});
test('unterminated event and empty first line', async () => {
  assert.equal(await read(['12345']), '12345');
  assert.equal(await read(['\n123456']), '');
});
test('a short JSON event followed by a large batch fits the CLI limit', async () => {
  const first = '{"height":1}';
  const response = new Response(first + '\n' + '{"height":2}\n'.repeat(90000));
  assert.equal(await readBoundedText(response, {
    firstLineOnly: true, maxBytes: 1024 * 1024,
    onTooLarge() { throw new Error('too large'); },
  }), first);
});
