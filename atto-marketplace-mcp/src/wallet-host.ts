import { assertWalletDirectory } from './private-directory.js';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { createApplication, type ApplicationSession } from '@attocash/cli/core';
import { createInternalMarketplaceWalletApplication, inspectReceivingStatus, readMarketplaceAttoAccount } from '@attocash/cli/internal-marketplace';
import { dispatchNanoOperation, loadConfiguration, defaultDataDirectory, nanoReceiveAllowed, type NanoWorkProvider } from '@attocash/atto-marketplace-nano-adapter';
import { checkEarningOperation } from './earning-wallet.js';
import { nanoWorkMethod, nanoWorkResult, usesMarketplaceWork } from './nano-work.js';
import { selectedAttoWallet } from './wallet-access.js';
import { canonicalWalletDestination, normalizeWalletResult, publicWalletIdentity } from './wallet-results.js';

export const walletOperations = ['controller.sign','identity.list','balance.get',
  'transfer.send','transfer.status','receive','receivable.list','payment.prepare','payment.status','payment.relay.check','payment.reauthorization.check'] as const;
export type WalletOperation = typeof walletOperations[number];
export type WalletAsset = 'ATTO' | 'XNO';
export interface WalletRequest {
  asset: WalletAsset;
  operation: WalletOperation;
  input: Record<string, unknown>;
}

