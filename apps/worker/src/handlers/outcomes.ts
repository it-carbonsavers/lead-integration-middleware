/**
 * sync-outcomes: copies what happened to delivered leads from HubSpot into lead_outcomes.
 *
 * READ-ONLY towards HubSpot. Only leads in this environment's own database are looked up, by the
 * HubSpot Lead id saved when the lead was delivered. On the development environment that means
 * only the TEST leads routed to HubSpot; production reads the leads it delivered itself.
 *
 * Each run first adds existing HubSpot leads for sources that have a "HubSpot Lead Company" set
 * (see hubspot-import.ts), then refreshes up to OUTCOME_SYNC_BATCH leads received within
 * OUTCOME_SYNC_WINDOW_DAYS (imported leads at any age). Recent leads not read in the last hour go
 * first, then never-synced leads, then the longest since their last refresh. While recent leads
 * are still waiting, the run reports `more` and the worker starts the next run straight away, so
 * the recent leads are all re-read within about an hour rather than one batch every 15 minutes.
 */

import { sql, type Kysely } from "kysely";
import type { Logger } from "pino";
import type { Env } from "@lim/config";
import { touchServiceStatus, type Database, type LeadOutcome } from "@lim/db";
import {
  createOutcomeReader,
  type AdapterDeps,
  type LeadOutcomeRead,
  type OutcomeLookup,
} from "@lim/destinations";
import { importHubSpotLeads, type ImportResult } from "./hubspot-import.js";

export interface OutcomeSyncDeps {
  db: Kysely<Database>;
  config: Env;
  log: Pick<Logger, "info" | "warn">;
  adapterDeps?: Partial<Omit<AdapterDeps, "db" | "config">>;
  now?: () => Date;
}

export interface OutcomeSyncResult {
  status: "disabled" | "done";
  checked: number;
  updated: number;
  missing: number;
  errors: { destinationId: string; code: string }[];
  dealsUnreadable: string | null;
  imported: ImportResult[];
  /** Recent leads are still waiting to be re-read: run again straight away. */
  more: boolean;
}

/** Recent leads are re-read at least this often (minutes). */
const REFRESH_MINUTES = 60;

export async function runOutcomeSync(deps: OutcomeSyncDeps): Promise<OutcomeSyncResult> {
  const { db, config } = deps;
  const result: OutcomeSyncResult = {
    status: "done",
    checked: 0,
    updated: 0,
    missing: 0,
    errors: [],
    dealsUnreadable: null,
    imported: [],
    more: false,
  };
  if (!config.OUTCOME_SYNC_ENABLED) {
    await touchServiceStatus(db, "outcome-sync", { ...result, status: "disabled" });
    return { ...result, status: "disabled" };
  }

  result.imported = await importHubSpotLeads(deps);

  const recent = sql<boolean>`l.received_at >= now() - make_interval(days => ${config.OUTCOME_SYNC_WINDOW_DAYS})`;
  const due = sql<boolean>`(${recent} AND (o.synced_at IS NULL
    OR o.synced_at < now() - make_interval(mins => ${REFRESH_MINUTES})))`;
  const candidates = () =>
    db
      .selectFrom("leads as l")
      .innerJoin("destinations as d", "d.id", "l.destination_id")
      .leftJoin("lead_outcomes as o", "o.lead_id", "l.id")
      .where("d.type", "=", "hubspot")
      .where("l.status", "=", "delivered")
      .where(sql<boolean>`l.destination_ids->>'leadId' IS NOT NULL`);

  const rows = await candidates()
    .select([
      "l.id as leadId",
      "l.received_at as receivedAt",
      "l.destination_id as destinationId",
      sql<string>`l.destination_ids->>'leadId'`.as("hubspotLeadId"),
      sql<string | null>`l.destination_ids->>'contactId'`.as("contactId"),
    ])
    .where((eb) => eb.or([recent, eb("l.origin", "=", "hubspot_import")]))
    .orderBy(sql`${due} DESC`)
    .orderBy(sql`o.synced_at ASC NULLS FIRST`)
    .orderBy("l.received_at", "desc")
    .limit(config.OUTCOME_SYNC_BATCH)
    .execute();

  const byDestination = new Map<string, typeof rows>();
  for (const r of rows) {
    if (!r.destinationId) continue;
    const list = byDestination.get(r.destinationId) ?? [];
    list.push(r);
    byDestination.set(r.destinationId, list);
  }

  for (const [destinationId, leads] of byDestination) {
    const destination = await db
      .selectFrom("destinations")
      .selectAll()
      .where("id", "=", destinationId)
      .executeTakeFirstOrThrow();
    const reader = createOutcomeReader(destination, { config, ...deps.adapterDeps });
    if (!reader) continue;

    const lookups: OutcomeLookup[] = leads.map((l) => ({
      hubspotLeadId: l.hubspotLeadId,
      contactId: l.contactId,
      receivedAt: l.receivedAt,
    }));
    try {
      const read = await reader.read(lookups);
      result.checked += leads.length;
      if (read.dealsUnreadable) result.dealsUnreadable = read.dealsUnreadable;
      const previous = await db
        .selectFrom("lead_outcomes")
        .selectAll()
        .where(
          "lead_id",
          "in",
          leads.map((l) => l.leadId),
        )
        .execute();
      const prevById = new Map(previous.map((p) => [p.lead_id, p]));
      for (const [i, outcome] of read.outcomes.entries()) {
        const lead = leads[i]!;
        await saveOutcome(
          db,
          lead.leadId,
          outcome,
          prevById.get(lead.leadId),
          !read.dealsUnreadable,
          deps.now?.() ?? new Date(),
        );
        result.updated++;
        if (outcome.missing) result.missing++;
      }
    } catch (err) {
      const code =
        err instanceof Error && "code" in err ? String((err as { code: unknown }).code) : "error";
      result.errors.push({ destinationId, code });
      deps.log.warn({ destinationId, code }, "outcome sync failed for destination");
    }
  }

  // Keep going while recent leads are waiting (not after a failure: the next scheduled run retries).
  if (!result.errors.length && rows.length === config.OUTCOME_SYNC_BATCH) {
    const waiting = await candidates().select("l.id").where(due).limit(1).executeTakeFirst();
    result.more = !!waiting;
  }

  if (result.checked || result.errors.length || result.imported.length)
    deps.log.info(result, "outcome sync");
  await touchServiceStatus(db, "outcome-sync", { ...result });
  return result;
}

