/**
 * Fields read from HubSpot (the Lead, else its contact) for the performance reports:
 *  - products: the products the customer is interested in ("Activities Interested").
 *  - campaigns: the "Applied Campaign/Discount" values.
 *  - retargeting: a campaign other than Referral is applied, so the lead is a retargeting lead.
 */

import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE lead_outcomes
    ADD COLUMN products text[] NOT NULL DEFAULT '{}',
    ADD COLUMN campaigns text[] NOT NULL DEFAULT '{}',
    ADD COLUMN retargeting boolean NOT NULL DEFAULT false;`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE lead_outcomes
    DROP COLUMN IF EXISTS products,
    DROP COLUMN IF EXISTS campaigns,
    DROP COLUMN IF EXISTS retargeting;`.execute(db);
}
