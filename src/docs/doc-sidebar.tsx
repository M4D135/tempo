'use client';

// Sommaire latéral du centre de documentation : liste des documents +
// table des matières ancrée de la page active (surbrillance au défilement).

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { BookOpen } from 'lucide-react';
import type { DocDocument } from './types';
import { cn } from '@/components/ui';

export function DocumentationSidebar({
  documents,
  active,
}: {
  documents: Array<{ slug: string; label: string; summary: string }>;
  active: DocDocument;
}) {
  const [currentSection, setCurrentSection] = useState<string | null>(null);

  useEffect(() => {
    const sections = Array.from(document.querySelectorAll<HTMLElement>('[data-doc-section]'));
    if (sections.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((entry) => entry.isIntersecting);
        if (visible.length > 0) {
          setCurrentSection(visible[0].target.id);
        }
      },
      { rootMargin: '-96px 0px -66% 0px', threshold: 0 },
    );
    sections.forEach((section) => observer.observe(section));
    return () => observer.disconnect();
  }, [active.slug]);

  return (
    <aside className="hidden w-64 shrink-0 xl:block">
      <div className="sticky top-20 max-h-[calc(100vh-6rem)] overflow-y-auto pr-2 pb-8">
        <nav aria-label="Documents">
          <p className="mb-2 px-2.5 text-[0.68rem] font-semibold uppercase tracking-widest text-faint">Documents</p>
          <ul className="space-y-0.5">
            {documents.map((document) => {
              const isActive = document.slug === active.slug;
              return (
                <li key={document.slug}>
                  <Link
                    href={`/admin/documentation?doc=${document.slug}`}
                    className={cn(
                      'flex items-start gap-2 rounded-control px-2.5 py-1.5 text-sm transition-colors',
                      isActive
                        ? 'bg-primary/10 font-medium text-primary-ink'
                        : 'text-muted hover:bg-sunken hover:text-fg',
                    )}
                    aria-current={isActive ? 'page' : undefined}
                  >
                    <BookOpen className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden />
                    <span>{document.label}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
        {active.sections.length > 0 && (
          <nav aria-label="Sommaire" className="mt-7">
            <p className="mb-2 px-2.5 text-[0.68rem] font-semibold uppercase tracking-widest text-faint">
              Dans ce document
            </p>
            <ul className="space-y-0.5 border-l border-line pl-3">
              {active.sections.map((section, index) => (
                <li key={section.id}>
                  <a
                    href={`#${section.id}`}
                    onClick={() => setCurrentSection(section.id)}
                    className={cn(
                      'block rounded-control px-2 py-1 text-[0.8rem] leading-snug transition-colors',
                      currentSection === section.id ? 'text-primary-ink' : 'text-faint hover:text-fg',
                    )}
                  >
                    <span className="tabular-nums opacity-60">{index + 1}.</span>{' '}
                    {section.title}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        )}
      </div>
    </aside>
  );
}