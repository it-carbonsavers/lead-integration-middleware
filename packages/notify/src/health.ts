/**
 * Hourly health checks (worker) and the worker heartbeat check (API). Each finding has a dedupe
 * key, so a problem is reported once (digests: once per hour or day), never on every run.
 *
 *   delivery.failed            leads that failed in the previous full hour (one digest)
 *   delivery.destination_down  only failed attempts in the last hour (at most every 6 hours)
 *   sync.failed                outcome sync / HubSpot import errors (daily), or the sync stopped
 *   recording.unmatched        new unmatched recording files (daily, from 8am)
 *   recording.sftp_failed      SFTP pick-up errors per source (daily)
 *   consent.overdue            leads waiting for a recording past the deadline (daily, from 8am)
 *   source.quiet               an active source sending no leads for N hours
 *   source.rejections          a source's rejection rate in the last 24 hours (daily)
 *   summary.daily / weekly     8am each day / Monday 8am (report time zone)
 *   worker.down                (API) the worker has not checked in for N minutes
 */

import { sql, type Kysely } from "kysely";
import type { Database } from "@lim/db";
import { loadRules, notify, ruleFor, type NotifyDeps } from "./dispatch.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SUMMARY_HOUR = 8;

type Deps = Omit<NotifyDeps, "rules"> & { now?: Date };

interface Local {
  date: string;
  hour: number;
  weekday: string;
}

export function localTime(d: Date, tz: string): Local {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
      weekday: "short",
    })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    weekday: parts.weekday!,
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const list = (rows: { label: string; n: number }[]) =>
  rows
    .sort((a, b) => b.n - a.n)
    .slice(0, 8)
    .map((r) => `${r.label} ${r.n}`)
    .join(", ");

export interface HealthSummary {
  raised: number;
  errors: { check: string; message: string }[];
}

