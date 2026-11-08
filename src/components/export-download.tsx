'use client';

import { useState, type ReactNode } from 'react';

/** Télécharge uniquement une réponse complète ; les refus API restent lisibles. */
export function ExportDownload({ href, label, children, className, disabled = false, contentType = 'text/csv' }: {
  href: string;
  label: string;
  children?: ReactNode;
  className?: string;
  disabled?: boolean;
  /** Type attendu : une autre réponse (page de connexion…) n'est pas enregistrée. */
  contentType?: 'text/csv' | 'application/json';
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const download = async () => {
    if (pending || disabled) return;
    setPending(true);
    setError(null);
    try {
      const response = await fetch(href, { credentials: 'same-origin' });
      if (!response.ok) {
        const detail = await response.json().catch(() => null) as { detail?: unknown } | null;
        throw new Error(typeof detail?.detail === 'string' ? detail.detail : 'L’export est indisponible. Réessayez dans un instant.');
      }
      if (!response.headers.get('content-type')?.startsWith(contentType)) {
        throw new Error('La session a peut-être expiré. Rechargez la page puis relancez l’export.');
      }
      const filename = response.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] ?? (contentType === 'application/json' ? 'tempo-export.json' : 'tempo-export.csv');
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = filename.replace(/[\\/:*?"<>|]/g, '-');
        document.body.append(link);
        link.click();
        link.remove();
      } finally {
        // Laisser au navigateur le temps de prendre le Blob avant sa révocation.
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Le téléchargement a échoué. Réessayez.');
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="group h-full">
      <button type="button" onClick={download} disabled={disabled || pending}
        aria-label={label} aria-busy={pending} className={className}>
        {children ?? label}
      </button>
      {pending && <p role="status" className="mt-2 text-xs text-muted">Préparation du fichier…</p>}
      {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
    </div>
  );
}
