/**
 * Per-deal details the Creditex signals need now that each product gets its own deal: the
 * products a deal is for (from its pipeline name), and when and why it fell through.
 */

import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE lead_deals
      ADD COLUMN products text[] NOT NULL DEFAULT '{}',
      ADD COLUMN lost_at timestamptz,
      ADD COLUMN lost_reason text;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE lead_deals
      DROP COLUMN IF EXISTS products,
      DROP COLUMN IF EXISTS lost_at,
      DROP COLUMN IF EXISTS lost_reason;
  `.execute(db);
}