export async function runHealthChecks(deps: Deps): Promise<HealthSummary> {
  const { db, config } = deps;
  const now = deps.now ?? new Date();
  const rules = await loadRules(db);
  const rule = (k: string) => ruleFor(rules, k);
  const on = (k: string) => {
    const r = rule(k);
    return r.enabled && (r.in_app || r.email) && r.roles.length > 0;
  };
  const local = localTime(now, config.REPORT_TIMEZONE);
  const morning = local.hour >= SUMMARY_HOUR;
  const summary: HealthSummary = { raised: 0, errors: [] };
  const send = async (n: Parameters<typeof notify>[1]) => {
    const r = await notify({ ...deps, rules }, n);
    if (r.status === "sent") summary.raised++;
  };
  const tz = config.REPORT_TIMEZONE;

  const checks: Record<string, () => Promise<void>> = {
    "delivery.failed": async () => {
      const end = new Date(Math.floor(now.getTime() / HOUR) * HOUR);
      const start = new Date(end.getTime() - HOUR);
      const rows = await db
        .selectFrom("leads as l")
        .innerJoin("platforms as p", "p.id", "l.platform_id")
        .select(["p.code", (eb) => eb.fn.countAll<number>().as("n")])
        .where("l.status", "in", ["failed", "dead_letter"])
        .where("l.status_changed_at", ">=", start)
        .where("l.status_changed_at", "<", end)
        .groupBy("p.code")
        .execute();
      const total = rows.reduce((s, r) => s + Number(r.n), 0);
      if (total === 0) return;
      await send({
        event: "delivery.failed",
        dedupeKey: `delivery.failed:${start.toISOString()}`,
        title: `${plural(total, "lead")} failed to deliver`,
        body: `${plural(total, "lead")} could not be delivered to HubSpot in the last hour (${list(rows.map((r) => ({ label: r.code, n: Number(r.n) })))}). Open each lead to see why, fix the cause and retry.`,
        link: "/leads?group=failed",
      });
    },

    "delivery.destination_down": async () => {
      const r = await db
        .selectFrom("delivery_attempts")
        .select([
          sql<number>`count(*) FILTER (WHERE status IN ('retryable_error','permanent_error'))::int`.as(
            "failed",
          ),
          sql<number>`count(*) FILTER (WHERE status = 'success')::int`.as("ok"),
          sql<string | null>`mode() WITHIN GROUP (ORDER BY error_code)`.as("code"),
        ])
        .where("started_at", ">", new Date(now.getTime() - HOUR))
        .executeTakeFirstOrThrow();
      const min = rule("delivery.destination_down").settings.min_failures!;
      if (r.ok > 0 || r.failed < min) return;
      const block = Math.floor(now.getTime() / (6 * HOUR));
      await send({
        event: "delivery.destination_down",
        dedupeKey: `delivery.destination_down:${block}`,
        title: "Lead deliveries to HubSpot are failing",
        body: `All ${r.failed} delivery attempts in the last hour failed${r.code ? ` (most often: ${r.code})` : ""}. HubSpot may be down or the connection may need attention. Leads are kept and retried automatically.`,
        link: "/settings",
      });
    },

    "sync.failed": async () => {
      if (!config.OUTCOME_SYNC_ENABLED) return;
      const s = await db
        .selectFrom("service_status")
        .select(["last_seen_at", "detail"])
        .where("name", "=", "outcome-sync")
        .executeTakeFirst();
      if (!s || now.getTime() - s.last_seen_at.getTime() > HOUR) {
        await send({
          event: "sync.failed",
          dedupeKey: `sync.failed:stale:${s?.last_seen_at.getTime() ?? "never"}`,
          title: "HubSpot sync has stopped",
          body: s
            ? `Lead outcomes have not been read from HubSpot for over an hour (last run ${fmtTime(s.last_seen_at, tz)}). Performance figures will be out of date until it runs again.`
            : "Lead outcomes have never been read from HubSpot in this environment.",
          link: "/settings",
        });
        return;
      }
      const d = s.detail as {
        errors?: { code: string }[];
        imported?: { platform: string; error?: string }[];
        dealsUnreadable?: string | null;
      };
      const problems = [
        ...(d.errors ?? []).map((e) => `reading outcomes failed (${e.code})`),
        ...(d.imported ?? [])
          .filter((i) => i.error)
          .map((i) => `importing ${i.platform} failed (${i.error})`),
        ...(d.dealsUnreadable ? [`deals could not be read (${d.dealsUnreadable})`] : []),
      ];
      if (problems.length === 0) return;
      await send({
        event: "sync.failed",
        dedupeKey: `sync.failed:${local.date}`,
        title: "HubSpot sync problem",
        body: `The last HubSpot sync reported: ${problems.slice(0, 5).join("; ")}. It retries every 15 minutes.`,
        link: "/settings",
      });
    },

    "recording.unmatched": async () => {
      if (!morning) return;
      const r = await db
        .selectFrom("consent_recordings")
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .where("status", "=", "unmatched")
        .where("created_at", ">", new Date(now.getTime() - DAY))
        .executeTakeFirstOrThrow();
      const n = Number(r.n);
      if (n === 0) return;
      await send({
        event: "recording.unmatched",
        dedupeKey: `recording.unmatched:${local.date}`,
        title: `${plural(n, "recording")} not matched to a lead`,
        body: `${plural(n, "recording file")} received in the last 24 hours could not be matched to a lead. Link each file to its lead from Consent Recordings.`,
        link: "/consent?tab=files&status=unmatched",
      });
    },

    "recording.sftp_failed": async () => {
      const s = await db
        .selectFrom("service_status")
        .select(["detail"])
        .where("name", "=", "recordings-scan")
        .executeTakeFirst();
      const results = (
        (s?.detail as { results?: { platform: string; error?: string }[] })?.results ?? []
      ).filter((r) => r.error);
      for (const r of results) {
        await send({
          event: "recording.sftp_failed",
          dedupeKey: `recording.sftp_failed:${r.platform}:${local.date}`,
          title: `Recordings could not be picked up for ${r.platform}`,
          body: `Picking up recording files from ${r.platform}'s SFTP folder failed (${r.error}). New recordings from this source wait until it works again.`,
          link: "/settings",
        });
      }
    },

    "consent.overdue": async () => {
      if (!morning) return;
      const r = await db
        .selectFrom("leads")
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .where("consent_status", "=", "overdue")
        .where("received_at", ">", new Date(now.getTime() - 30 * DAY))
        .executeTakeFirstOrThrow();
      const n = Number(r.n);
      if (n === 0) return;
      await send({
        event: "consent.overdue",
        dedupeKey: `consent.overdue:${local.date}`,
        title: `${plural(n, "lead")} overdue for a consent recording`,
        body: `${plural(n, "lead")} from the last 30 days are still waiting for a consent recording past the ${config.CONSENT_OVERDUE_HOURS}-hour deadline. Follow up with the lead sources.`,
        link: "/consent?view=overdue",
      });
    },

    "source.quiet": async () => {
      const hours = rule("source.quiet").settings.hours!;
      const rows = await sql<{
        code: string;
        display_name: string;
        lead_id: string;
        received_at: Date;
      }>`
        SELECT p.code, p.display_name, l.id AS lead_id, l.received_at
        FROM platforms p
        JOIN LATERAL (
          SELECT id, received_at FROM leads
          WHERE platform_id = p.id AND origin = 'api'
          ORDER BY received_at DESC LIMIT 1
        ) l ON true
        WHERE p.status = 'active'
          AND (SELECT count(*) FROM leads x WHERE x.platform_id = p.id AND x.origin = 'api'
               AND x.received_at > ${new Date(now.getTime() - 30 * DAY)}) >= 5
      `.execute(db);
      for (const r of rows.rows) {
        if (now.getTime() - new Date(r.received_at).getTime() < hours * HOUR) continue;
        await send({
          event: "source.quiet",
          dedupeKey: `source.quiet:${r.code}:${r.lead_id}`,
          title: `${r.display_name} (${r.code}) has not sent leads for ${hours} hours`,
          body: `The last lead from ${r.display_name} (${r.code}) arrived ${fmtTime(new Date(r.received_at), tz)}. Check with the provider, or its API key and access settings.`,
          link: `/sources/${r.code}`,
        });
      }
    },

    "source.rejections": async () => {
      const { percent, min_submissions: min } = rule("source.rejections").settings;
      const rows = await db
        .selectFrom("submissions as s")
        .innerJoin("platforms as p", "p.id", "s.platform_id")
        .select([
          "p.code",
          "p.display_name",
          sql<number>`count(*)::int`.as("total"),
          sql<number>`count(*) FILTER (WHERE s.outcome = 'rejected')::int`.as("rejected"),
        ])
        .where("s.received_at", ">", new Date(now.getTime() - DAY))
        .groupBy(["p.code", "p.display_name"])
        .execute();
      for (const r of rows) {
        const pct = (r.rejected * 100) / r.total;
        if (r.total < min! || pct < percent!) continue;
        await send({
          event: "source.rejections",
          dedupeKey: `source.rejections:${r.code}:${local.date}`,
          title: `${r.display_name} (${r.code}): ${Math.round(pct)}% of submissions rejected`,
          body: `${r.rejected} of ${r.total} submissions from ${r.display_name} (${r.code}) in the last 24 hours were rejected. The reasons are shown under Leads → Submissions; the provider may need to fix what they send.`,
          link: "/leads?tab=submissions",
        });
      }
    },

    "summary.daily": async () => {
      if (!morning) return;
      const day = localTime(new Date(now.getTime() - DAY), tz).date;
      const body = await summaryText(db, tz, day, day);
      await send({
        event: "summary.daily",
        dedupeKey: `summary.daily:${local.date}`,
        title: `Daily summary for ${fmtDate(day)}`,
        body,
        link: "/",
      });
    },

    "summary.weekly": async () => {
      if (!morning || local.weekday !== "Mon") return;
      const from = localTime(new Date(now.getTime() - 7 * DAY), tz).date;
      const to = localTime(new Date(now.getTime() - DAY), tz).date;
      const body = await summaryText(db, tz, from, to);
      await send({
        event: "summary.weekly",
        dedupeKey: `summary.weekly:${local.date}`,
        title: `Weekly summary, ${fmtDate(from)} to ${fmtDate(to)}`,
        body,
        link: "/reports",
      });
    },
  };

  for (const [key, run] of Object.entries(checks)) {
    if (!on(key)) continue;
    try {
      await run();
    } catch (err) {
      summary.errors.push({
        check: key,
        message: err instanceof Error ? err.message.slice(0, 200) : "failed",
      });
    }
  }
  return summary;
}

