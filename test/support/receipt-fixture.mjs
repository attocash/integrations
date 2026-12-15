import assert from 'node:assert/strict';
import { AttoBlock, AttoPrivateKey, AttoReceivable, AttoTransaction, AttoWork } from '@attocash/commons-core';

// Synthetic LOCAL transfer. The two valid OPENs have equal balances but different SEND hashes.
export async function receiptFixture() {
  const sender = await new AttoPrivateKey(new Int8Array(32).fill(7)).toSigner();
  const receiver = await new AttoPrivateKey(new Int8Array(32).fill(8)).toSigner();
  const address = receiver.address.value;
  const key = receiver.publicKey.toString();
  const timestamp = 1704616009211;
  // Fixed synthetic keys and precomputed LOCAL work.
  async function signed(signer, fields, work) {
    const block = AttoBlock.fromJson(JSON.stringify({ network: 'LOCAL', version: 0, algorithm: 'V1',
      publicKey: signer.publicKey.toString(), timestamp, ...fields }));
    const tx = new AttoTransaction(block, await signer.signBlock(block), AttoWork.Companion.parse(work));
    assert.equal(await tx.isValid(), true);
    return tx;
  }
  const send = await signed(sender, { type: 'SEND', height: 2, balance: 90, previous: '11'.repeat(32),
    receiverAlgorithm: 'V1', receiverPublicKey: key, amount: 10 }, '914C000000000000');
  const sendHash = send.hash.toString();
  const opening = { type: 'OPEN', balance: 10, sendHashAlgorithm: 'V1', sendHash,
    representativeAlgorithm: 'V1', representativePublicKey: sender.publicKey.toString() };
  const open = await signed(receiver, opening, '250B000000000000');
  const other = await signed(receiver, { ...opening, sendHash: '33'.repeat(32) }, '250B000000000000');
  const later = await signed(receiver, { type: 'SEND', height: 2, previous: open.hash.toString(), balance: 3,
    timestamp: timestamp + 1, receiverAlgorithm: 'V1', receiverPublicKey: sender.publicKey.toString(), amount: 7 }, '6069000000000000');
  const receive = await signed(receiver, { type: 'RECEIVE', height: 2, balance: 20, timestamp: timestamp + 1,
    previous: other.hash.toString(), sendHashAlgorithm: 'V1', sendHash }, '4D56000000000000');
  const pending = new AttoReceivable(send.block.network, send.hash, send.block.version, send.block.algorithm,
    send.block.publicKey, send.block.timestamp, send.block.receiverAlgorithm, send.block.receiverPublicKey, send.block.amount);
  return { sender, address, key, timestamp, send, sendHash, open, other, later, receive, pending };
}
