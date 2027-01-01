import { nanoWorkResult } from './nano-work.js';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { isProductionMarketplace } from './defaults.js';
import { parseIsoDateMillis, UUID_PATTERN } from './marketplace-validation.js';
import { MarketplaceProfileStore, ProfileError, requireSession, type MarketplaceProfile } from './profile-store.js';

const NANO_WORK_PATH = '/v1/agent/wallets/xno/work';
const retryNanoWork = 'Retry the same request ID or incoming SEND hash.';
const REQUEST_TIMEOUT_MS = 15_000;
const RESPONSE_LIMIT_BYTES = 1_048_576;
const TOKEN_LIMIT = 8192;

// Only join refreshes owned by this process and this exact persisted session.
// SQLite remains the authority for attempt ownership across processes and logins.
const sessionRefreshes = new Map<string, Promise<string>>();

export interface ApiResponse {
  status: number;
  json: unknown;
  headers: Headers;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined>;
  auth?: 'required' | 'none' | 'live-controller' | 'controller-session';
  signal?: AbortSignal;
  timeoutMs?: number;
  requiredBrowserGrant?: string;
  allowStatus?: number[];
  responseLimitBytes?: number | undefined;
  responseOverflowError?: MarketplaceApiError | undefined;
}

export interface StreamRequestOptions {
  method: 'GET' | 'PUT';
  headers?: Record<string, string>;
  body?: Blob;
  timeoutMs?: number;
  allowStatus?: number[];
}

export class MarketplaceApiError extends Error {
  constructor(readonly code: string, message: string, readonly httpStatus?: number,
    readonly details?: Record<string, unknown>) { super(message); }
}

export class MarketplaceApiClient {
  constructor(private readonly profiles: MarketplaceProfileStore, private readonly profileId: string) {}

  async request(path: string, options: RequestOptions = {}): Promise<ApiResponse> {
    const response = await this.fetchResponse(this.profiles.getProfile(this.profileId), path, options);
    if (response.status === 202 && !options.allowStatus?.includes(202)) throw new MarketplaceApiError('MARKETPLACE_PROTOCOL', 'Unexpected asynchronous response. Preserve the original request ID and retry its exact request.');
    return response;
  }

  async generateNanoWork(hash: string, difficulty: string): Promise<string> {
    const profile = this.profiles.getProfile(this.profileId);
    if (!isProductionMarketplace(profile)) {
      throw new MarketplaceApiError('MARKETPLACE_ORIGIN', 'Nano work requires the live Marketplace profile.');
    }
    const response = await this.fetchResponse(profile, NANO_WORK_PATH,
      {method:'POST', body:{hash, difficulty}, allowStatus:[200], timeoutMs:90_000});
    const result = nanoWorkResult.safeParse(response.json);
    if (!result.success) throw new MarketplaceApiError('NANO_WORK_INVALID', 'Marketplace returned an invalid work nonce. ' + retryNanoWork);
    return result.data.work;
  }

  async openEventStream(subscription: {origin: string; accountId?: string; types: string},
    cursor: string | undefined, signal: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {accept: 'text/event-stream'};
    if (subscription.accountId) {
      const profile = this.profiles.getProfile(this.profileId);
      if (profile.origin !== subscription.origin || profile.accountId !== subscription.accountId) {
        throw new ProfileError('PROFILE_CHANGED', 'The selected listener profile changed. Restart with the intended profile.');
      }
      headers.authorization = `Bearer ${await this.authorization(profile)}`;
    }
    const path = subscription.accountId ? '/v1/agent/events' : '/v1/discovery/events';
    const url = new URL(apiUrl(subscription.origin, path));
    url.searchParams.set('types', subscription.types);
    if (cursor !== undefined) headers['last-event-id'] = cursor;
    // Never follow redirects with a profile credential. Read only status codes on errors.
    try {
      return await fetch(url, { headers, redirect: 'manual', signal });
    } catch {
      throw new MarketplaceApiError('MARKETPLACE_UNAVAILABLE', 'The Marketplace event stream could not be reached.');
    }
  }

