/**
 * The partner signal outbox (see migration 0022). Rows are added in the same transaction as the
 * change that raises them, and sent in order by the send-partner-signals job.
 */

import { sql, type Kysely, type Transaction } from "kysely";
import type { Database, PartnerSignalsTable } from "../schema.js";

export interface NewPartnerSignal {
  leadId: string;
  refId: string;
  signal: PartnerSignalsTable["signal"];
  signalTime: Date;
  /** The exact JSON body to send. */
  payload: object;
}

export async function addPartnerSignals(
  db: Kysely<Database> | Transaction<Database>,
  signals: NewPartnerSignal[],
): Promise<void> {
  if (!signals.length) return;
  await db
    .insertInto("partner_signals")
    .values(
      signals.map((s) => ({
        lead_id: s.leadId,
        ref_id: s.refId,
        signal: s.signal,
        signal_time: s.signalTime,
        payload: JSON.stringify(s.payload),
      })),
    )
    .execute();
}

/** Leads with signals still waiting to be sent, oldest first. */
export async function leadsWithPendingSignals(
  db: Kysely<Database>,
  limit = 500,
): Promise<string[]> {
  const rows = await db
    .selectFrom("partner_signals")
    .select("lead_id")
    .where("status", "=", "pending")
    .groupBy("lead_id")
    .orderBy(sql`min(created_at)`)
    .limit(limit)
    .execute();
  return rows.map((r) => r.lead_id);
}
