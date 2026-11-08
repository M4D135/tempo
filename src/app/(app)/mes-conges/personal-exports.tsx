'use client';

import { useState } from 'react';
import { FileDown } from 'lucide-react';
import { ExportDownload } from '@/components/export-download';

const buttonClass = 'press inline-flex min-h-10 px-3.5 py-2 rounded-control border border-line bg-raised text-sm font-medium items-center gap-2 hover:text-primary-ink disabled:opacity-50';

export function PersonalExports() {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const params = new URLSearchParams();
  if (from) params.set('du', from);
  if (to) params.set('au', to);
  const downloadHref = `/api/v1/exports/demandes?${params}`;
  const invalid = Boolean(from && to && from > to);
  return (
    <details className="rounded-control border border-line bg-raised p-4">
      <summary className="cursor-pointer font-medium text-sm">Exporter mes demandes</summary>
      <div className="mt-4 space-y-4">
        <p className="text-sm text-muted">Téléchargez une copie de vos demandes au format CSV.</p>
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-sm">Début de la demande, à partir du
            <input type="date" value={from} onChange={(event) => setFrom(event.target.value)}
              className="mt-1 block h-10 rounded-control border border-line bg-raised px-3" />
          </label>
          <label className="text-sm">Jusqu’au
            <input type="date" value={to} onChange={(event) => setTo(event.target.value)}
              className="mt-1 block h-10 rounded-control border border-line bg-raised px-3" />
          </label>
        </div>
        {invalid && <p role="alert" className="text-sm text-danger">La fin de la période doit suivre son début.</p>}
        <div className="flex flex-wrap gap-3">
          <ExportDownload href={downloadHref} label="Exporter mes demandes (.csv)" disabled={invalid} className={buttonClass}>
            <FileDown className="h-4 w-4 shrink-0" aria-hidden />Exporter mes demandes (.csv)
          </ExportDownload>
        </div>
        <p className="text-xs text-muted">Les dates filtrent le début de chaque demande. Sans dates, toutes vos demandes sont incluses. Si le volume dépasse la limite, l’export est refusé sans fichier partiel.</p>
      </div>
    </details>
  );
}
