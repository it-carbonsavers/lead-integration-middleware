/**
 * sync-outcomes: copies what happened to delivered leads from HubSpot into lead_outcomes.
 *
 * READ-ONLY towards HubSpot. Only leads in this environment's own database are looked up, by the
 * HubSpot Lead id saved when the lead was delivered. On the development environment that means
 * only the TEST leads routed to HubSpot; production reads the leads it delivered itself.
 *
 * Each run first adds existing HubSpot leads for sources that have a "HubSpot Lead Company" set
 * (see hubspot-import.ts), then re-reads up to OUTCOME_SYNC_BATCH leads, in this order:
 *  1. Leads whose HubSpot Lead, contact or deal changed since the last check (HubSpot is asked
 *     which records changed). With no earlier check, or more changes than HubSpot can list,
 *     every recent lead (received within OUTCOME_SYNC_WINDOW_DAYS) is re-read once instead.
 *  2. Leads never read yet (new leads, a new source's imported leads).
 *  3. At night (1 to 6 am, report time zone): any lead not read in the last 20 hours, as a
 *     safety net for what a change check cannot see (a deal deleted or unlinked).
 * Creditex leads whose deal is sold but not yet installed keep being read after the
 * OUTCOME_SYNC_WINDOW_DAYS window ends, so Creditex still hears when the job is installed.
 * Each time a Creditex lead is read, any new status updates for Creditex are queued
 * (see creditex-signals.ts).
 * While any of these are waiting the run reports `more` and the worker starts the next run
 * straight away. The check time only moves forward once every changed lead has been read.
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
  type PropertyOption,
} from "@lim/destinations";
import { creditexPlatformId, productsInPipeline, raiseCreditexSignals } from "@lim/partners";
import { importHubSpotLeads, type ImportResult } from "./hubspot-import.js";

export interface OutcomeSyncDeps {
  db: Kysely<Database>;
  config: Env;
  log: Pick<Logger, "info" | "warn">;
  adapterDeps?: Partial<Omit<AdapterDeps, "db" | "config">>;
  now?: () => Date;
  /** Queue sending of a Creditex lead's new status signals. */
  queuePartnerSignals?: (leadId: string) => Promise<unknown>;
}

/** Where the change checks for one HubSpot destination are up to. */
interface Cursor {
  /** Changes before this time have all been read. */
  checkedAt?: string;
  /** When the current round of reading started (it becomes checkedAt when done). */
  roundStartedAt?: string;
}

export interface OutcomeSyncResult {
  status: "disabled" | "done";
  /** "changes": only changed and new leads; "full": every recent lead once. */
  mode: "changes" | "full" | null;
  /** Leads found changed in HubSpot since the last check. */
  changed: number;
  checked: number;
  updated: number;
  missing: number;
  errors: { destinationId: string; code: string }[];
  dealsUnreadable: string | null;
  imported: ImportResult[];
  /** Leads are still waiting to be read: run again straight away. */
  more: boolean;
  cursors: Record<string, Cursor>;
  /**
   * Options of the HubSpot Lead's "Lead Source Sub-Method", for the Performance filter. Read on
   * every run, so options added in HubSpot appear on their own; the last list read is kept.
   */
  subMethodOptions: PropertyOption[] | null;
}

/** Changes are searched from a little before the last check, for clock differences. */
const OVERLAP_MS = 5 * 60_000;
/** The night safety net re-reads leads not read for this long. */
const NIGHT_STALE_HOURS = 20;

