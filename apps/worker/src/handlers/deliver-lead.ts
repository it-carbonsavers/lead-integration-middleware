/**
 * deliver-lead job: sends one lead to its destination and records every attempt.
 *
 * Status flow:  queued/retry_scheduled -> delivering -> delivered
 *                                                    -> retry_scheduled  (retryable, retries left; job rethrows)
 *                                                    -> dead_letter      (retryable, retries exhausted)
 *                                                    -> failed           (permanent error; no retries)
 *
 * A lead is "claimed" atomically before delivery, so two jobs for the same lead can never deliver
 * it at the same time. Destination ids are saved after each step so a retry resumes, not duplicates.
 *
 * Grouped leads (one form submission, several products): the group's first lead carries the job.
 * The members still waiting ("received") when it is claimed are sent with it as one CRM lead, with
 * all their products, and are marked delivered with the same destination ids. If the first lead
 * fails for good (failed or dead_letter), the members still waiting are released: each is queued
 * and delivered on its own, so none is left waiting for a lead that will never be sent.
 *
 * Creditex leads: once delivered, a LEAD_ACCEPTED signal is queued for each Ref ID sent.
 */

import { sql, type Kysely } from "kysely";
import type { Logger } from "pino";
import type { Env } from "@lim/config";
import { DestinationError, QUEUES, type DestinationAdapter } from "@lim/core";
import { creditexSignalBody } from "@lim/partners";
import {
  addPartnerSignals,
  lockLeadGroup,
  resolveDestinationForPlatform,
  toCanonicalLead,
  waitingGroupMembers,
  type Database,
  type Destination,
  type Lead,
  type LeadStatus,
  type NewPartnerSignal,
} from "@lim/db";
import type { Transaction } from "kysely";
import { createAdapter, type AdapterDeps } from "@lim/destinations";
import type { DeliverLeadJob } from "@lim/jobs";

export interface DeliverDeps {
  db: Kysely<Database>;
  config: Env;
  log: Logger;
  /** Override adapter creation (tests). */
  adapterFor?: (destination: Destination) => DestinationAdapter;
  adapterDeps?: Partial<AdapterDeps>;
  /** Queue the later re-write of the lead's general fields (adapters with refreshLead only). */
  scheduleRefresh?: (leadId: string) => Promise<void>;
  /** Queue delivery of a lead, inside the given transaction (released group members). */
  queueDelivery?: (trx: Transaction<Database>, leadId: string) => Promise<unknown>;
  /** Queue sending of a lead's partner signals, inside the given transaction. */
  queuePartnerSignals?: (trx: Transaction<Database>, leadId: string) => Promise<unknown>;
}

export interface DeliverJob {
  id: string;
  retryCount: number;
  data: DeliverLeadJob;
}

/** A delivery stuck in "delivering" longer than this (worker crashed) may be re-claimed. */
const STALE_DELIVERY_SECONDS = QUEUES.deliverLead.expireInSeconds + 10;

export type DeliverOutcome = "delivered" | "retry_scheduled" | "dead_letter" | "failed" | "skipped";

