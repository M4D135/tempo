import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ArrowRight } from 'lucide-react';
import { checkPermission } from '@/server/acl/engine';
import { Card, PageHeader, Pill } from '@/components/ui';
import { db } from '@/server/db';
import { getCelebrationSettings } from '@/server/services/celebrations';
import { getMessagingEnabled } from '@/server/services/messages';
import { AMBIENCE_CATALOG } from '@/lib/ambience';
import { AmbiancesLab } from './ambiances-lab';
import { CelebrationsEditor } from './celebrations-editor';
import { requirePageAnyPermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Ambiances & célébrations' };

// Réglages d’apparence ; l’activation est centralisée dans Fonctionnalités. Chaque section
// s'affiche selon les droits effectifs — la page reste toujours accessible à
// l'administration, même quand un module est désactivé.
export default async function AmbiancesPage() {
  const admin = await requirePageAnyPermission([
    'daily-message.manage.team',
    'daily-message.manage.all',
    'user.manage',
  ]);
  const [canManageModules, canManageDailyMessages] = await Promise.all([
    checkPermission(admin.id, 'user.manage'),
    (async () => (await checkPermission(admin.id, 'daily-message.manage.team'))
      || (await checkPermission(admin.id, 'daily-message.manage.all')))(),
  ]);
  if (!canManageModules && !canManageDailyMessages) redirect('/admin');

  const [messagingEnabled, organization, celebrations] = await Promise.all([
    getMessagingEnabled(admin.organizationId),
    db.organization.findUnique({
      where: { id: admin.organizationId },
      select: { dailyMessagesEnabled: true, schoolHolidaysZone: true },
    }),
    getCelebrationSettings(admin.organizationId),
  ]);
  const moments = AMBIENCE_CATALOG;

  const moduleLinks = [
    {
      href: '/admin/messages-du-jour',
      label: 'Messages du jour',
      state: organization?.dailyMessagesEnabled ? 'Activé' : 'Désactivé',
      tone: organization?.dailyMessagesEnabled ? ('success' as const) : ('neutral' as const),
      description: 'Catalogue, configuration par équipe, apparence du bandeau et interrupteur.',
    },
    {
      href: '/admin/feries',
      label: 'Vacances scolaires',
      state: organization?.schoolHolidaysZone
        ? `Zone ${organization.schoolHolidaysZone === 'CORSE' ? 'Corse' : organization.schoolHolidaysZone}`
        : 'Désactivées',
      tone: organization?.schoolHolidaysZone ? ('info' as const) : ('neutral' as const),
      description: 'Zone A/B/C/Corse, génération officielle, périodes manuelles.',
    },
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        backHref="/admin"
        backLabel="Administration"
        title="Ambiances & célébrations"
        subtitle="Personnalisez les célébrations et les décors. Leur activation se règle dans Fonctionnalités."
      />

      {canManageModules && (
        <section aria-label="Fonctionnalités et apparence" className="space-y-2.5">
          <Card className="space-y-2"><h2 className="text-sm font-semibold">Activer les outils de Tempo</h2><p className="text-sm text-muted">Les activations sont centralisées pour l’entreprise et les équipes. La messagerie est actuellement {messagingEnabled ? 'activée' : 'désactivée'}.</p><Link href="/admin/fonctionnalites" className="inline-flex min-h-10 items-center gap-2 text-sm font-medium text-primary-ink underline">Ouvrir Fonctionnalités<ArrowRight className="h-4 w-4" aria-hidden /></Link></Card>
          <div className="grid gap-2.5 sm:grid-cols-2">
            {moduleLinks.map((link) => (
              <Link key={link.href} href={link.href} className="group press">
                <Card className="h-full p-4 hover:border-primary/30">
                  <div className="flex items-center gap-2">
                    <p className="flex-1 text-sm font-medium">{link.label}</p>
                    <Pill tone={link.tone}>{link.state}</Pill>
                    <ArrowRight className="h-4 w-4 text-faint group-hover:text-primary-ink" aria-hidden />
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-muted">{link.description}</p>
                </Card>
              </Link>
            ))}
          </div>
        </section>
      )}

      {canManageModules && (
        <section aria-label="Célébrations" className="space-y-2">
          <h2 className="px-0.5 text-sm font-semibold">Célébrations</h2>
          <CelebrationsEditor settings={celebrations} />
        </section>
      )}

      {canManageModules ? (
        <section aria-label="Laboratoire" className="space-y-2">
          <h2 className="px-0.5 text-sm font-semibold">Laboratoire — anniversaires & décors</h2>
          <AmbiancesLab moments={moments} celebrations={celebrations} />
        </section>
      ) : canManageDailyMessages ? (
        <section aria-label="Messages du jour" className="space-y-2">
          <p className="text-sm text-muted">
            L’apparence du bandeau LED se règle par équipe dans « Messages du jour »,
            avec prévisualisation en direct.
          </p>
          <Link href="/admin/messages-du-jour" className="group press inline-flex">
            <Card className="p-4 hover:border-primary/30">
              <div className="flex items-center gap-2">
                <p className="flex-1 text-sm font-medium">Messages du jour</p>
                <ArrowRight className="h-4 w-4 text-faint group-hover:text-primary-ink" aria-hidden />
              </div>
            </Card>
          </Link>
        </section>
      ) : null}
    </div>
  );
}
