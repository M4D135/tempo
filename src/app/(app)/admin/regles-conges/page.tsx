import type { Metadata } from 'next';
import { PageHeader, Card, Alert } from '@/components/ui';
import { db } from '@/server/db';
import { requirePageAnyPermission } from '@/server/page-guards';
import {
  LEAVE_RULE_SUBJECT_KEYS,
  parseLeaveRules,
  type LeaveRuleDayUnit,
  type LeaveRuleRegime,
  type LeaveRuleSubjectKey,
} from '@/server/domain/leave-rules';
import { personDisplayName } from '@/server/domain/person-name';
import { RulesForm } from './rules-form';

export const metadata: Metadata = { title: 'Règles de congés applicables' };

const subjectLabels: Record<LeaveRuleSubjectKey, string> = {
  sickCarryover: 'Report maladie',
  splitting: 'Fractionnement',
  departureOrder: 'Ordre des départs',
};

const regimeLabels: Record<LeaveRuleRegime, string> = {
  NOT_DEFINED: 'Non défini',
  LEGAL_DEFAULT: 'Dispositions légales supplétives',
  AGREEMENT: 'Accord ou convention applicable',
};

const dayUnitLabels: Record<LeaveRuleDayUnit, string> = {
  UNKNOWN: 'Non défini',
  OUVRABLES: 'Jours ouvrables',
  OUVRES: 'Jours ouvrés',
};

function formatDateTimeFr(value: string | null, timeZone: string): string {
  if (!value) return 'Non défini';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Date illisible';
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone }).format(date);
}

export default async function LeaveRulesPage() {
  const user = await requirePageAnyPermission(['leaverules.manage']);
  const organization = await db.organization.findUniqueOrThrow({ where: { id: user.organizationId } });
  const rules = parseLeaveRules(organization.settings);
  const validatorIds = [
    rules.sickCarryover.validatedById,
    rules.splitting.validatedById,
    rules.departureOrder.validatedById,
    rules.dayUnitValidatedById,
  ].filter((id): id is string => id !== null);
  const validators = validatorIds.length > 0
    ? await db.user.findMany({ where: { organizationId: user.organizationId, id: { in: validatorIds } }, select: { id: true, firstName: true, lastName: true, displayName: true } })
    : [];
  const names = new Map(validators.map((person) => [person.id, person.displayName ?? personDisplayName(person.firstName, person.lastName)]));
  const validatorName = (id: string | null): string => id ? names.get(id) ?? 'Personne inconnue' : 'Non défini';

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin" backLabel="Administration" title="Règles de congés applicables" subtitle="Enregistre les choix explicites de l’organisation. Aucun calcul n’est déduit tant qu’un sujet reste non défini." />
      <Alert level="info">
        Tant qu’un sujet est « Non défini », Tempo ne calcule ni ne crédite rien pour ce sujet. Ce réglage ne constitue ni un avis juridique ni une preuve de conformité. Aucune valeur n’est choisie à la place de l’organisation.
      </Alert>
      {LEAVE_RULE_SUBJECT_KEYS.map((key) => {
        const subject = rules[key];
        return (
          <Card key={key} className="p-5 space-y-3">
            <h2 className="font-semibold">{subjectLabels[key]}</h2>
            <p className="text-sm text-muted">Régime : <strong className="text-fg">{regimeLabels[subject.regime]}</strong></p>
            {subject.reference && <p className="text-sm text-muted">Référence : <strong className="text-fg">{subject.reference}</strong></p>}
            <p className="text-sm text-muted">Validé par : <strong className="text-fg">{validatorName(subject.validatedById)}</strong></p>
            <p className="text-sm text-muted">Le : <strong className="text-fg">{formatDateTimeFr(subject.validatedAt, organization.timezone)}</strong></p>
          </Card>
        );
      })}
      <Card className="p-5 space-y-3">
        <h2 className="font-semibold">Unité de décompte</h2>
        <p className="text-sm text-muted">Unité : <strong className="text-fg">{dayUnitLabels[rules.dayUnit]}</strong></p>
        <p className="text-sm text-muted">Validée par : <strong className="text-fg">{validatorName(rules.dayUnitValidatedById)}</strong></p>
        <p className="text-sm text-muted">Le : <strong className="text-fg">{formatDateTimeFr(rules.dayUnitValidatedAt, organization.timezone)}</strong></p>
      </Card>
      <Card className="p-5 space-y-4">
        <h2 className="font-semibold">Réglages</h2>
        <RulesForm rules={rules} canManage />
      </Card>
    </div>
  );
}
