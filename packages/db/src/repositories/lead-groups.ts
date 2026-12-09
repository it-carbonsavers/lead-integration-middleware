/**
 * Leads from one form submission (same source and group key) are delivered together as one CRM
 * lead. The first lead of a group carries the delivery job; the others wait as "received" and ride
 * along. A lead that arrives once its group is being delivered, or was delivered, goes on its own;
 * so does one whose group's first lead was stopped (failed, dead-lettered, held or discarded), as
 * nothing would ever send it with that lead.
 *
 * Intake and delivery both take the group lock, so a lead is never added to a group at the moment
 * that group's members are picked for delivery.
 */

import { sql, type Kysely, type Transaction } from "kysely";
import type { Database, LeadStatus } from "../schema.js";

/** Holds the group's lock until the transaction ends. */
export async function lockLeadGroup(
  trx: Transaction<Database>,
  platformId: string,
  groupKey: string,
): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`lead-group:${platformId}:${groupKey}`}, 0))`.execute(
    trx,
  );
}

/**
 * Statuses of a group's first lead that mean the group takes no new members: they were already
 * picked for delivery, or the first lead was stopped and nothing would send them.
 */
const CLOSED: LeadStatus[] = [
  "delivering",
  "delivered",
  "failed",
  "dead_letter",
  "held",
  "discarded",
];

export type GroupJoin =
  /** No lead in the group yet: this one carries the delivery job. */
  | { role: "first" }
  /** The group waits for delivery: this one rides along with `firstLeadRef`. */
  | { role: "member"; firstLeadRef: string }
  /** The group is being or was delivered, or its first lead was stopped: this one goes on its own. */
  | { role: "late"; firstLeadRef: string; firstStatus: LeadStatus };

/** How a new lead joins its group. Call with the group lock held, before storing the lead. */
export async function joinLeadGroup(
  db: Kysely<Database> | Transaction<Database>,
  platformId: string,
  groupKey: string,
): Promise<GroupJoin> {
  const first = await db
    .selectFrom("leads")
    .select(["lead_ref", "status"])
    .where("platform_id", "=", platformId)
    .where("group_key", "=", groupKey)
    .where("status", "<>", "received")
    .orderBy("received_at")
    .orderBy("id")
    .limit(1)
    .executeTakeFirst();
  if (!first) return { role: "first" };
  if (CLOSED.includes(first.status)) {
    return { role: "late", firstLeadRef: first.lead_ref, firstStatus: first.status };
  }
  return { role: "member", firstLeadRef: first.lead_ref };
}

/** The group's waiting members (status "received"), oldest first. */
export async function waitingGroupMembers(
  db: Kysely<Database> | Transaction<Database>,
  platformId: string,
  groupKey: string,
) {
  return db
    .selectFrom("leads")
    .select(["id", "lead_ref", "external_lead_id", "product_interest"])
    .where("platform_id", "=", platformId)
    .where("group_key", "=", groupKey)
    .where("status", "=", "received")
    .orderBy("received_at")
    .orderBy("id")
    .execute();
}
