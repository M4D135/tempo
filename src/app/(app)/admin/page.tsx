import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { ArrowRight, UserPlus } from 'lucide-react';
import { db } from '@/server/db';
import { todayISO } from '@/lib/dates';
import { Card, PageHeader, Stat } from '@/components/ui';
import { getEffectivePermissions } from '@/server/acl/engine';
import { ADMIN_SURFACE_PERMISSIONS } from '@/server/acl/permissions';
import { getActorFeatureAccess } from '@/server/services/feature-navigation';
import {
  ADMIN_SURFACE_GROUP_DESCRIPTIONS,
  visibleAdminSurfaces,
} from '@/components/admin-surfaces';
import { requirePageAnyPermission } from '@/server/page-guards';
import { loadJobHealthBanner } from '@/server/services/job-health';
import { JobHealthBanner } from '@/components/job-health-banner';

export const metadata: Metadata = { title: 'Administration' };

interface ExtraSection {
  group: 'Personnel' | 'Congés' | 'Règles' | 'Données';
  href: string;
  label: string;
  desc: string;
  icon: ReactNode;
  required: readonly string[];
  badge?: number;
}

export default async function AdminOverviewPage() {
  const admin = await requirePageAnyPermission(ADMIN_SURFACE_PERMISSIONS);
  const permissions = await getEffectivePermissions(admin.id);
  const today = todayISO(admin.timezone);
  const organizationId = admin.organizationId;

  const [users, activeUsers, pendingAccounts, pendingRequests, teams, absentToday, jobHealth] = await Promise.all([
    db.user.count({ where: { organizationId } }),
    db.user.count({ where: { organizationId, status: 'ACTIVE' } }),
    db.accountRequest.count({ where: { organizationId, status: 'PENDING' } }),
    db.leaveRequest.count({
      where: { organizationId, status: { in: ['PENDING', 'CANCELLATION_PENDING'] } },
    }),
    db.team.count({ where: { organizationId, active: true } }),
    db.leaveRequest.count({
      where: {
        organizationId,
        status: 'APPROVED',
        startDate: { lte: today },
        endDate: { gte: today },
      },
    }),
    // Lot 17 : supervision des tâches planifiées, superadministrateurs seulement.
    loadJobHealthBanner(admin),
  ]);

  const featureAccess = await getActorFeatureAccess(admin);
  const visibleSections = visibleAdminSurfaces(permissions, featureAccess.available);
  const extraSections: ExtraSection[] = permissions.has('account.manage')
    ? [{
        group: 'Personnel',
        href: '/admin/comptes',
        label: 'Demandes de compte',
        desc: pendingAccounts > 0 ? `${pendingAccounts} en attente` : 'Aucune en attente',
        icon: <UserPlus className="h-5 w-5" aria-hidden />,
        required: ['account.manage'],
        badge: pendingAccounts,
      }]
    : [];
  const groups = ['Personnel', 'Congés', 'Règles', 'Données'] as const;

  const renderTile = (section: ExtraSection | (typeof visibleSections)[number]) => (
    <Link key={section.href} href={section.href} className="group press">
      <Card className="p-3.5 flex items-center gap-3.5 hover:border-primary/25 hover:shadow-pop h-full">
        <span className="h-10 w-10 rounded-control bg-primary-soft text-primary-ink inline-flex items-center justify-center shrink-0">
          {'icon' in section ? section.icon : null}
        </span>
        <span className="flex-1 min-w-0">
          <span className="font-medium flex items-center gap-2">
            {section.label}
            {'badge' in section && section.badge ? (
              <span className="min-w-5 h-5 px-1.5 rounded-full bg-coral text-coral-fg text-xs font-semibold inline-flex items-center justify-center">
                {section.badge}
              </span>
            ) : null}
          </span>
          <span className="text-sm text-muted block truncate">{section.desc}</span>
        </span>
        <ArrowRight className="h-4 w-4 text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-primary-ink" aria-hidden />
      </Card>
    </Link>
  );

  return (
    <div className="space-y-6">
      <PageHeader title="Administration" subtitle="Configuration de Tempo et supervision." />

      <JobHealthBanner banner={jobHealth} />
      {admin.isSuperAdmin && <Card>
        <Link href="/admin/taches" className="font-medium underline">Tâches automatiques</Link>
        <p className="mt-1 text-sm text-muted">Activer ou désactiver les sauvegardes, la maintenance et les traitements planifiés.</p>
      </Card>}

      {admin.isSuperAdmin && <p className="text-sm text-muted">
        <Link href="/admin/systeme" className="underline">Remise à zéro de l’environnement</Link>
        {' — '}préparation exceptionnelle, sans effacement depuis cette page.
      </p>}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <Card><Stat label="Collaborateurs" value={String(activeUsers)} hint={users > activeUsers ? `${users - activeUsers} désactivé${users - activeUsers > 1 ? 's' : ''}` : undefined} /></Card>
        <Card><Stat label="Équipes" value={String(teams)} /></Card>
        <Card><Stat label="Demandes à traiter" value={String(pendingRequests)} tone={pendingRequests > 0 ? 'warning' : 'default'} /></Card>
        <Card><Stat label="Absents aujourd’hui" value={String(absentToday)} /></Card>
      </div>

      <div className="grid gap-6 xl:grid-cols-2">
        {groups
          .filter((group) => visibleSections.some((section) => section.group === group)
            || extraSections.some((section) => section.group === group))
          .map((group) => (
          <section key={group} aria-labelledby={`admin-${group}`}>
            <div className="mb-2.5 px-1">
              <h2 id={`admin-${group}`} className="text-sm font-semibold">{group}</h2>
              <p className="text-xs text-muted">{ADMIN_SURFACE_GROUP_DESCRIPTIONS[group]}</p>
            </div>
            <div className="grid gap-2.5">
              {extraSections.filter((section) => section.group === group).map(renderTile)}
              {visibleSections.filter((section) => section.group === group).map(renderTile)}
            </div>
          </section>
          ))}
      </div>
    </div>
  );
}
