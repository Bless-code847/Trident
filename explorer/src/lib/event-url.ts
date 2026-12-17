import type { Network } from './types';

/** Canonical path of an event page: always under the contract that emitted it. */
export function eventPath(contractId: string, eventId: string, network: Network): string {
  return `/contract/${encodeURIComponent(contractId)}/event/${encodeURIComponent(eventId)}?network=${network}`;
}

/**
 * Where to redirect an event page whose URL names a different contract than
 * the one that emitted the event, or null when the URL is already correct.
 */
export function eventRedirectTarget(
  urlContractId: string,
  event: { contract_id: string },
  eventId: string,
  network: Network,
): string | null {
  if (event.contract_id === urlContractId) return null;
  return eventPath(event.contract_id, eventId, network);
}
