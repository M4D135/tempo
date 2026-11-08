// Tests qui ont besoin d'une base entière, créée puis détruite pour eux. Sur le
// VPS, la porte qualité les exécute avec le rôle tempo_dev, qui ne peut pas
// créer de base (volontairement) : ils y sont ignorés avec ce motif et restent
// exécutés là où le rôle peut créer une base (porte du Mac).
import type pg from 'pg';

export const NO_CREATEDB = 'le rôle de connexion ne peut pas créer de base (porte du VPS) : test exécuté par la porte du Mac';

export async function canCreateDatabase(admin: pg.Client): Promise<boolean> {
  const { rows } = await admin.query<{ allowed: boolean }>(
    'SELECT rolcreatedb OR rolsuper AS allowed FROM pg_roles WHERE rolname = current_user',
  );
  return rows[0]?.allowed === true;
}
