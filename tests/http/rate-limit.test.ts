import { describe, expect, it } from 'vitest';

import { createHttpRateLimiter } from '../../src/http/rate-limit.js';

describe('HTTP peer rate limit', () => {
  it('limits each peer independently and resets the window at the exact boundary', () => {
    let time = 0;
    const admit = createHttpRateLimiter(() => time);
    for (let i = 0; i < 120; i += 1) expect(admit('peer-a')).toBeUndefined();
    expect(admit('peer-a')).toBe(60);
    expect(admit('peer-b')).toBeUndefined();
    time = 59_001;
    expect(admit('peer-a')).toBe(1);
    time = 60_000;
    expect(admit('peer-a')).toBeUndefined();
  });

  it('bounds peer storage without evicting a peer that exhausted its budget', () => {
    let time = 0;
    const admit = createHttpRateLimiter(() => time);
    for (let i = 0; i < 120; i += 1) expect(admit('first')).toBeUndefined();
    for (let i = 1; i < 1024; i += 1) expect(admit(`peer-${i}`)).toBeUndefined();
    expect(admit('overflow')).toBe(60);
    expect(admit('first')).toBe(60);
    expect(admit('peer-1')).toBeUndefined();
    time = 60_000;
    expect(admit('overflow')).toBeUndefined();
    expect(admit('first')).toBeUndefined();
  });
});
