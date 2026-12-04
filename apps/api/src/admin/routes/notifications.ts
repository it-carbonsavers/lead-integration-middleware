/**
 * Notifications.
 *   GET  /notifications                 the signed-in user's latest notifications + unread count
 *   POST /notifications/read            mark some (ids) or all as read
 *   GET/PUT /notifications/preferences  the user's own "email me" switch
 *   GET  /notification-settings         organisation rules + email status (platforms.manage)
 *   PUT  /notification-settings/:event  change one rule (audited)
 *   POST /notification-settings/test-email  send a test email to yourself (audited)
 */

import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { problems, ROLES } from "@lim/core";
import { writeAudit } from "@lim/db";
import {
  EVENT_KEYS,
  NOTIFICATION_EVENTS,
  NOTIFICATION_GROUPS,
  eventByKey,
  emailStatus,
  loadRules,
  renderEmail,
  ruleFor,
  resendMailer,
} from "@lim/notify";
import { requirePermission } from "../auth.js";
import type { AdminRouteOptions } from "./index.js";

/** Roles that can receive notifications (internal staff roles only). */
const STAFF_ROLES = Object.keys(ROLES).filter((r) => r !== "provider_viewer" && r !== "org_viewer");

export async function adminNotificationRoutes(app: FastifyInstance, opts: AdminRouteOptions) {
  const { db, config } = opts;
  const r = app.withTypeProvider<ZodTypeProvider>();
  const manage = requirePermission("platforms.manage", { internalOnly: true });

  r.get(
    "/notifications",
    {
      schema: {
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(100).default(20),
          offset: z.coerce.number().int().min(0).max(100_000).default(0),
          unread: z.enum(["true", "false"]).optional(),
          group: z.enum(NOTIFICATION_GROUPS as [string, ...string[]]).optional(),
        }),
      },
    },
    async (req) => {
      const userId = req.admin!.id;
      const { limit, offset, unread, group } = req.query;
      let list = db.selectFrom("notifications").where("user_id", "=", userId);
      if (unread === "true") list = list.where("read_at", "is", null);
      if (group) {
        const keys = NOTIFICATION_EVENTS.filter((e) => e.group === group).map((e) => e.key);
        list = list.where("event", "in", keys);
      }
      const [items, total, unreadCount] = await Promise.all([
        list
          .select(["id", "event", "title", "body", "link", "created_at", "read_at"])
          .orderBy("created_at", "desc")
          .orderBy("id", "desc")
          .limit(limit)
          .offset(offset)
          .execute(),
        list.select((eb) => eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow(),
        db
          .selectFrom("notifications")
          .select((eb) => eb.fn.countAll<number>().as("n"))
          .where("user_id", "=", userId)
          .where("read_at", "is", null)
          .executeTakeFirstOrThrow(),
      ]);
      return { items, total: Number(total.n), unread: Number(unreadCount.n) };
    },
  );

  r.post(
    "/notifications/read",
    { schema: { body: z.strictObject({ ids: z.array(z.uuid()).max(100).optional() }) } },
    async (req) => {
      let q = db
        .updateTable("notifications")
        .set({ read_at: new Date() })
        .where("user_id", "=", req.admin!.id)
        .where("read_at", "is", null);
      if (req.body.ids) {
        if (req.body.ids.length === 0) return { updated: 0 };
        q = q.where("id", "in", req.body.ids);
      }
      const res = await q.executeTakeFirst();
      return { updated: Number(res.numUpdatedRows) };
    },
  );

  r.get("/notifications/preferences", async (req) => {
    const u = await db
      .selectFrom("admin_users")
      .select("notify_email")
      .where("id", "=", req.admin!.id)
      .executeTakeFirstOrThrow();
    return { email: u.notify_email, email_configured: emailStatus(config).configured };
  });

  r.put(
    "/notifications/preferences",
    { schema: { body: z.strictObject({ email: z.boolean() }) } },
    async (req) => {
      await db
        .updateTable("admin_users")
        .set({ notify_email: req.body.email })
        .where("id", "=", req.admin!.id)
        .execute();
      return { email: req.body.email };
    },
  );

  r.get("/notification-settings", { preHandler: manage }, async () => {
    const rules = await loadRules(db);
    const last = await db
      .selectFrom("notification_log")
      .select(["event", "created_at", "recipients", "emailed", "email_error"])
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirst();
    return {
      email: { ...emailStatus(config), admin_url: config.ADMIN_PUBLIC_URL ?? null },
      roles: STAFF_ROLES,
      groups: NOTIFICATION_GROUPS,
      events: NOTIFICATION_EVENTS.map((e) => {
        const rule = ruleFor(rules, e.key);
        return {
          key: e.key,
          label: e.label,
          description: e.description,
          group: e.group,
          enabled: rule.enabled,
          in_app: rule.in_app,
          email: rule.email,
          roles: rule.roles,
          options: e.options ?? [],
          settings: rule.settings,
        };
      }),
      last_sent: last ?? null,
    };
  });

  r.put(
    "/notification-settings/:event",
    {
      preHandler: manage,
      schema: {
        params: z.object({ event: z.enum(EVENT_KEYS as [string, ...string[]]) }),
        body: z.strictObject({
          enabled: z.boolean(),
          in_app: z.boolean(),
          email: z.boolean(),
          roles: z.array(z.enum(STAFF_ROLES as [string, ...string[]])).max(10),
          settings: z.record(z.string(), z.number()).optional(),
        }),
      },
    },
    async (req) => {
      // Only the event's own thresholds, each within its allowed range.
      const settings: Record<string, number> = {};
      for (const o of eventByKey(req.params.event)?.options ?? []) {
        const v = req.body.settings?.[o.key];
        if (v === undefined) continue;
        if (!Number.isInteger(v) || v < o.min || v > o.max)
          throw problems.validation([{ path: `settings.${o.key}`, code: "out_of_range" }]);
        settings[o.key] = v;
      }
      const rule = {
        enabled: req.body.enabled,
        in_app: req.body.in_app,
        email: req.body.email,
        roles: [...new Set(req.body.roles)],
      };
      await db
        .insertInto("notification_rules")
        .values({
          event: req.params.event,
          ...rule,
          settings: JSON.stringify(settings),
          updated_by: req.admin!.id,
        })
        .onConflict((oc) =>
          oc.column("event").doUpdateSet({
            ...rule,
            settings: JSON.stringify(settings),
            updated_by: req.admin!.id,
            updated_at: new Date(),
          }),
        )
        .execute();
      await writeAudit(db, {
        actorType: "admin",
        actorId: req.admin!.id,
        actorLabel: req.admin!.email,
        action: "notification.rule_updated",
        targetType: "notification_rule",
        targetId: req.params.event,
        requestId: req.id,
        ip: req.ip,
        detail: { ...rule, settings },
      });
      return { event: req.params.event, ...rule, settings };
    },
  );

  r.post("/notification-settings/test-email", { preHandler: manage }, async (req) => {
    const mailer = resendMailer(config);
    if (!mailer) throw problems.conflict("Email is not set up yet.");
    const message = renderEmail(
      {
        title: "Test email from Lead Integration",
        body: "If you can read this, email notifications are working. Administrators will get emails like this when something needs attention, such as an API key about to expire or leads that could not be delivered.",
        url: config.ADMIN_PUBLIC_URL ? `${config.ADMIN_PUBLIC_URL}/settings/notifications` : null,
      },
      config,
    );
    let ok = true;
    let reason: string | undefined;
    try {
      await mailer.send({ to: req.admin!.email, ...message });
    } catch (err) {
      ok = false;
      reason = err instanceof Error ? err.message.slice(0, 200) : "send failed";
    }
    await writeAudit(db, {
      actorType: "admin",
      actorId: req.admin!.id,
      actorLabel: req.admin!.email,
      action: "notification.test_email",
      requestId: req.id,
      ip: req.ip,
      detail: { ok },
    });
    return ok ? { ok, to: req.admin!.email } : { ok, error: reason };
  });
}
