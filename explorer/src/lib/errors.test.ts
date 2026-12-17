import { describe, expect, it } from 'vitest';
import { pageStatusForUpstream, setErrorResponse } from './errors';

function response() {
  return { status: 200, headers: new Headers() };
}

describe('pageStatusForUpstream', () => {
  it.each([
    ['malformed event id (API 400)', 400, 400],
    ['event or contract not found', 404, 404],
    ['upstream rate limit', 429, 429],
    ['API key missing', 401, 500],
    ['API key invalid', 403, 500],
    ['API unreachable', 0, 502],
    ['API 500', 500, 502],
    ['API 502', 502, 502],
    ['API 503', 503, 503],
  ])('%s -> %i', (_label, upstream, expected) => {
    expect(pageStatusForUpstream(upstream)).toBe(expected);
  });

  it('treats non-API failures such as timeouts as a bad gateway', () => {
    expect(pageStatusForUpstream(undefined)).toBe(502);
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
