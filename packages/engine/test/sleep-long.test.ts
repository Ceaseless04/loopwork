import { afterEach, describe, expect, it, vi } from 'vitest';
import { sleep } from '../src/frames.js';

const MAX = 2 ** 31 - 1;

describe('sleep beyond the setTimeout cap', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('aborting after the first chunk clears the re-armed timer and rejects', async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const why = new Error('stop');
    const rejected = expect(sleep(MAX + 1000, ac.signal)).rejects.toBe(why);
    await vi.advanceTimersByTimeAsync(MAX);
    expect(vi.getTimerCount()).toBe(1); // the re-armed remainder
    ac.abort(why);
    expect(vi.getTimerCount()).toBe(0);
    await rejected;
  });

  it('resolves exactly at the deadline, not one ms before', async () => {
    vi.useFakeTimers();
    let done = false;
    void sleep(MAX + 1000, new AbortController().signal).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(MAX + 999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it('a delay above 2x the cap re-arms more than once', async () => {
    vi.useFakeTimers();
    let done = false;
    void sleep(2 * MAX + 5, new AbortController().signal).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(2 * MAX + 4);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });
});
