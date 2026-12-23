import { describe, expect, it } from 'vitest';
import { ErrorType, classifyUpstream, getErrorState, setErrorResponse } from './errors';

function response() {
  return { status: 200, headers: new Headers() };
}

describe('classifyUpstream', () => {
  it.each([
    ['API unreachable', 0, ErrorType.UNREACHABLE, ErrorType.UNREACHABLE, 502],
    ['malformed event id (API 400)', 400, ErrorType.API_ERROR, ErrorType.INVALID_EVENT_ID, 400],
    ['API key missing', 401, ErrorType.NOT_CONFIGURED, ErrorType.NOT_CONFIGURED, 500],
    ['API key invalid', 403, ErrorType.NOT_CONFIGURED, ErrorType.NOT_CONFIGURED, 500],
    ['event or contract not found', 404, ErrorType.NOT_FOUND, ErrorType.EVENT_NOT_FOUND, 404],
    ['upstream rate limit', 429, ErrorType.RATE_LIMITED, ErrorType.RATE_LIMITED, 429],
    ['API 500', 500, ErrorType.API_ERROR, ErrorType.API_ERROR, 502],
    ['API 502', 502, ErrorType.API_ERROR, ErrorType.API_ERROR, 502],
    ['API 503', 503, ErrorType.API_ERROR, ErrorType.API_ERROR, 503],
    ['API gateway timeout', 504, ErrorType.TIMEOUT, ErrorType.TIMEOUT, 502],
    ['non-API failure', undefined, ErrorType.UNKNOWN, ErrorType.UNKNOWN, 502],
  ])('%s', (_label, upstream, contract, event, pageStatus) => {
    expect(classifyUpstream(upstream)).toEqual({ type: contract, pageStatus });
    expect(classifyUpstream(upstream, 'event')).toEqual({ type: event, pageStatus });
  });
});

describe('setErrorResponse', () => {
  it('sets the status and Cache-Control: no-store', () => {
    const res = response();
    setErrorResponse(res, 404);
    expect(res.status).toBe(404);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.has('Retry-After')).toBe(false);
  });

  it('passes on Retry-After for rate limits', () => {
    const res = response();
    setErrorResponse(res, 429, '30');
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('30');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('does not set Retry-After on non-429 errors', () => {
    const res = response();
    setErrorResponse(res, 503, '30');
    expect(res.headers.has('Retry-After')).toBe(false);
  });

  it('leaves successful responses untouched when not called', () => {
    const res = response();
    expect(res.status).toBe(200);
    expect(res.headers.has('Cache-Control')).toBe(false);
  });
});

describe('getErrorState INDEXER_BEHIND', () => {
  it('handles full context with numbers and delay estimate', () => {
    const state = getErrorState(ErrorType.INDEXER_BEHIND, {
      lastIndexedLedger: 1000,
      currentLedger: 1120,
    });
    expect(state.details).toBe('Last indexed: 1000. Current ledger: 1120. about 10 mins behind.');
  });

  it('handles partial context (only current ledger)', () => {
    const state = getErrorState(ErrorType.INDEXER_BEHIND, {
      currentLedger: 1120,
    });
    expect(state.details).toBe('Current ledger: 1120.');
  });

  it('handles partial context (only last indexed ledger)', () => {
    const state = getErrorState(ErrorType.INDEXER_BEHIND, {
      lastIndexedLedger: 1000,
    });
    expect(state.details).toBe('Last indexed: 1000.');
  });

  it('handles empty or missing context without placeholder words', () => {
    const state = getErrorState(ErrorType.INDEXER_BEHIND, {});
    expect(state.details).toBeUndefined();
  });
});
