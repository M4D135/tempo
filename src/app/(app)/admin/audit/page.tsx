import type { Metadata } from 'next';
import Link from 'next/link';
import { db } from '@/server/db';
import { Card, PageHeader, cn } from '@/components/ui';
import type { Prisma } from '@/generated/prisma/client';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Journal d’audit' };

const dtFmt = new Intl.DateTimeFormat('fr-FR', {
  timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', year: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});

const ACTION_FAMILIES = [
  { key: 'toutes', label: 'Toutes', prefix: null },
  { key: 'demandes', label: 'Demandes', prefix: 'leave_request.' },
  { key: 'soldes', label: 'Soldes', prefix: 'balance.' },
  { key: 'utilisateurs', label: 'Utilisateurs', prefix: 'user.' },
  { key: 'comptes', label: 'Comptes', prefix: 'account_request.' },
  { key: 'config', label: 'Configuration', prefix: null, prefixes: ['team.', 'skill.', 'sensitive_period.', 'leave_type.', 'holidays.'] },
  { key: 'auth', label: 'Connexions', prefix: 'auth.' },
];

export default async function AuditPage({
  searchParams,
}: {
  searchParams: Promise<{ famille?: string; page?: string }>;
}) {
  const user = await requirePagePermission('audit.view');

  const { famille = 'toutes', page = '1' } = await searchParams;
  const family = ACTION_FAMILIES.find((f) => f.key === famille) ?? ACTION_FAMILIES[0];
  const pageNum = Math.max(1, Number(page) || 1);
  const PAGE_SIZE = 50;

  const where: Prisma.AuditEventWhereInput = { organizationId: user.organizationId };
  if (family.prefix) where.action = { startsWith: family.prefix };
  if (family.prefixes) where.OR = family.prefixes.map((p) => ({ action: { startsWith: p } }));

  const [events, total] = await Promise.all([
    db.auditEvent.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (pageNum - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
    db.auditEvent.count({ where }),
  ]);

  const actorIds = [...new Set(events.map((e) => e.actorId).filter((x): x is string => !!x))];
  const actors = await db.user.findMany({
    where: { organizationId: user.organizationId, id: { in: actorIds } },
  });
  const actorName = new Map(actors.map((a) => [a.id, a.displayName ?? `${a.firstName} ${a.lastName}`]));
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin" backLabel="Administration"
        title="Journal d’audit"
        subtitle={`${total.toLocaleString('fr-FR')} événements — immuables, sans données sensibles.`}
      />

      <nav aria-label="Filtrer par famille" className="flex flex-wrap gap-1.5">
        {ACTION_FAMILIES.map((f) => (
          <Link
            key={f.key}
            href={`/admin/audit?famille=${f.key}`}
            aria-current={f.key === family.key ? 'page' : undefined}
            className={cn(
              'h-8 px-3 rounded-full text-sm font-medium inline-flex items-center',
              f.key === family.key ? 'bg-primary-soft text-primary-ink' : 'text-muted hover:bg-sunken',
            )}
          >
            {f.label}
          </Link>
        ))}
      </nav>

      <Card padded={false}>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted border-b border-line">
                <th scope="col" className="px-5 py-2.5 font-medium whitespace-nowrap">Horodatage</th>
                <th scope="col" className="px-3 py-2.5 font-medium">Acteur</th>
                <th scope="col" className="px-3 py-2.5 font-medium">Action</th>
                <th scope="col" className="px-3 py-2.5 font-medium">Objet</th>
                <th scope="col" className="px-5 py-2.5 font-medium">Détails</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {events.map((e) => (
                <tr key={e.id} className="align-top">
                  <td className="px-5 py-2 tabular whitespace-nowrap text-muted">{dtFmt.format(e.createdAt)}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{e.actorId ? actorName.get(e.actorId) ?? '—' : 'Système'}</td>
                  <td className="px-3 py-2"><code className="text-xs bg-sunken rounded px-1.5 py-0.5">{e.action}</code></td>
                  <td className="px-3 py-2 whitespace-nowrap text-muted">{e.subjectType}</td>
                  <td className="px-5 py-2 text-muted max-w-72">
                    <span className="block truncate">{JSON.stringify(e.data) === '{}' ? '—' : JSON.stringify(e.data)}</span>
                  </td>
                </tr>
              ))}
              {events.length === 0 && (
                <tr><td colSpan={5} className="px-5 py-8 text-center text-muted">Aucun événement dans cette famille.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>

      {totalPages > 1 && (
        <nav aria-label="Pagination" className="flex items-center justify-center gap-2 text-sm">
          {pageNum > 1 && (
            <Link href={`/admin/audit?famille=${family.key}&page=${pageNum - 1}`} className="h-9 px-3.5 rounded-control border border-line bg-raised inline-flex items-center hover:border-line-strong">
              Précédent
            </Link>
          )}
          <span className="text-muted tabular">Page {pageNum} / {totalPages}</span>
          {pageNum < totalPages && (
            <Link href={`/admin/audit?famille=${family.key}&page=${pageNum + 1}`} className="h-9 px-3.5 rounded-control border border-line bg-raised inline-flex items-center hover:border-line-strong">
              Suivant
            </Link>
          )}
        </nav>
      )}
    </div>
  );
}