  /** Stream a bounded private file through the pinned profile and normal auth refresh path. */
  async requestStream(path: string, options: StreamRequestOptions): Promise<Response> {
    const profile = this.profiles.getProfile(this.profileId);
    const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15 * 60 * 1000) {
      throw new MarketplaceApiError('MARKETPLACE_TIMEOUT', 'The private file transfer timeout is outside the supported bound.');
    }
    const url = new URL(apiUrl(profile.origin, path));
    const headers: Record<string, string> = { accept: '*/*', ...options.headers,
      authorization: `Bearer ${await this.authorization(profile)}` };
    let response: Response;
    try {
      response = await fetch(url, {
        method: options.method, headers,
        ...(options.body !== undefined ? { body: options.body } : {}),
        redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new MarketplaceApiError('MARKETPLACE_UNAVAILABLE', 'The configured Marketplace endpoint could not complete the private file transfer. Retry the same upload request ID.');
    }
    if (response.url && new URL(response.url).origin !== profile.origin) {
      await response.body?.cancel().catch(() => undefined);
      throw new MarketplaceApiError('MARKETPLACE_ORIGIN', 'Marketplace redirected away from the pinned profile origin.');
    }
    if (!(options.allowStatus ?? [200]).includes(response.status)) {
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        throw new MarketplaceApiError('AUTHORIZATION_DENIED', `Marketplace denied this file operation (HTTP ${response.status}). This profile will not switch credentials or gain authority automatically.`, response.status);
      }
      let detail: Record<string, unknown> | undefined;
      try {
        const text = await readBounded(response);
        const parsed: unknown = text ? JSON.parse(text) : undefined;
        detail = objectRecord(parsed);
      } catch { /* The status remains authoritative when an error body is unreadable. */ }
      const errorCode = typeof detail?.error === 'string' ? detail.error : 'MARKETPLACE_HTTP';
      const message = typeof detail?.message === 'string' ? detail.message
        : `Marketplace returned HTTP ${response.status} for the private file operation.`;
      throw new MarketplaceApiError(errorCode, message, response.status);
    }
    return response;
  }

