import { Button } from '@/components/ui';
import { civilDateFromStoredBoundary } from '@/lib/dates';
import { disableDelegationAction } from './delegation-actions';
import { DelegationForm } from './delegation-form';

export function Delegations({
  users,
  delegations,
  timezone,
}: {
  users: Array<{ id: string; name: string }>;
  delegations: Array<{ id: string; name: string; startsAt: Date; endsAt: Date; active: boolean }>;
  timezone: string;
}) {
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted">
        Pendant cette période, vos nouvelles pré-validations seront confiées à la personne choisie.
      </p>
      <DelegationForm users={users} />
      {delegations.length > 0 && (
        <ul className="divide-y divide-line border-t border-line">
          {delegations.map((delegation) => (
            <li key={delegation.id} className="py-3 flex items-center justify-between gap-3 text-sm">
              <span>
                <strong>{delegation.name}</strong>
                <span className="text-muted">
                  {' · '}{civilDateFromStoredBoundary(delegation.startsAt, timezone, 'start')}
                  {' → '}{civilDateFromStoredBoundary(delegation.endsAt, timezone, 'end')}
                </span>
                {!delegation.active && <span className="text-faint"> · désactivée</span>}
              </span>
              {delegation.active && (
                <form action={disableDelegationAction}>
                  <input type="hidden" name="id" value={delegation.id} />
                  <Button type="submit" variant="danger" size="sm">Désactiver</Button>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
