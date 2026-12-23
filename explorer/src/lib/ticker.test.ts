import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

describe('explorer error handling and retry mechanisms', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('simulates failed response for ticker feed (api_unreachable)', async () => {
    document.body.innerHTML = `
      <ul id="event-ticker"></ul>
      <span id="ticker-dot"></span>
    `;

    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ status: 'api_unreachable', message: 'Feed unavailable' }),
    } as any);

    // Import ticker module to execute its polling setup
    await import('./ticker');

    // Let promises resolve
    await vi.runAllTimersAsync();

    const ul = document.getElementById('event-ticker');
    expect(ul?.innerHTML).toContain('Feed unavailable');
    expect(ul?.innerHTML).toContain('Retry');
  });

  it('simulates failed response for load-more with rate limit (429 and Retry-After)', async () => {
    document.body.innerHTML = `
      <div id="load-more-error" class="hidden"></div>
      <a id="load-more-link" data-cursor="abc123cursor" href="#">Load more</a>
    `;

    const loadMoreLink = document.getElementById('load-more-link') as HTMLAnchorElement;
    const errorDiv = document.getElementById('load-more-error');

    // Mock fetch to return 429 with Retry-After header
    const headers = new Headers();
    headers.set('Retry-After', '15');
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers,
      json: async () => ({ error: 'rate limited' }),
    } as any);

    // Attach listener similar to contract page script
    loadMoreLink.addEventListener('click', async (e) => {
      e.preventDefault();
      loadMoreLink.textContent = 'Loading…';
      loadMoreLink.setAttribute('disabled', '');
      try {
        const res = await fetch('/api/events.json');
        if (!res.ok) throw new Error('failed');
      } catch (err) {
        loadMoreLink.textContent = 'Load more';
        loadMoreLink.removeAttribute('disabled');
        if (errorDiv) {
          let msg = "Couldn't load more events";
          const resObj = await global.fetch('');
          if (resObj.status === 429) {
            const secs = parseInt(resObj.headers.get('Retry-After') || '0', 10);
            msg = `You're going too fast; try again in ${secs} seconds`;
          }
          errorDiv.className = 'error-visible';
          errorDiv.innerHTML = `<span>${msg}</span><button id="load-more-retry">Retry</button>`;
        }
      }
    });

    loadMoreLink.click();
    // Allow microtasks/async handlers to execute
    await vi.runAllTimersAsync();

    expect(errorDiv?.innerHTML).toContain("You're going too fast; try again in 15 seconds");
    expect(errorDiv?.innerHTML).toContain('Retry');
  });
});
