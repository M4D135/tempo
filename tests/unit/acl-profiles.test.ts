import { describe, expect, it } from 'vitest';
import { defaultPermissionsForRole, SYSTEM_ROLES } from '@/server/acl/profiles';

describe('profils Administration / Manager', () => {
  it('donne toutes les capacités du tenant au profil Administration', () => {
    const admin = defaultPermissionsForRole('ADMIN');

    expect(admin).toContain('request.approve.any');
    expect(admin).toContain('calendar.view.all');
    expect(admin).toContain('calendar.event.config');
    expect(admin).toContain('request.approve.team');
    expect(admin).toContain('request.record.team');
    expect(admin).toContain('balance.adjustment.approve.team');
    expect(admin).toContain('coverage.rule.manage.assigned');
    expect(admin).toContain('calendar.event.manage.team');
    expect(admin).toContain('calendar.event.manage.all');
    expect(admin).toContain('projection.view.team');
  });

  it('conserve le Manager dans son périmètre sans god mode', () => {
    const manager = defaultPermissionsForRole('MANAGER');

    expect(manager).toContain('request.approve.team');
    expect(manager).toContain('request.record.team');
    expect(manager).toContain('balance.adjustment.request.self');
    expect(manager).toContain('balance.adjustment.approve.team');
    expect(manager).toContain('coverage.rule.manage.assigned');
    expect(manager).toContain('calendar.event.manage.team');
    expect(manager).not.toContain('calendar.event.manage.all');
    expect(manager).not.toContain('calendar.event.config');
    expect(manager).toContain('projection.view.team');
    expect(manager).not.toContain('request.approve.any');
    expect(manager).toContain('calendar.view.all');
  });

  it('active tous les calendriers pour les quatre profils système par défaut', () => {
    for (const role of ['ADMIN', 'MANAGER', 'EMPLOYEE', 'AUDITOR'] as const) {
      expect(defaultPermissionsForRole(role)).toContain('calendar.view.all');
    }

    // La lecture globale du calendrier ne doit pas ouvrir les demandes privées.
    expect(defaultPermissionsForRole('EMPLOYEE')).not.toContain('request.view.all');
    expect(defaultPermissionsForRole('MANAGER')).not.toContain('request.view.all');
  });

  it('classe Employé et Manager comme grades hiérarchiques ordonnés', () => {
    const employee = SYSTEM_ROLES.find((role) => role.legacyRole === 'EMPLOYEE');
    const manager = SYSTEM_ROLES.find((role) => role.legacyRole === 'MANAGER');

    expect(employee).toMatchObject({ kind: 'GRADE', level: 10 });
    expect(manager).toMatchObject({ kind: 'GRADE', level: 50 });
    expect(manager!.level).toBeGreaterThan(employee!.level);
  });

  it('garde Administration et Auditeur comme responsabilités applicatives', () => {
    const admin = SYSTEM_ROLES.find((role) => role.legacyRole === 'ADMIN');
    const auditor = SYSTEM_ROLES.find((role) => role.legacyRole === 'AUDITOR');

    expect(admin).toMatchObject({ kind: 'APP', level: 0 });
    expect(auditor).toMatchObject({ kind: 'APP', level: 0 });
  });
});
