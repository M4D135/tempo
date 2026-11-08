// Permissions par défaut associées à chaque ancien rôle de base (enum Role).
// Sert au SEED de migration (création des profils système lors du passage à
// l'ACL) et à la rétro-compatibilité. Le moteur ACL ne dépend PAS de cette
// fonction pour les décisions — il lit les rôles assignés en base.

import type { Permission } from './permissions';
import { ALL_PERMISSIONS } from './permissions';

type LegacyRole = 'EMPLOYEE' | 'MANAGER' | 'ADMIN' | 'AUDITOR';
export type AclRoleProfileKind = 'GRADE' | 'APP';

export function defaultPermissionsForRole(role: LegacyRole): Permission[] {
  switch (role) {
    case 'EMPLOYEE':
      return [
        'request.create.self',
        'request.edit.self',
        'request.view.self',
        'balance.view.self',
        'balance.adjustment.request.self',
        'calendar.view.team',
        'calendar.view.all',
        'message.send',
        'delegation.manage.self',
        'projection.view.self',
      ];
    case 'MANAGER':
      return [
        ...defaultPermissionsForRole('EMPLOYEE'),
        'request.view.team',
        'request.approve.team',
        'request.record.team',
        'balance.adjustment.approve.team',
        'balance.view.team',
        'coverage.rule.manage.assigned',
        'calendar.event.manage.team',
        'daily-message.manage.team',
        'projection.view.team',
        'team.assign.self',
      ];
    case 'ADMIN':
      // God mode du tenant : l'administrateur peut contrôler et tester toutes
      // les surfaces. Les managers non-admin restent, eux, strictement bornés
      // à leur périmètre opérationnel.
      return [...ALL_PERMISSIONS];
    case 'AUDITOR':
      return [
        'request.view.all',
        'balance.view.team',
        'export.all',
        'audit.view',
        'calendar.view.all',
      ];
    default:
      return [];
  }
}

// Définition des 4 profils système créés au seed (une fois par organisation).
export interface SystemRoleSeed {
  name: string;
  description: string;
  icon: string;
  color: string;
  legacyRole: LegacyRole;
  kind: AclRoleProfileKind;
  level: number;
}

export const SYSTEM_ROLES: SystemRoleSeed[] = [
  { name: 'Administration', description: 'Configuration et supervision globales, indépendantes des responsabilités d’équipe.', icon: 'shield', color: '#5B5BD6', legacyRole: 'ADMIN', kind: 'APP', level: 0 },
  { name: 'Manager', description: 'Responsabilité opérationnelle : validation et projection de ses équipes.', icon: 'users', color: '#157a4a', legacyRole: 'MANAGER', kind: 'GRADE', level: 50 },
  { name: 'Employé', description: 'Pose et suivi de ses propres congés.', icon: 'user', color: '#1f66ad', legacyRole: 'EMPLOYEE', kind: 'GRADE', level: 10 },
  { name: 'Auditeur', description: 'Lecture seule sur toute l’organisation.', icon: 'scroll', color: '#8a5c00', legacyRole: 'AUDITOR', kind: 'APP', level: 0 },
];
