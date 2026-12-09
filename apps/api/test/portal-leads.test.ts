/**
 * New lead form in the portal (POST /admin/v1/leads): same intake as POST /v1/leads, recorded
 * against the signed-in lead source user's own source and marked as entered in the portal.
 */

import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decrypt, QUEUES } from "@lim/core";
import {
  createDestination,
  createOrganisation,
  createPlatform,
  issueApiCredential,
  setPlatformStatus,
  type Actor,
} from "@lim/db";
import type { PgBoss } from "@lim/jobs";
import { buildApp } from "../src/app.js";
import { hashPassword } from "../src/admin/auth.js";
import { deliverLead } from "../../worker/src/handlers/deliver-lead.js";
import { createTestDatabase, startTestBoss, type TestDatabase } from "../../../test/helpers.js";

const actor: Actor = { type: "system", label: "test" };
const PW = "correct horse battery staple";
let t: TestDatabase;
let app: FastifyInstance;
let boss: PgBoss;
let keyA: string;
let platformA: { id: string };
let platformC: { id: string };
let seq = 0;

type Client = ReturnType<typeof as>;
let providerA: Client;
let staff: Client;
let analyst: Client;
let operator: Client;
let providerAUserId: string;

const lead = (over: Record<string, unknown> = {}) => ({
  schema_version: "1",
  external_lead_id: `TEST-PORTAL-${++seq}`,
  transferred_at: new Date(Date.now() - 60_000).toISOString(),
  customer: {
    first_name: "Test",
    last_name: "Portal",
    phone: "0491 570 006",
    email: `test.portal${seq}@example.com`,
  },
  agent: { external_id: "AG-1", name: "Test Agent" },
  consent: { verbal_consent: true },
  ...over,
});

const cookieOf = (res: LightMyRequestResponse) => {
  const c = res.cookies.find((x) => x.name === "lim_admin_session");
  return c ? `lim_admin_session=${c.value}` : "";
};

function as(cookie: string) {
  return {
    get: (url: string) =>
      app.inject({ method: "GET", url: `/admin/v1${url}`, headers: { cookie } }),
    create: (payload: object, headers: Record<string, string> = {}) =>
      app.inject({
        method: "POST",
        url: "/admin/v1/leads",
        headers: { cookie, "x-lim-admin": "1", ...headers },
        payload,
      }),
  };
}