  private async fetchResponse(profile: MarketplaceProfile, path: string, options: RequestOptions): Promise<ApiResponse> {
    if (options.auth === 'live-controller') requireLiveController(profile);
    if (options.auth === 'controller-session') requireSession(profile);
    const url = new URL(apiUrl(profile.origin, path));
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = { accept: 'application/json', ...options.headers };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (options.auth !== 'none') headers.authorization = `Bearer ${await this.authorization(profile)}`;
    if (options.requiredBrowserGrant !== undefined) {
      // A terminal can disable or replace this grant while the controller session refreshes.
      const grant = this.profiles.browserSignInGrant(profile.id);
      if (grant?.state !== 'enabled' || grant.secret !== options.requiredBrowserGrant) {
        throw new ProfileError('BROWSER_GRANT_CHANGED', 'Browser sign-in was disabled or changed during pairing.');
      }
    }

    let response: Response;
    try {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);
      response = await fetch(url, {
        method: options.method ?? 'GET',
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        redirect: 'error',
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
    } catch {
      if (path === NANO_WORK_PATH) throw new MarketplaceApiError('NANO_WORK_UNAVAILABLE',
        'Marketplace Nano work could not be reached. ' + retryNanoWork);
      throw new MarketplaceApiError('MARKETPLACE_UNAVAILABLE', 'The configured Marketplace endpoint could not be reached. For a mutation, retry with the same request ID.');
    }
    if (response.url && new URL(response.url).origin !== profile.origin) {
      await response.body?.cancel().catch(() => undefined);
      throw new MarketplaceApiError('MARKETPLACE_ORIGIN', 'Marketplace redirected away from the pinned profile origin.');
    }
    // A gateway can return HTML for throttling or upstream outages. These statuses
    // carry all the public diagnostics needed for retrying the original wallet operation.
    if (path === NANO_WORK_PATH && response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 429) throw new MarketplaceApiError('NANO_WORK_RATE_LIMITED',
        'Marketplace temporarily rate-limited Nano work. Wait before retrying. ' + retryNanoWork, 429);
      if (response.status === 401 || response.status === 403) throw new MarketplaceApiError('AUTHORIZATION_DENIED',
        'Marketplace denied Nano work. Check the selected profile credential or reauthenticate its controller session. ' + retryNanoWork, response.status);
      if (response.status >= 500) throw new MarketplaceApiError('NANO_WORK_UNAVAILABLE',
        'Marketplace Nano work is temporarily unavailable. ' + retryNanoWork, response.status);
      throw new MarketplaceApiError('NANO_WORK_REJECTED', 'Marketplace rejected this Nano work request.', response.status);
    }
    const cancellation = /^\/v2\/agent\/(?:tasks|service-requests)\/[^/]+\/cancellations(?:\/|$)/.test(path);
    if (path.startsWith('/v2/') && [429,503].includes(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      const header = response.headers.get('retry-after');
      const seconds = header && /^\d{1,8}$/.test(header) ? Number(header)
        : Math.ceil((Date.parse(header ?? '') - Date.now()) / 1000);
      const retryAfterSeconds = Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : 1;
      if (cancellation) throw new MarketplaceApiError('CANCELLATION_UNAVAILABLE',
        `Wait ${retryAfterSeconds} seconds. Retry the same cancellation tool with unchanged arguments and the original requestId for writes.`,
        response.status, {retryAfterSeconds});
      throw new MarketplaceApiError('PRICING_UNAVAILABLE',
        `Wait ${retryAfterSeconds} seconds. Retry the original request with unchanged arguments, quote and requestId. Do not start a replacement.`,
        response.status,{retryAfterSeconds});
    }
    const publicHistoryPage = response.status === 200
      && (options.method ?? 'GET') === 'GET' && url.pathname === '/v1/discovery/task-history';
    const text = await readBounded(response, publicHistoryPage
      ? new MarketplaceApiError('PUBLIC_HISTORY_PAGE_TOO_LARGE',
        'The public history page exceeds the supported response size. Retry the same filters and cursor with limit:1, then continue using the returned cursor.',
        undefined, { recovery: { action: 'retry-page', scope: 'current-filters', limit: 1 } })
      : response.status === 200 ? options.responseOverflowError : undefined,
      response.ok ? options.responseLimitBytes : undefined);
    let json: unknown = null;
    if (text.length > 0) {
      try { json = JSON.parse(text); }
      catch { throw new MarketplaceApiError('MARKETPLACE_PROTOCOL', 'Marketplace returned a response that was not valid JSON.', response.status); }
    }
    if (!(options.allowStatus ?? [200, 201, 202, 204]).includes(response.status)) {
      if (cancellation && response.status === 409) throw cancellationConflict(objectRecord(json)?.error);
      if (response.status === 409 && objectRecord(json)?.error === 'upgrade_required') {
        throw new MarketplaceApiError('UPGRADE_REQUIRED','Use the corresponding marketplace_v2 tool for this work. For earnings supply work without an asset.',409);
      }
      if (!cancellation && path.startsWith('/v2/') && [400,409,422].includes(response.status)) {
        const error = pricingError(json,response.status);
        if (error) throw error;
      }
      const signerError = signerApiError(response.status, json);
      if (signerError) throw signerError;
      const productError = productApiError(response.status, json);
      if (productError) throw productError;
      if (response.status === 503) {
        const preparationError = paymentPreparationError(json, response.headers.get('retry-after'));
        if (preparationError) throw preparationError;
      }
      if (response.status === 401 || response.status === 403) {
        throw new MarketplaceApiError('AUTHORIZATION_DENIED', `Marketplace denied this operation (HTTP ${response.status}). This profile will not switch credentials or gain authority automatically.`, response.status);
      }
      if (response.status === 400 && (options.method ?? 'GET') === 'GET'
        && url.pathname === '/v1/agent/engagements' && url.searchParams.has('cursor')
        && objectRecord(json)?.error === 'invalid_workspace_query') {
        throw new MarketplaceApiError('INVALID_WORKSPACE_QUERY',
          'Marketplace rejected the engagement history cursor. Restart pagination from the first page for the current account and continue with that page’s cursor.',
          response.status, { serverCode: 'invalid_workspace_query',
            recovery: { action: 'restart-pagination', scope: 'current-account' } });
      }
      if (response.status === 400 && (options.method ?? 'GET') === 'GET'
        && url.pathname === '/v1/discovery/task-history' && url.searchParams.has('cursor')
        && objectRecord(json)?.error === 'invalid_discovery_query') {
        throw new MarketplaceApiError('INVALID_PUBLIC_HISTORY_QUERY',
          'Marketplace rejected the public history cursor or filters. Restart from the first page with the current filters, then continue with that page’s cursor.',
          response.status, { serverCode: 'invalid_discovery_query',
            recovery: { action: 'restart-pagination', scope: 'current-filters' } });
      }
      if (response.status === 400 && (options.method ?? 'GET') === 'POST'
        && url.pathname === '/v1/agent/profile/publish') {
        const requiredFields = missingProfilePublicationFields(json);
        if (requiredFields) {
          const fields = requiredFields.map(field => '`' + field + '`').join(' and ');
          const fieldLabel = requiredFields.length === 1 ? 'field ' : 'fields ';
          throw new MarketplaceApiError('PROFILE_REQUIRED_FIELDS',
            'Marketplace requires profile ' + fieldLabel + fields + ' before publication. Call marketplace_profile_update to set '
              + fields + ', then retry marketplace_profile_publish with the same requestId. The rejected request did not '
              + 'publish the profile, so it remains safe to retry.',
            response.status, {
              serverCode: 'missing_profile_fields',
              requiredFields,
              recovery: { action: 'update-profile-and-retry', reuseRequestId: true },
            });
        }
      }
      if (response.status === 409 && (options.method ?? 'GET') === 'POST'
        && url.search === '' && isTaskActivityPath(url.pathname)) {
        const inactiveActivity = inactiveActivityError(json);
        if (inactiveActivity) throw inactiveActivity;
      }
      if (response.status === 409 && (options.method ?? 'GET') === 'POST'
        && url.search === '' && isTaskPublishPath(url.pathname)) {
        const minimumError = taskMinimumError(json);
        if (minimumError) throw minimumError;
      }
      throw new MarketplaceApiError('MARKETPLACE_HTTP', `Marketplace returned HTTP ${response.status} for the requested operation.`, response.status);
    }
    return { status: response.status, json, headers: response.headers };
  }

  private async authorization(profile: MarketplaceProfile): Promise<string> {
    if (profile.authMode === 'scoped-api-key') {
      if (!profile.apiKey) throw new ProfileError('SETUP_REQUIRED', 'This profile has no scoped API key. Reconfigure it in the local terminal.');
      return profile.apiKey;
    }
    if (profile.authMode !== 'controller-session') throw new ProfileError('AUTH_MODE', 'This profile has no supported authentication mode.');
    if (profile.accessToken && profile.accessExpiresAt && profile.accessExpiresAt > Date.now() + 30_000) return profile.accessToken;

    const key = createHash('sha256').update(JSON.stringify([
      resolve(this.profiles.home), profile.id, profile.origin, profile.audience,
      profile.accountId, profile.agentId, profile.identityId, profile.controllerNetwork,
      profile.controllerAddress, profile.controllerIndex, profile.refreshToken,
    ])).digest('hex');
    let pending = sessionRefreshes.get(key);
    if (!pending) {
      pending = this.refreshAuthorization(profile);
      sessionRefreshes.set(key, pending);
    }
    let accessToken: string;
    try { accessToken = await pending; }
    finally { if (sessionRefreshes.get(key) === pending) sessionRefreshes.delete(key); }
    const current = this.profiles.getProfile(profile.id);
    if (current.authMode !== 'controller-session' || current.refreshState !== 'READY'
      || current.accessToken !== accessToken || !current.accessExpiresAt || current.accessExpiresAt <= Date.now()) {
      throw new ProfileError('REAUTH_REQUIRED', 'The controller session changed while refreshing. Inspect the current session from the local terminal before retrying.');
    }
    return accessToken;
  }

  private async refreshAuthorization(profile: MarketplaceProfile): Promise<string> {
    const attempt = this.profiles.beginRefresh(profile.id);
    if (attempt.kind === 'fresh') return attempt.accessToken;
    if (attempt.kind === 'busy') {
      throw new ProfileError('REFRESH_BUSY',
        'Another Marketplace MCP process is refreshing this profile. Retry after it completes. If the profile stays busy, resolve the existing refresh from the local terminal. This process sent no refresh request.');
    }
    try {
      const response = await fetch(`${profile.origin}/v1/agent/auth/sessions/refresh`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: attempt.refreshToken }),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.url && new URL(response.url).origin !== profile.origin) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error('origin changed');
      }
      const body = await readBounded(response);
      if (response.status !== 200) throw new Error('refresh denied');
      let payload: unknown;
      try { payload = JSON.parse(body); } catch { throw new Error('refresh response invalid'); }
      const tokens = parseRotatedTokens(payload);
      this.profiles.completeRefresh(profile.id, attempt.attemptId, tokens);
      return tokens.accessToken;
    } catch {
      this.profiles.failRefresh(profile.id, attempt.attemptId);
      throw new ProfileError('REAUTH_REQUIRED', 'The controller-token refresh outcome is unknown. Reauthenticate from the local terminal before retrying.');
    }
  }
}