export async function deliverLead(deps: DeliverDeps, job: DeliverJob): Promise<DeliverOutcome> {
  const { db, config, log } = deps;
  const keys = {
    encryptionKey: config.APP_ENCRYPTION_KEY,
    blindIndexKey: config.APP_BLIND_INDEX_KEY,
  };

  const target = await db
    .selectFrom("leads")
    .select(["platform_id", "group_key"])
    .where("id", "=", job.data.leadId)
    .executeTakeFirst();
  const { lead, members } = await db.transaction().execute(async (trx) => {
    // Same lock as intake: no lead joins the group while its members are being picked.
    if (target?.group_key) await lockLeadGroup(trx, target.platform_id, target.group_key);
    const claimed = await trx
      .updateTable("leads")
      .set({
        status: "delivering",
        status_changed_at: sql`now()`,
        attempt_count: sql`attempt_count + 1`,
      })
      .where("id", "=", job.data.leadId)
      .where((eb) =>
        eb.or([
          eb("status", "in", ["queued", "retry_scheduled"]),
          eb.and([
            eb("status", "=", "delivering"),
            eb(
              "status_changed_at",
              "<",
              sql<Date>`now() - make_interval(secs => ${STALE_DELIVERY_SECONDS})`,
            ),
          ]),
        ]),
      )
      .returningAll()
      .executeTakeFirst();
    const members = claimed?.group_key
      ? await waitingGroupMembers(trx, claimed.platform_id, claimed.group_key)
      : [];
    return { lead: claimed, members };
  });

  if (!lead) {
    const current = await db
      .selectFrom("leads")
      .select("status")
      .where("id", "=", job.data.leadId)
      .executeTakeFirst();
    log.info(
      { leadId: job.data.leadId, status: current?.status ?? "missing" },
      "delivery skipped: lead not claimable",
    );
    return "skipped";
  }

  const fromStatus: LeadStatus = job.retryCount > 0 ? "retry_scheduled" : "queued";
  await event(db, lead.id, "delivery_started", fromStatus, "delivering", {
    attempt: lead.attempt_count,
    job_id: job.id,
  });

  const destination =
    (lead.destination_id
      ? await db
          .selectFrom("destinations")
          .selectAll()
          .where("id", "=", lead.destination_id)
          .executeTakeFirst()
      : undefined) ?? (await resolveDestinationForPlatform(db, lead.platform_id));

  if (!destination) {
    const released = await db.transaction().execute(async (trx) => {
      await trx
        .updateTable("leads")
        .set({ status: "failed", status_changed_at: sql`now()`, last_error_code: "no_destination" })
        .where("id", "=", lead.id)
        .execute();
      await event(trx, lead.id, "delivery_failed", "delivering", "failed", {
        error_code: "no_destination",
      });
      return releaseWaitingMembers(deps, trx, lead, "failed");
    });
    log.error(
      { leadRef: lead.lead_ref, ...(released.length ? { released } : {}) },
      "no active destination configured",
    );
    return "failed";
  }

  if (lead.destination_id !== destination.id) {
    await db
      .updateTable("leads")
      .set({ destination_id: destination.id })
      .where("id", "=", lead.id)
      .execute();
  }

  const attempt = await db
    .insertInto("delivery_attempts")
    .values({
      lead_id: lead.id,
      destination_id: destination.id,
      attempt_no: lead.attempt_count,
      job_id: job.id,
      status: "in_progress",
      step_results: "{}",
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  try {
    const adapter = deps.adapterFor
      ? deps.adapterFor(destination)
      : createAdapter(destination, { db, config, ...deps.adapterDeps });
    const canonical = await buildCanonical(db, lead, keys, deps.config.REPORT_TIMEZONE);
    if (members.length) {
      canonical.productInterest = mergeProducts([
        lead.product_interest,
        ...members.map((m) => m.product_interest),
      ]);
    }
    const existing = Object.fromEntries(
      Object.entries(lead.destination_ids ?? {}).filter(([, v]) => typeof v === "string"),
    ) as Record<string, string>;

    const result = await adapter.deliver(canonical, {
      existing,
      saveProgress: async (ids) => {
        await db
          .updateTable("leads")
          .set({ destination_ids: sql`destination_ids || ${JSON.stringify(ids)}::jsonb` })
          .where("id", "=", lead.id)
          .execute();
      },
    });

    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable("delivery_attempts")
        .set({
          status: "success",
          step_results: JSON.stringify(result.steps),
          finished_at: sql`now()`,
        })
        .where("id", "=", attempt.id)
        .execute();
      await trx
        .updateTable("leads")
        .set({
          status: "delivered",
          status_changed_at: sql`now()`,
          delivered_at: sql`now()`,
          last_error_code: null,
          destination_ids: sql`destination_ids || ${JSON.stringify(result.externalIds)}::jsonb`,
        })
        .where("id", "=", lead.id)
        .execute();
      await event(trx, lead.id, "delivered", "delivering", "delivered", {
        destination_type: destination.type,
        steps: result.steps,
        attempt: lead.attempt_count,
        ...(members.length ? { delivered_with: members.map((m) => m.lead_ref) } : {}),
      });
      if (members.length) {
        await trx
          .updateTable("leads")
          .set({
            status: "delivered",
            status_changed_at: sql`now()`,
            delivered_at: sql`now()`,
            destination_id: destination.id,
            destination_ids: sql`destination_ids || ${JSON.stringify(result.externalIds)}::jsonb`,
          })
          .where(
            "id",
            "in",
            members.map((m) => m.id),
          )
          .where("status", "=", "received")
          .execute();
        for (const m of members) {
          await event(trx, m.id, "delivered", "received", "delivered", {
            destination_type: destination.type,
            delivered_with: lead.lead_ref,
          });
        }
      }
      if (canonical.platformCode === config.CREDITEX_PLATFORM_CODE) {
        const accepted = leadAcceptedSignals(
          [lead, ...members],
          new Date(),
          config.REPORT_TIMEZONE,
        );
        await addPartnerSignals(trx, accepted);
        if (deps.queuePartnerSignals) {
          for (const s of accepted) await deps.queuePartnerSignals(trx, s.leadId);
        }
      }
    });
    log.info(
      {
        leadRef: lead.lead_ref,
        destination: destination.type,
        steps: result.steps,
        ...(members.length ? { with: members.map((m) => m.lead_ref) } : {}),
      },
      "lead delivered",
    );
    if (adapter.refreshLead && deps.scheduleRefresh) {
      // Delivered either way; a failure here only means the fields are not written again.
      await deps
        .scheduleRefresh(lead.id)
        .catch((err: unknown) =>
          log.warn({ err, leadRef: lead.lead_ref }, "could not schedule lead refresh"),
        );
    }
    return "delivered";
  } catch (err) {
    const de =
      err instanceof DestinationError
        ? err
        : new DestinationError("retryable", "internal_error", "Unexpected delivery error");
    if (!(err instanceof DestinationError))
      log.error({ err, leadRef: lead.lead_ref }, "unexpected delivery error");

    const exhausted = job.retryCount >= config.DELIVERY_RETRY_LIMIT;
    const nextStatus: LeadStatus =
      de.errorClass === "permanent" ? "failed" : exhausted ? "dead_letter" : "retry_scheduled";

    const released = await db.transaction().execute(async (trx) => {
      await trx
        .updateTable("delivery_attempts")
        .set({
          status: de.errorClass === "permanent" ? "permanent_error" : "retryable_error",
          http_status: de.httpStatus,
          error_code: de.code,
          error_message: de.message,
          finished_at: sql`now()`,
        })
        .where("id", "=", attempt.id)
        .execute();
      await trx
        .updateTable("leads")
        .set({ status: nextStatus, status_changed_at: sql`now()`, last_error_code: de.code })
        .where("id", "=", lead.id)
        .execute();
      await event(
        trx,
        lead.id,
        nextStatus === "retry_scheduled" ? "delivery_retry_scheduled" : "delivery_failed",
        "delivering",
        nextStatus,
        {
          error_code: de.code,
          error_class: de.errorClass,
          attempt: lead.attempt_count,
          retries_left: Math.max(0, config.DELIVERY_RETRY_LIMIT - job.retryCount),
        },
      );
      return nextStatus === "retry_scheduled"
        ? []
        : releaseWaitingMembers(deps, trx, lead, nextStatus);
    });

    log.warn(
      {
        leadRef: lead.lead_ref,
        code: de.code,
        errorClass: de.errorClass,
        status: nextStatus,
        ...(released.length ? { released } : {}),
      },
      "lead delivery attempt failed",
    );

    // Permanent failures complete the job (no point retrying). Retryable ones rethrow so pg-boss
    // schedules the next attempt with back-off, or moves the job to the dead-letter queue.
    if (nextStatus === "failed") return "failed";
    throw de;
  }
}

