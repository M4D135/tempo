// Rendu web des blocs typés de documentation : paragraphes, listes,
// tableaux, code, images, encadrés — tout aux tokens du design system.

import { CircleAlert, Info, TriangleAlert } from 'lucide-react';
import type { DocBlock, DocSection } from './types';
import { inlineText } from './inline';

function Table({ headers, rows }: { headers: string[]; rows: string[][] }) {
  return (
    <div className="overflow-x-auto rounded-card border border-line">
      <table className="w-full text-sm">
        <thead>
          <tr>
            {headers.map((header) => (
              <th
                key={header}
                className="border-b border-line bg-sunken px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide"
              >
                {inlineText(header)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index} className={index % 2 === 1 ? 'bg-sunken/40' : undefined}>
              {row.map((cell, cellIndex) => (
                <td key={cellIndex} className="border-b border-line/60 px-3 py-2 align-top last:border-b-0">
                  {inlineText(cell)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Callout({ block }: { block: Extract<DocBlock, { kind: 'callout' }> }) {
  const tones = {
    info: { icon: Info, className: 'border-primary/40 bg-primary/5 text-fg', iconColor: 'text-primary-ink' },
    warn: { icon: TriangleAlert, className: 'border-warning/40 bg-warning-soft text-fg', iconColor: 'text-warning' },
    danger: { icon: CircleAlert, className: 'border-danger/40 bg-danger/5 text-fg', iconColor: 'text-danger' },
  } as const;
  const tone = tones[block.tone];
  const Icon = tone.icon;

  return (
    <div className={`rounded-card border px-4 py-3 text-sm leading-relaxed ${tone.className}`}>
      <div className="flex items-start gap-2.5">
        <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${tone.iconColor}`} aria-hidden />
        <div className="min-w-0">
          {block.title && <p className="font-semibold">{block.title}</p>}
          <p>{inlineText(block.text)}</p>
        </div>
      </div>
    </div>
  );
}

function DocImage({ block }: { block: Extract<DocBlock, { kind: 'image' }> }) {
  const alt = block.alt ?? '';
  return (
    <figure className="my-4">
      <div className="overflow-hidden rounded-card border border-line">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={block.src} alt={alt} loading="lazy" className="block h-auto w-full" />
      </div>
      {block.caption && (
        <figcaption className="mt-2 px-1 text-center text-[0.8rem] text-muted">{block.caption}</figcaption>
      )}
    </figure>
  );
}

function Block({ block }: { block: DocBlock }) {
  switch (block.kind) {
    case 'p':
      return <p className="my-3 text-sm leading-relaxed text-fg/90">{inlineText(block.text)}</p>;
    case 'list': {
      const Tag = block.ordered ? 'ol' : 'ul';
      const listClass = block.ordered
        ? 'my-3 space-y-1.5 pl-5 list-decimal text-sm leading-relaxed'
        : 'my-3 space-y-1.5 pl-5 list-disc text-sm leading-relaxed';
      return (
        <Tag className={listClass}>
          {block.items.map((item, index) => (
            <li key={index}>{inlineText(item)}</li>
          ))}
        </Tag>
      );
    }
    case 'table':
      return <Table headers={block.headers} rows={block.rows} />;
    case 'code':
      return (
        <pre className="my-3 overflow-x-auto rounded-card border border-line bg-sunken p-4 text-sm leading-relaxed">
          <code>{block.code}</code>
        </pre>
      );
    case 'image':
      return <DocImage block={block as Extract<DocBlock, { kind: 'image' }>} />;
    case 'callout':
      return <Callout block={block} />;
  }
}

export function DocSectionView({ index, section }: { index: number; section: DocSection }) {
  return (
    <section id={section.id} data-doc-section className="scroll-mt-24 border-t border-line/70 pt-6 first:border-t-0 first:pt-0">
      <h2 className="mb-3 flex items-baseline gap-2 text-lg font-semibold tracking-tight">
        <span className="text-primary-ink/80 tabular-nums" aria-hidden>
          {index + 1}.
        </span>
        {section.title}
      </h2>
      <div className="space-y-3">
        {section.blocks.map((block, blockIndex) => (
          <div key={blockIndex}>
            <Block block={block} />
          </div>
        ))}
      </div>
    </section>
  );
}
