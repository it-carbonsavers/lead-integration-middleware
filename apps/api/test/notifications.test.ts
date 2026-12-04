import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDestination,
  createOrganisation,
  createPlatform,
  issueApiCredential,
  type Actor,
} from "@lim/db";
import type { PgBoss } from "@lim/jobs";
import {
  emailStatus,
  resendMailer,
  localTime,
  renderEmail,
  runHealthChecks,
  runKeyChecks,
  runWorkerCheck,
  type EmailMessage,
  type Mailer,
} from "@lim/notify";
import { testConfig } from "../../../test/helpers.js";
import { buildApp } from "../src/app.js";
import { hashPassword } from "../src/admin/auth.js";
import { createTestDatabase, startTestBoss, type TestDatabase } from "../../../test/helpers.js";

const actor: Actor = { type: "system", label: "test" };
const PW = "correct horse battery staple";
const DAY = 86_400_000;
let t: TestDatabase;
let app: FastifyInstance;
let boss: PgBoss;
let orgId: string;
const sent: EmailMessage[] = [];
const mailer: Mailer = { send: async (m) => void sent.push(m) };

async function createUser(email: string, roles: string[], notifyEmail = true) {
  const u = await t.db
    .insertInto("admin_users")
    .values({
      email,
      name: email,
      auth_provider: "local",
      password_hash: await hashPassword(PW),
      status: "active",
      notify_email: notifyEmail,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await t.db
    .insertInto("admin_user_roles")
    .values(roles.map((role_code) => ({ user_id: u.id, role_code })))
    .execute();
  return u.id;
}

const cookieOf = (res: LightMyRequestResponse) => {
  const c = res.cookies.find((x) => x.name === "lim_admin_session");
  return c ? `lim_admin_session=${c.value}` : "";
};

async function as(email: string) {
  const res = await app.inject({
    method: "POST",
    url: "/admin/v1/auth/login",
    headers: { "x-lim-admin": "1" },
    payload: { email, password: PW },
  });
  const cookie = cookieOf(res);
  const call = (method: "GET" | "POST" | "PUT", url: string, payload?: object) =>
    app.inject({
      method,
      url: `/admin/v1${url}`,
      headers: { cookie, ...(method === "GET" ? {} : { "x-lim-admin": "1" }) },
      ...(payload ? { payload } : {}),
    });
  return {
    get: (url: string) => call("GET", url),
    post: (url: string, payload?: object) => call("POST", url, payload),
    put: (url: string, payload: object) => call("PUT", url, payload),
  };
}

async function source(code: string) {
  return createPlatform(
    t.db,
    { organisationId: orgId, code, displayName: `Source ${code}` },
    actor,
  );
}
const key = (platformId: string, expiresAt: Date | null) =>
  issueApiCredential(t.db, { platformId, envTag: "test", expiresAt }, actor);
const check = (now?: Date) =>
  runKeyChecks({ db: t.db, config: t.config, mailer, ...(now ? { now } : {}) });
const inbox = (userId: string) =>
  t.db.selectFrom("notifications").selectAll().where("user_id", "=", userId).execute();

let superId: string;
let adminId: string;
let mutedId: string;
let operatorId: string;

beforeAll(async () => {
  t = await createTestDatabase({ config: { ADMIN_LOGIN_RATE_PER_MIN: "1000" } });
  boss = await startTestBoss(t);
  app = await buildApp({ config: t.config, db: t.db, boss, logger: false });
  await app.ready();
  orgId = (await createOrganisation(t.db, { name: "Org", slug: "org" }, actor)).id;
  superId = await createUser("super@example.test", ["super_admin"]);
  adminId = await createUser("admin@example.test", ["admin"]);
  mutedId = await createUser("muted@example.test", ["admin"], false);
  operatorId = await createUser("operator@example.test", ["operator"]);
});

afterAll(async () => {
  await app?.close();
  await boss?.stop({ graceful: false });
  await t?.destroy();
});

describe("API key notifications", () => {
  it("warns administrators 7 days and 1 day before a key expires, once each", async () => {
    const p = await source("EXP01");
    await key(p.id, new Date(Date.now() + 6 * DAY));
    sent.length = 0;

    expect((await check()).raised).toBe(1);
    expect((await check()).raised).toBe(0); // dedupe: the same warning never repeats

    const mine = await inbox(adminId);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.title).toContain("expires in 7 days");
    expect(mine[0]!.link).toBe("/sources/EXP01");
    expect(await inbox(superId)).toHaveLength(1);
    expect(await inbox(operatorId)).toHaveLength(0);
    // Emailed to admins who have email on (not the one who turned it off).
    expect(sent.map((m) => m.to).sort()).toEqual(["admin@example.test", "super@example.test"]);
    expect(await inbox(mutedId)).toHaveLength(1);

    expect((await check(new Date(Date.now() + 5.5 * DAY))).raised).toBe(1);
    expect((await inbox(adminId)).some((n) => n.title.includes("tomorrow"))).toBe(true);
  });

  it("reports an expired key, but not when the source already has a new key", async () => {
    const p = await source("EXP02");
    await key(p.id, new Date(Date.now() + 2 * DAY));
    const later = new Date(Date.now() + 2.5 * DAY);
    await check(later);
    const before = (await inbox(adminId)).filter((n) => n.event === "api_key.expired").length;
    await check(later);
    const expired = (await inbox(adminId)).filter((n) => n.event === "api_key.expired");
    expect(expired.length).toBe(before);
    expect(expired.some((n) => n.title.includes("EXP02"))).toBe(true);

    const rotated = await source("EXP03");
    await key(rotated.id, new Date(Date.now() + 3 * DAY));
    await key(rotated.id, null);
    await check();
    await check(new Date(Date.now() + 4 * DAY));
    expect((await inbox(adminId)).some((n) => n.title.includes("EXP03"))).toBe(false);
  });

  it("reports an active source whose last key was revoked", async () => {
    const p = await source("REV01");
    const k = await key(p.id, null);
    await t.db
      .updateTable("platform_api_credentials")
      .set({ revoked_at: new Date() })
      .where("key_prefix", "=", k.prefix)
      .execute();
    await check();
    const n = (await inbox(adminId)).filter((x) => x.event === "source.no_key");
    expect(n.map((x) => x.title)).toContain("Source REV01 (REV01) has no working API key");
  });
});

describe("notification API", () => {
  it("lists my notifications and marks them read", async () => {
    const admin = await as("admin@example.test");
    const list = await admin.get("/notifications");
    expect(list.statusCode).toBe(200);
    expect(list.json().unread).toBeGreaterThan(0);
    const id = list.json().items[0].id;
    expect((await admin.post("/notifications/read", { ids: [id] })).json().updated).toBe(1);
    await admin.post("/notifications/read", {});
    expect((await admin.get("/notifications")).json().unread).toBe(0);
    // Another user's notifications are untouched.
    expect((await inbox(superId)).every((n) => n.read_at === null)).toBe(true);
  });

  it("filters my notifications by unread and type, with paging", async () => {
    const sup = await as("super@example.test");
    const all = (await sup.get("/notifications?limit=1")).json();
    expect(all.items).toHaveLength(1);
    expect(all.total).toBeGreaterThan(1);
    const unread = (await sup.get("/notifications?unread=true&limit=100")).json();
    expect(unread.items.every((n: { read_at: string | null }) => n.read_at === null)).toBe(true);
    expect(unread.total).toBe(unread.unread);
    const keys = (await sup.get("/notifications?group=Keys%20and%20access&limit=100")).json();
    expect(keys.items.length).toBeGreaterThan(0);
    expect(
      keys.items.every(
        (n: { event: string }) =>
          n.event.startsWith("api_key") || n.event.startsWith("source.no_key"),
      ),
    ).toBe(true);
    const page2 = (await sup.get("/notifications?limit=1&offset=1")).json();
    expect(page2.items[0].id).not.toBe(all.items[0].id);
    expect((await sup.get("/notifications?group=Nope")).statusCode).toBe(422);
  });

  it("saves my email preference", async () => {
    const op = await as("operator@example.test");
    expect((await op.get("/notifications/preferences")).json()).toMatchObject({
      email: true,
      email_configured: false,
    });
    await op.put("/notifications/preferences", { email: false });
    expect((await op.get("/notifications/preferences")).json().email).toBe(false);
  });

  it("lets administrators change who receives an event, audited", async () => {
    const admin = await as("admin@example.test");
    const s = await admin.get("/notification-settings");
    expect(s.statusCode).toBe(200);
    expect(s.json().email.configured).toBe(false);
    expect(
      s.json().events.find((e: { key: string }) => e.key === "api_key.expiring"),
    ).toMatchObject({ enabled: true, email: true, roles: ["super_admin", "admin"] });

    const put = await admin.put("/notification-settings/api_key.expiring", {
      enabled: true,
      in_app: true,
      email: false,
      roles: ["operator"],
    });
    expect(put.statusCode).toBe(200);
    const audit = await t.db
      .selectFrom("audit_log")
      .select("target_id")
      .where("action", "=", "notification.rule_updated")
      .execute();
    expect(audit.map((a) => a.target_id)).toContain("api_key.expiring");

    const p = await source("EXP04");
    await key(p.id, new Date(Date.now() + 5 * DAY));
    sent.length = 0;
    await check();
    expect((await inbox(operatorId)).some((n) => n.title.includes("EXP04"))).toBe(true);
    expect((await inbox(adminId)).some((n) => n.title.includes("EXP04"))).toBe(false);
    expect(sent).toHaveLength(0); // email turned off for this event

    expect(
      (
        await admin.put("/notification-settings/nope", {
          enabled: true,
          in_app: true,
          email: true,
          roles: [],
        })
      ).statusCode,
    ).toBe(422);
    expect((await admin.post("/notification-settings/test-email")).statusCode).toBe(409);
  });

  it("keeps notification settings from users without platform management", async () => {
    const op = await as("operator@example.test");
    expect((await op.get("/notification-settings")).statusCode).toBe(403);
  });
});

describe("phase 2 and 3 notifications", () => {
  const HOUR = 3_600_000;
  const health = (now = new Date()) => runHealthChecks({ db: t.db, config: t.config, mailer, now });
  const events = async (userId: string, event: string) =>
    (await inbox(userId)).filter((n) => n.event === event);
  let platformId: string;
  let token: string;
  let n = 0;

  const submit = async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/leads",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        schema_version: "1",
        external_lead_id: `NTF-${n++}-${Math.random().toString(36).slice(2, 8)}`,
        transferred_at: new Date(Date.now() - HOUR).toISOString(),
        customer: { first_name: "Test", last_name: "Lead", phone: "0491 570 006" },
        agent: { external_id: "AG-1" },
        consent: { verbal_consent: true },
      },
    });
    expect(res.statusCode).toBe(202);
    return res.json().lead_ref as string;
  };

  beforeAll(async () => {
    await createDestination(
      t.db,
      { type: "mock", name: "Mock", isDefault: true, config: {}, credentialRef: "NONE_REQUIRED" },
      actor,
    );
    const p = await source("HLT01");
    platformId = p.id;
    token = (await key(p.id, null)).token;
  });

  it("sends one digest per hour of failed deliveries", async () => {
    const ref = await submit();
    const now = new Date();
    const prevHour = new Date(Math.floor(now.getTime() / HOUR) * HOUR - HOUR / 2);
    await t.db
      .updateTable("leads")
      .set({ status: "failed", status_changed_at: prevHour })
      .where("lead_ref", "=", ref)
      .execute();
    await health(now);
    await health(now);
    const got = await events(operatorId, "delivery.failed");
    expect(got).toHaveLength(1);
    expect(got[0]!.title).toBe("1 lead failed to deliver");
    expect(got[0]!.body).toContain("HLT01 1");
  });

  it("warns when every delivery attempt in the last hour failed", async () => {
    const lead = await t.db
      .selectFrom("leads")
      .select(["id", "destination_id"])
      .where("platform_id", "=", platformId)
      .executeTakeFirstOrThrow();
    const dest = await t.db.selectFrom("destinations").select("id").executeTakeFirstOrThrow();
    await t.db
      .insertInto("delivery_attempts")
      .values(
        Array.from({ length: 5 }, (_, i) => ({
          lead_id: lead.id,
          destination_id: dest.id,
          attempt_no: i + 1,
          status: "retryable_error" as const,
          step_results: "{}",
          error_code: "destination_unavailable",
        })),
      )
      .execute();
    await health();
    const got = await events(adminId, "delivery.destination_down");
    expect(got).toHaveLength(1);
    expect(got[0]!.body).toContain("destination_unavailable");
  });

  it("reports a source that has gone quiet, and a high rejection rate", async () => {
    for (let i = 0; i < 5; i++) await submit();
    await sql`UPDATE leads SET received_at = now() - interval '30 hours' WHERE platform_id = ${platformId}`.execute(
      t.db,
    );
    await t.db
      .insertInto("submissions")
      .values(
        Array.from({ length: 10 }, (_, i) => ({
          platform_id: platformId,
          request_id: `req-rej-${i}`,
          outcome: i < 4 ? ("rejected" as const) : ("accepted" as const),
          http_status: i < 4 ? 422 : 202,
        })),
      )
      .execute();
    await health();
    await health();
    const quiet = await events(adminId, "source.quiet");
    expect(quiet.map((x) => x.title)).toContain(
      "Source HLT01 (HLT01) has not sent leads for 24 hours",
    );
    expect(quiet).toHaveLength(1);
    const rej = await events(adminId, "source.rejections");
    expect(rej).toHaveLength(1);
    expect(rej[0]!.body).toMatch(/\d+ of \d+ submissions/);
  });

  it("uses the thresholds admins set", async () => {
    const admin = await as("admin@example.test");
    const bad = await admin.put("/notification-settings/source.quiet", {
      enabled: true,
      in_app: true,
      email: true,
      roles: ["admin"],
      settings: { hours: 0 },
    });
    expect(bad.statusCode).toBe(422);
    const ok = await admin.put("/notification-settings/source.quiet", {
      enabled: true,
      in_app: true,
      email: true,
      roles: ["admin"],
      settings: { hours: 48, ignored: 3 },
    });
    expect(ok.json().settings).toEqual({ hours: 48 });
    const s = (await admin.get("/notification-settings")).json();
    const quiet = s.events.find((e: { key: string }) => e.key === "source.quiet");
    expect(quiet.settings).toEqual({ hours: 48 });
    expect(quiet.options[0].key).toBe("hours");
    expect(s.events.find((e: { key: string }) => e.key === "summary.daily").enabled).toBe(false);
  });

  it("sends the daily summary at 8am and the weekly one on Monday", async () => {
    await t.db
      .insertInto("notification_rules")
      .values({
        event: "summary.daily",
        enabled: true,
        in_app: true,
        email: true,
        roles: ["admin"],
      })
      .execute();
    // A Monday, 9:30am in the report time zone.
    let monday = new Date(Date.now() + 7 * DAY);
    while (localTime(monday, t.config.REPORT_TIMEZONE).hour !== 9)
      monday = new Date(monday.getTime() + HOUR);
    while (localTime(monday, t.config.REPORT_TIMEZONE).weekday !== "Mon")
      monday = new Date(monday.getTime() + DAY);
    const early = new Date(monday.getTime() - 3 * HOUR);
    await health(early);
    expect(await events(adminId, "summary.daily")).toHaveLength(0);
    await health(monday);
    await health(monday);
    const daily = await events(adminId, "summary.daily");
    expect(daily).toHaveLength(1);
    expect(daily[0]!.body).toContain("Leads received:");
    expect(await events(adminId, "summary.weekly")).toHaveLength(1);
  });

  it("the API reports a worker that stopped checking in, once", async () => {
    await t.db
      .insertInto("service_status")
      .values({ name: "worker", last_seen_at: new Date(Date.now() - 20 * 60_000) })
      .onConflict((oc) =>
        oc.column("name").doUpdateSet({ last_seen_at: new Date(Date.now() - 20 * 60_000) }),
      )
      .execute();
    expect(await runWorkerCheck({ db: t.db, config: t.config, mailer })).toBe(true);
    expect(await runWorkerCheck({ db: t.db, config: t.config, mailer })).toBe(false);
    expect(await events(adminId, "worker.down")).toHaveLength(1);
  });

  it("tells super admins about a locked account and new users, but not the person who did it", async () => {
    const super2 = await createUser("super2@example.test", ["super_admin"]);
    await createUser("victim@example.test", ["analyst"]);
    for (let i = 0; i < t.config.ADMIN_LOCKOUT_THRESHOLD; i++)
      await app.inject({
        method: "POST",
        url: "/admin/v1/auth/login",
        headers: { "x-lim-admin": "1" },
        payload: { email: "victim@example.test", password: "wrong password here" },
      });
    const boss1 = await as("super@example.test");
    const created = await boss1.post("/users", {
      email: "new.user@example.test",
      name: "New User",
      roles: ["analyst"],
    });
    expect(created.statusCode).toBe(201);
    await new Promise((r) => setTimeout(r, 300)); // sent in the background
    expect((await events(superId, "account.locked")).map((x) => x.title)).toContain(
      "Account locked: victim@example.test",
    );
    expect(await events(adminId, "account.locked")).toHaveLength(0);
    expect(await events(super2, "user.created")).toHaveLength(1);
    expect(await events(superId, "user.created")).toHaveLength(0);
  });

  it("counts email as set up only once the Resend key is added", () => {
    const base = { EMAIL_FROM: "Lead Integration <n@example.test>" };
    expect(emailStatus(testConfig(t.url, base))).toMatchObject({
      configured: false,
      missing_key: true,
    });
    expect(
      emailStatus(testConfig(t.url, { ...base, RESEND_API_KEY: "re_test_only" })).configured,
    ).toBe(true);
  });

  it("sends through the Resend API and reports Resend's reason when it fails", async () => {
    const config = testConfig(t.url, {
      EMAIL_FROM: "Lead Integration <n@example.test>",
      RESEND_API_KEY: "re_test_only",
    });
    const calls: { url: string; init: RequestInit }[] = [];
    let status = 200;
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return status === 200
        ? new Response(JSON.stringify({ id: "email-1" }), { status })
        : new Response(JSON.stringify({ message: "The domain is not verified." }), { status });
    }) as unknown as typeof fetch;
    const mailer = resendMailer(config, fake, "https://resend.fake/emails")!;
    await mailer.send({ to: "a@example.test", subject: "Hi", text: "t", html: "<p>h</p>" });
    expect(calls[0]!.url).toBe("https://resend.fake/emails");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(
      "Bearer re_test_only",
    );
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      from: "Lead Integration <n@example.test>",
      to: ["a@example.test"],
      subject: "Hi",
      text: "t",
      html: "<p>h</p>",
    });
    status = 403;
    await expect(
      mailer.send({ to: "a@example.test", subject: "Hi", text: "t", html: "h" }),
    ).rejects.toThrow("Resend returned 403: The domain is not verified.");
    expect(resendMailer(testConfig(t.url, { EMAIL_FROM: "x@example.test" }))).toBeNull();
  });
});

