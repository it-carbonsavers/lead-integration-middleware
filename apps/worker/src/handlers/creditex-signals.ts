/**
 * After the outcome sync saved what HubSpot says about Creditex leads, queue the status signals
 * they have earned (see creditex-stages.ts in @lim/core for the rules).
 *
 * Leads of one submission share one CRM lead, so they reach the same stages. Each Ref ID gets
 * every signal, but amounts go on the submission's first Ref ID only; the others say where the
 * amount was reported.
 */

import { sql, type Kysely } from "kysely";
import type { Logger } from "pino";
import type { Env } from "@lim/config";
import {
  creditexMilestones,
  creditexSignalBody,
  dueSignals,
  type DueSignal,
  type QueuedSignal,
  type StageOutcome,
} from "@lim/core";
import { addPartnerSignals, type Database, type LeadOutcome } from "@lim/db";

export interface CreditexSignalDeps {
  db: Kysely<Database>;
  config: Env;
  log: Pick<Logger, "info" | "warn">;
  /** Queue sending of a lead's new signals. */
  queuePartnerSignals?: (leadId: string) => Promise<unknown>;
}

/** Signals with an amount: on a shared CRM lead only the first Ref ID carries it. */
const WITH_AMOUNT = new Set(["PROPOSAL_SENT", "CLOSED_WON", "INSTALLATION_COMPLETED"]);

/** The id of the Creditex lead source, if there is one. */
export async function creditexPlatformId(
  db: Kysely<Database>,
  config: Env,
): Promise<string | null> {
  const row = await db
    .selectFrom("platforms")
    .select("id")
    .where("code", "=", config.CREDITEX_PLATFORM_CODE)
    .executeTakeFirst();
  return row?.id ?? null;
}

/** Queues the signals earned by these leads (others than Creditex leads are skipped). */
export async function raiseCreditexSignals(
  deps: CreditexSignalDeps,
  leadIds: string[],
  now: Date,
): Promise<number> {
  const { db, config, log } = deps;
  if (!leadIds.length) return 0;
  const platformId = await creditexPlatformId(db, config);
  if (!platformId) return 0;

  const leads = await db
    .selectFrom("leads as l")
    .innerJoin("lead_outcomes as o", "o.lead_id", "l.id")
    .selectAll("o")
    .select([
      "l.id",
      "l.external_lead_id as refId",
      "l.group_key as groupKey",
      sql<string | null>`l.destination_ids->>'leadId'`.as("crmLeadId"),
    ])
    .where("l.id", "in", leadIds)
    .where("l.platform_id", "=", platformId)
    .where("l.status", "=", "delivered")
    .where("o.missing", "=", false)
    .execute();
  if (!leads.length) return 0;

  const firstRefs = await firstRefsOfSubmissions(
    db,
    platformId,
    leads.map((l) => l.groupKey).filter((g): g is string => !!g),
  );
  const queuedRows = await db
    .selectFrom("partner_signals")
    .select(["lead_id", "signal", "signal_time", "payload"])
    .where(
      "lead_id",
      "in",
      leads.map((l) => l.id),
    )
    .execute();

  let raised = 0;
  for (const lead of leads) {
    if (!lead.refId) continue;
    const firstRef =
      lead.groupKey && lead.crmLeadId ? firstRefs.get(`${lead.groupKey}|${lead.crmLeadId}`) : null;
    const carriesAmount = !firstRef || firstRef === lead.refId;

    const milestones = creditexMilestones(stageOutcome(lead), now).map((m) =>
      carriesAmount ? m : { ...m, amount: null },
    );
    const queued: QueuedSignal[] = queuedRows
      .filter((q) => q.lead_id === lead.id)
      .map((q) => {
        const p = q.payload as Record<string, unknown>;
        return {
          signal: q.signal,
          at: q.signal_time,
          amount: typeof p["amount"] === "number" ? p["amount"] : null,
          eventDate: typeof p["event_date"] === "string" ? p["event_date"] : null,
          reason: typeof p["reason"] === "string" ? p["reason"] : null,
        };
      });
    const due = dueSignals(milestones, queued, now, config.REPORT_TIMEZONE);
    if (!due.length) continue;

    const refId = lead.refId;
    await addPartnerSignals(
      db,
      due.map((d) => ({
        leadId: lead.id,
        refId,
        signal: d.signal,
        signalTime: d.at,
        payload: creditexSignalBody(
          { ...d, refId, remarks: remarksFor(d, carriesAmount ? null : firstRef) },
          config.REPORT_TIMEZONE,
        ),
      })),
    );
    for (const d of due) {
      log.info(
        { leadId: lead.id, refId, signal: d.signal, kind: d.kind, older: d.older },
        d.older
          ? "partner signal queued, older than the last one sent (the partner may ignore it)"
          : "partner signal queued",
      );
    }
    raised += due.length;
    if (deps.queuePartnerSignals) {
      await deps
        .queuePartnerSignals(lead.id)
        .catch((err: unknown) =>
          log.warn(
            { err: err instanceof Error ? err.message : err, leadId: lead.id },
            "could not queue partner signals (the 15-minute sweep sends them)",
          ),
        );
    }
  }
  return raised;
}

