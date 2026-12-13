import { AttoAddress } from '@attocash/commons-core';
import { validateMarketplaceUserProofApproval } from '@attocash/cli/internal-marketplace';
import { canonicalAddress } from '@attocash/atto-marketplace-nano-adapter/protocol';
import { ProfileError } from './profile-error.js';
import type { MarketplaceProofApprovalRequest } from './approval-files.js';

/** Validate backend-owned typed frames and binding hashes without opening any key store. */
export function validateTypedApproval(input: unknown, options: {
  nativeNetwork?: string; allowExpired?: boolean; now?: number;
} = {}): MarketplaceProofApprovalRequest {
  try {
    const candidate = input as MarketplaceProofApprovalRequest;
    const network = candidate?.controller?.network;
    if (network !== 'ATTO' && network !== 'NANO') throw invalid();
    const frameNetwork = candidate.challenge?.message?.split('\n')[2]?.replace(/^Network: /, '');
    const nativeNetwork = options.nativeNetwork ?? frameNetwork;
    if (!nativeNetwork) throw invalid();
    const request = validateMarketplaceUserProofApproval(input, { network, nativeNetwork,
      ...(options.allowExpired === undefined ? {} : { allowExpired: options.allowExpired }),
      ...(options.now === undefined ? {} : { now: options.now }) });
    if (canonicalController(request.controller.address) !== request.controller.address) throw invalid();
    const action = request.action;
    if (!['login','credential','identity-link','identity-unlink','browser-sign-in-grant','payout'].includes(String(action.kind))) throw invalid();
    if (action.kind === 'payout') {
      for (const address of [action.previousAddress, action.address, action.resultingAddress]) {
        if (address !== null && (typeof address !== 'string' || canonicalController(address) !== address)) throw invalid();
      }
    }
    if (action.kind === 'identity-link') {
      for (const address of [action.authorizingAddress, action.newIdentityAddress]) {
        if (typeof address !== 'string' || canonicalController(address) !== address) throw invalid();
      }
    }
    return request;
  } catch (error) {
    if (error instanceof ProfileError) throw error;
    if (error && typeof error === 'object' && 'code' in error && error.code === 'MARKETPLACE_APPROVAL_EXPIRED') {
      throw new ProfileError('APPROVAL_EXPIRED', 'This exact Marketplace approval has expired. Recover the existing response or request a fresh challenge.');
    }
    throw invalid();
  }
}

function canonicalController(address: string): string {
  return address.startsWith('atto://') ? AttoAddress.parse(address).value : canonicalAddress(address);
}
function invalid(): ProfileError {
  return new ProfileError('APPROVAL_BINDING', 'The typed Marketplace request does not match its exact controller, action, challenge, and binding hash.');
}
