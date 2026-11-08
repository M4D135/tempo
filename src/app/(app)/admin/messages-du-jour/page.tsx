import type { Metadata } from 'next';
import { PageHeader } from '@/components/ui';
import {
  getSharedDailyMessageConfig,
  listDailyMessageManagement,
} from '@/server/services/daily-messages';
import { DailyMessageManager } from './daily-message-manager';
import { requirePageAnyPermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Messages du jour' };

const MANAGEMENT_PERMISSIONS = [
  'daily-message.manage.all',
  'daily-message.manage.team',
] as const;

export default async function DailyMessagesPage() {
  const actor = await requirePageAnyPermission(MANAGEMENT_PERMISSIONS);
  const [data, sharedConfig] = await Promise.all([
    listDailyMessageManagement(actor),
    getSharedDailyMessageConfig(actor.organizationId),
  ]);

  return (
    <div className="space-y-5">
      <PageHeader
        backHref="/admin"
        backLabel="Administration"
        title="Messages du jour"
        subtitle="Un panneau par équipe, avec titre facultatif, alimenté par un catalogue commun ou par vos propres contenus. Le tirage quotidien reste stable toute la journée."
      />
      <DailyMessageManager
        sharedConfig={sharedConfig}
        manageAll={data.manageAll}
        featureEnabled={data.featureEnabled}
        teams={data.teams}
        messages={data.messages.map((message) => ({
          ...message,
          updatedAt: message.updatedAt.toISOString(),
        }))}
      />
    </div>
  );
}
