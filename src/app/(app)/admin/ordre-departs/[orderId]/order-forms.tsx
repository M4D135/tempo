'use client';

import { useActionState } from 'react';
import { Alert, Button, Card } from '@/components/ui';
import { formatLongFr, formatRangeFr } from '@/lib/dates';
import {
  archiveDepartureOrderAction,
  publishDepartureOrderAction,
  recordIndividualInformationAction,
  updateEntriesAction,
  type ArchiveFormState,
  type EntriesFormState,
  type PublishFormState,
  type RecordFormState,
} from './actions';

interface EntryView {
  id: string;
  leaveRequestId: string;
  position: number;
  informedOn: string | null;
  informedByName: string | null;
  informedRecordedAt: string | null;
  person: string;
  leaveType: string;
  requestStart: string;
  requestEnd: string;
  requestStatus: string;
}

interface OrderView {
  id: string;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  version: number;
  periodStart: string;
  periodEnd: string;
  criteria: string;
  consultationReference: string | null;
  publishedAt: string | null;
  entries: EntryView[];
}

interface EligibleView {
  id: string;
  person: string;
  startDate: string;
  endDate: string;
  type: string;
}

const field = 'w-full h-10 px-3 rounded-control border border-line bg-raised';

function EntriesForm({ order, eligibleRequests }: { order: OrderView; eligibleRequests: EligibleView[] }) {
  const [state, action, pending] = useActionState<EntriesFormState, FormData>(updateEntriesAction, {});
  const values = state.error ? state.values : undefined;
  const currentByRequest = new Map(order.entries.map((entry) => [entry.leaveRequestId, entry]));
  const includeValue = (id: string) => values?.[`include-${id}`] ?? (currentByRequest.has(id) ? 'on' : undefined);
  const positionValue = (id: string) => values?.[`position-${id}`] ?? String(currentByRequest.get(id)?.position ?? '');
  const eligibleIds = new Set(eligibleRequests.map((request) => request.id));
  const noLongerEligible = order.entries.filter((entry) => !eligibleIds.has(entry.leaveRequestId));

  return (
    <Card className="p-5 space-y-4">
      <h2 className="font-semibold">Ordre des demandes</h2>
      {state.error && <Alert level="danger">{state.error}</Alert>}
      {state.ok && <Alert level="success">Ordre enregistré.</Alert>}
      {noLongerEligible.length > 0 && (
        <Alert level="warning">
          {noLongerEligible.length} demande(s) enregistrée(s) ne sont plus validées ou ne chevauchent plus la période. Elles seront retirées au prochain enregistrement.
        </Alert>
      )}
      <form key={JSON.stringify([state, order.version, eligibleRequests])} action={action} className="space-y-4">
        <input type="hidden" name="orderId" value={order.id} />
        <input type="hidden" name="expectedVersion" value={String(order.version)} />
        <input type="hidden" name="eligibleRequestIds" value={eligibleRequests.map((request) => request.id).join(',')} />
        {eligibleRequests.length === 0 ? (
          <Alert level="warning">Aucune demande validée de l’équipe ne chevauche la période choisie.</Alert>
        ) : (
          <div className="space-y-3">
            {eligibleRequests.map((request) => (
              <div key={request.id} className="rounded-control border border-line bg-sunken p-3 grid gap-3 sm:grid-cols-[1fr_auto_auto]">
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" name={`include-${request.id}`} value="on" defaultChecked={includeValue(request.id) === 'on'} />
                  <span>
                    <strong className="text-fg">{request.person}</strong>
                    <span className="block text-muted">{request.type} · {formatRangeFr(request.startDate, request.endDate)}</span>
                  </span>
                </label>
                <label className="block text-sm">
                  <span className="block text-muted mb-1">Position<span className="sr-only"> de {request.person}</span></span>
                  <input className="h-10 w-20 px-3 rounded-control border border-line bg-raised" type="number" min={1} name={`position-${request.id}`} defaultValue={positionValue(request.id)} />
                </label>
              </div>
            ))}
          </div>
        )}
        <Button type="submit" loading={pending}>Enregistrer l’ordre</Button>
      </form>
    </Card>
  );
}

function PublishForm({ order }: { order: OrderView }) {
  const [state, action, pending] = useActionState<PublishFormState, FormData>(publishDepartureOrderAction, {});
  const values = state.error ? state.values : undefined;
  return (
    <Card className="p-5 space-y-4">
      <h2 className="font-semibold">Publication</h2>
      {state.error && <Alert level="danger">{state.error}</Alert>}
      {state.ok && <Alert level="success">Décision publiée.</Alert>}
      <form key={JSON.stringify([state, order.version])} action={action} className="space-y-4">
        <input type="hidden" name="orderId" value={order.id} />
        <input type="hidden" name="expectedVersion" value={String(order.version)} />
        <label className="flex items-start gap-2 text-sm text-muted">
          <input type="checkbox" name="confirm" value="on" defaultChecked={values?.confirm === 'on'} className="mt-0.5" />
          <span>Je confirme publier cette décision. Après publication, elle ne sera plus modifiable : pour corriger, il faudra l’archiver puis créer une nouvelle décision.</span>
        </label>
        <Button type="submit" loading={pending}>Publier</Button>
      </form>
    </Card>
  );
}

