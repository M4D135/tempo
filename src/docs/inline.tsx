// Rendu sécurisé du texte inline des datasets de documentation :
// **gras**, `code`, [lien](https://…). Aucun HTML n'est jamais injecté —
// tout est construit comme éléments React, texte échappé par nature.

import type { ReactNode } from 'react';

type Token =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'code'; text: string }
  | { type: 'link'; label: string; href: string };

export function inlineText(text: string): ReactNode[] {
  const tokens: Token[] = [{ type: 'text', text }];

  const apply = (
    pattern: RegExp,
    make: (...captures: string[]) => Token
  ) => {
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.type !== 'text') continue;
      const matches: Array<{ index: number; full: string; captures: string[] }> = [];
      // Flag « g » obligatoire : sans lui exec() recommence à l'index 0 à
      // chaque appel et la boucle ci-dessous ne termine jamais (OOM fatale).
      const re = new RegExp(pattern.source, pattern.ignoreCase ? 'gi' : 'g');
      let match: RegExpExecArray | null;
      while ((match = re.exec(token.text)) !== null) {
        if (match[0].length === 0) {
          re.lastIndex += 1;
          continue;
        }
        matches.push({ index: match.index, full: match[0], captures: match.slice(1) });
      }
      if (matches.length === 0) continue;
      const rebuilt: Token[] = [];
      let cursor = 0;
      for (const m of matches) {
        if (m.index > cursor) rebuilt.push({ type: 'text', text: token.text.slice(cursor, m.index) });
        rebuilt.push(make(...m.captures));
        cursor = m.index + m.full.length;
      }
      if (cursor < token.text.length) rebuilt.push({ type: 'text', text: token.text.slice(cursor) });
      tokens.splice(i, 1, ...rebuilt);
      i += rebuilt.length - 1;
    }
  };

  apply(/`([^`]+)`/, (inner) => ({ type: 'code', text: inner }));
  apply(/\*\*([^*]+)\*\*/, (inner) => ({ type: 'bold', text: inner }));
  apply(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/, (label, href) => ({ type: 'link', label, href }));

  return tokens.map((token, index) => {
    switch (token.type) {
      case 'code':
        return (
          <code key={index} className="rounded bg-sunken px-1 py-0.5 text-[0.85em] font-mono">
            {token.text}
          </code>
        );
      case 'bold':
        return <strong key={index}>{token.text}</strong>;
      case 'link':
        return (
          <a
            key={index}
            className="text-primary-ink underline underline-offset-2"
            href={token.href}
            target="_blank"
            rel="noreferrer noopener"
          >
            {token.label}
          </a>
        );
      default:
        return token.text as ReactNode;
    }
  });
}