/** Trusted, installed adapters only. Each adapter owns its key access, permissions and durable state. */
export async function executeWalletRequest(request: WalletRequest, env: NodeJS.ProcessEnv, workProvider?: NanoWorkProvider): Promise<unknown> {
  const target = checkEarningOperation(env, request);
  if (request.operation === 'receive' && Object.hasOwn(request.input, 'representative')) throw walletError('INVALID_REQUEST');
  if (request.operation === 'transfer.send') request = {...request,input:{...request.input,
    destination:canonicalWalletDestination(request.asset, request.input.destination)}};
  const internal = request.operation === 'controller.sign';
  if (!internal && Object.hasOwn(request.input, 'index')) throw walletError('INVALID_REQUEST');
  if (request.operation === 'payment.reauthorization.check') {
    if (request.asset !== 'XNO') throw walletError('INVALID_REQUEST');
    return dispatchNanoOperation(env, request.operation, request.input);
  }
  if (request.asset === 'XNO') {
    const operation = request.operation === 'controller.sign' ? 'message.sign' : request.operation;
    const selected=request.operation==='controller.sign'&&env.MARKETPLACE_MCP_NANO_CONTROLLER_DATA_DIR
      ? {...env,MARKETPLACE_MCP_NANO_WALLET_DATA_DIR:env.MARKETPLACE_MCP_NANO_CONTROLLER_DATA_DIR}:env;
    const dispatch = (expected?: ReturnType<typeof loadConfiguration>) => dispatchNanoOperation(selected, operation, request.input,
      workProvider && (configuration => usesMarketplaceWork(configuration) ? workProvider : undefined), expected);
    if (request.operation === 'controller.sign' || request.operation === 'payment.prepare'
      || request.operation === 'payment.status' || request.operation === 'payment.relay.check') return dispatch();
    let configuration: ReturnType<typeof loadConfiguration>;
    let directory: string;
    try {
      directory = defaultDataDirectory(selected);
      configuration = loadConfiguration(directory, {readOnly:!!target && request.operation !== 'receive'});
    } catch (error) {
      // Report configuration errors only for the two preflight reads. Do not
      // reinterpret RPC failures or the outcome of a write or recovery request.
      if ((request.operation === 'identity.list' || request.operation === 'balance.get')
        && ['PRIVATE_FILE','WALLET_CONFIGURATION','INVALID_REQUEST'].includes(errorCode(error) ?? '')) {
        throw walletError('WALLET_SETUP_REQUIRED');
      }
      throw error;
    }
    if ((target && (target.origin !== configuration.origin || target.audience !== configuration.audience))
      || (target?.address !== undefined && target.address !== configuration.sourceAddress)
      || (target?.index !== undefined && (target.index !== configuration.derivationIndex || target.network !== configuration.network))) {
      throw walletError('WALLET_SETUP_REQUIRED');
    }
    // Only identity exposes permissions. The native wallet checks receive authority
    // after looking up any signed candidate for this account and incoming SEND.
    const identity = publicWalletIdentity({asset:'XNO',network:configuration.network,address:configuration.sourceAddress,
      index:configuration.derivationIndex,permissions:{externalTransfers:configuration.grants.externalTransfers,
        receive:request.operation === 'identity.list' && nanoReceiveAllowed(directory,configuration)}});
    if (request.operation === 'identity.list') return identity;
    const result = await dispatch(configuration);
    return normalizeWalletResult(identity, request.operation, result, request.input);
  }
  const directory = env.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR;
  if (!directory) throw walletError('WALLET_SETUP_REQUIRED');
  assertWalletDirectory(directory);
  if (target && (request.operation === 'identity.list' || request.operation === 'balance.get' || request.operation === 'receivable.list')) {
    let identity;
    try { identity = publicWalletIdentity({asset:'ATTO', ...selectedAttoWallet(env, inspectReceivingStatus(directory))}); }
    catch { throw walletError('WALLET_SETUP_REQUIRED'); }
    if (request.operation === 'identity.list') return identity;
    if (request.input.network !== identity.network) throw walletError('NETWORK_MISMATCH');
    const limit = request.operation === 'receivable.list' ? z.number().int().min(1).max(100).parse(request.input.limit ?? 50) : undefined;
    const result = await readMarketplaceAttoAccount({directory,...identity}, request.operation, limit);
    return normalizeWalletResult(identity, request.operation, result, request.input);
  }
  if (request.operation === 'controller.sign') {
    const app = createApplication({directory,access:'mcp'});
    try {
      const args = {...request.input};
      delete args.address;
      return await app.call('message_sign', args);
    } finally { await app.close(); }
  }
  let app: ApplicationSession;
  let status: Record<string, unknown> | undefined;
  let selection: ReturnType<typeof selectedAttoWallet> | undefined;
  app = createInternalMarketplaceWalletApplication({directory,
    authorizeWrite:(currentStatus: unknown) => {
      if (!status || !selection) throw walletError('WALLET_SETUP_REQUIRED');
      const current = selectedAttoWallet(env, currentStatus);
      const currentIdentity = (currentStatus as {identity:{fingerprint:string}}).identity;
      const originalIdentity = status.identity as {fingerprint:string};
      if (current.address !== selection.address || current.index !== selection.index || current.network !== selection.network
        || currentIdentity.fingerprint !== originalIdentity.fingerprint) {
        throw walletError('WALLET_SETUP_REQUIRED');
      }
      const allowed = request.operation === 'transfer.send' || request.operation === 'payment.prepare' || request.operation === 'payment.relay.check'
        ? current.permissions.externalTransfers
        : request.operation === 'receive' ? current.permissions.receive : true;
      if (!allowed) throw walletError('PERMISSION_DENIED');
    }});
  try {
    const names: Record<typeof request.operation,string> = {'identity.list':'wallet_status','balance.get':'balances_get',
      'payment.prepare':'payment_prepare','payment.status':'payment_status','payment.relay.check':'payment_relay_check',
      'transfer.send':'send','transfer.status':'journal_get',receive:'receive','receivable.list':'receivables_list'};
    const args = {...request.input};
    status = await app.call('wallet_status', {}) as Record<string, unknown>;
    selection = selectedAttoWallet(env, status);
    const identity = publicWalletIdentity({asset:'ATTO',...selection});
    if (request.operation === 'payment.prepare' || request.operation === 'payment.status' || request.operation === 'payment.relay.check') {
      args.index = identity.index;
      return await app.call(names[request.operation], args);
    }
    if (request.operation === 'transfer.send' || request.operation === 'balance.get' || request.operation === 'receive' || request.operation === 'receivable.list') {
      if (args.network !== identity.network) throw walletError('NETWORK_MISMATCH');
      delete args.network;
      args.index = identity.index;
    }
    if (request.operation === 'transfer.send' || request.operation === 'transfer.status') {
      if (request.operation === 'transfer.send') {
        try { await app.call('send', args); }
        catch (error) {
          const code = errorCode(error);
          // Both outcomes have an original durable record. Conflicting terms
          // and unrelated failures must retain their original error.
          if (code !== 'PUBLICATION_UNCERTAIN' && code !== 'REQUEST_FAILED') throw error;
        }
      }
      await app.call('limits_get', {});
      const journal = await app.call('journal_get', {requestId:args.requestId}) as {record:unknown};
      return normalizeWalletResult(identity, request.operation, journal.record, request.input);
    }
    const result = await app.call(names[request.operation], args);
    return normalizeWalletResult(identity, request.operation, result, request.input);
  } finally { await app.close(); }
}

