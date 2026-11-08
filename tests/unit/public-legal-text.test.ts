// Relecture croisée de la vague 3 (constat R3, lots 18 et 19) : depuis Tempo
// installé (sans bouton Précédent), la page publique ouverte depuis la
// badgeuse doit offrir un retour à l'application à la personne connectée,
// sans changer la page d'un visiteur.
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderPublicLegalText } from '@/app/(public)/public-legal-text';

const mocks = vi.hoisted(() => ({ session: vi.fn() }));
vi.mock('@/server/auth', () => ({ getSessionUser: mocks.session }));
vi.mock('@/server/services/legal-texts', () => ({
  getPublicLegalText: async () => ({
    organization: { name: 'Organisation synthétique', slug: 'synthetique', timezone: 'Europe/Paris' },
    text: { body: '## Responsable\nOrganisation synthétique.', updatedAt: '2026-09-30T08:15:00.000Z' },
  }),
}));

async function render(params: { espace?: string; retour?: string | string[] }) {
  return renderToStaticMarkup(await renderPublicLegalText('privacy', Promise.resolve({ espace: 'synthetique', ...params })));
}
const accessLinks = (html: string) => {
  const nav = /<nav aria-label="Accès à Tempo"[^>]*>(.*?)<\/nav>/.exec(html)?.[1] ?? '';
  return [...nav.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((match) => [match[2], match[1].replace(/&amp;/g, '&')]);
};

describe('page publique des textes : accès à Tempo', () => {
  beforeEach(() => mocks.session.mockReset());

  it('un visiteur garde la connexion et la demande d’accès, même avec un retour', async () => {
    mocks.session.mockResolvedValue(null);
    expect(accessLinks(await render({ retour: '/pointage' }))).toEqual([
      ['Se connecter', '/login'],
      ['Demander un accès', '/demande-compte?espace=synthetique'],
    ]);
  });

  it('une personne connectée revient à l’application, à la badgeuse si elle en vient', async () => {
    mocks.session.mockResolvedValue({ id: 'user-synthetic' });
    expect(accessLinks(await render({ retour: '/pointage' }))).toEqual([['Retour à Tempo', '/pointage']]);
    expect(accessLinks(await render({}))).toEqual([['Retour à Tempo', '/accueil']]);
  });

  it('un retour hors de l’application est ignoré', async () => {
    mocks.session.mockResolvedValue({ id: 'user-synthetic' });
    for (const retour of ['//exemple.fr', 'https://exemple.fr', '/\\exemple.fr', 'pointage', ['/pointage', '/accueil']]) {
      expect(accessLinks(await render({ retour }))).toEqual([['Retour à Tempo', '/accueil']]);
    }
  });
});
