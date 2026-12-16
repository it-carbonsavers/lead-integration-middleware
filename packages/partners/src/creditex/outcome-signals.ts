/**
 * After the outcome sync saved what HubSpot says about Creditex leads, queue the status signals
 * they have earned (see creditex-stages.ts in @lim/core for the rules).
 *
 * Leads of one submission share one CRM lead, but each product gets its own deal: each Ref ID
 * follows the deal for its product, with that deal's amount. Contacted is shared. When a deal
 * covers several Ref IDs (Solar + Battery share one; a deal whose pipeline names no product
 * stands in for all), the amount goes on one of them only (Solar's, else the first received), so
 * the partner does not count it twice; the others name that Ref ID in a remark.
 */

import { sql, type Kysely } from "kysely";
import type { Logger } from "pino";
import type { Env } from "@lim/config";
import { productsInPipeline } from "./lead-format.js";
import { creditexSignalBody, readSignalBody } from "./signal-body.js";
import {
  creditexMilestones,
  dealForProduct,
  dueSignals,
  type DueSignal,
  type QueuedSignal,
  type StageDeal,
} from "./stages.js";
import type { Selectable } from "kysely";
import { addPartnerSignals, type Database, type LeadDealsTable, type LeadOutcome } from "@lim/db";

export interface CreditexSignalDeps {
  db: Kysely<Database>;
  config: Env;
  log: Pick<Logger, "info" | "warn">;
  /** Queue sending of a lead's new signals. */
  queuePartnerSignals?: (leadId: string) => Promise<unknown>;
}

/** Signals with an amount: a shared deal's amount goes on one Ref ID only. */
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
  /** Staff asked to send each lead's current stage again (when nothing else is due). */
  opts: { resendCurrent?: boolean } = {},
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
      "l.product_interest as product",
      sql<string | null>`l.destination_ids->>'leadId'`.as("crmLeadId"),
    ])
    .where("l.id", "in", leadIds)
    .where("l.platform_id", "=", platformId)
    .where("l.status", "=", "delivered")
    .where("o.missing", "=", false)
    .execute();
  if (!leads.length) return 0;

  const ids = leads.map((l) => l.id);
  const dealRows = await db
    .selectFrom("lead_deals")
    .selectAll()
    .where("lead_id", "in", ids)
    .execute();
  const siblings = await submissionLeads(
    db,
    platformId,
    leads.map((l) => l.groupKey).filter((g): g is string => !!g),
  );
  const queuedRows = await db
    .selectFrom("partner_signals")
    .select(["lead_id", "signal", "signal_time", "payload"])
    .where("lead_id", "in", ids)
    .execute();

  let raised = 0;
  for (const lead of leads) {
    if (!lead.refId) continue;
    const deals = dealsOf(lead, dealRows);
    const deal = dealForProduct(lead.product, deals);
    // The Ref IDs of the submission that follow the same deal (this one included), and the one
    // that carries the amount: Solar's, else the first received.
    const sharing = deal
      ? siblings.filter(
          (x) =>
            x.groupKey === lead.groupKey &&
            x.crmLeadId === lead.crmLeadId &&
            (x.refId === lead.refId || dealForProduct(x.product, deals)?.dealId === deal.dealId),
        )
      : [];
    const amountOn =
      sharing.length > 1
        ? (sharing.find((x) => /solar/i.test(x.product ?? "")) ?? sharing[0])!.refId
        : null;
    const carriesAmount = !amountOn || amountOn === lead.refId;

    const milestones = creditexMilestones(
      {
        leadStage: lead.lead_stage,
        leadStageChangedAt: lead.lead_stage_changed_at,
        disqualificationReason: lead.disqualification_reason,
        contactedAt: lead.contacted_at,
        deal: deal && !carriesAmount ? { ...deal, quoteValue: null, saleValue: null } : deal,
      },
      now,
      config.REPORT_TIMEZONE,
    );
    const queued: QueuedSignal[] = queuedRows
      .filter((q) => q.lead_id === lead.id)
      .map((q) => ({ signal: q.signal, at: q.signal_time, ...readSignalBody(q.payload) }));
    const due = dueSignals(milestones, queued, now, config.REPORT_TIMEZONE, opts.resendCurrent);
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
          { ...d, refId, remarks: remarksFor(d, carriesAmount ? null : amountOn) },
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
  if (amountOn && WITH_AMOUNT.has(d.signal)) parts.push(`Amount tracked in ${amountOn}.`);
  return parts.length ? parts.join(" ") : null;
}

/** "Amount has been changed…", "Amount and installation date have been changed…". */
export function changedRemark(fields: string[]): string {
  const list =
    fields.length === 1 ? fields[0]! : `${fields.slice(0, -1).join(", ")} and ${fields.at(-1)}`;
  const verb = fields.length === 1 ? "has" : "have";
  return `${list.charAt(0).toUpperCase()}${list.slice(1)} ${verb} been changed since the last update.`;
}

/** Every Creditex lead of these submissions, with its product. */
async function submissionLeads(db: Kysely<Database>, platformId: string, groupKeys: string[]) {
  if (!groupKeys.length) return [];
  const rows = await db
    .selectFrom("leads")
    .select([
      "external_lead_id as refId",
      "group_key as groupKey",
      "product_interest as product",
      sql<string | null>`destination_ids->>'leadId'`.as("crmLeadId"),
    ])
    .where("platform_id", "=", platformId)
    .where("group_key", "in", [...new Set(groupKeys)])
    .orderBy("received_at")
    .orderBy("id")
    .execute();
  return rows.filter((r): r is typeof r & { refId: string } => !!r.refId);
}

type DealRow = Selectable<LeadDealsTable>;

/** The lead's deals; a lead read before deals were stored one by one uses its main deal. */
function dealsOf(lead: LeadOutcome & { id: string }, rows: DealRow[]): StageDeal[] {
  const num = (v: string | null) => (v === null ? null : Number(v));
  const own = rows.filter((r) => r.lead_id === lead.id);
  if (own.length) {
    return own.map((r) => ({
      dealId: r.deal_id,
      products: r.products,
      createdAt: r.deal_created_at,
      stage: r.stage,
      proposalSentAt: r.proposal_sent_at,
      quoteValue: num(r.quote_value),
      sold: r.sold,
      soldAt: r.sold_at,
      installedAt: r.installed_at,
      saleValue: num(r.sale_value),
      lost: r.lost,
      lostAt: r.lost_at,
      lostReason: r.lost_reason,
    }));
  }
  if (!lead.deal_id) return [];
  return [
    {
      dealId: lead.deal_id,
      products: productsInPipeline(lead.deal_pipeline),
      createdAt: lead.deal_created_at,
      stage: lead.deal_stage,
      proposalSentAt: lead.proposal_sent_at,
      quoteValue: num(lead.quote_value),
      sold: lead.sold,
      soldAt: lead.sold_at,
      installedAt: lead.installed_at,
      saleValue: num(lead.sale_value),
      lost: lead.lost,
      lostAt: lead.lost_at,
      lostReason: lead.lost_reason,
    },
  ];
}
