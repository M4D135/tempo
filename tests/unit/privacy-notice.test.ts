// Relecture croisée de la vague 3 (constat R3) : la note de la badgeuse est
// rendue par le serveur selon le cookie « information consultée », au lieu
// d'apparaître après l'hydratation en décalant la page.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PrivacyNoticeHint } from '@/components/privacy-notice-hint';
import { privacyNoticeCookie, privacyNoticeCookieName, readCookieValue } from '@/lib/privacy-notice';

const href = '/confidentialite?espace=novatech';
const version = '2026-09-30T08:15:00.000Z';

describe('note de la badgeuse sur les données personnelles', () => {
  it('est rendue dès le HTML du serveur tant que le cookie ne la marque pas vue', () => {
    const html = renderToStaticMarkup(createElement(PrivacyNoticeHint, { href, version, initiallySeen: false }));
    expect(html).toContain('role="note"');
    expect(html).toContain('aria-label="Masquer ce lien"');
    expect(renderToStaticMarkup(createElement(PrivacyNoticeHint, { href, version, initiallySeen: true }))).toBe('');
  });

  it('propose à la page publique de revenir à la badgeuse', () => {
    const html = renderToStaticMarkup(createElement(PrivacyNoticeHint, { href, version, initiallySeen: false, returnTo: '/pointage' }));
    expect(html).toContain('href="/confidentialite?espace=novatech&amp;retour=%2Fpointage"');
  });

  it('mémorise la version vue dans un cookie propre à l’organisation', () => {
    const name = privacyNoticeCookieName(href);
    expect(name).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(privacyNoticeCookieName('/confidentialite?espace=autre')).not.toBe(name);
    const cookie = privacyNoticeCookie(href, version, true);
    expect(cookie).toContain('; Path=/;');
    expect(cookie).toContain('SameSite=Lax; Secure');
    expect(privacyNoticeCookie(href, version, false)).not.toContain('Secure');
    const pair = cookie.split(';')[0];
    expect(readCookieValue(`autre=1; ${pair}; tempo:pref:theme=tempo`, name)).toBe(version);
    expect(readCookieValue('autre=1', name)).toBeNull();
    expect(readCookieValue(`${name}=%E0%A4%A`, name)).toBeNull();
  });
});