/** Leads, deliveries and recordings between two local dates (inclusive), as plain lines. */
async function summaryText(db: Kysely<Database>, tz: string, from: string, to: string) {
  const day = (col: string) => sql`(${sql.ref(col)} AT TIME ZONE ${tz})::date`;
  const leads = await db
    .selectFrom("leads as l")
    .innerJoin("platforms as p", "p.id", "l.platform_id")
    .select([
      "p.code",
      sql<number>`count(*)::int`.as("total"),
      sql<number>`count(*) FILTER (WHERE l.status = 'delivered')::int`.as("delivered"),
      sql<number>`count(*) FILTER (WHERE l.status IN ('failed','dead_letter'))::int`.as("failed"),
      sql<number>`count(*) FILTER (WHERE l.possible_duplicate_of IS NOT NULL)::int`.as("dupes"),
    ])
    .where("l.origin", "=", "api")
    .where(day("l.received_at"), ">=", sql`${from}::date`)
    .where(day("l.received_at"), "<=", sql`${to}::date`)
    .groupBy("p.code")
    .execute();
  const rejected = await db
    .selectFrom("submissions")
    .select(sql<number>`count(*)::int`.as("n"))
    .where("outcome", "=", "rejected")
    .where(day("received_at"), ">=", sql`${from}::date`)
    .where(day("received_at"), "<=", sql`${to}::date`)
    .executeTakeFirstOrThrow();
  const rec = await db
    .selectFrom("consent_recordings")
    .select([
      sql<number>`count(*)::int`.as("total"),
      sql<number>`count(*) FILTER (WHERE status = 'unmatched')::int`.as("unmatched"),
    ])
    .where(day("created_at"), ">=", sql`${from}::date`)
    .where(day("created_at"), "<=", sql`${to}::date`)
    .executeTakeFirstOrThrow();
  const sum = (k: "total" | "delivered" | "failed" | "dupes") =>
    leads.reduce((s, r) => s + Number(r[k]), 0);
  const total = sum("total");
  return [
    `Leads received: ${total}${total ? ` (${list(leads.map((r) => ({ label: r.code, n: Number(r.total) })))})` : ""}`,
    `Delivered to HubSpot: ${sum("delivered")}`,
    `Failed to deliver: ${sum("failed")}`,
    `Possible duplicates: ${sum("dupes")}`,
    `Submissions rejected: ${rejected.n}`,
    `Consent recordings received: ${rec.total}${rec.unmatched ? ` (${rec.unmatched} not matched)` : ""}`,
  ].join("\n");
}

