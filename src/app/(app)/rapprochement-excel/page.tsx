import { redirect } from 'next/navigation';

/** Les anciens favoris restent valides ; l’accès est contrôlé dans l’administration. */
export default function LegacyExcelComparisonPage() {
  redirect('/admin/rapprochement-excel');
}
