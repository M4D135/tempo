// Constat U2 : pas d’actualisation automatique sans serveur joignable.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serverReachable } from '@/lib/server-reachable';

describe('serveur joignable avant actualisation', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('ne sonde pas hors connexion, et rend faux si la sonde échoue', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('navigator', { onLine: false });
    vi.stubGlobal('fetch', fetchMock);
    await expect(serverReachable()).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.stubGlobal('navigator', { onLine: true });
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(serverReachable()).resolves.toBe(false);
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    await expect(serverReachable()).resolves.toBe(false);
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await expect(serverReachable()).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('/api/health', expect.objectContaining({ cache: 'no-store' }));
  });

  it('les deux vues auto-actualisées sondent avant router.refresh', async () => {
    const { readFileSync } = await import('node:fs');
    for (const file of ['src/app/(app)/pointage/personal-clock.tsx', 'src/app/(app)/equipe-maintenant/team-now-board.tsx']) {
      expect(readFileSync(file, 'utf8')).toMatch(/serverReachable\(\)\.then\(\(reachable\) => \{[^}]*router\.refresh\(\)/);
    }
  });
});
