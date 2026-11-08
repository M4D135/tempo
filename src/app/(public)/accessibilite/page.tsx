import type { Metadata } from 'next';
import { renderPublicLegalText, type LegalTextSearchParams } from '../public-legal-text';

export const metadata: Metadata = { title: 'Accessibilité' };

// Constat R3 : déclaration d'accessibilité, publiée par l'organisation.
export default async function AccessibilityPage({ searchParams }: { searchParams: LegalTextSearchParams }) {
  return renderPublicLegalText('accessibility', searchParams);
}
