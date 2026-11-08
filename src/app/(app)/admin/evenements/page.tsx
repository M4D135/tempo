import type { Metadata } from 'next';
import { PageHeader } from '@/components/ui';
import { db } from '@/server/db';
import {
  EventConfigManager,
  type EditableEventReminder,
  type EditableEventType,
} from './event-config-manager';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Événements du calendrier' };

export default async function AdminCalendarEventsPage() {
  const admin = await requirePagePermission('calendar.event.config');
  const organizationId = admin.organizationId;

  const [eventTypes, reminderOptions] = await Promise.all([
    db.teamEventType.findMany({
      where: { organizationId },
      orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
      select: {
        id: true,
        label: true,
        emoji: true,
        color: true,
        active: true,
        sortOrder: true,
      },
    }),
    db.teamEventReminderOption.findMany({
      where: { organizationId },
      orderBy: [{ sortOrder: 'asc' }, { daysBefore: 'asc' }],
      select: {
        id: true,
        daysBefore: true,
        label: true,
        active: true,
        sortOrder: true,
      },
    }),
  ]);

  return (
    <div className="space-y-5">
      <PageHeader
        backHref="/admin"
        backLabel="Administration"
        title="Événements du calendrier"
        subtitle="Configurez le catalogue propre à votre organisation. Les formulaires et le calendrier utilisent directement ces valeurs."
      />
      <EventConfigManager
        eventTypes={eventTypes satisfies EditableEventType[]}
        reminderOptions={reminderOptions satisfies EditableEventReminder[]}
      />
    </div>
  );
}
