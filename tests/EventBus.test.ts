import { describe, expect, it } from 'vitest';
import { EventBus } from '../src/core/EventBus';

describe('EventBus', () => {
  it('entrega e remove ouvintes', () => {
    const bus = new EventBus<{ a: number }>();
    const got: number[] = [];
    const off = bus.on('a', (n) => got.push(n));
    bus.emit('a', 1);
    off();
    bus.emit('a', 2);
    expect(got).toEqual([1]);
  });
});
