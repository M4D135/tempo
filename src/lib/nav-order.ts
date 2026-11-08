import { featureRouteVisible, type FeatureVisibility } from './feature-navigation';

// Ordre personnel de la colonne de navigation : chaque utilisateur peut
// réorganiser ses entrées (mode « Modifier » de la barre latérale). La
// préférence est un CSV d'identifiants connus, persisté en cookie serveur.
// Toute valeur inconnue, dupliquée ou malformée est ignorée : l'ordre par
// défaut du produit reste la fondation, jamais une liste arbitraire.

export const NAV_ITEM_IDS = [
  'accueil',
  'mes-conges',
  'relais',
  'calendrier',
  'planning-equipe',
  'releve',
  'pointage',
  'pilotage',
  'equipe-maintenant',
  'mes-equipes',
  'messagerie',
  'validations',
  'absence-equipe',
  'admin',
  'audit',
] as const;

export type NavItemId = (typeof NAV_ITEM_IDS)[number];

/** Analyse le CSV persisté ; null si absent ou vide. */
export function parseNavOrder(
  stored: string | null | undefined,
): NavItemId[] | null {
  if (!stored) return null;
  const seen = new Set<NavItemId>();
  for (const token of stored.split(',')) {
    const candidate = token.trim() as NavItemId;
    if ((NAV_ITEM_IDS as readonly string[]).includes(candidate) && !seen.has(candidate)) {
      seen.add(candidate);
    }
  }
  return seen.size > 0 ? [...seen] : null;
}

/**
 * Applique un ordre à des éléments de navigation : les identifiants connus
 * suivent l'ordre donné, les absents de la préférence conservent l'ordre
 * par défaut (intercalés à leur place d'origine en fin de tri stable).
 */
export function orderNavItems<T extends { id: NavItemId }>(
  items: readonly T[],
  order: readonly NavItemId[] | null,
): T[] {
  if (!order || order.length === 0) return [...items];
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...items].sort((left, right) => (
    (rank.get(left.id) ?? NAV_ITEM_IDS.length + items.indexOf(left))
    - (rank.get(right.id) ?? NAV_ITEM_IDS.length + items.indexOf(right))
  ));
}

/** Sérialise un ordre en CSV compact (borné par la préférence). */
export function serializeNavOrder(order: readonly NavItemId[]): string {
  return order.filter((id) => (NAV_ITEM_IDS as readonly string[]).includes(id)).join(',');
}


// ── Étendard : masquage et raccourcis personnalisés ─────────────────────────

export interface CustomShortcut {
  label: string;
  url: string;
}

export interface ShortcutPresetGroup {
  label: string;
  shortcuts: CustomShortcut[];
}

export interface ShortcutPresetCapabilities {
  features?: FeatureVisibility;
  canCreate: boolean;
  canPilot: boolean;
  canManageTeams: boolean;
  canManageAttendance?: boolean;
  canViewTeamProjection: boolean;
  canValidate: boolean;
  canRecordTeam: boolean;
  canAdmin: boolean;
  canAudit: boolean;
  messagingEnabled: boolean;
}

/**
 * Pages proposées par le créateur guidé de raccourcis. La liste ne contient
 * que des destinations cohérentes avec les capacités déjà calculées côté
 * serveur pour la barre de navigation.
 */
