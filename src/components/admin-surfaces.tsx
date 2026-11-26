// Sections du centre d'administration — source partagée entre la page
// /admin (tuiles complètes) et les raccourcis du pilotage manager.
// Les icônes sont des éléments React neutres côté serveur.

import {
  Archive, CalendarCog, CalendarOff, CheckSquare, FileDown, KeyRound,
  RadioTower, RefreshCw, ScrollText, Trash2, Shield, Users, Wallet, Mail, FileSpreadsheet, SlidersHorizontal,
} from 'lucide-react';
// KeyRound sert à la fois « Rôles & permissions » et « Connexion SSO ».
import type { Permission } from '@/server/acl/permissions';
import { featureVisible, type FeatureVisibility } from '@/lib/feature-navigation';
import type { FeatureKey } from '@/server/domain/feature-configuration';

export type AdminSurfaceGroup = 'Personnel' | 'Congés' | 'Règles' | 'Données';

export interface AdminSurface {
  group: AdminSurfaceGroup;
  href: string;
  label: string;
  desc: string;
  icon: React.ReactNode;
  required: readonly Permission[];
  requireAll?: boolean;
  requiredAny?: readonly Permission[];
  feature?: FeatureKey;
}

export const ADMIN_SURFACES: readonly AdminSurface[] = [
  { group: 'Règles', href: '/admin/fonctionnalites', label: 'Fonctionnalités', desc: 'Outils activés pour l’entreprise et chaque équipe', icon: <SlidersHorizontal className="h-5 w-5" aria-hidden />, required: ['user.manage', 'team.manage', 'coverage.rule.manage.assigned'] },
  { group: 'Personnel', href: '/admin/utilisateurs', label: 'Utilisateurs', desc: 'Comptes, rôles, rattachements', icon: <Users className="h-5 w-5" aria-hidden />, required: ['user.manage', 'role.manage'], requireAll: true },
  { group: 'Personnel', href: '/admin/roles', label: 'Rôles & permissions', desc: 'Profils d’accès et matrice', icon: <KeyRound className="h-5 w-5" aria-hidden />, required: ['role.manage'] },
  { group: 'Personnel', href: '/admin/equipes', label: 'Équipes', desc: 'Horaires, cycles, postes et responsables', icon: <CheckSquare className="h-5 w-5" aria-hidden />, required: ['team.manage'] },
  { group: 'Personnel', href: '/admin/sites', label: 'Sites & agences', desc: 'Adresses, carte et calendriers par site', icon: <Users className="h-5 w-5" aria-hidden />, required: ['team.manage'] },
  { group: 'Personnel', href: '/admin/sso', label: 'Connexion SSO', desc: 'Fédération OIDC activable sans redéploiement', icon: <KeyRound className="h-5 w-5" aria-hidden />, required: ['user.manage'] },
  { group: 'Personnel', href: '/admin/identite', label: 'Identité commune', desc: 'Comptes partagés entre environnement principal et environnement de test', icon: <KeyRound className="h-5 w-5" aria-hidden />, required: ['user.manage', 'role.manage'], requireAll: true },
  { group: 'Personnel', href: '/admin/competences', label: 'Compétences critiques', desc: 'Référents et minimums de couverture', icon: <Users className="h-5 w-5" aria-hidden />, required: ['skill.manage'] },
  { group: 'Congés', href: '/admin/soldes', label: 'Soldes', desc: 'Grand livre et ajustements', icon: <Wallet className="h-5 w-5" aria-hidden />, required: ['balance.adjust', 'balance.allocate'] },
  { group: 'Congés', href: '/admin/cloture', label: 'Clôture annuelle', desc: 'Reports et expirations de soldes', icon: <Archive className="h-5 w-5" aria-hidden />, required: ['balance.adjust', 'balance.allocate'], requireAll: true },
  { group: 'Congés', href: '/admin/periode-conges', label: 'Période CP & acquisitions', desc: 'Exercice, acquisition mensuelle et projections', icon: <Archive className="h-5 w-5" aria-hidden />, required: ['leaveperiod.manage', 'accrual.manage'] },
  { group: 'Congés', href: '/admin/recharges', label: 'Programmes de recharge', desc: 'Crédits récurrents planifiés, OFF par défaut, activables depuis l’app', icon: <RefreshCw className="h-5 w-5" aria-hidden />, required: ['accrual.manage', 'balance.allocate'], requireAll: true },
  { group: 'Congés', href: '/admin/regles-conges', label: 'Règles de congés applicables', desc: 'Report maladie, fractionnement, ordre des départs', icon: <ScrollText className="h-5 w-5" aria-hidden />, required: ['leaverules.manage'] },
  { group: 'Congés', href: '/admin/ordre-departs', label: 'Ordre des départs', desc: 'Décisions humaines et information individuelle', icon: <ScrollText className="h-5 w-5" aria-hidden />, required: ['departureorder.manage'] },
  { group: 'Congés', href: '/admin/droits', label: 'Dossiers de droits', desc: 'Report maladie et fractionnement à décision humaine', icon: <ScrollText className="h-5 w-5" aria-hidden />, required: ['leaveentitlement.manage', 'leaveentitlement.decide'] },
  { group: 'Règles', href: '/admin/types', label: 'Types & politiques', desc: 'Règles de chaque type d’absence', icon: <Shield className="h-5 w-5" aria-hidden />, required: ['type.manage', 'policy.manage'] },
  { group: 'Règles', href: '/admin/badgeuses', label: 'Badgeuse', desc: 'Activation, horaires et règles datées par équipe', icon: <CheckSquare className="h-5 w-5" aria-hidden />, required: ['team.manage', 'coverage.rule.manage.assigned'] },
  { group: 'Règles', href: '/admin/continuite', label: 'Continuité d’activité', desc: 'Seuils de présence de mes activités', icon: <CheckSquare className="h-5 w-5" aria-hidden />, required: ['coverage.rule.manage.assigned'] },
  { group: 'Règles', href: '/admin/evenements', label: 'Événements du calendrier', desc: 'Types, couleurs et options de rappel', icon: <CalendarCog className="h-5 w-5" aria-hidden />, required: ['calendar.event.config'] },
  { group: 'Règles', href: '/admin/ambiances', label: 'Ambiances & célébrations', desc: 'Apparence, anniversaires et décors', icon: <RadioTower className="h-5 w-5" aria-hidden />, required: ['daily-message.manage.team', 'daily-message.manage.all', 'user.manage'] },
  { group: 'Règles', href: '/admin/messages-du-jour', label: 'Messages du jour', desc: 'Catalogue et configuration par équipe', icon: <RadioTower className="h-5 w-5" aria-hidden />, required: ['daily-message.manage.team', 'daily-message.manage.all'] },
  { group: 'Règles', href: '/admin/feries', label: 'Jours fériés', desc: 'Calendriers par site', icon: <CalendarOff className="h-5 w-5" aria-hidden />, required: ['holiday.manage'] },
  { group: 'Règles', href: '/admin/periodes', label: 'Périodes sensibles', desc: 'Gels, mises en production, clôtures', icon: <CalendarOff className="h-5 w-5" aria-hidden />, required: ['period.manage'] },
  { group: 'Données', href: '/admin/import-utilisateurs', label: 'Import utilisateurs (Excel)', desc: 'Création de comptes depuis un classeur, avec aperçu avant application', icon: <Users className="h-5 w-5" aria-hidden />, required: ['user.manage', 'role.manage'], requireAll: true },
  // Crée des comptes et des absences validées : les trois droits de ces gestes faits à la main.
  { group: 'Données', href: '/admin/import-planning', label: 'Import du planning (Excel)', desc: 'Reprise initiale des personnes et des absences d’un planning, avec aperçu avant enregistrement', icon: <FileSpreadsheet className="h-5 w-5" aria-hidden />, required: ['user.manage', 'role.manage', 'request.approve.any'], requireAll: true },
  { group: 'Données', href: '/admin/rapprochement-excel', label: 'Vérifier un ancien planning Excel', desc: 'Comparaison ponctuelle, sans import de congés ni de soldes', icon: <FileSpreadsheet className="h-5 w-5" aria-hidden />, required: ['export.all'], requiredAny: ['calendar.view.team', 'calendar.view.all'] },
  { group: 'Données', href: '/admin/exports', label: 'Exports', desc: 'CSV et ICS, journalisés', icon: <FileDown className="h-5 w-5" aria-hidden />, required: ['export.all'], feature: 'exports' },
  { group: 'Données', href: '/admin/documentation', label: 'Documentation', desc: 'Guides, architecture, sécurité, runbook', icon: <ScrollText className="h-5 w-5" aria-hidden />, required: ['audit.view'] },
  { group: 'Données', href: '/admin/audit', label: 'Journal d’audit', desc: 'Qui a fait quoi, quand', icon: <ScrollText className="h-5 w-5" aria-hidden />, required: ['audit.view'] },
  { group: 'Données', href: '/admin/notifications', label: 'Livraison des notifications', desc: 'État des emails, reprises et échecs', icon: <Mail className="h-5 w-5" aria-hidden />, required: ['user.manage'] },
  { group: 'Données', href: '/admin/textes-publics', label: 'Confidentialité et accessibilité', desc: 'Textes publics de l’organisation, sans texte par défaut', icon: <ScrollText className="h-5 w-5" aria-hidden />, required: ['user.manage'] },
  { group: 'Données', href: '/admin/retention', label: 'Rétention RGPD', desc: 'Purge des données obsolètes, durées CNIL', icon: <Trash2 className="h-5 w-5" aria-hidden />, required: ['retention.manage'] },
];

export function visibleAdminSurfaces(
  permissions: ReadonlySet<Permission>,
  features?: FeatureVisibility,
): AdminSurface[] {
  return ADMIN_SURFACES.filter((surface) => (
    (surface.requireAll
      ? surface.required.every((permission) => permissions.has(permission))
      : surface.required.some((permission) => permissions.has(permission)))
    && (!surface.requiredAny || surface.requiredAny.some((permission) => permissions.has(permission)))
    && (!surface.feature || featureVisible(features, surface.feature))
  ));
}

export const ADMIN_SURFACE_GROUP_DESCRIPTIONS: Record<AdminSurfaceGroup, string> = {
  Personnel: 'Comptes, responsabilités et organisation.',
  Congés: 'Soldes, exercices et clôtures.',
  Règles: 'Politiques et contraintes du calendrier.',
  Données: 'Import initial, vérifications, exports et traçabilité.',
};
