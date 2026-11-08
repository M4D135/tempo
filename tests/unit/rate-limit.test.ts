import { afterEach, describe, expect, it, vi } from 'vitest';
import { __resetRateLimitForTests, takeRateLimit } from '@/lib/rate-limit';

afterEach(() => {
  __resetRateLimitForTests();
});

describe('takeRateLimit (limiteur global API)', () => {
  it('autorise jusqu’au quota puis refuse', () => {
    for (let i = 0; i < 3; i++) {
      expect(takeRateLimit('k', 3, 60_000).allowed).toBe(true);
    }
    const blocked = takeRateLimit('k', 3, 60_000);
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(1);
      expect(blocked.retryAfterSec).toBeLessThanOrEqual(60);
    }
  });

  it('expose le quota restant de façon décroissante', () => {
    expect(takeRateLimit('k', 3, 60_000).remaining).toBe(2);
    expect(takeRateLimit('k', 3, 60_000).remaining).toBe(1);
    expect(takeRateLimit('k', 3, 60_000).remaining).toBe(0);
  });

  it('isole les clés : une route ne puise pas dans le budget d’une autre', () => {
    takeRateLimit('api:sess:/api/a', 2, 60_000);
    takeRateLimit('api:sess:/api/a', 2, 60_000);
    expect(takeRateLimit('api:sess:/api/a', 2, 60_000).allowed).toBe(false);
    // même session, autre route : budget intact
    expect(takeRateLimit('api:sess:/api/b', 2, 60_000).allowed).toBe(true);
    // autre acteur, même route : budget intact
    expect(takeRateLimit('api:other:/api/a', 2, 60_000).allowed).toBe(true);
  });

  it('réautorise après expiration de la fenêtre', async () => {
    vi.useFakeTimers();
    try {
      expect(takeRateLimit('k', 1, 60_000).allowed).toBe(true);
      expect(takeRateLimit('k', 1, 60_000).allowed).toBe(false);
      vi.advanceTimersByTime(61_000);
      expect(takeRateLimit('k', 1, 60_000).allowed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
