import { describe, expect, it } from 'vitest';
import {
  MAX_VISUAL_EXPORT_PAGES,
  VISUAL_EXPORT_PENDING_LABEL,
  buildVisualExportQuery,
  formatVisualExportState,
  matchesCalendarSearch,
  normalizeVisualExportSearch,
  parseVisualExportDownload,
  parseVisualExportQuery,
  resolveVisualExportTeam,
  validVisualExportPeriod,
  visualExportFilename,
} from '@/server/domain/calendar-visual-export';

describe('Fenêtre d’export visuel', () => {
  it('accepte une journée et une année bissextile complète', () => {
    expect(validVisualExportPeriod('2024-02-29', '2024-02-29')).toBe(true);
    expect(validVisualExportPeriod('2024-01-01', '2024-12-31')).toBe(true);
  });
  it('refuse dates impossibles, inversion et fenêtre excessive avant énumération', () => {
    expect(validVisualExportPeriod('2025-02-29', '2025-03-01')).toBe(false);
    expect(validVisualExportPeriod('2024-03-01', '2024-02-29')).toBe(false);
    expect(validVisualExportPeriod('2024-01-01', '2025-01-01')).toBe(false);
    expect(validVisualExportPeriod('0001-01-01', '9999-12-31')).toBe(false);
  });
});

describe('Périmètre et filtres repris de l’écran', () => {
  it('reprend l’équipe des filtres de l’écran, « toutes » compris, sinon l’équipe affichée', () => {
    expect(resolveVisualExportTeam(null, { team: 'toutes' })).toBe('toutes');
    expect(resolveVisualExportTeam('equipe-1', { team: 'toutes' })).toBe('toutes');
    expect(resolveVisualExportTeam('equipe-1', undefined)).toBe('equipe-1');
    expect(resolveVisualExportTeam(null, {})).toBeNull();
    expect(resolveVisualExportTeam('equipe-1', { team: null })).toBeNull();
  });

  it('recherche insensible aux accents et à la casse, comme le calendrier', () => {
    expect(matchesCalendarSearch('Élodie Contrat', 'elo')).toBe(true);
    expect(matchesCalendarSearch('Élodie Contrat', 'CONTRAT')).toBe(true);
    expect(matchesCalendarSearch('Élodie Contrat', 'bruno')).toBe(false);
    expect(matchesCalendarSearch('Qui que ce soit', '')).toBe(true);
    expect(normalizeVisualExportSearch(`  ${'a'.repeat(200)}`)).toHaveLength(118);
  });

  it('construit et relit la requête : « toutes » transmis, demandes en attente incluses par défaut', () => {
    const query = buildVisualExportQuery({ start: '2026-11-01', end: '2026-11-30', team: 'toutes', includePending: true, search: '  Dup ', pendingOnly: true });
    expect(Object.fromEntries(query)).toEqual({ debut: '2026-11-01', fin: '2026-11-30', includePending: '1', equipe: 'toutes', recherche: 'Dup', filtre_nv: '1' });
    const parsed = parseVisualExportQuery(query);
    expect(parsed).toEqual({ ok: true, params: { start: '2026-11-01', end: '2026-11-30', teamId: 'toutes', includePending: true, format: 'pdf', search: 'Dup', pendingOnly: true } });

    const noTeam = buildVisualExportQuery({ start: '2026-11-01', end: '2026-11-30', team: null, includePending: false, search: '', pendingOnly: false });
    expect(noTeam.has('equipe')).toBe(false);
    expect(parseVisualExportQuery(noTeam)).toMatchObject({ ok: true, params: { teamId: null, includePending: false, search: '', pendingOnly: false } });

    // Sans paramètre explicite, les demandes en attente sont incluses, comme à l'écran.
    expect(parseVisualExportQuery(new URLSearchParams({ debut: '2026-11-01', fin: '2026-11-02' }))).toMatchObject({ ok: true, params: { includePending: true } });
    expect(parseVisualExportQuery(new URLSearchParams({ debut: '2026-11-01' }))).toMatchObject({ ok: false, code: 'missing_params' });
    expect(parseVisualExportQuery(new URLSearchParams({ debut: '2026-11-01', fin: '2026-11-02', format: 'gif' }))).toMatchObject({ ok: false, code: 'invalid_format' });
  });
});

