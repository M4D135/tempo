import { resolveFeatureConfiguration } from '@/server/domain/feature-configuration';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { defaultTeamPlanningSettings, generateTeamPlanning, type TeamPlanningSettings } from '@/server/domain/team-planning';
import { addDays } from '@/lib/dates';
import { cycleDayAt, offsetForCycleDay, preparePlanningPreset, rotationPreview } from '@/app/(app)/admin/equipes/[teamId]/organisation/planning-settings-tools';
import { RotationPreview } from '@/app/(app)/admin/equipes/[teamId]/organisation/rotation-preview';
import { RotationGroups } from '@/app/(app)/admin/equipes/[teamId]/rotations/rotation-groups';
import { AdvancedPlanningSettings } from '@/app/(app)/admin/equipes/[teamId]/organisation/advanced-settings';
import { TeamPlanningSettingsForm } from '@/app/(app)/admin/equipes/[teamId]/organisation/settings-form';

vi.mock('react', async (importOriginal) => ({ ...await importOriginal<typeof import('react')>(), useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot() }));
vi.mock('@/app/(app)/admin/equipes/[teamId]/rotations/actions', () => ({ saveRotationGroupAction: vi.fn(), applyRotationGroupAction: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/app/(app)/planning-equipe/actions', () => ({ saveCycleAssignmentAction: vi.fn(), savePlanningConfigAction: vi.fn() }));

const start = '2030-04-08';
function configured(): TeamPlanningSettings {
  return { ...defaultTeamPlanningSettings(start), timezone: 'Europe/Madrid', coverageMode: 'BLOCK', minRestMinutes: 720, maxWeekMinutes: 2280,
    respectHolidays: true, coverageWeekdays: [1, 2, 3, 4], positions: [
      { code: 'OPS', label: 'Opérations', skillIds: ['forklift'], minimumBySlot: { AM: 3, PM: 2 } },
      { code: 'SUPPORT', label: 'Appui', skillIds: ['first-aid'], minimumBySlot: { AM: 0, PM: 1 } },
    ] };
}

describe('affichage des règles historiques de repos et de volume', () => {
  it('affiche le comportement historique sans faire croire que les remplacements sont en avertissement', () => {
    const html = renderToStaticMarkup(createElement(AdvancedPlanningSettings, { settings: configured(), effectiveFrom: start, onChange: vi.fn() }));
    expect(html.match(/<option value="" selected="">Comportement historique<\/option>/g)).toHaveLength(2);
    expect(html).toContain('avertit à la publication du planning et bloque les remplacements');
  });
  it('présente les niveaux explicites enregistrés sans modifier les réglages', () => {
    const settings = { ...configured(), restSeverity: 'WARN' as const, weeklyHoursSeverity: 'BLOCK' as const };
    const before = structuredClone(settings);
    const html = renderToStaticMarkup(createElement(AdvancedPlanningSettings, { settings, effectiveFrom: start, onChange: vi.fn() }));
    expect(html).toContain('<option value="WARN" selected="">Avertir et demander une justification</option>');
    expect(html).toContain('<option value="BLOCK" selected="">Bloquer</option>');
    expect(settings).toEqual(before);
  });
});

describe('exemples d’organisation préservant les règles', () => {
  it.each(['2x8', '3x8', 'OFFICE'] as const)('préserve postes, compétences et règles avec l’exemple %s sans modifier l’original', (kind) => {
    const original = configured();
    const before = structuredClone(original);
    const { settings } = preparePlanningPreset(original, kind, start);
    expect(settings).toMatchObject({ timezone: 'Europe/Madrid', coverageMode: 'BLOCK', minRestMinutes: 720, maxWeekMinutes: 2280, respectHolidays: true, coverageWeekdays: [1, 2, 3, 4] });
    expect(settings.positions.map(({ code, label, skillIds }) => ({ code, label, skillIds }))).toEqual(before.positions.map(({ code, label, skillIds }) => ({ code, label, skillIds })));
    expect(settings.positions[0].minimumBySlot).toMatchObject(kind === 'OFFICE' ? { AM: 3, PM: 2 } : { M: 3, A: 2 });
    expect(settings.positions[1].minimumBySlot).toMatchObject(kind === 'OFFICE' ? { AM: 0, PM: 1 } : { M: 0, A: 1 });
    expect(original).toEqual(before);
  });

  it('demande un minimum explicite pour la nuit sans inventer une valeur ni effacer les compétences', () => {
    const preset = preparePlanningPreset(configured(), '3x8', start);
    expect(preset.missingMinimums).toEqual([{ positionCode: 'OPS', slotCode: 'N' }, { positionCode: 'SUPPORT', slotCode: 'N' }]);
    expect(preset.settings.positions[0].minimumBySlot.N).toBeUndefined();
    // Réappliquer le même exemple ne transforme pas ce choix encore absent en zéro.
    expect(preparePlanningPreset(preset.settings, '3x8', start).missingMinimums).toEqual(preset.missingMinimums);
  });

  it('conserve une nuit déjà configurée et retrouve les seuils bureau au retour', () => {
    const cycle = preparePlanningPreset(configured(), '3x8', start).settings;
    cycle.positions[0].minimumBySlot.N = 4;
    cycle.positions[1].minimumBySlot.N = 0;
    expect(preparePlanningPreset(cycle, '3x8', start).settings.positions[0].minimumBySlot.N).toBe(4);
    expect(preparePlanningPreset(cycle, 'OFFICE', start).settings.positions[0].minimumBySlot).toEqual({ AM: 3, PM: 2 });
  });
});

describe('affecter un jour du cycle à une date réelle', () => {
  const settings = preparePlanningPreset(configured(), '3x8', start).settings;
  it.each([-13, -1, 0, 3, 10, 27])('aligne le jour Nuit choisi même avec une référence décalée de %i jours', (delta) => {
    const assignmentStart = addDays(start, delta);
    const offset = offsetForCycleDay(settings, assignmentStart, 5);
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(offset).toBeLessThan(settings.cycle.days.length);
    expect(cycleDayAt(settings, assignmentStart, offset)).toBe(5);
    const preview = rotationPreview(settings, assignmentStart, offset);
    expect(preview.rows[0].shifts[0]).toMatchObject({ slotCode: 'N', endDayOffset: 1, minutes: 480 });
    expect(preview.rows[1].cycleDay).toBe(6);
    expect(preview.rows[2].shifts).toEqual([]);
  });

  it('suit les révisions réellement enregistrées dans l’aperçu d’affectation', () => {
    const next = { ...settings, cycle: { ...settings.cycle, days: ['A'] } };
    const preview = rotationPreview(settings, start, 0, { revisions: [{ version: 1, effectiveFrom: start, settings }, { version: 2, effectiveFrom: addDays(start, 2), settings: next }] });
    expect(preview.rows[0].shifts[0].slotCode).toBe('M');
    expect(preview.rows[2].shifts[0].slotCode).toBe('A');
    expect(preview.rows[2].cycleDay).toBe(1);
  });
});

describe('aperçu daté indicatif', () => {
  it('illustre deux semaines bureau en rappelant le rythme individuel', () => {
    const settings = defaultTeamPlanningSettings(start);
    const preview = rotationPreview(settings, start);
    expect(preview.rows).toHaveLength(14);
    expect(preview.workingDays).toBe(10);
    expect(preview.restDays).toBe(4);
    expect(preview.totalMinutes).toBe(70 * 60);
    const html = renderToStaticMarkup(createElement(RotationPreview, { settings, startDate: start }));
    expect(html).toContain('Indicatif · non enregistré');
    expect(html).toContain('Exemple bureau du lundi au vendredi');
    expect(html).toContain('Cet aperçu ne valide pas la rotation complète');
    expect(html.match(/data-preview-date=/g)).toHaveLength(14);
  });

  it('retrouve exactement les créneaux du générateur existant sur un cycle 2×8', () => {
    const settings = preparePlanningPreset(configured(), '2x8', start).settings;
    const actual = rotationPreview(settings, start, 2);
    const generated = generateTeamPlanning({ settings, teamId: 'test', start, end: addDays(start, 13),
      members: [{ id: 'synthetic', primaryTeamId: 'test', memberships: [], schedule: null, holidays: new Set(), requests: [], skillIds: [] }],
      assignments: [{ userId: 'synthetic', startDate: start, endDate: null, positionCode: 'OPS', offset: 2 }] });
    expect(actual.rows.flatMap((row) => row.shifts.map((shift) => [shift.date, shift.slotCode, shift.startsAt, shift.endsAt]))).toEqual(generated.map((shift) => [shift.date, shift.slotCode, shift.startsAt, shift.endsAt]));
  });

  it('montre une vraie durée de nuit au changement d’heure et s’arrête à la fin de l’affectation', () => {
    const settings = preparePlanningPreset(defaultTeamPlanningSettings('2030-03-30'), '3x8', '2030-03-30').settings;
    const preview = rotationPreview(settings, '2030-03-30', 4, { endDate: '2030-03-30' });
    expect(preview.rows).toHaveLength(1);
    expect(preview.rows[0].shifts[0].minutes).toBe(420);
    const html = renderToStaticMarkup(createElement(RotationPreview, { settings, startDate: '2030-03-30', offset: 4, endDate: '2030-03-30' }));
    expect(html).toContain('22:00–06:00 (+1 j)');
    expect(html).toContain('7 h nettes');
  });

  it('montre l’ajustement d’un horaire inexistant au lieu de le décaler en silence', () => {
    const settings = preparePlanningPreset(defaultTeamPlanningSettings('2030-03-31'), '2x8', '2030-03-31').settings;
    settings.slots[0].startMinute = 150;
    settings.slots[0].endMinute = 300;
    const preview = rotationPreview(settings, '2030-03-31');
    expect(preview.rows[0].error).toBeNull();
    expect(preview.rows[0].shifts).toHaveLength(1);
    expect(preview.rows[0].notices).toEqual(['Changement d’heure : le début de 02:30 est placé à 03:00.']);
    const html = renderToStaticMarkup(createElement(RotationPreview, { settings, startDate: '2030-03-31' }));
    expect(html).toContain('Changement d’heure : le début de 02:30 est placé à 03:00.');
  });

  it('explique une saisie de date incomplète et une période inversée', () => {
    const settings = configured();
    expect(() => rotationPreview(settings, '')).toThrow('Choisissez une date valide');
    expect(() => rotationPreview(settings, start, 0, { endDate: addDays(start, -1) })).toThrow('La fin doit suivre le début');
    const html = renderToStaticMarkup(createElement(RotationPreview, { settings, startDate: '' }));
    expect(html).toContain('Choisissez une date valide');
  });

  it('reprend la dernière révision future et relie sa bonne période au brouillon', () => {
    const office = defaultTeamPlanningSettings(start);
    const future = addDays(start, 10);
    const cycle = preparePlanningPreset(office, '3x8', future).settings;
    cycle.positions[0].minimumBySlot.N = 1;
    const html = renderToStaticMarkup(createElement(TeamPlanningSettingsForm, { tomorrow: start, data: {
      features: resolveFeatureConfiguration({}).state.enabled, team: { id: 'team-synthetic', name: 'Équipe synthétique' }, canManage: true, canViewTeam: true, configVersion: 2,
      draftQuery: { search: '', page: 1, status: 'DRAFT', periodOnly: false, hasNext: false }, settings: office, currentSimulation: null, start, end: addDays(start, 13), published: [], drafts: [], members: [], assignments: [], skills: [],
      revisions: [{ version: 1, effectiveFrom: start, settings: office }, { version: 2, effectiveFrom: future, settings: cycle }],
    } }));
    expect(html).toContain('Le formulaire reprend la version 2');
    expect(html).toContain('Cette révision est programmée pour plus tard');
    expect(html).toContain('debut=2030-04-18&amp;fin=2030-05-01');
    expect(html).toContain('Jour 5 · Nuit');
    expect(html).toContain('aria-label="Aperçu de l’affectation"');
  });
});


describe('configuration disponible et affectations suspendues lorsque le module est arrêté', () => {
  const settings = defaultTeamPlanningSettings(start);
  const data: ComponentProps<typeof TeamPlanningSettingsForm>['data'] = {
    features: resolveFeatureConfiguration({}).state.enabled, team: { id: 'team-synthetic', name: 'Équipe synthétique' }, canManage: true, canViewTeam: true,
    draftQuery: { search: '', page: 1, status: 'DRAFT', periodOnly: false, hasNext: false }, configVersion: 1, settings, currentSimulation: null, start, end: addDays(start, 13), published: [], drafts: [], skills: [],
    members: [{ id: 'person-synthetic', name: 'Personne synthétique' }], revisions: [{ version: 1, effectiveFrom: start, settings }],
    assignments: [{ id: 'assignment-synthetic', organizationId: 'org-synthetic', teamId: 'team-synthetic', userId: 'person-synthetic', startDate: start, endDate: null, offset: 0, cycleCode: null, positionCode: settings.positions[0].code, version: 1, slotCode: null, rotationApplicationId: null, createdAt: new Date(start), updatedAt: new Date(start) }],
  };
  const tag = (html: string, label: string) => html.match(new RegExp(`<fieldset[^>]*aria-label="${label}"[^>]*>`))?.[0];
  const button = (html: string, text: string) => [...html.matchAll(/<button[^>]*>[\s\S]*?<\/button>/g)].find(([markup]) => markup.includes(text))?.[0];
  it.each([false, true])('planning actif=%s : conserve les paramètres et l’historique, suit le drapeau pour les affectations', (enabled) => {
    const html = renderToStaticMarkup(createElement(TeamPlanningSettingsForm, { tomorrow: start, data: { ...data, features: { ...data.features, team_planning: enabled } } }));
    expect(tag(html, 'Configuration de l’organisation')).not.toContain('disabled=""');
    expect(tag(html, 'Modifier les affectations datées')?.includes('disabled=""')).toBe(!enabled);
    expect(button(html, 'Enregistrer une révision datée')).not.toContain('disabled=""');
    expect(html).toContain('Personne synthétique');
    expect(html).toContain('Historique des paramètres');
    if (!enabled) {
      expect(html).toContain('Le planning d’équipe est désactivé');
      expect(html).toContain('/admin/fonctionnalites?teamId=team-synthetic');
      expect(html).not.toContain('Préparer un brouillon pour cette période');
    }
  });
  it.each([false, true])('groupes actifs=%s : conserve leur consultation et bloque toute modification lorsque désactivés', (enabled) => {
    const cycle = preparePlanningPreset(settings, '2x8', start).settings;
    const html = renderToStaticMarkup(createElement(RotationGroups, { enabled, tomorrow: start, data: {
      team: data.team, configVersion: 1, revisions: [{ version: 1, effectiveFrom: start, settings: cycle }], members: data.members,
      groups: [{ id: 'group-synthetic', name: 'Groupe conservé', version: 1, active: true, userIds: ['person-synthetic'] }],
      history: [{ id: 'application-synthetic', groupId: 'group-synthetic', groupName: 'Composition historique', groupVersion: 1, configVersion: 1, startDate: start, endDate: null, firstCycleDay: 1, offset: 0, positionCode: cycle.positions[0].code, userIds: ['person-synthetic'], assignmentCount: 1, createdAt: '2030-04-08T10:00:00Z' }], historyTruncated: false,
    } }));
    expect(tag(html, 'Modifier la composition')?.includes('disabled=""')).toBe(!enabled);
    expect(tag(html, 'Modifier la période du groupe')?.includes('disabled=""')).toBe(!enabled);
    for (const label of ['Nouveau groupe', 'Archiver le groupe', 'Appliquer le cycle au groupe']) expect(button(html, label)?.includes('disabled=""')).toBe(!enabled);
    expect(button(html, 'Groupe conservé')).not.toContain('disabled=""');
    expect(html).toContain('Composition historique');
    expect(html).toContain('Ouvrir la période');
    if (!enabled) expect(html).toContain('/admin/fonctionnalites?teamId=team-synthetic');
  });
});

describe('constat R2 : repères de durée du travail dans les réglages', () => {
  const formData = (settings: TeamPlanningSettings): ComponentProps<typeof TeamPlanningSettingsForm>['data'] => ({
    features: resolveFeatureConfiguration({}).state.enabled, team: { id: 'team-synthetic', name: 'Équipe synthétique' }, canManage: true, canViewTeam: true,
    draftQuery: { search: '', page: 1, status: 'DRAFT', periodOnly: false, hasNext: false }, configVersion: 1, settings, currentSimulation: null, start, end: addDays(start, 13),
    published: [], drafts: [], skills: [], members: [], assignments: [], revisions: [{ version: 1, effectiveFrom: start, settings }],
  });
  it('un ancien paramétrage présente les nouveaux repères en avertissement', () => {
    const html = renderToStaticMarkup(createElement(AdvancedPlanningSettings, { settings: configured(), effectiveFrom: start, onChange: vi.fn() }));
    expect(html.match(/<option value="" selected="">Avertir et demander une justification<\/option>/g)).toHaveLength(5);
    expect(html).toContain('avertissent par défaut, à la publication comme lors d’un remplacement');
    const form = renderToStaticMarkup(createElement(TeamPlanningSettingsForm, { tomorrow: start, data: formData(configured()) }));
    expect(form).toMatch(/Alerte si une journée dépasse \(heures\)<input[^>]*value="10"/);
    expect(form).toMatch(/Alerte au-delà de jours travaillés d’affilée<input[^>]*value="6"/);
    expect(form).toMatch(/Repos hebdomadaire continu minimal \(heures\)<input[^>]*value="35"/);
    // Décision R2 : la règle de la semaine civile est expliquée.
    expect(form).toContain('Chaque semaine civile, du lundi 0 h au dimanche 24 h, doit contenir le repos hebdomadaire : il peut déborder sur une semaine voisine si au moins 24 heures');
    expect(form).toMatch(/Pause minimale \(minutes consécutives\)<input[^>]*value="20"/);
    // Relecture croisée de la vague 3 (WCAG 1.3.1, 2.4.6) : le seuil de la
    // pause a un nom autonome, compréhensible sans la mise en page.
    expect(form).toMatch(/Pause due dès \(heures de travail\)<input[^>]*value="6"/);
    expect(form).not.toMatch(/>Dès \(heures/);
    expect(form).not.toContain('Code du travail (article');
  });
  it('aide quand le repos réglé est sous 11 h ou le volume au-dessus de 48 h, sans parler de conformité', () => {
    const form = renderToStaticMarkup(createElement(TeamPlanningSettingsForm, { tomorrow: start, data: formData({ ...configured(), minRestMinutes: 600, maxWeekMinutes: 3000 }) }));
    expect(form).toContain('Le repos quotidien réglé (10 h) est inférieur au repère de 11 heures consécutives du Code du travail (article L3131-1).');
    expect(form).toContain('Le volume hebdomadaire réglé (50 h) dépasse le repère de 48 heures du Code du travail (article L3121-20).');
    expect(form).not.toMatch(/conformit|conforme/i);
  });
  it('constat R6 : présente le délai de prévenance, sept jours par défaut, et aide quand il est désactivé', () => {
    const form = renderToStaticMarkup(createElement(TeamPlanningSettingsForm, { tomorrow: start, data: formData(configured()) }));
    expect(form).toMatch(/Délai de prévenance d’un service publié \(jours\)<input[^>]*value="7"/);
    // Décision R6 : une première publication dans le délai demande aussi un motif.
    expect(form).toContain('Publier un service pour la première fois, ou modifier un service publié, moins de ce délai avant son début demande un motif conservé dans l’audit');
    const disabled = renderToStaticMarkup(createElement(TeamPlanningSettingsForm, { tomorrow: start, data: formData({ ...configured(), changeNoticeDays: 0 }) }));
    expect(disabled).toMatch(/Délai de prévenance d’un service publié \(jours\)<input[^>]*value="0"/);
    expect(disabled).toContain('Le délai de prévenance est désactivé : le Code du travail prévoit 7 jours à défaut d’accord pour un changement d’horaires (article L3121-47).');
  });
});