export async function runOutcomeSync(deps: OutcomeSyncDeps): Promise<OutcomeSyncResult> {
  const { db, config } = deps;
  const now = deps.now?.() ?? new Date();
  const previous = await db
    .selectFrom("service_status")
    .select("detail")
    .where("name", "=", "outcome-sync")
    .executeTakeFirst();
  const before = previous?.detail as
    { cursors?: Record<string, Cursor>; subMethodOptions?: PropertyOption[] | null } | undefined;
  const cursors = { ...(before?.cursors ?? {}) };
  const result: OutcomeSyncResult = {
    status: "done",
    mode: null,
    changed: 0,
    checked: 0,
    updated: 0,
    missing: 0,
    errors: [],
    dealsUnreadable: null,
    imported: [],
    more: false,
    cursors,
    subMethodOptions: before?.subMethodOptions ?? null,
  };
  if (!config.OUTCOME_SYNC_ENABLED) {
    await touchServiceStatus(db, "outcome-sync", { ...result, status: "disabled" });
    return { ...result, status: "disabled" };
  }

  result.imported = await importHubSpotLeads(deps);

  const creditexId = await creditexPlatformId(db, config);
  const destinations = await db
    .selectFrom("destinations")
    .selectAll()
    .where("type", "=", "hubspot")
    .execute();
  const night = isNight(now, config.REPORT_TIMEZONE);
  let subMethodsRead = false;

  for (const destination of destinations) {
    const reader = createOutcomeReader(destination, { config, ...deps.adapterDeps });
    if (!reader) continue;
    const destinationId = destination.id;
    if (!subMethodsRead) {
      try {
        result.subMethodOptions = await reader.readSubMethodOptions();
        subMethodsRead = true;
      } catch (err) {
        const code = err instanceof Error && "code" in err ? String(err.code) : "error";
        deps.log.warn({ destinationId, code }, "could not read the Lead Source Sub-Method options");
      }
    }
    const cursor = cursors[destinationId] ?? {};
    const roundStartedAt = cursor.roundStartedAt ?? now.toISOString();

    const pool = () =>
      db
        .selectFrom("leads as l")
        .leftJoin("lead_outcomes as o", "o.lead_id", "l.id")
        .where("l.destination_id", "=", destinationId)
        .where("l.status", "=", "delivered")
        .where(sql<boolean>`l.destination_ids->>'leadId' IS NOT NULL`)
        .where((eb) =>
          eb.or([
            eb(
              "l.received_at",
              ">=",
              sql<Date>`now() - make_interval(days => ${config.OUTCOME_SYNC_WINDOW_DAYS})`,
            ),
            eb("l.origin", "=", "hubspot_import"),
            // Creditex: sold but not installed yet, however old.
            ...(creditexId
              ? [
                  eb.and([
                    eb("l.platform_id", "=", creditexId),
                    eb("o.sold", "=", true),
                    eb("o.installed_at", "is", null),
                  ]),
                ]
              : []),
          ]),
        );

    try {
      // 1. Changed leads not read since they changed, or every recent lead once.
      const changedIds: string[] = [];
      let full = !cursor.checkedAt;
      if (cursor.checkedAt) {
        const since = new Date(new Date(cursor.checkedAt).getTime() - OVERLAP_MS);
        const changes = await reader.findChanged(since);
        if (!changes) full = true;
        else if (changes.leads.size || changes.contacts.size) {
          const matches = await pool()
            .select([
              "l.id",
              sql<string>`l.destination_ids->>'leadId'`.as("hubspotLeadId"),
              sql<string | null>`l.destination_ids->>'contactId'`.as("contactId"),
              "o.synced_at as syncedAt",
            ])
            .where((eb) =>
              eb.or([
                sql<boolean>`l.destination_ids->>'leadId' = ANY(${[...changes.leads.keys()]}::text[])`,
                sql<boolean>`l.destination_ids->>'contactId' = ANY(${[...changes.contacts.keys()]}::text[])`,
              ]),
            )
            .execute();
          for (const m of matches) {
            const times = [
              changes.leads.get(m.hubspotLeadId),
              m.contactId ? changes.contacts.get(m.contactId) : undefined,
            ].filter((x): x is Date => !!x);
            const changedAt = Math.max(...times.map((t) => t.getTime()));
            if (!m.syncedAt || m.syncedAt.getTime() < changedAt) changedIds.push(m.id);
          }
        }
      }
      result.mode = full ? "full" : "changes";
      result.changed += changedIds.length;

      const firstDue = full
        ? sql<boolean>`(l.received_at >= now() - make_interval(days => ${config.OUTCOME_SYNC_WINDOW_DAYS})
            AND (o.synced_at IS NULL OR o.synced_at < ${roundStartedAt}::timestamptz))`
        : sql<boolean>`l.id = ANY(${changedIds}::uuid[])`;
      const nightDue = night
        ? sql<boolean>`o.synced_at < now() - make_interval(hours => ${NIGHT_STALE_HOURS})`
        : sql<boolean>`false`;
      const anyDue = sql<boolean>`(${firstDue} OR o.synced_at IS NULL OR ${nightDue})`;

      const leads = await pool()
        .select([
          "l.id as leadId",
          "l.received_at as receivedAt",
          "l.platform_id as platformId",
          "o.contacted_at as contactedAt",
          sql<string>`l.destination_ids->>'leadId'`.as("hubspotLeadId"),
          sql<string | null>`l.destination_ids->>'contactId'`.as("contactId"),
        ])
        .where(anyDue)
        .orderBy(sql`${firstDue} DESC`)
        .orderBy(sql`o.synced_at ASC NULLS FIRST`)
        .orderBy("l.received_at", "desc")
        .limit(config.OUTCOME_SYNC_BATCH)
        .execute();

      if (leads.length) {
        const lookups: OutcomeLookup[] = leads.map((l) => ({
          hubspotLeadId: l.hubspotLeadId,
          contactId: l.contactId,
          receivedAt: l.receivedAt,
          wantContactedAt: l.platformId === creditexId && !l.contactedAt,
        }));
        const read = await reader.read(lookups);
        result.checked += leads.length;
        if (read.dealsUnreadable) result.dealsUnreadable = read.dealsUnreadable;
        const before = await db
          .selectFrom("lead_outcomes")
          .selectAll()
          .where(
            "lead_id",
            "in",
            leads.map((l) => l.leadId),
          )
          .execute();
        const prevById = new Map(before.map((p) => [p.lead_id, p]));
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
        if (creditexId && leads.some((l) => l.platformId === creditexId)) {
          // Outcomes are saved either way; a failure here is retried on the lead's next read.
          await raiseCreditexSignals(
            deps,
            leads.filter((l) => l.platformId === creditexId).map((l) => l.leadId),
            deps.now?.() ?? new Date(),
          ).catch((err: unknown) =>
            deps.log.warn(
              { err: err instanceof Error ? err.message : err },
              "could not queue Creditex signals",
            ),
          );
        }
      }

      // Still waiting? Then run again now; the round ends once every changed lead is read.
      // Read in this round already (a later change is found again by the next check).
      const firstLeft = await pool()
        .select("l.id")
        .where(firstDue)
        .where(sql<boolean>`(o.synced_at IS NULL OR o.synced_at < ${roundStartedAt}::timestamptz)`)
        .limit(1)
        .executeTakeFirst();
      const anyLeft =
        firstLeft ??
        (await pool()
          .select("l.id")
          .where(sql<boolean>`(o.synced_at IS NULL OR ${nightDue})`)
          .limit(1)
          .executeTakeFirst());
      if (anyLeft) result.more = true;
      cursors[destinationId] = firstLeft
        ? { ...cursor, roundStartedAt }
        : { checkedAt: roundStartedAt };
    } catch (err) {
      const code =
        err instanceof Error && "code" in err ? String((err as { code: unknown }).code) : "error";
      result.errors.push({ destinationId, code });
      deps.log.warn({ destinationId, code }, "outcome sync failed for destination");
    }
  }
  // After a failure the next scheduled run tries again, rather than straight away.
  if (result.errors.length) result.more = false;

  if (result.checked || result.errors.length || result.imported.length)
    deps.log.info({ ...result, cursors: undefined }, "outcome sync");
  await touchServiceStatus(db, "outcome-sync", { ...result });
  return result;
}

/** 1 am to 6 am in the report time zone. */
function isNight(at: Date, timeZone: string): boolean {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(at),
  );
  return hour >= 1 && hour < 6;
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
          // Read only when asked for; kept once known.
          contacted_at: o.callsConnected > 0 ? (o.contactedAt ?? prev?.contacted_at ?? null) : null,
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
          lost_at: d?.lostAt ?? null,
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

  // Product, campaign and sub-method (see segmentFields); kept as they were if not read.
  const contactSide = o.fieldsRead
    ? {
        products: o.products,
        campaigns: o.campaigns,
        retargeting: o.retargeting,
        source_sub_method: o.sourceSubMethod,
      }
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
          lost_at: x.lostAt,
          lost_reason: x.lostReason,
          products: productsInPipeline(x.pipeline),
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
