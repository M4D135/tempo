// Catalogue centralisé et typé de toutes les permissions de l'application.
// Chaque clé est le nom technique de la permission, la valeur sa description.
// Ce catalogue est la source de vérité : l'UI matricielle et le moteur ACL
// l'utilisent. Ajouter une permission ici la rend disponible partout.

export const PERMISSIONS = {
  // Demandes
  'request.create.self': 'Créer ses propres demandes',
  'request.edit.self': 'Modifier ses propres demandes',
  'request.view.self': 'Voir ses demandes',
  'request.view.team': 'Voir les demandes de son équipe',
  'request.view.all': 'Voir toutes les demandes',
  'request.approve.team': 'Approuver les demandes de son équipe',
  'request.approve.any': "Approuver n'importe quelle demande",
  'request.cancel.any': "Annuler n'importe quelle demande",
  'request.record.team': 'Enregistrer une absence pour un membre de son équipe',

  // Soldes
  'balance.view.self': 'Voir ses soldes',
  'balance.view.team': 'Voir les soldes de son équipe',
  'balance.adjust': 'Ajuster un solde',
  'balance.allocate': 'Allouer des jours',
  'balance.adjustment.request.self': 'Demander une correction de son solde',
  'balance.adjustment.approve.team': 'Valider les corrections de solde assignées',

  // Administration
  'user.manage': 'Gérer les utilisateurs',
  'role.manage': 'Gérer les rôles et permissions',
  'team.manage': 'Gérer les équipes',
  'team.assign.self': "S'attribuer la responsabilité d'une équipe sans manager",
  'coverage.rule.manage.assigned': 'Gérer les règles de continuité des équipes assignées',
  'type.manage': "Gérer les types d'absence",
  'policy.manage': 'Gérer les politiques',
  'holiday.manage': 'Gérer les jours fériés',
  'period.manage': 'Gérer les périodes sensibles',
  'skill.manage': 'Gérer les compétences',
  'account.manage': 'Traiter les demandes de compte',
  'export.all': 'Exporter toutes les données',
  'audit.view': "Consulter le journal d'audit",

  // Calendrier / messagerie
  'calendar.view.team': 'Voir le calendrier de son équipe',
  'calendar.view.all': 'Voir les calendriers de toutes les équipes',
  'calendar.event.manage.team': 'Gérer les événements des activités assignées',
  'calendar.event.manage.all': 'Gérer les événements de toutes les activités',
  'calendar.event.config': 'Configurer les types et rappels des événements',
  'daily-message.manage.team': 'Gérer le message du jour de ses équipes',
  'daily-message.manage.all': 'Gérer les messages du jour de toutes les équipes',
  'message.send': 'Envoyer un message',
  'delegation.manage.self': 'Gérer ses délégations',
  'leaveperiod.manage': 'Configurer la période de congés',
  'leaverules.manage': 'Définir les règles de congés applicables',
  'departureorder.manage': 'Consigner l’ordre des départs',
  'leaveentitlement.manage': 'Ouvrir les dossiers de droits',
  'leaveentitlement.decide': 'Décider des dossiers de droits',
  'accrual.manage': "Gérer l'acquisition des droits",
  'retention.manage': 'Gérer la rétention et la purge des données',
  'projection.view.self': 'Voir sa projection de solde',
  'projection.view.team': "Voir les projections de l'équipe",
} as const;

export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

/** Permissions donnant accès à au moins une surface du centre d'administration. */
export const ADMIN_SURFACE_PERMISSIONS = [
  'user.manage',
  'role.manage',
  'team.manage',
  'coverage.rule.manage.assigned',
  'type.manage',
  'policy.manage',
  'holiday.manage',
  'period.manage',
  'skill.manage',
  'account.manage',
  'export.all',
  'audit.view',
  'balance.adjust',
  'balance.allocate',
  'leaveperiod.manage',
  'leaverules.manage',
  'departureorder.manage',
  'leaveentitlement.manage',
  'leaveentitlement.decide',
  'accrual.manage',
  'retention.manage',
  'calendar.event.config',
  'daily-message.manage.team',
  'daily-message.manage.all',
] as const satisfies readonly Permission[];

// Groupes pour l'affichage matriciel (page Rôles & permissions).
export const PERMISSION_GROUPS: Array<{ domain: string; permissions: Permission[] }> = [
  { domain: 'Demandes', permissions: ['request.create.self', 'request.edit.self', 'request.view.self', 'request.view.team', 'request.view.all', 'request.approve.team', 'request.approve.any', 'request.cancel.any', 'request.record.team'] },
  { domain: 'Soldes', permissions: ['balance.view.self', 'balance.view.team', 'balance.adjustment.request.self', 'balance.adjustment.approve.team', 'balance.adjust', 'balance.allocate'] },
  { domain: 'Administration', permissions: ['user.manage', 'role.manage', 'team.manage', 'team.assign.self', 'coverage.rule.manage.assigned', 'type.manage', 'policy.manage', 'holiday.manage', 'period.manage', 'skill.manage', 'account.manage', 'export.all', 'audit.view'] },
  { domain: 'Calendrier & messagerie', permissions: ['calendar.view.team', 'calendar.view.all', 'calendar.event.manage.team', 'calendar.event.manage.all', 'calendar.event.config', 'daily-message.manage.team', 'daily-message.manage.all', 'message.send'] },
  { domain: 'Pilotage avancé', permissions: ['delegation.manage.self', 'leaveperiod.manage', 'leaverules.manage', 'departureorder.manage', 'leaveentitlement.manage', 'leaveentitlement.decide', 'accrual.manage', 'retention.manage', 'projection.view.self', 'projection.view.team'] },
];
