/**
 * Creditex status signals (API 2 of 2: us → Creditex).
 *
 * send-partner-signals job: POSTs a lead's pending status signals to the partner (Creditex), one
 * at a time, oldest first. Each goes out timed when it is first sent (the partner ignores a signal
 * older than the last one it received), always later than the lead's last one. Only HTTP 200
 * counts as received. Any other answer, or none, stops the run: the job is retried with back-off
 * and sends the same body again (same signal_time). When the retries run out the signal is marked
 * failed and staff are notified; staff can resend it.
 *
 * The signal URL is a credential: it is never logged or stored with an error.
 */

import { sql, type Kysely } from "kysely";
import type { Logger } from "pino";
import type { Env } from "@lim/config";
import { QUEUES } from "@lim/core";
import { atSendTime, PARTNER_SIGNAL_CODES, type PartnerSignalBody } from "./signal-body.js";
import { leadsWithPendingSignals, type Database } from "@lim/db";
import { notify, type Mailer } from "@lim/notify";

export interface SignalDeps {
  db: Kysely<Database>;
  config: Env;
  log: Logger;
  /** Override for tests. */
  fetchImpl?: typeof fetch;
  mailer?: Mailer | null;
}

export interface SignalJob {
  id: string;
  retryCount: number;
  data: { leadId: string };
}

/** A partner that does not answer within this many milliseconds counts as no response. */
const SEND_TIMEOUT_MS = 10_000;

export type SignalRunResult =
  | { status: "no_url" | "busy" | "done"; sent: number }
  | { status: "retry"; sent: number; error: string }
  | { status: "failed"; sent: number; error: string };

/** Sends the lead's pending signals. Throws when the job should be retried. */
export async function sendLeadSignals(deps: SignalDeps, job: SignalJob): Promise<SignalRunResult> {
  const result = await runLeadSignals(deps, job);
  if (result.status === "retry") throw new Error(`partner signal not received: ${result.error}`);
  return result;
}

