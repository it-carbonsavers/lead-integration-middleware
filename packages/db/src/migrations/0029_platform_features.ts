/**
 * Per lead source feature settings (see FEATURES in @lim/core): which features that source's
 * portal users see. Only switched-off features are stored ({"sale_values": false}); an empty
 * object means everything is on, so existing sources are unchanged.
 */

import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE platforms ADD COLUMN features jsonb NOT NULL DEFAULT '{}'::jsonb`.execute(
    db,
  );
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE platforms DROP COLUMN IF EXISTS features`.execute(db);
}
