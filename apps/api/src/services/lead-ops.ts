/**
 * Operator actions on leads (used by the CLI now and by the admin backend later).
 */

import { sql, type Kysely } from "kysely";
import { writeAudit, type Actor, type Database } from "@lim/db";
import { enqueueDelivery, enqueuePartnerSignals, type PgBoss } from "@lim/jobs";
import type { Env } from "@lim/config";
import { raiseCreditexSignals } from "@lim/partners";
import type { Logger } from "pino";

export class LeadOpError extends Error {}

const RETRYABLE_FROM = ["failed", "dead_letter"] as const;

/** Puts a failed or dead-lettered lead back in the delivery queue. Audited. */
export async function requeueLead(
  db: Kysely<Database>,
  boss: PgBoss,
  leadRef: string,
  actor: Actor,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const lead = await trx
      .selectFrom("leads")
      .select(["id", "status", "organisation_id"])
      .where("lead_ref", "=", leadRef)
      .forUpdate()
      .executeTakeFirst();
    if (!lead) throw new LeadOpError("lead not found");
    if (!(RETRYABLE_FROM as readonly string[]).includes(lead.status)) {
      throw new LeadOpError(
        `only failed or dead_letter leads can be retried (status is ${lead.status})`,
      );
    }
    await trx
      .updateTable("leads")
      .set({ status: "queued", status_changed_at: sql`now()` })
      .where("id", "=", lead.id)
      .execute();
    await trx
      .insertInto("lead_events")
      .values({
        lead_id: lead.id,
        type: "retry_requested",
        from_status: lead.status,
        to_status: "queued",
        actor_type: actor.type === "admin" ? "admin" : "system",
        actor_id: actor.id ?? null,
        detail: JSON.stringify({ by: actor.label ?? null }),
      })
      .execute();
    await writeAudit(trx, {
      actorType: actor.type,
      actorId: actor.id ?? null,
      actorLabel: actor.label ?? null,
      organisationId: lead.organisation_id,
      action: "lead.retry_requested",
      requestId: actor.requestId ?? null,
      ip: actor.ip ?? null,
      targetType: "lead",
      targetId: leadRef,
      detail: { from_status: lead.status },
    });
    await enqueueDelivery(boss, trx, { leadId: lead.id });
  });
}

/**
 * Sends a lead's failed partner signals again: each goes back to waiting with the same body and
 * signal time, and the sender is queued. Audited. Returns how many signals were reset.
 */
export async function resendFailedSignals(
  db: Kysely<Database>,
  boss: PgBoss,
  leadRef: string,
  actor: Actor,
): Promise<number> {
  return db.transaction().execute(async (trx) => {
    const lead = await trx
      .selectFrom("leads")
      .select(["id", "organisation_id"])
      .where("lead_ref", "=", leadRef)
      .executeTakeFirst();
    if (!lead) throw new LeadOpError("lead not found");
    const reset = await trx
      .updateTable("partner_signals")
      .set({ status: "pending" })
      .where("lead_id", "=", lead.id)
      .where("status", "=", "failed")
      .returning(["id", "signal"])
      .execute();
    if (!reset.length) throw new LeadOpError("this lead has no failed signals to resend");
    const signals = reset.map((s) => s.signal);
    await trx
      .insertInto("lead_events")
      .values({
        lead_id: lead.id,
        type: "signal_resend_requested",
        actor_type: actor.type === "admin" ? "admin" : "system",
        actor_id: actor.id ?? null,
        detail: JSON.stringify({ by: actor.label ?? null, signals }),
      })
      .execute();
    await writeAudit(trx, {
      actorType: actor.type,
      actorId: actor.id ?? null,
      actorLabel: actor.label ?? null,
      organisationId: lead.organisation_id,
      action: "lead.signal_resend_requested",
      requestId: actor.requestId ?? null,
      ip: actor.ip ?? null,
      targetType: "lead",
      targetId: leadRef,
      detail: { signals },
    });
    await enqueuePartnerSignals(boss, lead.id, trx);
    return reset.length;
  });
}

/**
 * Sends a Creditex lead's current status again (its current stage, built from what HubSpot says
 * now), for when the partner missed or ignored it. Audited. Returns how many signals were queued.
 */
