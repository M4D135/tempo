// Constat R3 : rendu des textes publics de l'organisation, sans jamais
// injecter de HTML. Blocs du domaine (legal-texts.ts) et mise en forme en
// ligne de la documentation (gras, code, liens https) construits en éléments
// React : le texte saisi reste du texte.

import Link from 'next/link';
import { Fragment } from 'react';
import { inlineText } from '@/docs/inline';
import { parseLegalTextBlocks, type LegalTextLink } from '@/server/domain/legal-texts';
import { cn } from '@/components/ui';

export function LegalTextBody({ body }: { body: string }) {
  return (
    <div className="space-y-4 text-sm leading-relaxed text-fg sm:text-base">
      {parseLegalTextBlocks(body).map((block, index) => {
        if (block.kind === 'heading') return <h2 key={index} className="pt-2 text-lg font-semibold tracking-tight">{inlineText(block.text)}</h2>;
        if (block.kind === 'list') return <ul key={index} className="list-disc space-y-1 pl-5">{block.items.map((item, itemIndex) => <li key={itemIndex}>{inlineText(item)}</li>)}</ul>;
        return <p key={index} className="break-words">{block.lines.map((line, lineIndex) => <Fragment key={lineIndex}>{lineIndex > 0 && <br />}{inlineText(line)}</Fragment>)}</p>;
      })}
    </div>
  );
}

/** Liens vers les textes publiés ; rien quand aucun texte n'existe. */
export function LegalTextLinks({ links, className = 'gap-x-4 gap-y-1', linkClassName }: { links: readonly LegalTextLink[]; className?: string; linkClassName?: string }) {
  if (!links.length) return null;
  return (
    <ul className={cn('flex flex-wrap items-center', className)} aria-label="Textes de l’organisation">
      {links.map((link) => (
        <li key={link.kind}>
          <Link href={link.href} className={cn('hover:text-fg hover:underline', linkClassName)}>{link.label}</Link>
        </li>
      ))}
    </ul>
  );
}
