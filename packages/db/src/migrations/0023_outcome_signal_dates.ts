/**
 * Two dates the Creditex status signals need from the outcome sync: when the lead's first
 * connected call happened, and when its deal fell through (cancelled, lost, does not qualify).
 */

import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE lead_outcomes
      ADD COLUMN contacted_at timestamptz,
      ADD COLUMN lost_at timestamptz;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE lead_outcomes
      DROP COLUMN IF EXISTS contacted_at,
      DROP COLUMN IF EXISTS lost_at;
  `.execute(db);
}