export function shortcutPresetGroups(
  capabilities: ShortcutPresetCapabilities,
): ShortcutPresetGroup[] {
  const personal: CustomShortcut[] = [
    ...(capabilities.canCreate
      ? [{ label: 'Poser un congé', url: '/poser' }]
      : []),
    { label: 'Accueil', url: '/accueil' },
    { label: 'Mes congés', url: '/mes-conges' },
    { label: 'Calendrier', url: '/calendrier' },
    { label: 'Planning d’équipe', url: '/planning-equipe' },
    { label: 'Cahier de relève', url: '/releve' },
    { label: 'Badgeuse', url: '/pointage' },
    { label: 'Échanges de créneaux', url: '/planning-equipe/echanges' },
    ...(capabilities.messagingEnabled
      ? [{ label: 'Messagerie', url: '/messagerie' }]
      : []),
    { label: 'Notifications', url: '/notifications' },
    { label: 'Profil et préférences', url: '/profil' },
  ];
  const management: CustomShortcut[] = [
    ...(capabilities.canManageAttendance ? [{ label: 'Suivi d’équipe', url: '/equipe-maintenant' }] : []),
    ...(capabilities.canPilot
      ? [
          { label: 'Pilotage', url: '/pilotage' },
          { label: 'Décisions à traiter', url: '/pilotage?vue=decisions' },
          { label: 'Présences à 14 jours', url: '/pilotage?vue=presences' },
          { label: 'Absences à venir', url: '/pilotage?vue=absences' },
        ]
      : []),
    ...(capabilities.canManageTeams
      ? [{ label: 'Mes équipes', url: '/mes-equipes' }]
      : []),
    ...(capabilities.canViewTeamProjection
      ? [{ label: 'Projection de l’équipe', url: '/projection-equipe' }]
      : []),
    ...(capabilities.canValidate
      ? [{ label: 'Pré-validations', url: '/validations' }]
      : []),
    ...(capabilities.canRecordTeam
      ? [{ label: 'Absence d’équipe', url: '/equipe/absences' }]
      : []),
  ];
  const administration: CustomShortcut[] = [
    ...(capabilities.canAdmin
      ? [{ label: 'Administration', url: '/admin' }]
      : []),
    ...(capabilities.canAudit
      ? [{ label: 'Journal d’audit', url: '/admin/audit' }]
      : []),
  ];

  return [
    { label: 'Mon espace', shortcuts: personal },
    { label: 'Management', shortcuts: management },
    { label: 'Administration', shortcuts: administration },
  ].map((group) => ({ ...group, shortcuts: group.shortcuts.filter((shortcut) => featureRouteVisible(shortcut.url, capabilities.features)) }))
    .filter((group) => group.shortcuts.length > 0);
}

/** Analyse le CSV des identifiants masqués. */
export function parseHiddenNav(stored: string | null | undefined): Set<NavItemId> {
  const hidden = new Set<NavItemId>();
  if (!stored) return hidden;
  for (const token of stored.split(',')) {
    const candidate = token.trim() as NavItemId;
    if ((NAV_ITEM_IDS as readonly string[]).includes(candidate)) hidden.add(candidate);
  }
  return hidden;
}

export function serializeHiddenNav(hidden: ReadonlySet<NavItemId>): string {
  return [...hidden].filter((id) => (NAV_ITEM_IDS as readonly string[]).includes(id)).join(',');
}

/**
 * Raccourcis personnalisés : paires « libellé|chemin » séparées par « ;; ».
 * Seuls les chemins RELATIFS internes sont acceptés (aucune URL externe,
 * aucun schéma) — un raccourci ne doit jamais sortir de l'application.
 */
export function parseCustomShortcuts(stored: string | null | undefined): CustomShortcut[] {
  if (!stored) return [];
  const shortcuts: CustomShortcut[] = [];
  for (const pair of stored.split(';;')) {
    const separator = pair.indexOf('|');
    if (separator <= 0) continue;
    const label = pair.slice(0, separator).trim().slice(0, 30);
    const url = pair.slice(separator + 1).trim();
    if (!label || !isSafeInternalPath(url)) continue;
    shortcuts.push({ label, url });
    if (shortcuts.length >= 3) break;
  }
  return shortcuts;
}

export function isSafeInternalPath(url: string): boolean {
  return url.startsWith('/')
    && !url.startsWith('//')
    && !url.includes(':')
    && !/[\\\u0000-\u001F\u007F]/.test(url)
    && url.length <= 120;
}

export function serializeCustomShortcuts(shortcuts: readonly CustomShortcut[]): string {
  return shortcuts
    .filter((shortcut) => isSafeInternalPath(shortcut.url) && shortcut.label.trim())
    .map((shortcut) => `${shortcut.label.trim().replace(/[|;]/g, ' ').slice(0, 30)}|${shortcut.url}`)
    .slice(0, 3)
    .join(';;');
}
