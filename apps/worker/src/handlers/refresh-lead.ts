/**
 * refresh-lead job: writes a delivered lead's general fields again, a few minutes after delivery.
 *
 * The client's HubSpot runs its own workflow about a minute after a Lead is created and copies
 * contact fields over the Lead's, leaving blanks where the contact has none. That HubSpot set-up
 * stays as it is; by the time this job runs the workflow is done, so the values we write now stay.
 */

import { DestinationError, QUEUES, type DestinationAdapter } from "@lim/core";
import { type Destination } from "@lim/db";
import { createAdapter } from "@lim/destinations";
import { buildCanonical, type DeliverDeps } from "./deliver-lead.js";

/** Long enough for the HubSpot workflow to have run (it takes about a minute). */
export const REFRESH_DELAY_SECONDS = 180;

export type RefreshOutcome = "refreshed" | "not_delivered" | "unsupported" | "failed";

export async function refreshLead(
  deps: Pick<DeliverDeps, "db" | "config" | "log" | "adapterDeps"> & {
    adapterFor?: (destination: Destination) => DestinationAdapter;
  },
  leadId: string,
): Promise<RefreshOutcome> {
  const { db, config, log } = deps;
  const lead = await db.selectFrom("leads").selectAll().where("id", "=", leadId).executeTakeFirst();
  if (!lead || lead.status !== "delivered" || !lead.destination_id) return "not_delivered";
  const destination = await db
    .selectFrom("destinations")
    .selectAll()
    .where("id", "=", lead.destination_id)
    .executeTakeFirstOrThrow();
  const adapter = deps.adapterFor
    ? deps.adapterFor(destination)
    : createAdapter(destination, { db, config, ...deps.adapterDeps });
  if (!adapter.refreshLead) return "unsupported";

  const keys = {
    encryptionKey: config.APP_ENCRYPTION_KEY,
    blindIndexKey: config.APP_BLIND_INDEX_KEY,
  };
  const canonical = await buildCanonical(db, lead, keys, config.REPORT_TIMEZONE);
  try {
    await adapter.refreshLead(canonical, lead.destination_ids as Record<string, string>);
  } catch (err) {
    if (err instanceof DestinationError && err.errorClass === "permanent") {
      log.warn({ leadRef: lead.lead_ref, code: err.code }, "lead refresh failed permanently");
      return "failed";
    }
    throw err; // retryable: pg-boss tries again
  }
  await db
    .insertInto("lead_events")
    .values({
      lead_id: lead.id,
      type: "destination_fields_refreshed",
      actor_type: "system",
      detail: JSON.stringify({ destination_type: destination.type }),
    })
    .execute();
  log.info({ leadRef: lead.lead_ref }, "lead fields written again");
  return "refreshed";
}

export const REFRESH_QUEUE = QUEUES.refreshLead.name;