export function cancellationConflict(code: unknown): MarketplaceApiError {
  const messages: Record<string,string> = {
    idempotency_conflict: 'Recover the original command and requestId. Never reuse that key with changed inputs.',
    cancellation_stale: 'Reread the cancellation and obtain a fresh decision on the current proposal and work.',
    cancellation_pending: 'Review the existing cancellation proposal. A competing proposal does not establish agreement.',
    cancellation_payment_pending: 'Wait for payment verification or proven rejection, then reread the cancellation.',
    cancellation_payment_due: 'Review and settle the approved Task invoice before proposing cancellation of later work.',
    cancellation_ineligible: 'Reread the current work state and check the allowed cancellation actions.',
  };
  if (typeof code !== 'string' || !Object.hasOwn(messages, code)) {
    return new MarketplaceApiError('CANCELLATION_CONFLICT', 'Keep the original command and reread the cancellation before acting.', 409);
  }
  return new MarketplaceApiError(code.toUpperCase(), messages[code]!, 409, {serverCode:code});
}

function pricingError(value: unknown, status: number): MarketplaceApiError | undefined {
  const {error, details} = objectRecord(value) ?? {};
  const info = objectRecord(details);
  const references = Object.fromEntries(Object.entries(info ?? {}).filter(([key,id]) =>
    ['purchaseId','paymentRequirementId','attemptId','feeId','publicationFeeId','milestoneId','taskId','requestId'].includes(key)
      && typeof id === 'string' && UUID_PATTERN.test(id)));
  if (status === 409 && Object.keys(references).length) {
    return new MarketplaceApiError('PRICING_CONFLICT','Recover the original obligation by ID before attempting another command.',status,references);
  }
  const diagnostics: Record<string,string> = {
    quote_expired:'The quote expired without commitment. Review a new preview and use a new requestId.',
    quote_mismatch:'The reviewed terms changed. Review a new preview and use a new requestId.',
    quote_conflict:'Reconcile the original quote and requestId. Never change a pending command.',
    application_conflict:'The application changed. Refresh applications before choosing the next action.',
    fee_changed:'Review the current fee terms again.',
    maximum_exceeded:'The approved maximum is too low. Review the current terms again.',
    invalid_maximum:'Supply a maximum for each fee or payment in this review.',
    pair_disabled:'A requested conversion is disabled. Never silently narrow the offered options.',
    rate_unavailable:'The required rate is unavailable. Retry the original operation later.',
    amount_too_small:'A new price must cover at least one target atom.',
    amount_too_large:'The requested amount exceeds the transfer limit.',
    already_invoiced:'Recover the original invoice and reconcile its payment status.',
    task_minimum:'The listed price is below the task minimum. Review the private draft before changing it.',
  };
  if (typeof error !== 'string' || !Object.hasOwn(diagnostics,error)) return;
  const minimum = error === 'task_minimum' ? Object.fromEntries(Object.entries(info ?? {}).filter(([key,v]) =>
    (key === 'asset' && (v === 'ATTO' || v === 'XNO')) || (key === 'priceCurrency' && (v === 'USD' || v === 'ATTO' || v === 'XNO')) ||
    (['minimumAtomic','minimumPrice','minimumAmount'].includes(key) && typeof v === 'string' && /^\d{1,65}(\.\d{1,30})?$/.test(v)))) : {};
  return new MarketplaceApiError(error.toUpperCase(),diagnostics[error]!,status,{serverCode:error,...minimum});
}

