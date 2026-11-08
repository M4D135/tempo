import { latestDatedRevision } from '@/lib/dated-revision';
import { assertISODate } from '@/lib/dates';
import type { FeatureFlags } from './feature-configuration';
import { planningCycle, type TeamPlanningRevision } from './team-planning';

export const TEAM_SETUP_STEPS = [
  { id: 'tools', label: 'Outils' }, { id: 'schedule', label: 'Horaires' },
  { id: 'rotations', label: 'Affectations' }, { id: 'attendance', label: 'Badgeuse' },
  { id: 'review', label: 'Vérification' },
] as const;
export type TeamSetupStep = typeof TEAM_SETUP_STEPS[number]['id'];
export type SetupCheck = { step: TeamSetupStep; status: 'READY' | 'ATTENTION' | 'OFF'; label: string; detail: string };
export interface TeamSetupInput {
  date: string;
  features: FeatureFlags;
  members: { id: string; hasWorkSchedule: boolean }[];
  revisions: TeamPlanningRevision[];
  assignments: { userId: string; startDate: string; endDate: string | null; cycleCode?: string | null; positionCode: string }[];
  policies: { version: number; effectiveFrom: string; attendanceEnabled: boolean; webClockEnabled: boolean; timeZone: string }[];
  hasPublishedWindow: boolean;
}
/** État calculé à la date choisie ; aucune case « terminé » mémorisée à la main. */
export function assessTeamSetup(input: TeamSetupInput) {
  assertISODate(input.date);
  const revision = latestDatedRevision(input.revisions, input.date);
  const policy = latestDatedRevision(input.policies, input.date);
  const settings = revision?.settings;
  const checks: SetupCheck[] = [{ step: 'tools', status: 'READY', label: 'Outils choisis', detail: `${Object.values(input.features).filter(Boolean).length} fonctionnalités actives selon les choix de l’entreprise et de l’équipe.` }];
  const planning = input.features.team_planning;
  const officeMissing = input.members.filter((person) => !person.hasWorkSchedule).length;
  checks.push(!planning ? { step: 'schedule', status: 'OFF', label: 'Planning désactivé', detail: 'Aucun horaire à configurer pour les outils actuellement choisis.' }
    : !settings ? { step: 'schedule', status: 'ATTENTION', label: 'Horaires à définir', detail: `Aucune révision ne s’applique au ${input.date}. Un réglage programmé plus tard ne couvre pas cette date.` }
    : { step: 'schedule', status: 'READY', label: settings.mode === 'OFFICE' ? 'Horaires de bureau' : 'Organisation en cycles', detail: `Révision ${revision.version} · ${settings.timezone} · ${settings.slots.length} créneaux · ${settings.positions.length} postes.${settings.mode === 'OFFICE' && officeMissing ? ` ${officeMissing} personne(s) utilisent la semaine par défaut, du lundi au vendredi.` : ''}` });
  const missingAssignments = settings?.mode === 'CYCLE' ? input.members.filter((member) => {
    const assignments = input.assignments.filter((row) => row.userId === member.id && row.startDate <= input.date && (!row.endDate || row.endDate >= input.date));
    if (assignments.length !== 1 || !settings.positions.some((position) => position.code === assignments[0].positionCode)) return true;
    try { planningCycle(settings, assignments[0].cycleCode); return false; } catch { return true; }
  }).length : 0;
  checks.push(!planning ? { step: 'rotations', status: 'OFF', label: 'Affectations de cycle facultatives', detail: 'Le planning est désactivé pour cette équipe.' }
    : !input.members.length ? { step: 'rotations', status: 'ATTENTION', label: 'Aucun membre actif à cette date', detail: 'Rattachez les collaborateurs à l’équipe avant de préparer leurs horaires.' }
    : !settings ? { step: 'rotations', status: 'ATTENTION', label: 'Définir les horaires en premier', detail: 'Les affectations seront vérifiées dès qu’une organisation s’applique à cette date.' }
    : { step: 'rotations', status: missingAssignments ? 'ATTENTION' : 'READY', label: `${input.members.length} membre(s) à cette date`, detail: settings.mode === 'OFFICE' ? 'Les horaires de bureau suivent la semaine de travail de chacun ; aucun groupe de rotation requis.' : missingAssignments ? `${missingAssignments} personne(s) sans affectation de cycle et poste valide. Utilisez les groupes ou une affectation individuelle dans Horaires.` : 'Chaque personne dispose d’une affectation de cycle et d’un poste valides à cette date.' });
  const clock = input.features.attendance && input.features.attendance_web;
  checks.push(!clock ? { step: 'attendance', status: 'OFF', label: 'Badgeuse désactivée', detail: 'Le choix des outils ne permet pas de nouvelle entrée depuis la badgeuse web.' }
    : !policy ? { step: 'attendance', status: 'ATTENTION', label: 'Règle de pointage à créer', detail: `Aucune règle datée ne s’applique au ${input.date}.` }
    : { step: 'attendance', status: policy.attendanceEnabled && policy.webClockEnabled ? 'READY' : 'ATTENTION', label: policy.attendanceEnabled && policy.webClockEnabled ? 'Badgeuse paramétrée' : 'Activation de la badgeuse à vérifier', detail: `Révision ${policy.version} · ${policy.timeZone}.${policy.attendanceEnabled && policy.webClockEnabled ? '' : ' Le module est choisi, mais la règle datée empêche les nouvelles entrées.'}` });
  checks.push(!planning ? { step: 'review', status: 'OFF', label: 'Pas de publication de planning requise', detail: 'Les autres outils peuvent fonctionner sans planning.' }
    : { step: 'review', status: input.hasPublishedWindow ? 'READY' : 'ATTENTION', label: input.hasPublishedWindow ? 'Planning publié à cette date' : 'Planning à préparer et publier', detail: input.hasPublishedWindow ? 'La période est publiée. Consultez sa simulation pour repérer les changements de disponibilité ou de couverture.' : 'Générez un brouillon, vérifiez sa couverture et publiez-le depuis le planning.' });
  // Sans membre, une badgeuse seule n’est pas encore opérationnelle non plus.
  if (!planning && clock && !input.members.length) checks.splice(2, 1, { step: 'rotations', status: 'ATTENTION', label: 'Aucun membre actif à cette date', detail: 'Rattachez les collaborateurs à cette équipe pour leur donner accès à sa badgeuse.' });
  return { date: input.date, checks, missing: checks.filter((check) => check.status === 'ATTENTION'), settings: settings ?? null, policy: policy ?? null };
}