/** One LEAD_ACCEPTED per Ref ID sent. */
export function leadAcceptedSignals(
  leads: { id: string; external_lead_id: string | null }[],
  at: Date,
  timeZone: string,
): NewPartnerSignal[] {
  return leads.flatMap((l) => {
    if (!l.external_lead_id) return [];
    const refId = l.external_lead_id;
    return [
      {
        leadId: l.id,
        refId,
        signal: "LEAD_ACCEPTED" as const,
        signalTime: at,
        payload: creditexSignalBody(
          { refId, signal: "LEAD_ACCEPTED", at, partnerStatus: "Lead created" },
          timeZone,
        ),
      },
    ];
  });
}

/** The distinct products of a group, in arrival order, as one multi-value field ("A;B"). */
export function mergeProducts(products: (string | null)[]): string | null {
  const unique = [...new Set(products.filter((p): p is string => Boolean(p)))];
  return unique.length ? unique.join(";") : null;
}

export async function buildCanonical(
  db: Kysely<Database>,
  lead: Lead,
  keys: { encryptionKey: string; blindIndexKey: string },
  timeZone: string,
) {
  const platform = await db
    .selectFrom("platforms")
    .select(["code", "display_name", "hubspot_lead_company"])
    .where("id", "=", lead.platform_id)
    .executeTakeFirstOrThrow();
  const agent = lead.agent_id
    ? await db
        .selectFrom("agents")
        .select(["external_agent_id", "name", "destination_owner_id"])
        .where("id", "=", lead.agent_id)
        .executeTakeFirst()
    : undefined;
  return toCanonicalLead(
    lead,
    {
      platformCode: platform.code,
      leadCompany: platform.hubspot_lead_company?.trim() || platform.display_name,
      timeZone,
      agent: agent
        ? {
            externalId: agent.external_agent_id,
            name: agent.name,
            ownerId: agent.destination_owner_id,
          }
        : null,
    },
    keys,
  );
}

