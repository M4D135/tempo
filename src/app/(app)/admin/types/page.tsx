import type { Metadata } from 'next';
import { db } from '@/server/db';
import { PageHeader } from '@/components/ui';
import { TypeEditor, type EditableType } from './type-editor';
import { requirePageAnyPermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Types & politiques' };

export default async function AdminTypesPage() {
  const admin = await requirePageAnyPermission(['type.manage', 'policy.manage']);
  const types = await db.leaveType.findMany({
    where: { organizationId: admin.organizationId },
    orderBy: { sortOrder: 'asc' },
    include: { policies: { where: { active: true }, orderBy: { id: 'desc' }, take: 1 } },
  });

  const editable: EditableType[] = types.map((t) => {
    const p = t.policies[0];
    return {
      id: t.id,
      code: t.code,
      label: t.label,
      description: t.description ?? '',
      color: t.color,
      privacyLevel: t.privacyLevel,
      requiresBalance: t.requiresBalance,
      countsAsRest: t.countsAsRest,
      active: t.active,
      balanceRequired: p?.balanceRequired ?? true,
      allowNegative: p?.allowNegative ?? false,
      negativeLimit: Number(p?.negativeLimit ?? 0),
      reserveOnSubmit: p?.reserveOnSubmit ?? true,
      minimumNoticeDays: p?.minimumNoticeDays ?? 0,
      maximumConsecutiveDays: p?.maximumConsecutiveDays ? Number(p.maximumConsecutiveDays) : null,
      extraApprovalThresholdDays: p?.extraApprovalThresholdDays ? Number(p.extraApprovalThresholdDays) : null,
      carryoverLimit: p?.carryoverLimit != null ? Number(p.carryoverLimit) : null,
    };
  });

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin" backLabel="Administration"
        title="Types d’absence & politiques"
        subtitle="Chaque règle est configurable — Tempo applique vos choix, il ne dit pas le droit."
      />
      <TypeEditor types={editable} />
    </div>
  );
}
