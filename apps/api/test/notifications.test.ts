import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOrganisation, createPlatform, issueApiCredential, type Actor } from "@lim/db";
import type { PgBoss } from "@lim/jobs";
import { runKeyChecks, type EmailMessage, type Mailer } from "@lim/notify";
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
