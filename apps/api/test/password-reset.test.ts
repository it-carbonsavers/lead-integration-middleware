import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgBoss } from "@lim/jobs";
import type { EmailMessage, Mailer } from "@lim/notify";
import { buildApp } from "../src/app.js";
import { hashPassword } from "../src/admin/auth.js";
import { createTestDatabase, startTestBoss, type TestDatabase } from "../../../test/helpers.js";

const OLD = "the old password here";
const NEW = "a brand new long password";
let t: TestDatabase;
let app: FastifyInstance;
let boss: PgBoss;
let userId: string;
const sent: EmailMessage[] = [];
const mailer: Mailer = { send: async (m) => void sent.push(m) };

const post = (url: string, payload: object) =>
  app.inject({ method: "POST", url: `/admin/v1${url}`, headers: { "x-lim-admin": "1" }, payload });
const login = (password: string) => post("/auth/login", { email: "user@example.test", password });
const forgot = (email: string) => post("/auth/forgot-password", { email });
const reset = (token: string, new_password: string) =>
  post("/auth/reset-password", { token, new_password });
const flush = () => new Promise((r) => setTimeout(r, 20));
/** The token from the last email's link. */
const lastToken = () => /token=([A-Za-z0-9_-]+)/.exec(sent.at(-1)!.text)![1]!;

beforeAll(async () => {
  t = await createTestDatabase({
    config: { ADMIN_LOGIN_RATE_PER_MIN: "1000", ADMIN_PUBLIC_URL: "https://portal.example.test" },
  });
  boss = await startTestBoss(t);
  app = await buildApp({ config: t.config, db: t.db, boss, logger: false, mailer });
  await app.ready();
  userId = (
    await t.db
      .insertInto("admin_users")
      .values({
        email: "user@example.test",
        name: "Sam",
        auth_provider: "local",
        password_hash: await hashPassword(OLD),
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
  await t.db
    .insertInto("admin_user_roles")
    .values({ user_id: userId, role_code: "admin" })
    .execute();
});

afterAll(async () => {
  await app?.close();
  await boss?.stop({ graceful: false });
  await t?.destroy();
});

beforeEach(async () => {
  sent.length = 0;
  await t.db.deleteFrom("password_reset_tokens").execute();
  await t.db
    .updateTable("admin_users")
    .set({ password_hash: await hashPassword(OLD), status: "active", locked_until: null })
    .where("id", "=", userId)
    .execute();
});

describe("forgot password", () => {
  it("emails a link to a known account and gives the same answer for an unknown one", async () => {
    const known = await forgot("USER@example.test");
    await flush();
    const unknown = await forgot("nobody@example.test");
    await flush();
    expect(known.statusCode).toBe(200);
    expect(unknown.statusCode).toBe(200);
    expect(known.json()).toEqual(unknown.json());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("user@example.test");
    expect(sent[0]!.text).toContain("https://portal.example.test/reset-password?token=");
    expect(sent[0]!.html).not.toContain("Turn off emails");
    // Only a hash of the token is stored.
    const rows = await t.db.selectFrom("password_reset_tokens").selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id_hash.toString("base64url")).not.toBe(lastToken());
  });

  it("sends nothing to a disabled account", async () => {
    await t.db
      .updateTable("admin_users")
      .set({ status: "disabled" })
      .where("id", "=", userId)
      .execute();
    await forgot("user@example.test");
    await flush();
    expect(sent).toHaveLength(0);
  });

  it("sets the new password once, unlocks the account and ends sessions", async () => {
    const session = (await login(OLD)).cookies.find((c) => c.name === "lim_admin_session")!;
    await t.db
      .updateTable("admin_users")
      .set({ locked_until: new Date(Date.now() + 3_600_000) })
      .where("id", "=", userId)
      .execute();
    await forgot("user@example.test");
    await flush();
    const token = lastToken();

    expect((await reset(token, "short")).statusCode).toBe(422);
    expect((await reset(token, NEW)).statusCode).toBe(200);
    // The link works once.
    const again = await reset(token, "another long password");
    expect(again.statusCode).toBe(422);
    expect(again.json().errors).toEqual([{ path: "token", code: "invalid_or_expired" }]);

    expect((await login(OLD)).statusCode).toBe(401);
    expect((await login(NEW)).statusCode).toBe(200);
    const me = await app.inject({
      method: "GET",
      url: "/admin/v1/auth/me",
      headers: { cookie: `lim_admin_session=${session.value}` },
    });
    expect(me.statusCode).toBe(401);
    const audit = await t.db
      .selectFrom("audit_log")
      .select("action")
      .where("target_id", "=", userId)
      .execute();
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(["user.password_reset_requested", "user.password_reset_by_link"]),
    );
  });

  it("refuses an expired link and an older link once a newer one is sent", async () => {
    await forgot("user@example.test");
    await flush();
    const first = lastToken();
    await forgot("user@example.test");
    await flush();
    const second = lastToken();
    expect((await reset(first, NEW)).statusCode).toBe(422);

    await t.db
      .updateTable("password_reset_tokens")
      .set({ expires_at: new Date(Date.now() - 1000) })
      .execute();
    expect((await reset(second, NEW)).statusCode).toBe(422);
    expect((await login(OLD)).statusCode).toBe(200);
  });
});
