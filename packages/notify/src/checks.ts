/**
 * Scheduled checks (worker, hourly) that raise notifications. Each finding has a dedupe key, so
 * running the check again never repeats a notification.
 *
 *   api_key.expiring   7 days and 1 day before a key expires
 *   api_key.expired    a key expired (within the last 3 days, so old keys don't flood on start)
 *   source.no_key      an active source's last working key was revoked (within the last 3 days)
 *
 * A key is not reported when the source already has another key that covers it (it was rotated).
 */

import type { Env } from "@lim/config";
import { loadRules, notify, type NotifyDeps } from "./dispatch.js";

const DAY = 86_400_000;
const RECENT = 3 * DAY;

export interface CheckSummary {
  checked: number;
  raised: number;
}

export async function runKeyChecks(
  deps: Omit<NotifyDeps, "rules"> & { now?: Date },
): Promise<CheckSummary> {
  const { db, config } = deps;
  const now = deps.now ?? new Date();
  const rules = await loadRules(db);
  const keys = await db
    .selectFrom("platform_api_credentials as c")
    .innerJoin("platforms as p", "p.id", "c.platform_id")
    .select([
      "c.id",
      "c.key_prefix",
      "c.label",
      "c.expires_at",
      "c.revoked_at",
      "p.id as platform_id",
      "p.code",
      "p.display_name",
    ])
    .where("p.status", "=", "active")
    .execute();

  const byPlatform = new Map<string, typeof keys>();
  for (const k of keys)
    byPlatform.set(k.platform_id, [...(byPlatform.get(k.platform_id) ?? []), k]);

  const validAt = (k: (typeof keys)[number], t: number) =>
    !k.revoked_at && (!k.expires_at || k.expires_at.getTime() > t);
  const day = (d: Date) => fmtDay(d, config);
  let raised = 0;
  const send = async (n: Parameters<typeof notify>[1]) => {
    const r = await notify({ ...deps, rules }, n);
    if (r.status === "sent") raised++;
  };

  for (const list of byPlatform.values()) {
    const source = `${list[0]!.display_name} (${list[0]!.code})`;
    const link = `/sources/${list[0]!.code}`;
    for (const k of list) {
      if (k.revoked_at || !k.expires_at) continue;
      const left = k.expires_at.getTime() - now.getTime();
      const name = `key ${k.key_prefix}${k.label ? ` "${k.label}"` : ""}`;
      const others = list.filter((o) => o.id !== k.id);
      if (left > 0 && left <= 7 * DAY) {
        // Rotated already: another key stays valid for more than 7 days.
        if (others.some((o) => validAt(o, now.getTime() + 7 * DAY))) continue;
        const bucket = left <= DAY ? "1d" : "7d";
        await send({
          event: "api_key.expiring",
          dedupeKey: `api_key.expiring:${k.id}:${bucket}`,
          title: `API key for ${source} expires ${bucket === "1d" ? "tomorrow" : "in 7 days"}`,
          body: `The ${name} for ${source} expires on ${day(k.expires_at)}. Issue a new key and send it to the provider before then, or the source will stop sending leads.`,
          link,
        });
      } else if (left <= 0 && -left <= RECENT) {
        if (others.some((o) => validAt(o, now.getTime()))) continue;
        await send({
          event: "api_key.expired",
          dedupeKey: `api_key.expired:${k.id}`,
          title: `API key for ${source} has expired`,
          body: `The ${name} for ${source} expired on ${day(k.expires_at)}. The source has no other working key, so it cannot send leads until a new key is issued.`,
          link,
        });
      }
    }

    // No working key, and the most recent key to stop working was revoked (not expired).
    if (list.some((k) => validAt(k, now.getTime()))) continue;
    const ended = list
      .map((k) => ({ k, at: k.revoked_at ?? k.expires_at }))
      .filter((x): x is { k: (typeof list)[number]; at: Date } => x.at !== null)
      .sort((a, b) => b.at.getTime() - a.at.getTime())[0];
    if (!ended?.k.revoked_at || now.getTime() - ended.at.getTime() > RECENT) continue;
    await send({
      event: "source.no_key",
      dedupeKey: `source.no_key:${ended.k.id}`,
      title: `${source} has no working API key`,
      body: `The last API key for ${source} was revoked on ${day(ended.at)}. The source cannot send leads until a new key is issued, or suspend the source if it is no longer used.`,
      link,
    });
  }
  return { checked: keys.length, raised };
}

function fmtDay(d: Date, config: Env): string {
  return new Intl.DateTimeFormat("en-AU", {
    timeZone: config.REPORT_TIMEZONE,
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(d);
}