export async function resendCurrentSignal(
  deps: { db: Kysely<Database>; boss: PgBoss; config: Env; log: Pick<Logger, "info" | "warn"> },
  leadRef: string,
  actor: Actor,
): Promise<number> {
  const { db, boss, config, log } = deps;
  const lead = await db
    .selectFrom("leads")
    .select(["id", "organisation_id"])
    .where("lead_ref", "=", leadRef)
    .executeTakeFirst();
  if (!lead) throw new LeadOpError("lead not found");
  const queued = await raiseCreditexSignals(
    { db, config, log, queuePartnerSignals: (id) => enqueuePartnerSignals(boss, id) },
    [lead.id],
    new Date(),
    { resendCurrent: true },
  );
  if (!queued) throw new LeadOpError("this lead has no status sent to Creditex to send again");
  await db
    .insertInto("lead_events")
    .values({
      lead_id: lead.id,
      type: "signal_current_resent",
      actor_type: actor.type === "admin" ? "admin" : "system",
      actor_id: actor.id ?? null,
      detail: JSON.stringify({ by: actor.label ?? null }),
    })
    .execute();
  await writeAudit(db, {
    actorType: actor.type,
    actorId: actor.id ?? null,
    actorLabel: actor.label ?? null,
    organisationId: lead.organisation_id,
    action: "lead.signal_current_resent",
    requestId: actor.requestId ?? null,
    ip: actor.ip ?? null,
    targetType: "lead",
    targetId: leadRef,
    detail: { queued },
  });
  return queued;
}

/** Lead statuses still being worked on: such a lead cannot be deleted until it settles. */
const IN_FLIGHT = ["received", "queued", "delivering", "retry_scheduled"];

/**
 * Deletes a lead for good, with everything we hold about it (its submission, delivery attempts,
 * activity, HubSpot outcome and partner signals), for test leads. The caller must name the lead's
 * source reference as a check. Nothing is changed in the CRM or at the lead source. Refused while
 * the lead is being delivered, or when a consent recording is linked to it. Audited (no personal
 * data: the lead ref, source reference and source).
 */
export async function deleteLead(
  db: Kysely<Database>,
  leadRef: string,
  confirmSourceRef: string,
  actor: Actor,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const lead = await trx
      .selectFrom("leads as l")
      .innerJoin("platforms as p", "p.id", "l.platform_id")
      .select(["l.id", "l.status", "l.organisation_id", "l.external_lead_id", "p.code as platform"])
      .where("l.lead_ref", "=", leadRef)
      .forUpdate()
      .executeTakeFirst();
    if (!lead) throw new LeadOpError("lead not found");
    if (confirmSourceRef.trim() !== lead.external_lead_id)
      throw new LeadOpError("the source reference typed does not match this lead");
    if (IN_FLIGHT.includes(lead.status))
      throw new LeadOpError(`the lead is still being delivered (${lead.status}): try again later`);
    const recording = await trx
      .selectFrom("consent_recordings")
      .select("id")
      .where("lead_id", "=", lead.id)
      .executeTakeFirst();
    if (recording)
      throw new LeadOpError("a consent recording is linked to this lead: it cannot be deleted");

    await trx.deleteFrom("lead_events").where("lead_id", "=", lead.id).execute();
    await trx.deleteFrom("delivery_attempts").where("lead_id", "=", lead.id).execute();
    await trx.deleteFrom("submissions").where("lead_id", "=", lead.id).execute();
    await trx.deleteFrom("mock_destination_records").where("lead_ref", "=", leadRef).execute();
    // Leads flagged as a possible duplicate of it keep the flag, without the link.
    await trx
      .updateTable("leads")
      .set({ possible_duplicate_of: null })
      .where("possible_duplicate_of", "=", lead.id)
      .execute();
    // Its HubSpot outcome, deals and partner signals go with it (ON DELETE CASCADE).
    await trx.deleteFrom("leads").where("id", "=", lead.id).execute();

    await writeAudit(trx, {
      actorType: actor.type,
      actorId: actor.id ?? null,
      actorLabel: actor.label ?? null,
      organisationId: lead.organisation_id,
      action: "lead.deleted",
      requestId: actor.requestId ?? null,
      ip: actor.ip ?? null,
      targetType: "lead",
      targetId: leadRef,
      detail: { source_ref: lead.external_lead_id, source: lead.platform },
    });
  });
}