describe('Date d’état, repère NV et nom de fichier', () => {
  it('formate l’état dans le fuseau de l’organisation', () => {
    const instant = new Date('2026-10-21T12:32:00Z');
    expect(formatVisualExportState(instant, 'Europe/Paris')).toBe('État au 21/10/2026 à 14 h 32');
    expect(formatVisualExportState(instant, 'America/Cayenne')).toBe('État au 21/10/2026 à 9 h 32');
    expect(formatVisualExportState(new Date('2026-12-31T23:05:00Z'), 'Europe/Paris')).toBe('État au 01/01/2027 à 0 h 05');
    expect(formatVisualExportState(instant, 'Pas/Un_Fuseau')).toBe('État au 21/10/2026 à 14 h 32');
  });

  it('définit NV comme une attente, jamais comme un refus', () => {
    expect(VISUAL_EXPORT_PENDING_LABEL).toBe('NV : en attente de pré-validation');
  });

  it('nomme le fichier par périmètre et période, sans donnée personnelle', () => {
    const base = { start: '2026-11-01', end: '2026-11-30', format: 'pdf' as const, filtered: false };
    expect(visualExportFilename({ ...base, scopeKind: 'all', scopeLabel: 'Toutes les équipes' })).toBe('tempo-calendrier_toutes-les-equipes_2026-11-01_2026-11-30.pdf');
    expect(visualExportFilename({ ...base, scopeKind: 'team', scopeLabel: 'Équipe Accueil & Caisse' })).toBe('tempo-calendrier_equipe-equipe-accueil-caisse_2026-11-01_2026-11-30.pdf');
    expect(visualExportFilename({ ...base, scopeKind: 'self', scopeLabel: 'Mon calendrier', format: 'png', start: '2026-11-03', end: '2026-11-03' })).toBe('tempo-calendrier_mon-calendrier_2026-11-03.png');
    expect(visualExportFilename({ ...base, scopeKind: 'team', scopeLabel: '!!!', filtered: true })).toBe('tempo-calendrier_equipe-sans-nom_2026-11-01_2026-11-30_filtre.pdf');
    for (const name of [visualExportFilename({ ...base, scopeKind: 'team', scopeLabel: 'Équipe très très longue '.repeat(5) })]) {
      expect(name).toMatch(/^[a-z0-9_.-]+$/);
      expect(name.length).toBeLessThanOrEqual(90);
    }
  });
});

describe('Trace du téléchargement effectif', () => {
  const valid = { debut: '2026-11-01', fin: '2026-11-30', equipe: 'toutes', includePending: true, recherche: 'Dup', pendingOnly: false, format: 'pdf', layout: 'month', pageCount: 2, memberCount: 12 };

  it('accepte un téléchargement cohérent', () => {
    expect(parseVisualExportDownload(valid)).toEqual({
      ok: true,
      value: {
        params: { start: '2026-11-01', end: '2026-11-30', teamId: 'toutes', includePending: true, format: 'pdf', search: 'Dup', pendingOnly: false },
        layout: 'month',
        pageCount: 2,
        memberCount: 12,
      },
    });
    expect(parseVisualExportDownload({ ...valid, format: 'png', layout: null, pageCount: 1, equipe: '' })).toMatchObject({ ok: true, value: { layout: null, params: { teamId: null, format: 'png' } } });
  });

  it('refuse un corps incohérent', () => {
    expect(parseVisualExportDownload(null).ok).toBe(false);
    expect(parseVisualExportDownload({ ...valid, layout: 'poster' }).ok).toBe(false);
    expect(parseVisualExportDownload({ ...valid, pageCount: MAX_VISUAL_EXPORT_PAGES + 1 }).ok).toBe(false);
    expect(parseVisualExportDownload({ ...valid, format: 'png', layout: null, pageCount: 2 }).ok).toBe(false);
    expect(parseVisualExportDownload({ ...valid, memberCount: -1 }).ok).toBe(false);
    expect(parseVisualExportDownload({ ...valid, fin: undefined }).ok).toBe(false);
  });
});
