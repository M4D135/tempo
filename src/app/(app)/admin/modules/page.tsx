import { redirect } from 'next/navigation';

// La surface « Modules & célébrations » a fusionné avec « Modules & ambiances » :
// une seule page, sans doublon.
export default function ModulesRedirectPage() {
  redirect('/admin/ambiances');
}
