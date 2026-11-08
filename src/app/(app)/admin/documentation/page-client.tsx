'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { PageHeader } from '@/components/ui';
import { PrintPageButton } from '@/components/print-button';
import { DocLayout } from '@/docs/doc-layout';
import { getDocumentSummaries } from '@/docs/registry';
import type { DocDocument } from '@/docs/types';

interface DocumentationPageClientProps {
  initialDoc: string;
}

export default function DocumentationPageClient({ initialDoc }: DocumentationPageClientProps) {
  const router = useRouter();
  const [document, setDocument] = useState<DocDocument | null>(null);
  const [summaries] = useState(() => getDocumentSummaries());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/docs/${encodeURIComponent(initialDoc)}`, {
          cache: 'no-store',
        });
        if (!res.ok) throw new Error('Document introuvable');
        const data: DocDocument = await res.json();
        if (!cancelled) setDocument(data);
      } catch {
        if (!cancelled) setError('Impossible de charger le document.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [initialDoc]);

  return (
    <div className="space-y-5">
      <PageHeader
        backHref="/admin"
        backLabel="Administration"
        title="Documentation"
        subtitle={document ? document.label : 'Chargement…'}
        actions={
          document ? (
            <div className="print:hidden flex items-center gap-2">
              <PrintPageButton label="Imprimer le document" />
            </div>
          ) : undefined
        }
      />

      {/* Sélecteur compact sous xl — la sidebar latérale prend le relais au-delà. */}
      <div className="xl:hidden print:hidden">
        <label htmlFor="doc-select" className="sr-only">
          Choisir un document
        </label>
        <select
          id="doc-select"
          className="w-full rounded-control border border-line bg-raised px-3 py-2 text-sm text-fg"
          value={document ? document.slug : ''}
          disabled={loading || !document}
          onChange={(e) =>
            router.push(`/admin/documentation?doc=${encodeURIComponent(e.target.value)}`)
          }
        >
          {summaries.map((summary) => (
            <option key={summary.slug} value={summary.slug}>
              {summary.label}
            </option>
          ))}
        </select>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-12 text-muted">
          Chargement du document…
        </div>
      ) : error || !document ? (
        <div className="rounded-card border border-danger/40 bg-danger/5 p-4 text-danger">
          {error}
        </div>
      ) : (
        <DocLayout document={document} documents={summaries} />
      )}
    </div>
  );
}