function walletError(code: string): Error & {code:string} { return Object.assign(new Error(code), {code}); }
function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}

export function publicWalletErrorCode(error: unknown): string {
  const code = errorCode(error);
  if (['SPEND_LIMIT','SPENDING_LIMIT','DAILY_LIMIT','PAYMENT_LIMIT','LIMIT_EXCEEDED'].includes(code ?? '')) return 'SPENDING_LIMIT';
  if (['PERMISSION_DENIED','EXTERNAL_TRANSFERS_DENIED','MARKETPLACE_FUNDING_DENIED','MCP_READ_ONLY'].includes(code ?? '')) return 'PERMISSION_DENIED';
  if (['SOURCE_FENCED','ACCOUNT_RESERVED','POOL_BUSY','PAYMENT_IN_PROGRESS','WALLET_BUSY','ACCOUNT_BUSY'].includes(code ?? '')) return 'SOURCE_FENCED';
  if (['REQUEST_CONFLICT','HANDLE_REUSE'].includes(code ?? '')) return 'REQUEST_CONFLICT';
  const allowed = ['NANO_WORK_INVALID','NATIVE_BASELINE_UNAVAILABLE','INSUFFICIENT_FUNDS','NETWORK_MISMATCH','WALLET_SETUP_REQUIRED','WALLET_RESPONSE_INVALID',
    'REQUEST_CONFLICT','INVALID_REQUEST','NOT_FOUND','JOURNAL_NOT_FOUND','RPC_CONFLICT','JOURNAL_CONFLICT','RECEIVE_RECOVERY_UNAVAILABLE'];
  return code && allowed.includes(code) ? code : 'WALLET_REJECTED';
}

/** This endpoint is private to Marketplace's child process, never part of the public tool catalog. */
export function createWalletHost(env: NodeJS.ProcessEnv = process.env): McpServer {
  const server = new McpServer({name:'marketplace-private-wallet',version:'0.1.0'});
  server.registerTool('wallet_call', {
    description:'Private typed wallet adapter request. No generic hash signing, key export or remote plugin loading.',
    inputSchema:z.strictObject({asset:z.enum(['ATTO','XNO']),operation:z.enum(walletOperations),
      input:z.record(z.string(),z.unknown()), marketplaceWork:z.literal(true).optional()}),
  }, async (request, context) => {
    try {
      const workProvider: NanoWorkProvider | undefined = request.marketplaceWork ? async (hash, difficulty) => {
        const result = await context.mcpReq.send({method:nanoWorkMethod, params:{hash, difficulty}},
          nanoWorkResult, {timeout:120_000});
        return result.work;
      } : undefined;
      const result = await executeWalletRequest(request, env, workProvider);
      const structuredContent = {result};
      return {content:[{type:'text',text:JSON.stringify(structuredContent)}],structuredContent};
    } catch(error) {
      const code=publicWalletErrorCode(error);
      const message=code==='RECEIVE_RECOVERY_UNAVAILABLE'
        ? 'Recovery data is temporarily unavailable. Retry wallet_receive with the original incoming SEND hash; its candidate is unchanged.'
        : 'The local wallet rejected the operation. Check its terminal configuration, permissions and original request status.';
      const structuredContent={error:{code,message}};
      return {content:[{type:'text',text:JSON.stringify(structuredContent)}],structuredContent,isError:true};
    }
  });
  return server;
}

export async function runWalletHost(env: NodeJS.ProcessEnv): Promise<void> {
  await createWalletHost(env).connect(new StdioServerTransport());
}
