// Catalogue légal des congés pour événements familiaux (art. L3142-4 du
// Code du travail) et du congé de deuil (art. L3142-1-1) : durées minimales,
// sur justification, non déductibles des congés payés. Chargeable en un clic
// depuis Administration → Types & politiques ; idempotent par code.
//
// Le plafond est bloquant : une valeur sous la durée légale ferait refuser
// un congé dû. Avant toute modification, relire les sources le jour même.

export interface FamilyLeaveEntry {
  code: string;
  label: string;
  maxDays: number;
  description: string;
}

/** Date de la dernière vérification des durées sur les sources officielles. */
export const FAMILY_LEAVE_VERIFIED_ON = '2026-10-03';
export const FAMILY_LEAVE_SOURCES = [
  'https://code.travail.gouv.fr/code-du-travail/l3142-4',
  'https://code.travail.gouv.fr/code-du-travail/l3142-1-1',
  'https://www.service-public.gouv.fr/particuliers/vosdroits/F34158',
] as const;

export const FAMILY_LEAVE_CATALOG: readonly FamilyLeaveEntry[] = [
  { code: 'FAM-MAR', label: 'Mariage ou PACS (le salarié)', maxDays: 4, description: 'Mariage ou PACS du salarié — 4 jours, jour de l’événement inclus (L3142-4, 1°).' },
  { code: 'FAM-ENF-MAR', label: 'Mariage d’un enfant', maxDays: 1, description: 'Mariage d’un enfant du salarié — 1 jour (L3142-4, 2°).' },
  { code: 'FAM-NAISS', label: 'Naissance ou adoption', maxDays: 3, description: 'Naissance ou arrivée d’un enfant placé en vue de son adoption — 3 jours (L3142-4, 3° et 3° bis).' },
  { code: 'FAM-DEUIL-ENF', label: 'Décès d’un enfant', maxDays: 14, description: 'Décès d’un enfant — 12 jours, 14 jours lorsque l’enfant a moins de 25 ans (L3142-4, 4°). S’ajoute au congé de deuil.' },
  { code: 'FAM-DEUIL-CONGE', label: 'Congé de deuil (enfant de moins de 25 ans)', maxDays: 8, description: 'Décès d’un enfant de moins de 25 ans ou d’une personne de moins de 25 ans à charge effective et permanente — 8 jours, à prendre dans l’année suivant le décès, fractionnables (L3142-1-1).' },
  { code: 'FAM-DEUIL-CONJ', label: 'Décès du conjoint, concubin ou partenaire', maxDays: 3, description: 'Décès du conjoint, du concubin ou du partenaire de PACS — 3 jours (L3142-4, 5°).' },
  { code: 'FAM-DEUIL-PAR', label: 'Décès du père ou de la mère', maxDays: 3, description: 'Décès du père, de la mère — 3 jours (L3142-4, 5°).' },
  { code: 'FAM-DEUIL-BPAR', label: 'Décès du beau-père ou de la belle-mère', maxDays: 3, description: 'Décès du beau-père, de la belle-mère — 3 jours (L3142-4, 5°).' },
  { code: 'FAM-DEUIL-FRAT', label: 'Décès d’un frère ou d’une sœur', maxDays: 3, description: 'Décès d’un frère ou d’une sœur — 3 jours (L3142-4, 5°).' },
  { code: 'FAM-HAND', label: 'Annonce handicap / pathologie / cancer (enfant)', maxDays: 10, description: 'Annonce de la survenue d’un handicap, d’une pathologie chronique nécessitant un apprentissage thérapeutique ou d’un cancer chez un enfant — 10 jours (L3142-4, 6°).' },
];
