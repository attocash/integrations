import { createHash, createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';
import { isReceiptNetwork } from './asset-network.js';
import { canonicalJson } from './canonical-json.js';
import { MarketplaceApiError } from './marketplace-api.js';
import { uuid } from './marketplace-results.js';
import { evidenceHash, instant, paymentCurrencies, price, scaled, sumsToPrice } from './pricing.js';
import { asset, nonnegativeAtomic, positiveAtomic } from './tools/common.js';

interface Receipt {
  receiptId:string; taskId:string; outcome:string; content:Record<string,string>; canonicalBase64:string;
  contentSha256:string; signatureBase64:string; keyVersion:string; paymentRequirementId:string;
}

export function verifyWorkReceipt(receipt:Receipt,key:{version:string;algorithm:string;publicKeyBase64:string},taskId:string) {
  try {
    if (receipt.taskId !== taskId || key.version !== receipt.keyVersion || key.algorithm !== 'Ed25519') throw invalid();
    const canonical = decodeBase64(receipt.canonicalBase64);
    const c = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(canonical)) as Record<string,string>;
    if (!c || Array.isArray(c) || Object.keys(c).length !== Object.keys(receipt.content).length
      || Object.keys(c).some(k => typeof c[k] !== 'string' || c[k] !== receipt.content[k])
      || c.taskId !== taskId || c.receiptId !== receipt.receiptId || c.outcome !== receipt.outcome
      || (c.schema !== 'marketplace-work-receipt-v3' && c.schema !== 'marketplace-work-receipt-v4')
      || canonicalJson(c) !== canonical.toString('utf8')) throw invalid();
    const digest = createHash('sha256').update(canonical).digest();
    if (digest.toString('hex') !== receipt.contentSha256) throw invalid();
    const publicKey = createPublicKey({key:decodeBase64(key.publicKeyBase64),format:'der',type:'spki'});
    if (!verify(null,Buffer.concat([Buffer.from(c.schema + '\0'),digest]),publicKey,decodeBase64(receipt.signatureBase64))) throw invalid();
    return c.schema === 'marketplace-work-receipt-v4' ? pricedTotals(c,receipt) : legacyTotals(c);
  } catch { throw invalid(); }
}

function legacyTotals(c:Record<string,string>) {
  if (!/^[1-9][0-9]{0,64}$/.test(c.grossAtomic ?? '')
    || !((c.asset === 'ATTO' && (c.feeRateBasisPoints === '10' || c.feeRateBasisPoints === '100'))
      || (c.asset === 'XNO' && c.feeRateBasisPoints === '500'))) throw invalid();
  const milestones = JSON.parse(c.milestones ?? 'null') as Array<{state:string;amountAtomic:string;paidTransactionHash:string}>;
  if (!Array.isArray(milestones) || !milestones.length || milestones.some(m => m.state !== 'PAID'
      || !/^[1-9][0-9]{0,64}$/.test(m.amountAtomic) || !/^[a-f0-9]{64}$/i.test(m.paidTransactionHash))
    || milestones.reduce((sum,m) => sum + BigInt(m.amountAtomic),0n) !== BigInt(c.grossAtomic!)) throw invalid();
  return {paidAtomic:{[c.asset]:c.grossAtomic}};
}

const signedTerms = z.strictObject({
  schema:z.literal('marketplace-work-receipt-v4'), receiptId:uuid, taskId:uuid, keyVersion:z.string(), buyerAgentId:uuid, workerAgentId:uuid,
  outcome:z.literal('ACCEPTED'), price:z.string(), paymentCurrency:asset, paymentCurrencies:z.string(), feeBasisAtomic:positiveAtomic,
  feeEvidenceHash:evidenceHash, publicationFeeAtomic:nonnegativeAtomic, feeRateBasisPoints:z.string(), category:z.string(),
  settledAt:instant, milestones:z.string(),
});
const transferHash = z.string().regex(/^[a-f0-9]{64}$/i);
const paid = z.strictObject({
  taskId:uuid, milestoneId:uuid, ordinal:z.number().int().positive(), title:z.string(), deliverable:z.string(), acceptanceTerms:z.string().nullish(),
  price, paymentCurrency:asset, evidenceHash, amountAtomic:positiveAtomic, state:z.literal('PAID'), submissionId:uuid, submissionHash:transferHash,
  paymentRequirementId:uuid, paidTransactionHash:transferHash, network:z.string(), senderAddress:z.string().min(1), recipientAddress:z.string().min(1),
  refundPaymentRequirementId:uuid.nullish(), refundTransactionHash:transferHash.nullish(),
});

function pricedTotals(content:Record<string,string>,receipt:Receipt) {
  const c = signedTerms.parse(content);
  const listed = price.parse(JSON.parse(c.price));
  const options = paymentCurrencies.parse(JSON.parse(c.paymentCurrencies));
  const milestones = z.array(paid).min(1).max(100).parse(JSON.parse(c.milestones));
  const currency = c.paymentCurrency;
  const rate = currency === 'ATTO' ? '10' : '500';
  if (!options.includes(currency) || c.keyVersion !== receipt.keyVersion || c.feeRateBasisPoints !== rate
    || BigInt(c.publicationFeeAtomic) !== BigInt(c.feeBasisAtomic) * BigInt(rate) / 10_000n
    || !sumsToPrice({price:listed,milestones}) || milestones.at(-1)?.paymentRequirementId !== receipt.paymentRequirementId
    || new Set(milestones.map(m => m.paymentRequirementId)).size !== milestones.length
    || new Set(milestones.map(m => m.milestoneId)).size !== milestones.length
    || new Set(milestones.map(m => m.paidTransactionHash.toLowerCase())).size !== milestones.length) throw invalid();
  let total = 0n;
  for (const [i,m] of milestones.entries()) {
    if (m.ordinal !== i+1 || m.taskId !== c.taskId || m.paymentCurrency !== currency
      || !isReceiptNetwork(currency,m.network)
      || m.senderAddress === m.recipientAddress || m.recipientAddress !== milestones[0]!.recipientAddress
      || (m.price.currency === currency && scaled(m.price) !== BigInt(m.amountAtomic))) throw invalid();
    total += BigInt(m.amountAtomic);
  }
  return {price:listed,paidAtomic:{[currency]:String(total)}};
}

function decodeBase64(value:string):Buffer {
  if (value.length>700_000 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw invalid();
  return Buffer.from(value,'base64');
}
function invalid():MarketplaceApiError {
  return new MarketplaceApiError('RECEIPT_INVALID','Receipt signature, content or accounting does not match.');
}