async function createUser(email: string, roles: string[], platformId: string | null = null) {
  const u = await t.db
    .insertInto("admin_users")
    .values({
      email,
      name: email,
      auth_provider: "local",
      password_hash: await hashPassword(PW),
      status: "active",
      platform_id: platformId,
      organisation_id: null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await t.db
    .insertInto("admin_user_roles")
    .values(roles.map((role_code) => ({ user_id: u.id, role_code })))
    .execute();
  const res = await app.inject({
    method: "POST",
    url: "/admin/v1/auth/login",
    headers: { "x-lim-admin": "1" },
    payload: { email, password: PW },
  });
  expect(res.statusCode).toBe(200);
  return { id: u.id, client: as(cookieOf(res)) };
}

const apiSubmit = (body: unknown) =>
  app.inject({
    method: "POST",
    url: "/v1/leads",
    headers: { authorization: `Bearer ${keyA}` },
    payload: body as object,
  });

const leadRow = (ref: string) =>
  t.db.selectFrom("leads").selectAll().where("lead_ref", "=", ref).executeTakeFirstOrThrow();

beforeAll(async () => {
  t = await createTestDatabase({
    config: { RATE_LIMIT_IP_PER_MIN: "5000", ADMIN_LOGIN_RATE_PER_MIN: "1000" },
  });
  boss = await startTestBoss(t);
  app = await buildApp({ config: t.config, db: t.db, boss, logger: false });
  await app.ready();
  await createDestination(
    t.db,
    { type: "mock", name: "Mock", isDefault: true, config: {}, credentialRef: "NONE_REQUIRED" },
    actor,
  );
  const org = await createOrganisation(t.db, { name: "Test org", slug: "test-org" }, actor);
  platformA = await createPlatform(
    t.db,
    { organisationId: org.id, code: "PRVA", displayName: "Source A", rateLimitPerMin: 5000 },
    actor,
  );
  await createPlatform(
    t.db,
    { organisationId: org.id, code: "PRVB", displayName: "Source B", rateLimitPerMin: 5000 },
    actor,
  );
  platformC = await createPlatform(
    t.db,
    { organisationId: org.id, code: "PRVC", displayName: "Source C", rateLimitPerMin: 5000 },
    actor,
  );
  keyA = (await issueApiCredential(t.db, { platformId: platformA.id, envTag: "test" }, actor))
    .token;

  const p = await createUser("portal.a@provider.test", ["provider_viewer"], platformA.id);
  providerA = p.client;
  providerAUserId = p.id;
  staff = (await createUser("admin@test.local", ["admin"])).client;
  analyst = (await createUser("analyst@test.local", ["analyst"])).client;
  operator = (await createUser("operator@test.local", ["operator"])).client;
});

afterAll(async () => {
  await app?.close();
  await boss?.stop({ graceful: false, close: true });
  await t?.destroy();
});

describe("POST /admin/v1/leads (New lead form)", () => {
  it("creates a lead for the provider's own source, marked as entered in the portal", async () => {
    const body = lead();
    const res = await providerA.create({ lead: body });
    expect(res.statusCode).toBe(202);
    const json = res.json();
    expect(json).toMatchObject({
      external_lead_id: body.external_lead_id,
      status: "queued",
      duplicate: false,
    });

    const row = await leadRow(json.lead_ref);
    expect(row.platform_id).toBe(platformA.id);
    expect(row.origin).toBe("portal");
    expect(row.consent_status).toBe("awaiting_recording");
    expect(JSON.stringify(row)).not.toContain(body.customer.email);

    const sub = await t.db
      .selectFrom("submissions")
      .selectAll()
      .where("lead_id", "=", row.id)
      .executeTakeFirstOrThrow();
    expect(sub).toMatchObject({
      outcome: "accepted",
      channel: "portal",
      admin_user_id: providerAUserId,
      credential_id: null,
    });

    const event = await t.db
      .selectFrom("lead_events")
      .selectAll()
      .where("lead_id", "=", row.id)
      .executeTakeFirstOrThrow();
    expect(event).toMatchObject({
      type: "received",
      actor_type: "admin",
      actor_id: providerAUserId,
    });

    const audit = await t.db
      .selectFrom("audit_log")
      .selectAll()
      .where("action", "=", "lead.created")
      .where("target_id", "=", json.lead_ref)
      .executeTakeFirstOrThrow();
    expect(audit.actor_id).toBe(providerAUserId);

    const jobs = await boss.findJobs<{ leadId: string }>(QUEUES.deliverLead.name);
    expect(jobs.some((j) => j.data.leadId === row.id)).toBe(true);
  });

  it("delivers a portal lead to the destination like an API lead", async () => {
    const ref = (await providerA.create({ lead: lead() })).json().lead_ref as string;
    const row = await leadRow(ref);
    await deliverLead(
      { db: t.db, config: t.config, log: pino({ level: "silent" }) },
      { id: "j-portal", retryCount: 0, data: { leadId: row.id } },
    );
    expect((await leadRow(ref)).status).toBe("delivered");
    const rec = await t.db
      .selectFrom("mock_destination_records")
      .select("payload_enc")
      .where("lead_ref", "=", ref)
      .executeTakeFirstOrThrow();
    // Same HubSpot mapping as an API lead, incl. the general Lead fields; Lead Company falls
    // back to the source's display name when no "HubSpot Lead Company" is set.
    const payload = JSON.parse(decrypt(rec.payload_enc, t.config.APP_ENCRYPTION_KEY));
    expect(payload.lead.properties).toMatchObject({
      lim_source_platform: "PRVA",
      customer_name__of_contact_: "Test Portal",
      lead_phone_number: "+61491570006",
      lead_company: "Source A",
      lead_agent_name: "Test Agent",
    });
    expect(payload.lead.properties.lead_consent_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    await t.db
      .updateTable("platforms")
      .set({ hubspot_lead_company: "TEST Lead Company A" })
      .where("id", "=", platformA.id)
      .execute();
    const ref2 = (await providerA.create({ lead: lead() })).json().lead_ref as string;
    await deliverLead(
      { db: t.db, config: t.config, log: pino({ level: "silent" }) },
      { id: "j-portal-2", retryCount: 0, data: { leadId: (await leadRow(ref2)).id } },
    );
    const rec2 = await t.db
      .selectFrom("mock_destination_records")
      .select("payload_enc")
      .where("lead_ref", "=", ref2)
      .executeTakeFirstOrThrow();
    expect(
      JSON.parse(decrypt(rec2.payload_enc, t.config.APP_ENCRYPTION_KEY)).lead.properties
        .lead_company,
    ).toBe("TEST Lead Company A");
  });

  it("shows portal leads in the provider's lead list and submission log", async () => {
    const ref = (await providerA.create({ lead: lead() })).json().lead_ref as string;
    const list = (await providerA.get("/leads?origin=portal&pageSize=100")).json();
    const item = list.items.find((l: { lead_ref: string }) => l.lead_ref === ref);
    expect(item).toMatchObject({ platform: "PRVA", origin: "portal" });
    const subs = (await providerA.get("/submissions?channel=portal&pageSize=100")).json();
    expect(subs.items.some((s: { lead_ref: string }) => s.lead_ref === ref)).toBe(true);
    expect(subs.items.every((s: { channel: string }) => s.channel === "portal")).toBe(true);
    const summary = (await providerA.get("/reports/summary")).json();
    expect(summary.by_origin.portal).toBeGreaterThan(0);
  });

  it("refuses to create a lead for another source", async () => {
    const res = await providerA.create({ source: "PRVB", lead: lead() });
    expect(res.statusCode).toBe(403);
    expect(res.json().detail).toBe("You can only create leads for your own source");
    // Naming their own source is fine.
    expect((await providerA.create({ source: "PRVA", lead: lead() })).statusCode).toBe(202);
  });

  it("lets staff choose the source, and requires it", async () => {
    const res = await staff.create({ source: "PRVB", lead: lead() });
    expect(res.statusCode).toBe(202);
    const row = await t.db
      .selectFrom("leads")
      .innerJoin("platforms", "platforms.id", "leads.platform_id")
      .select(["platforms.code", "leads.origin"])
      .where("lead_ref", "=", res.json().lead_ref)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ code: "PRVB", origin: "portal" });

    const missing = await staff.create({ lead: lead() });
    expect(missing.statusCode).toBe(422);
    expect(missing.json().errors).toEqual([{ path: "source", code: "required" }]);
    const unknown = await staff.create({ source: "NOPE", lead: lead() });
    expect(unknown.json().errors).toEqual([{ path: "source", code: "unknown_source" }]);
  });

  it("requires the leads.create permission, a session and the admin header", async () => {
    expect((await analyst.create({ source: "PRVA", lead: lead() })).statusCode).toBe(403);
    expect((await operator.create({ source: "PRVA", lead: lead() })).statusCode).toBe(403);
    const anon = await app.inject({
      method: "POST",
      url: "/admin/v1/leads",
      headers: { "x-lim-admin": "1" },
      payload: { lead: lead() },
    });
    expect(anon.statusCode).toBe(401);
    const noHeader = await app.inject({
      method: "POST",
      url: "/admin/v1/leads",
      payload: { lead: lead() },
    });
    expect(noHeader.statusCode).toBe(403);
    const me = (await providerA.get("/auth/me")).json();
    expect(me.permissions).toContain("leads.create");
  });

  it("validates exactly like the API and records the rejection in the submission log", async () => {
    const bad = (id: string) =>
      lead({
        external_lead_id: id,
        customer: { first_name: "", last_name: "Portal", phone: "12345678", email: "nope" },
        consent: { verbal_consent: false, recording_ref: "REC-1" },
      });
    const viaApi = await apiSubmit(bad("TEST-REJ-API"));
    const viaPortal = await providerA.create({ lead: bad("TEST-REJ-PORTAL") });
    expect(viaPortal.statusCode).toBe(422);
    expect(viaApi.statusCode).toBe(422);
    expect(viaPortal.json().errors).toEqual(viaApi.json().errors);
    expect(viaPortal.json().errors.length).toBeGreaterThan(0);

    const unknownField = await providerA.create({ lead: { ...lead(), surprise: 1 } });
    expect(unknownField.json().errors).toEqual(
      (await apiSubmit({ ...lead(), surprise: 1 })).json().errors,
    );
    expect(unknownField.json().errors[0].code).toBe("unknown_field");

    const sub = await t.db
      .selectFrom("submissions")
      .selectAll()
      .where("external_lead_id", "=", "TEST-REJ-PORTAL")
      .executeTakeFirstOrThrow();
    expect(sub).toMatchObject({ outcome: "rejected", channel: "portal", http_status: 422 });
  });

  it("applies the same consent rule: no verbal consent means not captured", async () => {
    const res = await providerA.create({ lead: lead({ consent: { verbal_consent: false } }) });
    expect((await leadRow(res.json().lead_ref)).consent_status).toBe("not_captured");
  });

  it("uses the same duplicate checks as the API", async () => {
    // Same external id already sent over the API by this source: replayed, nothing new created.
    const body = lead();
    const first = await apiSubmit(body);
    expect(first.statusCode).toBe(202);
    const again = await providerA.create({ lead: body });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ duplicate: true, lead_ref: first.json().lead_ref });

    // Same customer from another source recently: accepted but flagged.
    const phone = "0491 571 491";
    await apiSubmit(lead({ customer: { first_name: "Test", last_name: "Dup", phone } }));
    const flagged = await staff.create({
      source: "PRVB",
      lead: lead({ customer: { first_name: "Test", last_name: "Dup", phone } }),
    });
    expect(flagged.statusCode).toBe(202);
    expect(flagged.json().possible_duplicate).toBe(true);

    // Idempotency-Key: a double click returns the first answer.
    const twice = lead();
    const key = "test-portal-key-1";
    const a = await providerA.create({ lead: twice }, { "idempotency-key": key });
    const b = await providerA.create({ lead: twice }, { "idempotency-key": key });
    expect(a.statusCode).toBe(202);
    expect(b.statusCode).toBe(200);
    expect(b.json().lead_ref).toBe(a.json().lead_ref);
    // The form sends the key in the body (same rules as the header).
    const viaBody = lead();
    const c = await providerA.create({ lead: viaBody, idempotency_key: "test-portal-key-2" });
    const d = await providerA.create({ lead: viaBody, idempotency_key: "test-portal-key-2" });
    expect([c.statusCode, d.statusCode]).toEqual([202, 200]);
    expect((await providerA.create({ lead: lead(), idempotency_key: "bad key!" })).statusCode).toBe(
      400,
    );
  });

  it("refuses a suspended source", async () => {
    await setPlatformStatus(t.db, platformC.id, "suspended", actor);
    const res = await staff.create({ source: "PRVC", lead: lead() });
    expect(res.statusCode).toBe(403);
    expect(res.json().detail).toBe("Platform is suspended");
  });
});