/** API side: the worker has not checked in for the rule's number of minutes. */
export async function runWorkerCheck(deps: Deps): Promise<boolean> {
  const { db, config } = deps;
  const now = deps.now ?? new Date();
  const rules = await loadRules(db);
  const rule = ruleFor(rules, "worker.down");
  if (!rule.enabled) return false;
  const w = await db
    .selectFrom("service_status")
    .select("last_seen_at")
    .where("name", "=", "worker")
    .executeTakeFirst();
  if (!w || now.getTime() - w.last_seen_at.getTime() < rule.settings.minutes! * 60_000)
    return false;
  const r = await notify(
    { ...deps, rules },
    {
      event: "worker.down",
      dedupeKey: `worker.down:${w.last_seen_at.getTime()}`,
      title: "The background worker has stopped",
      body: `The background worker last checked in ${fmtTime(w.last_seen_at, config.REPORT_TIMEZONE)}. Until it restarts, leads are received but not delivered, and recordings are not picked up. Check the worker service in the hosting dashboard.`,
      link: "/settings",
    },
  );
  return r.status === "sent";
}

function fmtTime(d: Date, tz: string) {
  return new Intl.DateTimeFormat("en-AU", {
    timeZone: tz,
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(d);
}

function fmtDate(isoDay: string) {
  const [y, m, d] = isoDay.split("-").map(Number);
  return new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(y!, m! - 1, d!)));
}
