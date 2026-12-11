import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOrganisation, createPlatform, type Actor } from "@lim/db";
import type { PgBoss } from "@lim/jobs";
import { buildApp } from "../src/app.js";
import { hashPassword } from "../src/admin/auth.js";
import { createTestDatabase, startTestBoss, type TestDatabase } from "../../../test/helpers.js";

const PW = "correct horse battery staple";
const actor: Actor = { type: "system", label: "test" };
let t: TestDatabase;
let app: FastifyInstance;
let boss: PgBoss;

async function createUser(email: string, role: string, platformId: string | null = null) {
  const u = await t.db
    .insertInto("admin_users")
    .values({
      email,
      name: email,
      auth_provider: "local",
      password_hash: await hashPassword(PW),
      status: "active",
      platform_id: platformId,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await t.db.insertInto("admin_user_roles").values({ user_id: u.id, role_code: role }).execute();
  return u.id;
}

const cookieOf = (res: LightMyRequestResponse) =>
  `lim_admin_session=${res.cookies.find((c) => c.name === "lim_admin_session")!.value}`;

async function as(email: string) {
  const login = await app.inject({
    method: "POST",
    url: "/admin/v1/auth/login",
    headers: { "x-lim-admin": "1" },
    payload: { email, password: PW },
  });
  const cookie = cookieOf(login);
  return (id: string) =>
    app.inject({
      method: "DELETE",
      url: `/admin/v1/users/${id}`,
      headers: { cookie, "x-lim-admin": "1" },
    });
}

let superId: string;
let operatorId: string;
let partnerId: string;

beforeAll(async () => {
  t = await createTestDatabase({ config: { ADMIN_LOGIN_RATE_PER_MIN: "1000" } });
  boss = await startTestBoss(t);
  app = await buildApp({ config: t.config, db: t.db, boss, logger: false, mailer: null });
  await app.ready();
  const org = await createOrganisation(t.db, { name: "Org", slug: "org" }, actor);
  const platform = await createPlatform(
    t.db,
    { organisationId: org.id, code: "PRV1", displayName: "Provider" },
    actor,
  );
  superId = await createUser("super@example.test", "super_admin");
  await createUser("admin@example.test", "admin");
  operatorId = await createUser("operator@example.test", "operator");
  partnerId = await createUser("partner@example.test", "provider_viewer", platform.id);
});

afterAll(async () => {
  await app?.close();
  await boss?.stop({ graceful: false });
  await t?.destroy();
});

describe("deleting a team member", () => {
  it("is for super admins only", async () => {
    const del = await as("admin@example.test");
    expect((await del(operatorId)).statusCode).toBe(403);
  });

  it("removes the person and their sessions, keeps the audit trail", async () => {
    const opSession = await app.inject({
      method: "POST",
      url: "/admin/v1/auth/login",
      headers: { "x-lim-admin": "1" },
      payload: { email: "operator@example.test", password: PW },
    });
    const del = await as("super@example.test");
    const res = await del(operatorId);
    expect(res.statusCode).toBe(200);
    expect(
      await t.db.selectFrom("admin_users").select("id").where("id", "=", operatorId).execute(),
    ).toHaveLength(0);
    const me = await app.inject({
      method: "GET",
      url: "/admin/v1/auth/me",
      headers: { cookie: cookieOf(opSession) },
    });
    expect(me.statusCode).toBe(401);
    const audit = await t.db
      .selectFrom("audit_log")
      .select(["action", "detail"])
      .where("target_id", "=", operatorId)
      .where("action", "=", "user.deleted")
      .executeTakeFirstOrThrow();
    expect(audit.detail).toMatchObject({ email: "operator@example.test" });
    // Their earlier entries are still there.
    const login = await t.db
      .selectFrom("audit_log")
      .select("actor_label")
      .where("actor_id", "=", operatorId)
      .where("action", "=", "admin.login")
      .executeTakeFirst();
    expect(login?.actor_label).toBe("operator@example.test");
    expect((await del(operatorId)).statusCode).toBe(404);
  });

  it("refuses yourself and partner logins, and lets one super admin delete another", async () => {
    const del = await as("super@example.test");
    expect((await del(superId)).statusCode).toBe(409);
    expect((await del(partnerId)).statusCode).toBe(404);
    await createUser("super2@example.test", "super_admin");
    expect((await (await as("super2@example.test"))(superId)).statusCode).toBe(200);
  });
});