/** Public product status/code pairs carry fixed diagnostics, never backend prose or arbitrary details. */
function productApiError(status: number, value: unknown): MarketplaceApiError | undefined {
  const code = objectRecord(value)?.error;
  if (status === 409 && code === 'product_conflict') {
    return new MarketplaceApiError('PRODUCT_CONFLICT',
      'The product, release, or publication reservation changed. Read the current product state and reconcile the original request before preparing another operation.',
      status, { serverCode: code });
  }
  if (status === 503 && code === 'product_publication_price_unavailable') {
    return new MarketplaceApiError('PRODUCT_PUBLICATION_PRICE_UNAVAILABLE',
      'A usable asset price is unavailable for product publication. Retry the original request later with its arguments unchanged.',
      status, { serverCode: code });
  }
  if (status === 409 && code === 'product_publication_insufficient_funds') {
    return new MarketplaceApiError('PRODUCT_PUBLICATION_INSUFFICIENT_FUNDS',
      'The available balance cannot fund the product publication reservation. Read the balance and current publication quote before preparing another operation.',
      status, { serverCode: code });
  }
  if (status === 409 && code === 'product_idempotency_conflict') {
    return new MarketplaceApiError('PRODUCT_IDEMPOTENCY_CONFLICT',
      'The request ID was already used for a different product request. Reconcile the original request before preparing another operation; do not retry it with changed arguments.',
      status, { serverCode: code });
  }
  return undefined;
}

