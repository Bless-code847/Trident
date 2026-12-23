import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveBuffer } from './live-buffer';

describe('LiveBuffer', () => {
  let busy: boolean;
  const insert = vi.fn<(items: string[]) => void>();
  const onPending = vi.fn<(count: number) => void>();
  let buffer: LiveBuffer<string>;

  beforeEach(() => {
    busy = false;
    insert.mockClear();
    onPending.mockClear();
    buffer = new LiveBuffer({ isBusy: () => busy, insert, onPending, maxItems: 3 });
  });

  it('inserts immediately while the user is idle', () => {
    buffer.push('1', 'a');
    expect(insert).toHaveBeenCalledExactlyOnceWith(['a']);
  });

  it('holds items while busy and reports an accurate count', () => {
    busy = true;
    buffer.push('1', 'a');
    buffer.push('2', 'b');
    expect(insert).not.toHaveBeenCalled();
    expect(onPending.mock.calls).toEqual([[1], [2]]);
  });

  it('counts a replayed event once', () => {
    busy = true;
    buffer.push('1', 'a');
    buffer.push('1', 'a');
    expect(onPending.mock.calls).toEqual([[1]]);
  });

  it('flushes everything at once, oldest first, and clears the count', () => {
    busy = true;
    buffer.push('1', 'a');
    buffer.push('2', 'b');
    buffer.flush();
    expect(insert).toHaveBeenCalledExactlyOnceWith(['a', 'b']);
    expect(onPending).toHaveBeenLastCalledWith(0);

    buffer.flush();
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('puts waiting items in before a new one once the user is idle again', () => {
    busy = true;
    buffer.push('1', 'a');
    busy = false;
    buffer.push('2', 'b');
    expect(insert).toHaveBeenCalledExactlyOnceWith(['a', 'b']);
  });

  it('keeps only the newest items the list can show, but counts them all', () => {
    busy = true;
    for (const id of ['1', '2', '3', '4', '5']) buffer.push(id, id);
    expect(onPending).toHaveBeenLastCalledWith(5);
    buffer.flush();
    expect(insert).toHaveBeenCalledExactlyOnceWith(['3', '4', '5']);
  });
});