async function saveOutcome(
  db: Kysely<Database>,
  leadId: string,
  o: LeadOutcomeRead,
  prev: LeadOutcome | undefined,
  dealsRead: boolean,
  now: Date,
): Promise<void> {
  const stageChangedAt =
    o.leadStageEnteredAt ??
    (prev && prev.lead_stage_id === o.leadStageId ? prev.lead_stage_changed_at : now);

  const leadSide = {
    hubspot_lead_id: o.hubspotLeadId,
    missing: o.missing,
    synced_at: now,
    ...(o.missing
      ? {}
      : {
          lead_stage_id: o.leadStageId,
          lead_stage: o.leadStage,
          lead_stage_changed_at: stageChangedAt,
          disqualification_reason: o.disqualificationReason,
          calls_attempted: o.callsAttempted,
          calls_connected: o.callsConnected,
        }),
  };

  const d = o.deal;
  // Keep the first date a sale was seen when HubSpot has no stage-entry date for it.
  const soldAt = d?.sold
    ? (d.soldAt ?? (prev?.sold && prev.deal_id === d.dealId ? prev.sold_at : now))
    : null;
  const dealSide =
    dealsRead && !o.missing
      ? {
          deal_count: o.dealCount,
          deal_id: d?.dealId ?? null,
          deal_pipeline: d?.pipeline ?? null,
          deal_stage: d?.stage ?? null,
          deal_created_at: d?.createdAt ?? null,
          proposal_sent_at: d?.proposalSentAt ?? null,
          proposal_status: d?.proposalStatus ?? null,
          lost: d?.lost ?? false,
          lost_reason: d?.lostReason ?? null,
          sold: d?.sold ?? false,
          sold_at: soldAt,
          approved_at: d?.approvedAt ?? null,
          installed_at: d?.installedAt ?? null,
          sale_value: d?.saleValue ?? null,
          sale_value_field: d?.saleValueField ?? null,
          quote_value: d?.quoteValue ?? null,
          deal_linked: d?.linked ?? false,
        }
      : {};

  // Product and campaign (HubSpot Lead, else contact); kept as they were if not read.
  const contactSide = o.fieldsRead
    ? { products: o.products, campaigns: o.campaigns, retargeting: o.retargeting }
    : {};

  const values = { ...leadSide, ...dealSide, ...contactSide };
  await db.transaction().execute(async (trx) => {
    await trx
      .insertInto("lead_outcomes")
      .values({ lead_id: leadId, ...values })
      .onConflict((oc) => oc.column("lead_id").doUpdateSet(values))
      .execute();
    // Every credited deal, replaced as a set (deals can be unlinked or deleted in HubSpot).
    if (!dealsRead || o.missing) return;
    await trx.deleteFrom("lead_deals").where("lead_id", "=", leadId).execute();
    if (o.deals.length === 0) return;
    await trx
      .insertInto("lead_deals")
      .values(
        o.deals.map((x) => ({
          lead_id: leadId,
          deal_id: x.dealId,
          linked: x.linked,
          pipeline: x.pipeline,
          stage: x.stage,
          deal_created_at: x.createdAt,
          proposal_sent_at: x.proposalSentAt,
          lost: x.lost,
          sold: x.sold,
          sold_at: x.soldAt ?? (x.dealId === d?.dealId ? soldAt : null),
          approved_at: x.approvedAt,
          installed_at: x.installedAt,
          sale_value: x.saleValue,
          quote_value: x.quoteValue,
          synced_at: now,
        })),
      )
      .execute();
  });
}
