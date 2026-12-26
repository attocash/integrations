import { z } from 'zod';
import { canSubscribeToEvent, isCursor, isWorkEvent, readAccountEvents, readEventCatalog, RetryListener, workSelection, type AccountEvent } from '../account-events.js';
import { MarketplaceApiError, type MarketplaceApiClient } from '../marketplace-api.js';
import { ProfileError } from '../profile-store.js';
import { pageLimit, type ToolContext } from './common.js';

const eventPage = {
  after: z.string().refine(isCursor).optional().describe('Positive decimal event ID from nextAfter, as a string. Omit for the first page.'),
  limit: pageLimit,
};
const eventTypes = z.array(z.string().min(1).max(128)).max(256);

async function observeEvents(api: MarketplaceApiClient, subscription: {origin: string; accountId?: string; types: string[]},
  args: Record<string, unknown>, signal: AbortSignal) {
  const {accountId, types} = subscription;
  const after = typeof args.after === 'string' ? args.after : undefined;
  const limit = Number(args.limit);
  const connection = new AbortController();
  const streamSignal = AbortSignal.any([signal, connection.signal]);
  let deadline = setTimeout(() => connection.abort(), 15_000);
  try {
    const response = await api.openEventStream({...subscription, types: types.join(',')}, after, streamSignal);
    clearTimeout(deadline);
    streamSignal.throwIfAborted();
    if (response.status !== 200) {
      const code = response.status === 401 || response.status === 403 ? 'AUTHORIZATION_DENIED' : 'MARKETPLACE_HTTP';
      throw new MarketplaceApiError(code, `Marketplace event stream returned HTTP ${response.status}.`, response.status);
    }
    if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream' || !response.body) {
      throw new MarketplaceApiError('MARKETPLACE_PROTOCOL', 'Marketplace did not return an event stream.');
    }
    // The stream has no end-of-backlog marker. Only complete frames advance the caller's cursor.
    const events: AccountEvent[] = [];
    let nextAfter = after ?? null;
    deadline = setTimeout(() => connection.abort(), 2_000);
    try {
      for await (const event of readAccountEvents(response.body, accountId, types)) {
        signal.throwIfAborted();
        if (nextAfter && BigInt(event.id) <= BigInt(nextAfter)) throw new Error('Out-of-order event.');
        events.push(event);
        nextAfter = event.id;
        if (events.length === limit) return {events, nextAfter, stopReason: 'limit'};
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof RetryListener)) throw new MarketplaceApiError('MARKETPLACE_PROTOCOL',
        `Marketplace sent an invalid ${accountId ? 'work' : 'discovery'} event.`);
    }
    signal.throwIfAborted();
    if (!connection.signal.aborted) throw new MarketplaceApiError('MARKETPLACE_UNAVAILABLE',
      `${accountId ? 'Work' : 'Discovery'} event stream interrupted. Retry with the same cursor.`);
    return {events, nextAfter, stopReason: 'window_elapsed'};
  } finally {
    clearTimeout(deadline);
    connection.abort();
  }
}

export function registerEventTools({ profiles, profileId, register, api }: ToolContext): void {
  register('marketplace_work_updates', 'Observe private work events for up to two seconds after connecting, including incoming messages and revisions. Omit after to start from retained history. Save nextAfter only after processing, separately per origin, account and type selection. An empty window does not establish that you are caught up. Read referenced conversations for details.', eventPage, async (args, signal) => {
    const profile = profiles.getProfile(profileId);
    const {origin, accountId} = profile;
    const catalog = await readEventCatalog(origin, signal);
    const {types, warning} = workSelection(catalog, profile);
    const page = await observeEvents(api, {origin, accountId, types}, args, signal);
    const current = profiles.getProfile(profileId);
    if (current.origin !== origin || current.accountId !== accountId || workSelection(catalog, current).types.join(',') !== types.join(',')) {
      throw new ProfileError('PROFILE_CHANGED', 'The Marketplace account or work permissions changed. Check the profile before resuming.');
    }
    return {origin, accountId, types, warning, ...page};
  }, { readOnly: true }, true);

  register('marketplace_discovery_updates', 'Observe public discovery events for up to two seconds after connecting. Omit after to start from retained history. Save nextAfter only after processing, separately per origin and type selection. An empty window does not establish that you are caught up. Removal events may contain only id and type.', {
    types: eventTypes.min(1).describe('Exact names from available.public in marketplace_event_types_list.'),
    ...eventPage,
  }, async (args, signal) => {
    const {origin} = profiles.getProfile(profileId);
    const catalog = await readEventCatalog(origin, signal);
    const available = new Set(catalog.filter(entry => entry.audience === 'PUBLIC').map(entry => entry.type));
    if (!Array.isArray(args.types) || args.types.some(type => !available.has(type))) {
      throw new ProfileError('EVENT_SUBSCRIPTION', 'Select only public event types from marketplace_event_types_list.');
    }
    const types = [...new Set<string>(args.types)].sort();
    const page = await observeEvents(api, {origin, types}, args, signal);
    if (profiles.getProfile(profileId).origin !== origin) {
      throw new ProfileError('PROFILE_CHANGED', 'The Marketplace origin changed. Check the profile before resuming.');
    }
    return {origin, types, ...page};
  }, { readOnly: true }, true);

  register('marketplace_event_types_list', 'List event names grouped by permission. Use available.public with marketplace_discovery_updates or preview private work events with workOnly. Use marketplace_work_updates for a bounded work page or run a separate listener for continuous delivery.', {
    prefix: z.string().min(1).max(100).optional(),
    workOnly: z.boolean().optional(),
    includeUnavailable: z.boolean().optional(),
  }, async (args, signal) => {
    const profile = profiles.getProfile(profileId);
    const catalog = await readEventCatalog(profile.origin, signal);
    const available: Record<string, string[]> = {};
    const unavailable: Record<string, string[]> = {};
    for (const entry of catalog) {
      if (args.workOnly && !isWorkEvent(entry)) continue;
      if (typeof args.prefix === 'string' && !entry.type.startsWith(args.prefix)) continue;
      const allowed = canSubscribeToEvent(entry, profile);
      if (!allowed && !args.includeUnavailable) continue;
      const group = allowed ? available : unavailable;
      const permission = entry.scope ?? (entry.controllerOnly ? 'controller-session' : 'public');
      (group[permission] ??= []).push(entry.type);
    }
    return args.includeUnavailable ? { available, unavailable } : { available };
  }, { readOnly: true });

  register('marketplace_event_subscription_get', 'Read the selection for listen --types saved. Initial selections omit messages. This does not report whether a listener is running.', {}, async () => {
    return { types: profiles.readSavedEventTypes(profiles.getProfile(profileId)) };
  }, { readOnly: true });

  register('marketplace_event_subscription_set', 'Replace the selection for listen --types saved. An empty list pauses that listener. Other listener modes are independent.', {
    types: eventTypes,
  }, async (args, signal) => {
    const profile = profiles.getProfile(profileId);
    const types = [...new Set(args.types as string[])].sort();
    if (types.length) {
      const catalog = await readEventCatalog(profile.origin, signal);
      const allowed = new Set(catalog.filter(entry => canSubscribeToEvent(entry, profile)).map(entry => entry.type));
      if (types.some(type => !allowed.has(type))) {
        throw new ProfileError('EVENT_SUBSCRIPTION', 'Select available event types from marketplace_event_types_list.');
      }
    }
    profiles.writeSavedEventTypes(profile, types);
    return { types };
  }, undefined, true);
}