function remarksFor(d: DueSignal, amountOn: string | null): string | null {
  const parts: string[] = [];
  if (d.kind === "update" && d.changed?.length) parts.push(changedRemark(d.changed));
  if (d.kind === "reopened") parts.push("Reopened after being lost.");
  if (amountOn && WITH_AMOUNT.has(d.signal))
    parts.push(`Same enquiry as ${amountOn}: the amount is reported on ${amountOn}.`);
  return parts.length ? parts.join(" ") : null;
}

/** "Amount has been changed…", "Amount and installation date have been changed…". */
export function changedRemark(fields: string[]): string {
  const list =
    fields.length === 1 ? fields[0]! : `${fields.slice(0, -1).join(", ")} and ${fields.at(-1)}`;
  const verb = fields.length === 1 ? "has" : "have";
  return `${list.charAt(0).toUpperCase()}${list.slice(1)} ${verb} been changed since the last update.`;
}

/**
 * For each submission (group key) and CRM lead, the Ref ID of its first lead: the one whose
 * delivery created that CRM lead.
 */
async function firstRefsOfSubmissions(
  db: Kysely<Database>,
  platformId: string,
  groupKeys: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!groupKeys.length) return out;
  const rows = await db
    .selectFrom("leads")
    .select([
      "external_lead_id as refId",
      "group_key as groupKey",
      sql<string | null>`destination_ids->>'leadId'`.as("crmLeadId"),
    ])
    .where("platform_id", "=", platformId)
    .where("group_key", "in", [...new Set(groupKeys)])
    .orderBy("received_at")
    .orderBy("id")
    .execute();
  for (const r of rows) {
    const key = `${r.groupKey}|${r.crmLeadId}`;
    if (r.refId && r.crmLeadId && !out.has(key)) out.set(key, r.refId);
  }
  return out;
}

function stageOutcome(o: LeadOutcome): StageOutcome {
  const num = (v: string | null) => (v === null ? null : Number(v));
  return {
    leadStage: o.lead_stage,
    leadStageChangedAt: o.lead_stage_changed_at,
    disqualificationReason: o.disqualification_reason,
    callsConnected: o.calls_connected,
    contactedAt: o.contacted_at,
    dealStage: o.deal_stage,
    proposalSentAt: o.proposal_sent_at,
    quoteValue: num(o.quote_value),
    sold: o.sold,
    soldAt: o.sold_at,
    installedAt: o.installed_at,
    saleValue: num(o.sale_value),
    lost: o.lost,
    lostAt: o.lost_at,
    lostReason: o.lost_reason,
  };
}
