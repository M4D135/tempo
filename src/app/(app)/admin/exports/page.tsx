import { getFeatureState } from '@/server/services/feature-configuration';
import type { Metadata } from 'next';
import Link from 'next/link';
import { CalendarDays, FileDown, Landmark, ScrollText, Wallet } from 'lucide-react';
import { checkAnyPermission, checkPermission } from '@/server/acl/engine';
import { Alert, Card, PageHeader } from '@/components/ui';
import { ExportDownload } from '@/components/export-download';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Exports' };

export default async function AdminExportsPage({ searchParams }: { searchParams: Promise<{ du?: string; au?: string }> }) {
  const user = await requirePagePermission('export.all');
  const exportsEnabled = (await getFeatureState(user.organizationId)).enabled.exports;
  const query = await searchParams;
  const period = new URLSearchParams();
  if (typeof query.du === 'string' && query.du) period.set('du', query.du);
  if (typeof query.au === 'string' && query.au) period.set('au', query.au);
  const requestParams = new URLSearchParams(period);
  requestParams.set('scope', 'org');
  const [canReadAudit, canReconcile] = await Promise.all([
    checkPermission(user.id, 'audit.view'),
    checkAnyPermission(user.id, ['calendar.view.team', 'calendar.view.all']),
  ]);

  const exports = [
    {
      href: `/api/v1/exports/demandes?${requestParams}`,
      icon: <FileDown className="h-5 w-5" />,
      label: 'Toutes les demandes (CSV)',
      desc: 'Demandes de toute l’organisation, sans motifs privés ni commentaires.',
    },
    {
      href: `/api/v1/exports/demandes?${requestParams}&format=interop-v1`,
      icon: <FileDown className="h-5 w-5" />,
      label: 'Données détaillées (.csv)',
      desc: 'Demandes avec identifiants, codes et demi-journées, sans commentaire ni motif privé.',
    },
    {
      href: '/api/v1/exports/soldes',
      icon: <Wallet className="h-5 w-5" />,
      label: 'Soldes de l’année (CSV)',
      desc: 'Droits, réservations, consommations et disponibles par collaborateur.',
    },
    {
      href: '/api/v1/exports/provision',
      icon: <Landmark className="h-5 w-5" />,
      label: 'Provision comptable (CSV)',
      desc: 'Droits acquis et provision disponible à la date d’arrêté, avec totaux.',
    },
    {
      href: '/api/v1/exports/calendrier',
      icon: <CalendarDays className="h-5 w-5" />,
      label: 'Calendrier des absences (ICS)',
      desc: 'Absences approuvées, titres « Prénom Nom — Absent » respectueux de la confidentialité.',
    },
    {
      href: `/api/v1/exports/audit?${period}`,
      icon: <ScrollText className="h-5 w-5" />,
      label: 'Journal d’audit (CSV)',
      desc: 'Tous les événements dans la période choisie, avec refus explicite si le volume est trop grand.',
      hidden: !canReadAudit,
    },
  ];

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin" backLabel="Administration"
        title="Exports"
        subtitle="Chaque export est journalisé. Les cellules commençant par une formule sont neutralisées."
      />
      {!exportsEnabled && <Alert level="info">Les exports métier sont désactivés. Le journal d’audit reste exportable selon vos droits, pour conserver la traçabilité.</Alert>}
      <form className="rounded-control border border-line bg-raised p-4 space-y-3">
        <p className="text-sm font-medium">Période des demandes et du journal</p>
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-sm">Du
            <input type="date" name="du" defaultValue={query.du ?? ''} className="mt-1 block h-10 rounded-control border border-line bg-raised px-3" />
          </label>
          <label className="text-sm">Au
            <input type="date" name="au" defaultValue={query.au ?? ''} className="mt-1 block h-10 rounded-control border border-line bg-raised px-3" />
          </label>
          <button type="submit" className="h-10 rounded-control bg-primary px-4 text-sm font-medium text-primary-fg">Appliquer la période</button>
          <a href="/admin/exports" className="py-2 text-sm text-primary-ink underline">Toutes les dates</a>
        </div>
        <p className="text-xs text-muted">Filtre sur le début civil des demandes et sur les jours UTC du journal. Les soldes et calendriers conservent leur période habituelle.</p>
      </form>
      {canReconcile && <p className="text-sm text-muted">
        <Link href="/admin/rapprochement-excel" className="text-primary-ink underline">Vérifier un ancien planning Excel</Link>
        {' '}avant de l’archiver, sans importer ni modifier les demandes.
      </p>}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {exports.filter((e) => !e.hidden && (exportsEnabled || e.href.startsWith('/api/v1/exports/audit'))).map((e) => e.href.startsWith('/api/v1/exports/calendrier') ? (
          <a key={e.href} href={e.href} download className="group">
            <Card className="p-4 flex items-center gap-3.5 hover:border-line-strong h-full">
              <span className="h-10 w-10 rounded-control bg-primary-soft text-primary-ink inline-flex items-center justify-center shrink-0">
                {e.icon}
              </span>
              <span className="min-w-0">
                <span className="font-medium block group-hover:text-primary-ink">{e.label}</span>
                <span className="text-sm text-muted block">{e.desc}</span>
              </span>
            </Card>
          </a>
        ) : (
          <ExportDownload key={e.href} href={e.href} label={e.label} className="w-full h-full text-left disabled:opacity-50">
            <Card className="p-4 flex items-center gap-3.5 hover:border-line-strong h-full">
              <span className="h-10 w-10 rounded-control bg-primary-soft text-primary-ink inline-flex items-center justify-center shrink-0">
                {e.icon}
              </span>
              <span className="min-w-0">
                <span className="font-medium block group-hover:text-primary-ink">{e.label}</span>
                <span className="text-sm text-muted block">{e.desc}</span>
              </span>
            </Card>
          </ExportDownload>
        ))}
      </div>
    </div>
  );
}