function RecordInformationForm({ order, entry }: { order: OrderView; entry: EntryView }) {
  const [state, action, pending] = useActionState<RecordFormState, FormData>(recordIndividualInformationAction, {});
  const values = state.error ? state.values : undefined;
  return (
    <div className="rounded-control border border-line bg-sunken p-3 space-y-3">
      <div className="text-sm">
        <strong className="text-fg">{entry.person}</strong>
        <span className="block text-muted">{entry.leaveType} · {formatRangeFr(entry.requestStart, entry.requestEnd)} · position {entry.position}</span>
        {entry.requestStatus !== 'APPROVED' && <span className="block text-muted">La demande n’est plus validée depuis la publication.</span>}
      </div>
      {entry.informedOn ? (
        <p className="text-sm text-muted">
          Information individuelle déclarée le <strong className="text-fg">{formatLongFr(entry.informedOn)}</strong> par <strong className="text-fg">{entry.informedByName ?? 'Personne inconnue'}</strong> — sans preuve de réception.
        </p>
      ) : (
        <form key={JSON.stringify([state, order.version, entry.id])} action={action} className="space-y-3">
          {state.error && <Alert level="danger">{state.error}</Alert>}
          {state.ok && <Alert level="success">Information consignée.</Alert>}
          <input type="hidden" name="orderId" value={order.id} />
          <input type="hidden" name="expectedVersion" value={String(order.version)} />
          <input type="hidden" name="entryId" value={entry.id} />
          <label className="block text-sm">
            <span className="block text-muted mb-1">Information individuelle donnée le<span className="sr-only"> à {entry.person}</span></span>
            <input className={field} type="date" name="informedOn" defaultValue={values?.informedOn ?? ''} />
          </label>
          <Button type="submit" size="sm" loading={pending}>Enregistrer l’information</Button>
        </form>
      )}
    </div>
  );
}

function ArchiveForm({ order }: { order: OrderView }) {
  const [state, action, pending] = useActionState<ArchiveFormState, FormData>(archiveDepartureOrderAction, {});
  const values = state.error ? state.values : undefined;
  return (
    <Card className="p-5 space-y-4">
      <h2 className="font-semibold">Archivage</h2>
      {state.error && <Alert level="danger">{state.error}</Alert>}
      {state.ok && <Alert level="success">Décision archivée.</Alert>}
      <form key={JSON.stringify([state, order.version])} action={action} className="space-y-4">
        <input type="hidden" name="orderId" value={order.id} />
        <input type="hidden" name="expectedVersion" value={String(order.version)} />
        <label className="flex items-start gap-2 text-sm text-muted">
          <input type="checkbox" name="confirm" value="on" defaultChecked={values?.confirm === 'on'} className="mt-0.5" />
          <span>Je confirme l’archivage. Une décision archivée n’est plus modifiable ; une correction passe par une nouvelle décision.</span>
        </label>
        <Button type="submit" variant="danger" loading={pending}>Archiver</Button>
      </form>
    </Card>
  );
}

export function OrderForms({ order, eligibleRequests }: { order: OrderView; eligibleRequests: EligibleView[] }) {
  return (
    <div className="space-y-5">
      {order.status === 'DRAFT' && <EntriesForm order={order} eligibleRequests={eligibleRequests} />}
      {order.status === 'DRAFT' && <PublishForm order={order} />}
      {order.status === 'PUBLISHED' && (
        <Card className="p-5 space-y-4">
          <h2 className="font-semibold">Information individuelle</h2>
          {order.entries.length === 0 ? (
            <Alert level="warning">Aucune ligne n’est présente. La décision peut avoir été purgée partiellement.</Alert>
          ) : (
            <div className="space-y-3">
              {order.entries.map((entry) => <RecordInformationForm key={entry.id} order={order} entry={entry} />)}
            </div>
          )}
        </Card>
      )}
      {order.status === 'ARCHIVED' && (
        <Card className="p-5 space-y-3">
          <h2 className="font-semibold">Ordre consigné</h2>
          {order.entries.length === 0 ? (
            <p className="text-sm text-muted">Aucune ligne n’est conservée pour cette décision.</p>
          ) : (
            <ol className="space-y-2 text-sm">
              {order.entries.map((entry) => (
                <li key={entry.id}>
                  <strong className="text-fg">{entry.position}. {entry.person}</strong>
                  <span className="text-muted"> · {formatRangeFr(entry.requestStart, entry.requestEnd)}{entry.informedOn ? ` · information déclarée le ${formatLongFr(entry.informedOn)}` : ''}</span>
                </li>
              ))}
            </ol>
          )}
        </Card>
      )}
      {order.status !== 'ARCHIVED' && <ArchiveForm order={order} />}
    </div>
  );
}
