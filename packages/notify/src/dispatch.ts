/**
 * Raising a notification: look up the event's rule, find the staff users whose roles receive
 * it, create their in-app notifications and email those who have email on.
 * Each notification has a dedupe key, so the same event only ever notifies once.
 */

import { sql, type Kysely } from "kysely";
import type { Env } from "@lim/config";
import type { Database } from "@lim/db";
import { eventByKey } from "./events.js";
import { resendMailer, type Mailer } from "./mailer.js";
import { renderEmail } from "./template.js";

export interface NotificationInput {
  event: string;
  /** Unique per occurrence, e.g. "api_key.expiring:<id>:7d". */
  dedupeKey: string;
  title: string;
  body: string;
  /** Admin path, e.g. /sources/ABC01 */
  link?: string | null;
  /** The person who did it (not told about their own action). */
  excludeUserId?: string | null;
}

export interface Rule {
  event: string;
  enabled: boolean;
  in_app: boolean;
  email: boolean;
  roles: string[];
  /** Thresholds with the event's defaults filled in. */
  settings: Record<string, number>;
}

type StoredRule = Omit<Rule, "settings"> & { settings: Record<string, unknown> };

export async function loadRules(db: Kysely<Database>): Promise<Map<string, StoredRule>> {
  const rows = await db
    .selectFrom("notification_rules")
    .select(["event", "enabled", "in_app", "email", "roles", "settings"])
    .execute();
  return new Map(rows.map((r) => [r.event, r]));
}

export function ruleFor(rules: Map<string, StoredRule>, event: string): Rule {
  const def = eventByKey(event);
  const stored = rules.get(event);
  const settings: Record<string, number> = {};
  for (const o of def?.options ?? []) {
    const v = Number(stored?.settings[o.key]);
    settings[o.key] = Number.isFinite(v) && v >= o.min && v <= o.max ? v : o.default;
  }
  if (stored) return { ...stored, settings };
  return {
    event,
    enabled: def?.defaultEnabled ?? true,
    in_app: true,
    email: def?.defaultEmail ?? true,
    roles: def?.defaultRoles ?? ["super_admin", "admin"],
    settings,
  };
}

/** Active internal staff (not provider portal users) holding any of the roles. */
export async function recipientsFor(db: Kysely<Database>, roles: string[]) {
  if (roles.length === 0) return [];
  return db
    .selectFrom("admin_users as u")
    .select(["u.id", "u.email", "u.notify_email"])
    .where("u.status", "=", "active")
    .where("u.platform_id", "is", null)
    .where("u.organisation_id", "is", null)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("admin_user_roles as r")
          .select(sql`1`.as("x"))
          .whereRef("r.user_id", "=", "u.id")
          .where("r.role_code", "in", roles),
      ),
    )
    .execute();
}

export interface NotifyDeps {
  db: Kysely<Database>;
  config: Env;
  mailer?: Mailer | null;
  rules?: Map<string, StoredRule>;
}

export type NotifyResult =
  | { status: "duplicate" | "disabled" }
  | { status: "sent"; recipients: number; emailed: number; emailError?: string };

export async function notify(deps: NotifyDeps, n: NotificationInput): Promise<NotifyResult> {
  const { db, config } = deps;
  const rule = ruleFor(deps.rules ?? (await loadRules(db)), n.event);
  if (!rule.enabled || (!rule.in_app && !rule.email)) return { status: "disabled" };

  // Claim the dedupe key first: if another run already raised this, stop here.
  const claimed = await db
    .insertInto("notification_log")
    .values({ dedupe_key: n.dedupeKey, event: n.event })
    .onConflict((oc) => oc.column("dedupe_key").doNothing())
    .returning("dedupe_key")
    .executeTakeFirst();
  if (!claimed) return { status: "duplicate" };

  const users = (await recipientsFor(db, rule.roles)).filter((u) => u.id !== n.excludeUserId);
  if (rule.in_app && users.length > 0) {
    await db
      .insertInto("notifications")
      .values(
        users.map((u) => ({
          user_id: u.id,
          event: n.event,
          title: n.title,
          body: n.body,
          link: n.link ?? null,
        })),
      )
      .execute();
  }

  let emailed = 0;
  let emailError: string | undefined;
  const mailer = deps.mailer === undefined ? resendMailer(config) : deps.mailer;
  if (rule.email && mailer) {
    const url = n.link && config.ADMIN_PUBLIC_URL ? `${config.ADMIN_PUBLIC_URL}${n.link}` : null;
    const message = renderEmail({ event: n.event, title: n.title, body: n.body, url }, config);
    for (const u of users.filter((x) => x.notify_email)) {
      try {
        await mailer.send({ to: u.email, ...message });
        emailed++;
      } catch (err) {
        // Keep the reason short and free of addresses or credentials.
        emailError = err instanceof Error ? err.message.slice(0, 200) : "send failed";
      }
    }
  }

  await db
    .updateTable("notification_log")
    .set({ recipients: users.length, emailed, email_error: emailError ?? null })
    .where("dedupe_key", "=", n.dedupeKey)
    .execute();
  return {
    status: "sent",
    recipients: users.length,
    emailed,
    ...(emailError ? { emailError } : {}),
  };
}

/**
 * For events raised inside a request (sign-in lockout, user changes): send without making the
 * request wait for email, and never fail the request because of a notification.
 */
export function notifyInBackground(
  deps: NotifyDeps,
  n: NotificationInput,
  onError: (err: unknown) => void,
): void {
  void notify(deps, n).catch(onError);
}
