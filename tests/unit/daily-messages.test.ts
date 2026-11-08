import { describe, expect, it } from 'vitest';
import {
  DailyMessageValidationError,
  filterDailyMessageCandidates,
  normalizeDailyMessageConfigInput,
  normalizeDailyMessageInput,
  selectDailyMessage,
  type DailyMessageCandidate,
  type DailyMessageSelectionConfig,
} from '@/server/domain/daily-messages';

const candidates: DailyMessageCandidate[] = [
  {
    id: 'global-safe',
    teamId: null,
    text: 'Commun',
    origin: 'Proverbe',
    culture: 'Francophone',
    country: 'France',
    theme: 'Équipe',
    tone: 'Sagesse',
    active: true,
  },
  {
    id: 'team-a-humor',
    teamId: 'team-a',
    text: 'Réservé A',
    origin: 'Original',
    culture: 'Bureau',
    country: null,
    theme: 'Équipe',
    tone: 'Humour adulte',
    active: true,
  },
  {
    id: 'team-b-safe',
    teamId: 'team-b',
    text: 'Réservé B',
    origin: 'Original',
    culture: 'Bureau',
    country: null,
    theme: 'Équipe',
    tone: 'Humour',
    active: true,
  },
];

function config(
  overrides: Partial<DailyMessageSelectionConfig> = {},
): DailyMessageSelectionConfig {
  return {
    teamId: 'team-a',
    enabled: true,
    mode: 'DAILY_RANDOM',
    filterThemes: [],
    filterTones: [],
    filterOrigins: [],
    filterCultures: [],
    filterCountries: [],
    manualMessageId: null,
    ...overrides,
  };
}

describe('catalogue du message du jour', () => {
  it('normalise les champs libres sans figer thèmes, tons ni cultures', () => {
    expect(normalizeDailyMessageInput({
      teamId: ' team-a ',
      text: '  Un   texte original. ',
      theme: '  Bonne humeur ',
      tone: ' Décalé ',
      culture: ' Camerounaise ',
    })).toMatchObject({
      teamId: 'team-a',
      text: 'Un texte original.',
      theme: 'Bonne humeur',
      tone: 'Décalé',
      culture: 'Camerounaise',
      active: true,
    });
  });

  it('exige un choix manuel et neutralise ce choix en mode quotidien', () => {
    expect(() => normalizeDailyMessageConfigInput({
      teamId: 'team-a',
      label: 'Message du jour',
      mode: 'MANUAL',
    })).toThrow(DailyMessageValidationError);
    expect(normalizeDailyMessageConfigInput({
      teamId: 'team-a',
      label: 'Message du jour',
      mode: 'DAILY_RANDOM',
      manualMessageId: 'old-choice',
    }).manualMessageId).toBeNull();
  });

  it('accepte un titre absent ou blanc et le normalise à null', () => {
    expect(normalizeDailyMessageConfigInput({
      teamId: 'team-a',
      mode: 'DAILY_RANDOM',
    }).label).toBeNull();
    expect(normalizeDailyMessageConfigInput({
      teamId: 'team-a',
      label: '   ',
      mode: 'DAILY_RANDOM',
    }).label).toBeNull();
    expect(normalizeDailyMessageConfigInput({
      teamId: 'team-a',
      label: '  Le mot du matin  ',
      mode: 'DAILY_RANDOM',
    }).label).toBe('Le mot du matin');
  });

  it('applique les filtres libres sans tenir compte de la casse', () => {
    expect(filterDailyMessageCandidates(
      candidates,
      config({
        filterTones: ['humour ADULTE'],
        filterCultures: ['bureau'],
      }),
    ).map(({ id }) => id)).toEqual(['team-a-humor']);
  });
});

describe('tirage civil déterministe', () => {
  it('reste identique pour une équipe et une date, quel que soit l’ordre SQL', () => {
    const first = selectDailyMessage(candidates, config(), '2026-07-30');
    const second = selectDailyMessage(
      [...candidates].reverse(),
      config(),
      '2026-07-30',
    );
    expect(second?.id).toBe(first?.id);
  });

  it('respecte le choix manuel mais jamais un contenu d’une autre équipe', () => {
    expect(selectDailyMessage(
      candidates,
      config({ mode: 'MANUAL', manualMessageId: 'team-b-safe' }),
      '2026-07-30',
    )).toBeNull();
    expect(selectDailyMessage(
      candidates,
      config({
        mode: 'MANUAL',
        filterTones: ['Un filtre réservé au tirage'],
        manualMessageId: 'team-a-humor',
      }),
      '2026-07-30',
    )?.id).toBe('team-a-humor');
    expect(selectDailyMessage(
      candidates,
      config({
        enabled: false,
        mode: 'MANUAL',
        manualMessageId: 'global-safe',
      }),
      '2026-07-30',
    )).toBeNull();
  });

  it('refuse une pseudo-date dépendante du runtime', () => {
    expect(() => selectDailyMessage(candidates, config(), '30/07/2026'))
      .toThrow(DailyMessageValidationError);
  });
});