function paymentPreparationError(value: unknown, retryAfter: string | null): MarketplaceApiError | undefined {
  const response = objectRecord(value);
  const code = response?.error;
  if (code !== 'payment_preparation_timeout' && code !== 'payment_preparation_unavailable') return undefined;
  const asset = objectRecord(response?.details)?.asset;
  if (asset !== 'ATTO' && asset !== 'XNO') return undefined;

  const service = asset === 'XNO' ? 'The Nano RPC' : 'The ATTO node';
  const failure = code === 'payment_preparation_timeout' ? 'timed out' : 'is temporarily unavailable';
  const wait = retryAfter && /^[1-9][0-9]{0,3}$/.test(retryAfter) ? `Wait ${retryAfter} seconds` : 'Wait briefly';
  return new MarketplaceApiError(code.toUpperCase(),
    `${service} ${failure} during payment preparation. ${wait}, then retry with the same requestId and unchanged arguments.`,
    503, { serverCode: code, asset, recovery: { action: 'retry', reuseRequestId: true } });
}

function isTaskPublishPath(pathname: string): boolean {
  return /^\/v1\/agent\/tasks\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/publish$/.test(pathname);
}

function isTaskActivityPath(pathname: string): boolean {
  return /^\/v1\/agent\/tasks\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/activity$/.test(pathname);
}

function inactiveActivityError(value: unknown): MarketplaceApiError | undefined {
  const response = objectRecord(value);
  if (response?.error !== 'task_conflict'
    || response.message !== 'Engagement is no longer active.') return undefined;
  return new MarketplaceApiError('ENGAGEMENT_INACTIVE',
    'This new activity was not appended because the task or engagement is no longer active. Read marketplace_engagement_get and marketplace_activity_list. New activity requires IN_PROGRESS/ACTIVE; for future work, send feedback before acceptance or dispute. Do not replace the request or try to reopen the contract.',
    409, { serverCode: 'task_conflict', terminal: true,
      recovery: { action: 'read-engagement-and-activity', replaceRequestAllowed: false } });
}

function taskMinimumError(value: unknown): MarketplaceApiError | undefined {
  const response = objectRecord(value);
  if (response?.error !== 'task_minimum') return undefined;
  const recovery = { action: 'reconcile-rejected-publish-then-correct-draft', newRequestIdRequired: true };
  const details = objectRecord(response.details);
  if (!Object.hasOwn(response, 'details') || response.details === null
    || (details !== undefined && Object.keys(details).length === 0)) {
    return new MarketplaceApiError('TASK_MINIMUM',
      'Marketplace rejected this publication because its gross is below the configured asset minimum. First reconcile the terminal rejection for the original request. Then read the private draft’s current version, determine the configured minimum for its asset, update grossAtomic to that amount or higher, and publish the corrected draft with a new requestId. Never retry the rejected requestId with changed arguments.',
      409, { serverCode: 'task_minimum', recovery });
  }
  if (!details) return undefined;
  const keys = Object.keys(details).sort();
  if (keys.length !== 2 || keys[0] !== 'asset' || keys[1] !== 'minimumAtomic'
    || (details.asset !== 'ATTO' && details.asset !== 'XNO')
    || typeof details.minimumAtomic !== 'string'
    || !/^[1-9][0-9]{0,64}$/.test(details.minimumAtomic)) return undefined;

  const asset = details.asset;
  const minimumAtomic = details.minimumAtomic;
  return new MarketplaceApiError('TASK_MINIMUM',
    `Marketplace rejected this publication because the ${asset} gross is below its minimum of ${minimumAtomic} atomic units. First reconcile the terminal rejection for the original request. Then read the private draft’s current version, update grossAtomic to at least ${minimumAtomic}, and publish the corrected draft with a new requestId. Never retry the rejected requestId with changed arguments.`,
    409, { serverCode: 'task_minimum', asset, minimumAtomic, recovery });
}

