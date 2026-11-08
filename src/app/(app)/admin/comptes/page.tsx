import type { Metadata } from 'next';
import { UserPlus } from 'lucide-react';
import { db } from '@/server/db';
import { Card, EmptyState, PageHeader, Pill } from '@/components/ui';
import { AccountRequestActions } from './requests-client';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Demandes de compte' };

const dtFmt = new Intl.DateTimeFormat('fr-FR', {
  timeZone: 'Europe/Paris', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
});

export default async function AccountRequestsPage() {
  const admin = await requirePagePermission('account.manage');
  const [pending, decided, teams] = await Promise.all([
    db.accountRequest.findMany({
      where: { organizationId: admin.organizationId, status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
    }),
    db.accountRequest.findMany({
      where: {
        organizationId: admin.organizationId,
        status: { not: 'PENDING' },
      },
      orderBy: { decidedAt: 'desc' },
      take: 15,
    }),
    db.team.findMany({
      where: { organizationId: admin.organizationId, active: true },
      orderBy: { name: 'asc' },
    }),
  ]);

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin" backLabel="Administration"
        title="Demandes de compte"
        subtitle="Chaque compte est créé par validation — jamais automatiquement."
      />

      {pending.length === 0 ? (
        <Card>
          <EmptyState
            icon={<UserPlus className="h-7 w-7 text-faint" aria-hidden />}
            title="Aucune demande en attente"
            description="Les demandes envoyées depuis la page publique apparaîtront ici."
          />
        </Card>
      ) : (
        <div className="space-y-3">
          {pending.map((r) => (
            <Card key={r.id} className="p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-medium">{r.firstName} {r.lastName}</p>
                  <p className="text-sm text-muted">{r.email}</p>
                </div>
                <p className="text-xs text-faint first-letter:uppercase">{dtFmt.format(r.createdAt)}</p>
              </div>
              {r.message && (
                <p className="text-sm bg-sunken/60 rounded-control p-3">« {r.message} »</p>
              )}
              <AccountRequestActions
                requestId={r.id}
                teams={teams.map((t) => ({ id: t.id, label: t.name }))}
              />
            </Card>
          ))}
        </div>
      )}

      {decided.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-muted uppercase tracking-wide">Historique récent</h2>
          <Card padded={false} className="divide-y divide-line">
            {decided.map((r) => (
              <div key={r.id} className="flex items-center gap-3 px-5 py-3">
                <span className="flex-1 min-w-0">
                  <span className="text-sm font-medium block truncate">{r.firstName} {r.lastName}</span>
                  <span className="text-xs text-muted block truncate">{r.email}</span>
                </span>
                <Pill tone={r.status === 'APPROVED' ? 'success' : 'danger'}>
                  {r.status === 'APPROVED' ? 'Approuvée' : 'Refusée'}
                </Pill>
              </div>
            ))}
          </Card>
        </section>
      )}
    </div>
  );
}
