import { describe, expect, it, vi } from 'vitest';
import { ASK_MS, askFirst } from '../src/askfirst';

/** A button that hears clicks stamped with the moment they were made. */
function step() {
  const target = new EventTarget();
  const ask = vi.fn();
  const act = vi.fn();
  const reset = askFirst(target as unknown as HTMLElement, ask, act);
  const tap = (made = performance.now()) => {
    const e = new Event('click');
    Object.defineProperty(e, 'timeStamp', { value: made });
    target.dispatchEvent(e);
  };
  return { ask, act, reset, tap };
}

describe('a step that asks first', () => {
  it('a double tap only asks; a tap after the question has stood there does it', () => {
    const s = step();
    s.tap();
    s.tap();
    s.tap(performance.now() + ASK_MS - 100);
    expect([s.ask.mock.calls.length, s.act.mock.calls.length]).toEqual([1, 0]);
    s.tap(performance.now() + ASK_MS + 50);
    expect([s.ask.mock.calls.length, s.act.mock.calls.length]).toEqual([1, 1]);
  });

  it('a tap made at once and heard late is still the double tap', () => {
    const clock = vi.spyOn(performance, 'now');
    clock.mockReturnValue(1000);
    const s = step();
    s.tap(1000);
    // Three seconds on, the page gets to a tap that was made 150 ms after the first.
    clock.mockReturnValue(4000);
    s.tap(1150);
    expect(s.act).not.toHaveBeenCalled();
    s.tap(4000);
    expect(s.act).toHaveBeenCalledTimes(1);
    clock.mockRestore();
  });

  it('put back, it asks again', () => {
    const s = step();
    s.tap();
    s.reset();
    s.tap(performance.now() + 5000);
    expect([s.ask.mock.calls.length, s.act.mock.calls.length]).toEqual([2, 0]);
  });
});