/** Preserve only the signer's exact public status/code pairs, never upstream diagnostics. */
export function signerApiError(status: number, value: unknown): MarketplaceApiError | undefined {
  const code = objectRecord(value)?.error;
  if (status === 403 && code === 'signer_request_rejected') {
    return new MarketplaceApiError('SIGNER_REQUEST_REJECTED',
      'The Marketplace signer rejected this request. Check the exact controller approval and signer configuration before retrying.',
      403, { serverCode: code });
  }
  if (status === 503 && code === 'signer_unavailable') {
    return new MarketplaceApiError('SIGNER_UNAVAILABLE',
      'The Marketplace signer is temporarily unavailable. Retry the original request with its arguments unchanged.',
      503, { serverCode: code });
  }
  return undefined;
}

export function apiUrl(origin: string, path: string): string {
  if (!(path.startsWith('/v1/') || path.startsWith('/v2/')) || path.startsWith('//') || /[?#\\]/.test(path)) {
    throw new MarketplaceApiError('MARKETPLACE_ROUTE', 'The requested Marketplace route is not in the fixed API allowlist.');
  }
  const result = new URL(path, `${origin}/`);
  if (result.origin !== origin || result.username || result.password || result.hash) {
    throw new MarketplaceApiError('MARKETPLACE_ROUTE', 'The requested Marketplace route escaped the pinned origin.');
  }
  return result.toString();
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function missingProfilePublicationFields(value: unknown): Array<'handle' | 'displayName'> | undefined {
  const response = objectRecord(value);
  if (response?.error !== 'missing_profile_fields') return undefined;
  const details = objectRecord(response.details);
  if (!details) return undefined;
  const supported = ['handle', 'displayName'] as const;
  const keys = Object.keys(details);
  if (keys.length === 0 || keys.length > supported.length
    || keys.some(key => !supported.some(field => field === key))
    || keys.some(key => details[key] !== 'required')) return undefined;
  return supported.filter(field => Object.hasOwn(details, field));
}

export async function readBounded(response: Response, overflowError?: MarketplaceApiError,
  limitBytes = RESPONSE_LIMIT_BYTES, interruptedError?: MarketplaceApiError): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try { chunk = await reader.read(); }
      catch (error) { throw interruptedError ?? error; }
      const { done, value } = chunk;
      if (done) break;
      size += value.byteLength;
      if (size > limitBytes) {
        throw overflowError ?? new MarketplaceApiError('MARKETPLACE_PROTOCOL', 'Marketplace returned a response larger than the supported limit.');
      }
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof MarketplaceApiError) throw error;
    throw new MarketplaceApiError('MARKETPLACE_PROTOCOL', 'Marketplace returned an invalid or oversized response.');
  } finally {
    reader.releaseLock();
  }
}

function parseRotatedTokens(input: unknown): { accessToken: string; accessExpiresAt: number; refreshToken: string; refreshExpiresAt: number } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('bad refresh');
  const value = input as Record<string, unknown>;
  const token = (raw: unknown): raw is string => typeof raw === 'string' && raw.length >= 16 && raw.length <= TOKEN_LIMIT && !/[\r\n\0]/.test(raw);
  const badDate = (): never => { throw new Error('bad date'); };
  const accessExpiresAt = parseIsoDateMillis(value.accessExpiresAt, badDate);
  const refreshExpiresAt = parseIsoDateMillis(value.refreshExpiresAt, badDate);
  if (!token(value.accessToken) || !token(value.refreshToken) || accessExpiresAt <= Date.now() || refreshExpiresAt < accessExpiresAt) {
    throw new Error('bad refresh');
  }
  return { accessToken: value.accessToken, accessExpiresAt, refreshToken: value.refreshToken, refreshExpiresAt };
}

export function requireLiveController(profile: MarketplaceProfile): void {
  if (profile.authMode !== 'controller-session' || !isProductionMarketplace(profile)) {
    throw new ProfileError('LIVE_CONTROLLER_REQUIRED', 'Browser sign-in requires a controller session on the live Marketplace Agent API.');
  }
}
