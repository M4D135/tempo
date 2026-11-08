import type { Metadata } from 'next';
import { BellOff, Check } from 'lucide-react';
import { db } from '@/server/db';
import { requirePageUser } from '@/server/auth';
import { Card, EmptyState, PageHeader, cn } from '@/components/ui';
import { markAllReadAction, markReadAction, openNotificationAction } from './actions';

export const metadata: Metadata = { title: 'Notifications' };

const dtFmt = new Intl.DateTimeFormat('fr-FR', {
  timeZone: 'Europe/Paris', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});

export default async function NotificationsPage() {
  const user = await requirePageUser();
  const notifications = await db.notification.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  const unread = notifications.filter((n) => !n.readAt).length;

  return (
    <div className="space-y-5 max-w-2xl">
      <PageHeader
        title="Notifications"
        subtitle={unread > 0 ? `${unread} non lue${unread > 1 ? 's' : ''}.` : 'Tout est lu.'}
        actions={
          unread > 0 ? (
            <form action={markAllReadAction}>
              <button
                type="submit"
                className="press inline-flex h-9 px-3.5 rounded-control border border-line bg-raised text-sm font-medium items-center gap-2 text-muted hover:text-fg"
              >
                <Check className="h-4 w-4" aria-hidden /> Tout marquer comme lu
              </button>
            </form>
          ) : undefined
        }
      />

      {notifications.length === 0 ? (
        <Card>
          <EmptyState
            icon={<BellOff className="h-7 w-7 text-faint" aria-hidden />}
            title="Aucune notification"
            description="Les décisions et demandes qui vous concernent apparaîtront ici."
          />
        </Card>
      ) : (
        <Card padded={false} className="divide-y divide-line">
          {notifications.map((n) => (
            <div key={n.id} className={cn('flex items-start gap-3 px-5 py-3.5', !n.readAt && 'bg-primary-soft/30')}>
              <span
                className={cn('mt-2 h-2 w-2 rounded-full shrink-0', n.readAt ? 'bg-transparent' : 'bg-primary')}
                aria-hidden
              />
              <div className="flex-1 min-w-0">
                <p className={cn('text-sm', !n.readAt && 'font-medium')}>{n.title}</p>
                {n.body && <p className="text-sm text-muted">{n.body}</p>}
                <p className="text-xs text-faint mt-0.5 first-letter:uppercase">{dtFmt.format(n.createdAt)}</p>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {n.actionUrl && (
                  <form action={openNotificationAction.bind(null, n.id)}>
                    <button type="submit" className="text-sm text-primary-ink font-medium hover:underline">
                      Ouvrir
                    </button>
                  </form>
                )}
                {!n.readAt && (
                  <form action={markReadAction.bind(null, n.id)}>
                    <button
                      type="submit"
                      className="h-8 w-8 inline-flex items-center justify-center rounded-control text-muted hover:bg-sunken"
                      aria-label="Marquer comme lue"
                      title="Marquer comme lue"
                    >
                      <Check className="h-4 w-4" aria-hidden />
                    </button>
                  </form>
                )}
              </div>
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}
