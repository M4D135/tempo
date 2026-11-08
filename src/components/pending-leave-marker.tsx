import { pendingLeaveLabel } from '@/server/domain/calendar-cells';

/**
 * Repère « NV » d'une demande en attente de pré-validation. La pastille
 * visible reste « NV » ; le lecteur d'écran entend le libellé complet, et
 * aucune infobulle propre ne masque celle, plus complète, de la case.
 */
export function PendingLeaveMarker({ status = 'PENDING', className }: { status?: string; className?: string }) {
  return (
    <span
      data-pending-leave={status === 'CHANGES_REQUESTED' ? 'modification' : ''}
      className={`inline-flex shrink-0 items-center rounded-sm border border-line-strong bg-raised px-0.5 text-[0.6rem] font-bold leading-tight text-fg${className ? ` ${className}` : ''}`}
    >
      <span aria-hidden>NV</span>
      <span className="sr-only">{pendingLeaveLabel(status)}</span>
    </span>
  );
}