async function runLeadSignals(deps: SignalDeps, job: SignalJob): Promise<SignalRunResult> {
  const { db, config, log } = deps;
  const url = config.CREDITEX_SIGNAL_URL;
  const leadId = job.data.leadId;
  if (!url) {
    log.info({ leadId }, "partner signals waiting: CREDITEX_SIGNAL_URL is not set");
    return { status: "no_url", sent: 0 };
  }
  const doFetch = deps.fetchImpl ?? fetch;

  // One sender per lead at a time, so its signals go out in order. The lock is held until every
  // pending signal is sent or one fails.
  const outcome = await db.transaction().execute(async (trx) => {
    const { rows } = await sql<{ locked: boolean }>`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${`partner-signals:${leadId}`}, 0)) AS locked
    `.execute(trx);
    if (!rows[0]?.locked) return { status: "busy", sent: 0 } as const;

    const pending = await trx
      .selectFrom("partner_signals")
      .select(["id", "ref_id", "signal", "payload", "attempts"])
      .where("lead_id", "=", leadId)
      .where("status", "=", "pending")
      .orderBy("signal_time")
      // Same time (stages noticed in one sync): in stage order.
      .orderBy(sql`array_position(${sql.val([...PARTNER_SIGNAL_CODES])}::text[], signal)`)
      .orderBy("created_at")
      .execute();

    // The last time the partner was given for this lead: each new signal goes out after it.
    const before = await trx
      .selectFrom("partner_signals")
      .select("payload")
      .where("lead_id", "=", leadId)
      .where("status", "=", "sent")
      .execute();
    let last = Math.max(0, ...before.map((b) => sentTime(b.payload)));

    let sent = 0;
    for (const s of pending) {
      // Timed now when first sent; a retry sends the same body, with its original time.
      const stored = (
        typeof s.payload === "string" ? JSON.parse(s.payload) : s.payload
      ) as PartnerSignalBody;
      const payload =
        s.attempts > 0
          ? stored
          : atSendTime(
              stored,
              new Date(Math.max(Math.floor(Date.now() / 1000) * 1000, last + 1000)),
              config.REPORT_TIMEZONE,
            );
      last = Math.max(last, sentTime(payload));
      const answer = await post(doFetch, url, payload);
      if (answer.ok) {
        await trx
          .updateTable("partner_signals")
          .set({
            status: "sent",
            payload: JSON.stringify(payload),
            attempts: sql`attempts + 1`,
            http_status: answer.httpStatus,
            last_error: null,
            sent_at: sql`now()`,
          })
          .where("id", "=", s.id)
          .execute();
        sent++;
        log.info({ leadId, refId: s.ref_id, signal: s.signal }, "partner signal sent");
        continue;
      }
      const exhausted = job.retryCount >= QUEUES.sendPartnerSignals.retryLimit;
      await trx
        .updateTable("partner_signals")
        .set({
          status: exhausted ? "failed" : "pending",
          payload: JSON.stringify(payload),
          attempts: sql`attempts + 1`,
          http_status: answer.httpStatus,
          last_error: answer.error,
        })
        .where("id", "=", s.id)
        .execute();
      log.warn(
        { leadId, refId: s.ref_id, signal: s.signal, error: answer.error, exhausted },
        "partner signal not received",
      );
      return exhausted
        ? ({ status: "failed", sent, error: answer.error, signal: s } as const)
        : ({ status: "retry", sent, error: answer.error } as const);
    }
    return { status: "done", sent } as const;
  });

  if (outcome.status === "failed") {
    const lead = await db
      .selectFrom("leads")
      .select("lead_ref")
      .where("id", "=", leadId)
      .executeTakeFirst();
    await notify(
      { db, config, ...(deps.mailer !== undefined ? { mailer: deps.mailer } : {}) },
      {
        event: "signal.failed",
        dedupeKey: `signal.failed:${outcome.signal.id}`,
        title: `Creditex signal not received: ${outcome.signal.ref_id}`,
        body:
          `The ${outcome.signal.signal} signal for Creditex lead ${outcome.signal.ref_id} was ` +
          `not received after every retry (${outcome.error}). Resend it from the lead page.`,
        link: lead ? `/leads/${lead.lead_ref}` : null,
      },
    ).catch((err: unknown) =>
      log.warn({ err: err instanceof Error ? err.message : err }, "notification failed"),
    );
    return { status: "failed", sent: outcome.sent, error: outcome.error };
  }
  return outcome;
}

async function post(
  doFetch: typeof fetch,
  url: string,
  payload: unknown,
): Promise<
  { ok: true; httpStatus: number } | { ok: false; httpStatus: number | null; error: string }
> {
  try {
    const res = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof payload === "string" ? payload : JSON.stringify(payload),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    // The body is not needed; read it so the connection is released.
    await res.arrayBuffer().catch(() => undefined);
    if (res.status === 200) return { ok: true, httpStatus: 200 };
    return { ok: false, httpStatus: res.status, error: `http_${res.status}` };
  } catch (err) {
    // Only a short code: fetch errors can quote the URL.
    const name = err instanceof Error ? err.name : "";
    const cause = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
    const error =
      name === "TimeoutError" || name === "AbortError"
        ? "timeout"
        : typeof cause === "string"
          ? `no_response_${cause.toLowerCase()}`
          : "no_response";
    return { ok: false, httpStatus: null, error };
  }
}

/** The 15-minute sweep: queue a send for every lead that still has pending signals. */
export async function sweepPendingSignals(
  deps: Pick<SignalDeps, "db" | "config" | "log">,
  queueLead: (leadId: string) => Promise<unknown>,
): Promise<number> {
  if (!deps.config.CREDITEX_SIGNAL_URL) return 0;
  const leads = await leadsWithPendingSignals(deps.db);
  for (const id of leads) await queueLead(id);
  if (leads.length) deps.log.info({ leads: leads.length }, "pending partner signals queued");
  return leads.length;
}

/** The signal_time of a stored body, in milliseconds (0 when there is none). */
function sentTime(payload: unknown): number {
  const t = Date.parse(String((payload as { signal_time?: unknown } | null)?.signal_time ?? ""));
  return Number.isFinite(t) ? t : 0;
}
