import { skillValidOn } from './skills-validity';
import { eachDay } from '@/lib/dates';
import { belongsToPilotageScope, classifyPilotageHalf, type PilotageMember } from './pilotage-presence';
import type { PresenceHalf } from './presence';

export interface PilotageSkill {
  id: string;
  name: string;
  criticality: number;
  active: boolean;
  mode: 'OFF' | 'WARN' | 'BLOCK';
  minimumAvailable: number;
  validity?: unknown;
}

export interface PilotageSkillMember extends PilotageMember {
  /** Affectations actuelles UserSkill ; « primary » ne retire aucune qualification. */
  skills: readonly PilotageSkill[];
}

export interface PilotageSkillRiskSlot {
  skillId: string;
  skillName: string;
  date: string;
  half: PresenceHalf;
  /** Équipes visibles auxquelles les détenteurs sont rattachés ce jour-là. */
  teamIds: string[];
  required: number;
  /** Détenteurs disponibles après pré-validation des demandes en attente. */
  available: number;
  tentative: number;
  /** Déficit déjà constaté avec les seules absences pré-validées. */
  confirmedBelow: boolean;
}

export interface PilotageSkillWindow {
  evaluatedSkills: number;
  evaluatedHalves: number;
  slots: PilotageSkillRiskSlot[];
}

/**
 * Veille des compétences critiques dans l'union des équipes déjà autorisées.
 * Le minimum d'une compétence est appliqué une fois, sans compter une personne
 * multi-équipe plusieurs fois ni supposer un détenteur extérieur disponible.
 * Aucune identité de détenteur ni raison d'absence ne sort de cette projection.
 */
export function computePilotageSkillWindow(input: {
  teamIds: readonly string[];
  members: readonly PilotageSkillMember[];
  start: string;
  end: string;
}): PilotageSkillWindow {
  const dates = eachDay(input.start, input.end);
  const teamIds = new Set(input.teamIds);
  const members = [...new Map(input.members.map((member) => [member.id, member])).values()]
    .filter((member) => dates.some((date) => belongsToPilotageScope(member, teamIds, date)));
  const skills = new Map<string, { skill: PilotageSkill; holders: PilotageSkillMember[] }>();
  for (const member of members) {
    for (const skill of new Map(member.skills.map((skill) => [skill.id, skill])).values()) {
      if (!skill.active || skill.criticality !== 3 || skill.mode === 'OFF' || skill.minimumAvailable <= 0) continue;
      const entry = skills.get(skill.id) ?? { skill, holders: [] };
      entry.holders.push(member);
      skills.set(skill.id, entry);
    }
  }

  let evaluatedHalves = 0;
  const slots: PilotageSkillRiskSlot[] = [];
  for (const date of dates) {
    for (const half of ['MORNING', 'AFTERNOON'] as const) {
      const states = new Map(members.map((member) => [member.id, classifyPilotageHalf(member, teamIds, date, half)]));
      // Une fermeture collective n'appelle aucune disponibilité de compétence.
      if (![...states.values()].some((state) => state === 'present' || state === 'tentative' || state === 'away')) continue;
      for (const { skill, holders } of skills.values()) {
        const scopedHolders = holders.filter((holder) => belongsToPilotageScope(holder, teamIds, date));
        // Une compétence ne devient pertinente qu'à l'arrivée effective de son détenteur.
        if (scopedHolders.length === 0) continue;
        evaluatedHalves++;
        const qualifiedHolders = scopedHolders.filter((holder) => skillValidOn(holder.skills.find((assignment) => assignment.id === skill.id)?.validity, date));
        const available = qualifiedHolders.filter((holder) => states.get(holder.id) === 'present').length;
        const tentative = qualifiedHolders.filter((holder) => states.get(holder.id) === 'tentative').length;
        if (available >= skill.minimumAvailable) continue;
        slots.push({
          skillId: skill.id, skillName: skill.name, date, half,
          teamIds: [...teamIds].filter((teamId) => scopedHolders.some((holder) => (
            belongsToPilotageScope(holder, new Set([teamId]), date)
          ))).sort(),
          required: skill.minimumAvailable, available, tentative,
          confirmedBelow: available + tentative < skill.minimumAvailable,
        });
      }
    }
  }
  slots.sort((a, b) => a.date.localeCompare(b.date)
    || Number(a.half === 'AFTERNOON') - Number(b.half === 'AFTERNOON')
    || a.skillName.localeCompare(b.skillName, 'fr') || a.skillId.localeCompare(b.skillId));
  return { evaluatedSkills: skills.size, evaluatedHalves, slots };
}
