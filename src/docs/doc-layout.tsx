// Corps du centre de documentation : sidebar (documents + sommaire ancré)
// sur grand écran, contenu scrollable avec sections numérotées. Print-friendly.
// L'en-tête de page (PageHeader) appartient à page-client — jamais ici.

import { DocumentationSidebar } from './doc-sidebar';
import { DocSectionView } from './doc-blocks';
import type { DocDocument } from './types';
import { Card } from '@/components/ui';

interface DocLayoutProps {
  document: DocDocument;
  documents: Array<{ slug: string; label: string; summary: string }>;
}

export function DocLayout({ document, documents }: DocLayoutProps) {
  return (
    <div className="grid gap-8 xl:grid-cols-[260px_1fr]">
      <DocumentationSidebar documents={documents} active={document} />
      <main className="min-w-0 max-w-3xl">
        <Card className="p-6" padded={false}>
          {document.sections.map((section, index) => (
            <DocSectionView key={section.id} index={index} section={section} />
          ))}
        </Card>
      </main>
    </div>
  );
}
