/**
 * The HubSpot Lead's "Lead Source Sub-Method" (lead_source_sub_method), so Performance can be
 * filtered by it. Filled by the outcome sync; existing leads fill in on its nightly re-read.
 */

import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE lead_outcomes ADD COLUMN source_sub_method text;`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE lead_outcomes DROP COLUMN IF EXISTS source_sub_method;`.execute(db);
}