/**
 * A group's first lead failed for good: its members still waiting would never be sent with it, so
 * each is queued and delivered on its own. Returns the released lead refs.
 */
async function releaseWaitingMembers(
  deps: DeliverDeps,
  trx: Transaction<Database>,
  lead: Lead,
  firstStatus: "failed" | "dead_letter",
): Promise<string[]> {
  if (!lead.group_key) return [];
  await lockLeadGroup(trx, lead.platform_id, lead.group_key);
  const waiting = await waitingGroupMembers(trx, lead.platform_id, lead.group_key);
  if (!waiting.length) return [];
  await trx
    .updateTable("leads")
    .set({ status: "queued", status_changed_at: sql`now()` })
    .where(
      "id",
      "in",
      waiting.map((m) => m.id),
    )
    .where("status", "=", "received")
    .execute();
  for (const m of waiting) {
    await event(trx, m.id, "released_from_group", "received", "queued", {
      first_lead_ref: lead.lead_ref,
      first_status: firstStatus,
    });
    if (deps.queueDelivery) await deps.queueDelivery(trx, m.id);
  }
  return waiting.map((m) => m.lead_ref);
}

async function event(
  db: Kysely<Database>,
  leadId: string,
  type: string,
  from: LeadStatus,
  to: LeadStatus,
  detail: Record<string, unknown>,
) {
  await db
    .insertInto("lead_events")
    .values({
      lead_id: leadId,
      type,
      from_status: from,
      to_status: to,
      actor_type: "system",
      detail: JSON.stringify(detail),
    })
    .execute();
}