describe("leads re-created in HubSpot", () => {
  it("are left out of lists, counts and reports unless asked for, and say so on the lead", async () => {
    const original = (await apiSubmit(lead())).json().lead_ref as string;
    const copy = (await apiSubmit(lead())).json().lead_ref as string;
    const orig = await leadRow(original);
    await t.db
      .updateTable("leads")
      .set({ recreated_of: orig.id, hubspot_created_by: "Create Leads for Stale HW Deals" })
      .where("lead_ref", "=", copy)
      .execute();

    const refs = async (client: Client, qs: string) =>
      (await client.get(`/leads?platform=PRVA&pageSize=100${qs}`)).json().items as {
        lead_ref: string;
        recreated_of: string | null;
      }[];
    const hidden = await refs(staff, "");
    expect(hidden.map((l) => l.lead_ref)).toContain(original);
    expect(hidden.map((l) => l.lead_ref)).not.toContain(copy);
    // The source's own users never see the copy in their list either.
    expect((await refs(providerA, "")).map((l) => l.lead_ref)).not.toContain(copy);
    expect((await refs(staff, "&recreated=show")).find((l) => l.lead_ref === copy)).toMatchObject({
      recreated_of: original,
    });
    expect((await refs(staff, "&recreated=only")).map((l) => l.lead_ref)).toEqual([copy]);

    // Reports count each customer's lead once: the copy is never in them.
    const all = (await staff.get("/leads?platform=PRVA&pageSize=1&recreated=show")).json().total;
    const report = (await staff.get("/reports/summary?platform=PRVA")).json();
    expect(report.totals.leads).toBe(all - 1);

    const detail = (await staff.get(`/leads/${copy}`)).json();
    expect(detail).toMatchObject({
      recreated_of: original,
      hubspot_created_by: "Create Leads for Stale HW Deals",
    });
    expect((await providerA.get(`/leads/${copy}`)).json().hubspot_created_by).toBeNull();
  });
});