describe("email template", () => {
  const cfg = { ADMIN_PUBLIC_URL: "https://admin.example.test", APP_ENV: "production" as const };

  it("is branded, labelled by urgency and links to the right page", () => {
    const m = renderEmail(
      {
        event: "worker.down",
        title: "The background worker has stopped",
        body: "It last checked in <10 minutes> ago & more",
        url: "https://admin.example.test/settings",
      },
      cfg,
    );
    expect(m.subject).toBe("The background worker has stopped");
    expect(m.html).toContain("https://admin.example.test/brand/logo-primary.png");
    expect(m.html).toContain("Action needed");
    expect(m.html).toContain('href="https://admin.example.test/settings"');
    expect(m.html).toContain("https://admin.example.test/account");
    expect(m.html).toContain("&#60;10 minutes&#62;"); // escaped, never raw HTML
    expect(m.text).toContain("Open in Lead Integration: https://admin.example.test/settings");
  });

  it("shows summaries as a table and marks test environments", () => {
    const m = renderEmail(
      {
        event: "summary.daily",
        title: "Daily summary",
        body: "Leads received: 5\nFailed to deliver: 1",
      },
      { ...cfg, APP_ENV: "staging" },
    );
    expect(m.subject).toBe("[TEST] Daily summary");
    expect(m.html).toContain("For your information");
    expect(m.html).toMatch(/<td[^>]*>Leads received<\/td>/);
    expect(m.html).toContain("Test environment");
  });

  it("falls back to the name when there is no admin address", () => {
    const m = renderEmail({ title: "Hello", body: "Text" }, { APP_ENV: "production" });
    expect(m.html).not.toContain("<img");
    expect(m.html).toContain("carbon savers");
  });
});
