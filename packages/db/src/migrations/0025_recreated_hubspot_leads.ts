/**
 * HubSpot Leads re-created for a customer who already had a lead from the source (the portal's
 * retargeting and stale-deal workflows copy the Lead Company onto a new Lead).
 *  - leads.hubspot_created_by: what created an imported HubSpot Lead (a workflow name, or the
 *    record source such as CRM_UI or IMPORT).
 *  - leads.recreated_of: the customer's earlier lead from this source. Set means the lead is a
 *    re-created copy: kept, but left out of lead counts, lists and reports.
 */

import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE leads
      ADD COLUMN hubspot_created_by text,
      ADD COLUMN recreated_of uuid REFERENCES leads(id) ON DELETE SET NULL;
    CREATE INDEX leads_recreated_of_idx ON leads (recreated_of) WHERE recreated_of IS NOT NULL;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP INDEX IF EXISTS leads_recreated_of_idx;
    ALTER TABLE leads
      DROP COLUMN IF EXISTS hubspot_created_by,
      DROP COLUMN IF EXISTS recreated_of;
  `.execute(db);
}
