/**
 * Sale, approval and installation dates read from the HubSpot deal (sale_date, approval_date,
 * installation_date). A lead is installed once its deal has an installation date.
 */

import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE lead_outcomes
      ADD COLUMN approved_at timestamptz,
      ADD COLUMN installed_at timestamptz;
    ALTER TABLE lead_deals
      ADD COLUMN approved_at timestamptz,
      ADD COLUMN installed_at timestamptz;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE lead_outcomes DROP COLUMN IF EXISTS approved_at, DROP COLUMN IF EXISTS installed_at;
    ALTER TABLE lead_deals DROP COLUMN IF EXISTS approved_at, DROP COLUMN IF EXISTS installed_at;
  `.execute(db);
}
