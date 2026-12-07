/**
 * Leads that arrive together from one form submission share a group key (Creditex: Submission_ID).
 * Null for leads that stand alone. Siblings are never flagged as duplicates of each other.
 */

import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE leads ADD COLUMN group_key text;
    CREATE INDEX leads_group_key_idx ON leads (platform_id, group_key) WHERE group_key IS NOT NULL;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP INDEX IF EXISTS leads_group_key_idx;
    ALTER TABLE leads DROP COLUMN IF EXISTS group_key;
  `.execute(db);
}
