import { describe, expect, it } from 'vitest';
import { ariaCurrent } from './nav';

describe('ariaCurrent', () => {
  it.each([
    ['/status', '/status', undefined, 'page'],
    ['/status/', '/status', undefined, 'page'],
    ['/explorer', '/explorer', ['/contract'], 'page'],
    ['/contract/CABC/event/1', '/explorer', ['/contract'], 'true'],
    ['/contract/CABC', '/status', undefined, undefined],
    ['/statuses', '/status', undefined, undefined],
    ['/', '/explorer', ['/contract'], undefined],
  ])('%s for %s -> %s', (pathname, href, section, expected) => {
    expect(ariaCurrent(pathname, href, section)).toBe(expected);
  });
});
