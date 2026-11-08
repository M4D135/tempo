// Constat R3 : textes publics par organisation (information des personnes,
// déclaration d'accessibilité). Règles pures : normalisation bornée, lecture
// défensive, remplacement d'un seul texte, liens explicites, rendu sans HTML.
import { describe, expect, it } from 'vitest';
import {
  LEGAL_TEXT_MAX_LENGTH, LegalTextError, isLegalTextKind, legalTextHref, legalTextLinks, legalTextsWith,
  normalizeLegalTextBody, normalizeWorkspaceCode, parseLegalTextBlocks, readLegalTexts, WORKSPACE_CODE_MAX_LENGTH,
} from '@/server/domain/legal-texts';

const text = (body: string, updatedAt = '2026-10-04T08:00:00.000Z') => ({ body, updatedAt });

describe('normalisation d’un texte public', () => {
  it('unifie les fins de ligne, retire les contrôles et les lignes vides en série', () => {
    expect(normalizeLegalTextBody('  ## Titre\r\n\r\n\r\n\r\nLigne\u0007 un   \r\n\tdeux\u0000 \n')).toBe('## Titre\n\nLigne un\n\tdeux');
  });

  it('un texte vide ou blanc vaut retrait', () => {
    expect(normalizeLegalTextBody('')).toBeNull();
    expect(normalizeLegalTextBody(' \n\r\n\t ')).toBeNull();
  });

  it('borne la longueur et le dit avec la marche à suivre', () => {
    expect(normalizeLegalTextBody('a'.repeat(LEGAL_TEXT_MAX_LENGTH))).toHaveLength(LEGAL_TEXT_MAX_LENGTH);
    expect(() => normalizeLegalTextBody('a'.repeat(LEGAL_TEXT_MAX_LENGTH + 1))).toThrowError(/raccourcissez-le/);
    expect(() => normalizeLegalTextBody('a'.repeat(LEGAL_TEXT_MAX_LENGTH * 3))).toThrowError(LegalTextError);
    // Les espaces retirés ne comptent pas.
    expect(normalizeLegalTextBody(`${'a'.repeat(LEGAL_TEXT_MAX_LENGTH)}\n\n\n\n   `)).toHaveLength(LEGAL_TEXT_MAX_LENGTH);
  });

  it('reste linéaire sur une longue série de blancs (relecture R3)', () => {
    // Un « [ \t]+$ » repartait de chaque blanc : 1,5 s de calcul serveur pour
    // une saisie de 40 000 caractères, avant même le refus de longueur.
    const started = performance.now();
    expect(() => normalizeLegalTextBody(`a${' '.repeat(LEGAL_TEXT_MAX_LENGTH * 2 - 2)}b`)).toThrowError(/raccourcissez-le/);
    expect(normalizeLegalTextBody(`a${'\t '.repeat(5_000)}b \t\n${' '.repeat(5_000)}\nc`)).toBe(`a${'\t '.repeat(5_000)}b\n\nc`);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it('refuse une valeur qui n’est pas du texte', () => {
    expect(() => normalizeLegalTextBody(42)).toThrowError(/invalide/);
    expect(() => normalizeLegalTextBody(null)).toThrowError(LegalTextError);
  });
});

describe('lecture et écriture dans Organization.settings', () => {
  it('ne publie rien par défaut et ignore les valeurs corrompues', () => {
    expect(readLegalTexts({})).toEqual({ privacy: null, accessibility: null });
    expect(readLegalTexts(null)).toEqual({ privacy: null, accessibility: null });
    expect(readLegalTexts({ legalTexts: [] })).toEqual({ privacy: null, accessibility: null });
    expect(readLegalTexts({ legalTexts: {
      privacy: { body: '   ', updatedAt: '2026-10-04T08:00:00.000Z' },
      accessibility: { body: 'Texte', updatedAt: 'pas une date' },
    } })).toEqual({ privacy: null, accessibility: null });
    expect(readLegalTexts({ legalTexts: { privacy: { body: 'x'.repeat(LEGAL_TEXT_MAX_LENGTH + 1), updatedAt: '2026-10-04T08:00:00.000Z' } } }).privacy).toBeNull();
  });

  it('lit chaque texte publié', () => {
    const settings = { sso: { clientSecret: 'secret' }, legalTexts: { privacy: text('Information'), other: text('ignoré') } };
    expect(readLegalTexts(settings)).toEqual({ privacy: text('Information'), accessibility: null });
  });

  it('remplace ou retire un seul texte, sans toucher à l’autre', () => {
    const settings = { legalTexts: { privacy: text('Information'), accessibility: text('Déclaration'), parasite: 1 } };
    expect(legalTextsWith(settings, 'privacy', text('Nouvelle', '2026-10-05T08:00:00.000Z')))
      .toEqual({ privacy: text('Nouvelle', '2026-10-05T08:00:00.000Z'), accessibility: text('Déclaration') });
    expect(legalTextsWith(settings, 'accessibility', null)).toEqual({ privacy: text('Information') });
    expect(legalTextsWith({}, 'accessibility', text('Déclaration'))).toEqual({ accessibility: text('Déclaration') });
  });

  it('ne reconnaît que les deux textes prévus', () => {
    expect(isLegalTextKind('privacy')).toBe(true);
    expect(isLegalTextKind('accessibility')).toBe(true);
    expect(isLegalTextKind('mentions')).toBe(false);
    expect(isLegalTextKind(undefined)).toBe(false);
  });
});

describe('liens et désignation de l’organisation', () => {
  it('nomme toujours l’organisation dans le lien', () => {
    expect(legalTextHref('privacy', 'service-sauge')).toBe('/confidentialite?espace=service-sauge');
    expect(legalTextHref('accessibility', 'a&b')).toBe('/accessibilite?espace=a%26b');
  });

  it('ne propose que les textes publiés, dans un ordre stable', () => {
    expect(legalTextLinks('org', { privacy: null, accessibility: null })).toEqual([]);
    expect(legalTextLinks('org', { privacy: null, accessibility: text('Déclaration') }).map((link) => link.href)).toEqual(['/accessibilite?espace=org']);
    expect(legalTextLinks('org', { privacy: text('A'), accessibility: text('B') }).map((link) => link.label)).toEqual(['Données personnelles', 'Accessibilité']);
  });

  it('normalise le code d’espace comme le formulaire de demande de compte', () => {
    expect(normalizeWorkspaceCode(undefined)).toEqual({ ok: true, slug: null });
    expect(normalizeWorkspaceCode('  ')).toEqual({ ok: true, slug: null });
    expect(normalizeWorkspaceCode(' Service-Sauge ')).toEqual({ ok: true, slug: 'service-sauge' });
    // Un code dérivé d'un long nom d'organisme reste accepté (relecture R3).
    expect(normalizeWorkspaceCode('x'.repeat(65))).toEqual({ ok: true, slug: 'x'.repeat(65) });
    expect(normalizeWorkspaceCode('x'.repeat(WORKSPACE_CODE_MAX_LENGTH + 1))).toEqual({ ok: false });
    expect(normalizeWorkspaceCode(['a', 'b'])).toEqual({ ok: false });
  });
});

describe('découpage sans HTML', () => {
  it('reconnaît intertitres, listes et paragraphes multi-lignes', () => {
    expect(parseLegalTextBlocks('## Responsable\nService RH\nContact : rh@exemple.fr\n\nDonnées :\n- identité\n* horaires\n• absences\nSuite du texte\n\n### Droits')).toEqual([
      { kind: 'heading', text: 'Responsable' },
      { kind: 'paragraph', lines: ['Service RH', 'Contact : rh@exemple.fr'] },
      { kind: 'paragraph', lines: ['Données :'] },
      { kind: 'list', items: ['identité', 'horaires', 'absences'] },
      { kind: 'paragraph', lines: ['Suite du texte'] },
      { kind: 'heading', text: 'Droits' },
    ]);
  });

  it('garde le HTML saisi comme du texte', () => {
    expect(parseLegalTextBlocks('<script>alert(1)</script>\n#### pas un titre')).toEqual([
      { kind: 'paragraph', lines: ['<script>alert(1)</script>', '#### pas un titre'] },
    ]);
  });
});
