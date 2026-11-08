import type { Metadata } from 'next';
import { renderPublicLegalText, type LegalTextSearchParams } from '../public-legal-text';

export const metadata: Metadata = { title: 'Données personnelles' };

// Constat R3 : information des personnes, publiée par l'organisation.
export default async function PrivacyPage({ searchParams }: { searchParams: LegalTextSearchParams }) {
  return renderPublicLegalText('privacy', searchParams);
}
