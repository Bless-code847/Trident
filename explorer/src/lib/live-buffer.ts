/**
 * Holds back live items while the user is busy with the list, so rows do not
 * move under the pointer or keyboard focus (issue #949).
 */
export interface LiveBufferOptions<T> {
  /** True while inserting would disturb the user. */
  isBusy: () => boolean;
  /** Insert items into the list, oldest first. */
  insert: (items: T[]) => void;
  /** Called with the number of waiting items whenever it changes. */
  onPending: (count: number) => void;
  /** Rows the list keeps; older waiting items would be dropped on insert anyway. */
  maxItems: number;
}

export class LiveBuffer<T> {
  private readonly waiting = new Map<string, T>();
  private count = 0;

  constructor(private readonly options: LiveBufferOptions<T>) {}

  push(id: string, item: T): void {
    if (this.waiting.has(id)) return;
    this.waiting.set(id, item);
    this.count += 1;
    if (this.waiting.size > this.options.maxItems) {
      const [oldest] = this.waiting.keys();
      this.waiting.delete(oldest);
    }

    if (this.options.isBusy()) this.options.onPending(this.count);
    else this.flush();
  }

  flush(): void {
    if (this.count === 0) return;
    const items = [...this.waiting.values()];
    this.waiting.clear();
    this.count = 0;
    this.options.insert(items);
    this.options.onPending(0);
  }
}
