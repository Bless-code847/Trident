import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollWhileVisible } from './poll';

function fakeDocument() {
  const listeners = new Set<() => void>();
  const doc = {
    hidden: false,
    addEventListener: (type: string, cb: () => void) => {
      if (type === 'visibilitychange') listeners.add(cb);
    },
    removeEventListener: (type: string, cb: () => void) => {
      if (type === 'visibilitychange') listeners.delete(cb);
    },
    setHidden(hidden: boolean) {
      doc.hidden = hidden;
      for (const cb of listeners) cb();
    },
    listenerCount: () => listeners.size,
  };
  return doc;
}

describe('pollWhileVisible', () => {
  let doc: ReturnType<typeof fakeDocument>;

  beforeEach(() => {
    vi.useFakeTimers();
    doc = fakeDocument();
    vi.stubGlobal('document', doc);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('runs immediately and then on every interval while visible', () => {
    const fn = vi.fn();
    pollWhileVisible(fn, 1000);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3000);
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it('does not poll while the tab is hidden', () => {
    const fn = vi.fn();
    pollWhileVisible(fn, 1000);
    doc.setHidden(true);
    fn.mockClear();
    vi.advanceTimersByTime(10_000);
    expect(fn).not.toHaveBeenCalled();
  });

  it('refreshes immediately and resumes polling when the tab is shown again', () => {
    const fn = vi.fn();
    pollWhileVisible(fn, 1000);
    doc.setHidden(true);
    vi.advanceTimersByTime(5000);
    fn.mockClear();

    doc.setHidden(false);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('survives repeated hide/show cycles without stacking intervals', () => {
    const fn = vi.fn();
    pollWhileVisible(fn, 1000);
    for (let i = 0; i < 3; i++) {
      doc.setHidden(true);
      doc.setHidden(false);
    }
    doc.setHidden(false);
    fn.mockClear();
    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('waits for the tab to become visible when started hidden', () => {
    doc.hidden = true;
    const fn = vi.fn();
    pollWhileVisible(fn, 1000);
    vi.advanceTimersByTime(5000);
    expect(fn).not.toHaveBeenCalled();
    doc.setHidden(false);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('stops for good when the returned function is called', () => {
    const fn = vi.fn();
    const stop = pollWhileVisible(fn, 1000);
    stop();
    doc.setHidden(true);
    doc.setHidden(false);
    vi.advanceTimersByTime(5000);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(doc.listenerCount()).toBe(0);
  });
});
