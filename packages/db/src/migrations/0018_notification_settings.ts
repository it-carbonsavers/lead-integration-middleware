/**
 * Thresholds per notification rule (e.g. hours without a lead before a source counts as quiet).
 */

import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE notification_rules ADD COLUMN settings jsonb NOT NULL DEFAULT '{}'::jsonb;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE notification_rules DROP COLUMN IF EXISTS settings;`.execute(db);
}
