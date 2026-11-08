// Capacité « Pilotage » : le tableau de bord dédié aux chefs et managers.
// Une seule définition, partagée par la navigation, la page d'accueil et la
// page pilotage elle-même.

import type { Permission } from './permissions';

const PILOTAGE_PERMISSIONS: readonly Permission[] = [
  'request.approve.team',
  'request.approve.any',
  'balance.adjustment.approve.team',
  'request.record.team',
  'daily-message.manage.team',
  'daily-message.manage.all',
  'projection.view.team',
  'calendar.event.manage.team',
  'calendar.event.manage.all',
  'team.assign.self',
  'team.manage',
  'coverage.rule.manage.assigned',
];

export function canPilot(
  permissions: ReadonlySet<Permission>,
): boolean {
  return PILOTAGE_PERMISSIONS.some((permission) => permissions.has(permission));
}

/** Périmètre org-wide : les responsables « any » voient toutes les équipes. */
export function hasOrganizationWideScope(
  permissions: ReadonlySet<Permission>,
): boolean {
  return permissions.has('team.manage')
    || permissions.has('request.approve.any')
    || permissions.has('daily-message.manage.all')
    || permissions.has('calendar.event.manage.all')
    || permissions.has('request.view.all');
}
