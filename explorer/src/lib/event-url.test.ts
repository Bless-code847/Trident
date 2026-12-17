import { describe, expect, it } from 'vitest';
import { eventPath, eventRedirectTarget } from './event-url';

const A = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const B = 'CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const ID = '58d2bb36-0000-0000-0000-000000000000';

describe('eventRedirectTarget', () => {
  it('redirects an event opened under the wrong contract to its real contract', () => {
    expect(eventRedirectTarget(A, { contract_id: B }, ID, 'mainnet')).toBe(
      `/contract/${B}/event/${ID}?network=mainnet`,
    );
  });

  it('does not redirect when the URL already names the emitting contract', () => {
    expect(eventRedirectTarget(B, { contract_id: B }, ID, 'testnet')).toBeNull();
  });
});

describe('eventPath', () => {
  it('encodes path segments', () => {
    expect(eventPath('C/x', 'a b', 'testnet')).toBe('/contract/C%2Fx/event/a%20b?network=testnet');
  });
});
