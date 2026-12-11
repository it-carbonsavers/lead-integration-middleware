/**
 * Creditex lead webhook: single and multi-product leads, resends, duplicates and rejections, and
 * delivery of a multi-product submission as one CRM lead.
 */

import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decrypt, DestinationError, QUEUES } from "@lim/core";
import {
  createDestination,
  createOrganisation,
  createPlatform,
  issueApiCredential,
  type Actor,
} from "@lim/db";
import { enqueueDelivery, type PgBoss } from "@lim/jobs";
import { buildApp } from "../../../../apps/api/src/app.js";
import { hashPassword } from "../../../../apps/api/src/admin/auth.js";
import { deliverLead } from "../../../../apps/worker/src/handlers/deliver-lead.js";
import { createTestDatabase, startTestBoss, type TestDatabase } from "../../../../test/helpers.js";

const actor: Actor = { type: "system", label: "test" };
let t: TestDatabase;
let app: FastifyInstance;
let boss: PgBoss;
let providerKey: string;
let creditexId: string;
let staffCookie: string;
let seq = 0;
const log = pino({ level: "silent" });
const WEBHOOK_KEY = "test-creditex-webhook-key-0123456789abcdef";
const WEBHOOK_URL = `/partners/creditex/leads?key=${WEBHOOK_KEY}`;

/** A sample Creditex lead, with its own Ref ID and phone per call. */
const creditexLead = (over: Record<string, unknown> = {}) => {
  const n = ++seq;
  return {
    First_Name: "Sam",
    Last_Name: "Taylor",
    Full_Name: "Sam Taylor",
    Email: `sam.taylor${n}@example.com`,
    Phone: `+614123450${String(n).padStart(2, "0")}`,
    Mobile: "",
    Flat_House_No_Building_Apartment_Name: "",
    Street: "",
    City: "",
    State: "",
    Zip_Code: "2000",
    Country: "Australia",
    Products_Selected: ["Heatpump"],
    CrediteX_Ref_ID: `CX-${100000 + n}`,
    Submission_ID: "",
    Consent_checker: true,
    Original_Lead_Creation_Date_and_Time: "2026-12-01T10:15:00+11:00",
    ...over,
  };
};

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

const post = (lead: unknown, target: FastifyInstance = app) =>
  target.inject({
    method: "POST",
    url: WEBHOOK_URL,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: form({ lead: JSON.stringify(lead) }),
  });

const leadRow = (ref: string) =>
  t.db
    .selectFrom("leads")
    .selectAll()
    .where("platform_id", "=", creditexId)
    .where("external_lead_id", "=", ref)
    .executeTakeFirstOrThrow();

const submissionsFor = (ref: string) =>
  t.db
    .selectFrom("submissions")
    .select(["outcome", "http_status", "error_summary"])
    .where("external_lead_id", "=", ref)
    .orderBy("received_at")
    .execute();

/** A two-product submission: same customer, own Ref IDs, shared Submission_ID. */
const submission = (products: string[]) => {
  const leads = products.map((p) => creditexLead({ Products_Selected: [p] }));
  const key = leads[0]!.CrediteX_Ref_ID;
  return leads.map((l) => ({
    ...l,
    Email: leads[0]!.Email,
    Phone: leads[0]!.Phone,
    Submission_ID: key,
  }));
};

const deliveryJobs = async (leadId: string) =>
  (await boss.findJobs<{ leadId: string }>(QUEUES.deliverLead.name)).filter(
    (j) => j.data.leadId === leadId,
  );

const deliver = async (ref: string, retryCount = 0, adapterFails: boolean | "permanent" = false) =>
  deliverLead(
    {
      db: t.db,
      config: t.config,
      log,
      queueDelivery: (trx, leadId) => enqueueDelivery(boss, trx, { leadId }),
      ...(adapterFails
        ? {
            adapterFor: () => ({
              type: "mock",
              healthCheck: async () => ({ ok: true, detail: "test" }),
              deliver: async () => {
                throw adapterFails === "permanent"
                  ? new DestinationError("permanent", "mock_rejected", "Simulated rejection")
                  : new DestinationError("retryable", "mock_unavailable", "Simulated outage");
              },
            }),
          }
        : {}),
    },
    { id: `job-${ref}-${retryCount}`, retryCount, data: { leadId: (await leadRow(ref)).id } },
  );

const eventsOf = async (leadId: string) =>
  t.db
    .selectFrom("lead_events")
    .select(["type", "detail"])
    .where("lead_id", "=", leadId)
    .orderBy("id")
    .execute();

const staffGet = (url: string) =>
  app.inject({ method: "GET", url: `/admin/v1${url}`, headers: { cookie: staffCookie } });

const cookieOf = (res: LightMyRequestResponse) => {
  const c = res.cookies.find((x) => x.name === "lim_admin_session");
  return c ? `lim_admin_session=${c.value}` : "";
};

beforeAll(async () => {
  t = await createTestDatabase({
    config: {
      RATE_LIMIT_IP_PER_MIN: "1000",
      ADMIN_LOGIN_RATE_PER_MIN: "1000",
      CREDITEX_WEBHOOK_KEY: WEBHOOK_KEY,
    },
  });
  boss = await startTestBoss(t);
  app = await buildApp({ config: t.config, db: t.db, boss, logger: false });
  await app.ready();
  const org = await createOrganisation(t.db, { name: "Org", slug: "org" }, actor);
  const creditex = await createPlatform(
    t.db,
    { organisationId: org.id, code: "CREDITEX", displayName: "Creditex" },
    actor,
  );
  creditexId = creditex.id;
  const provider = await createPlatform(
    t.db,
    { organisationId: org.id, code: "PRVA", displayName: "PRVA", rateLimitPerMin: 1000 },
    actor,
  );
  providerKey = (await issueApiCredential(t.db, { platformId: provider.id, envTag: "test" }, actor))
    .token;
  await createDestination(
    t.db,
    { type: "mock", name: "Mock", isDefault: true, config: {}, credentialRef: "NONE_REQUIRED" },
    actor,
  );

  const password = "correct horse battery staple";
  const user = await t.db
    .insertInto("admin_users")
    .values({
      email: "staff@test.local",
      name: "Staff",
      auth_provider: "local",
      password_hash: await hashPassword(password),
      status: "active",
      organisation_id: null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await t.db
    .insertInto("admin_user_roles")
    .values({ user_id: user.id, role_code: "super_admin" })
    .execute();
  const login = await app.inject({
    method: "POST",
    url: "/admin/v1/auth/login",
    headers: { "x-lim-admin": "1" },
    payload: { email: "staff@test.local", password },
  });
  expect(login.statusCode).toBe(200);
  staffCookie = cookieOf(login);
});

afterAll(async () => {
  await app?.close();
  await boss?.stop({ graceful: false, close: true });
  await t?.destroy();
});

describe("POST /partners/creditex/leads", () => {
  it("stores a single-product lead under its Ref ID and answers 200", async () => {
    const lead = creditexLead();
    const res = await post(lead);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      external_lead_id: lead.CrediteX_Ref_ID,
      status: "queued",
      duplicate: false,
      possible_duplicate: false,
    });

    const row = await leadRow(lead.CrediteX_Ref_ID);
    expect(row).toMatchObject({
      lead_ref: res.json().lead_ref,
      status: "queued",
      group_key: null,
      agent_id: null,
      first_name: "Sam",
      last_name: "Taylor",
      product_interest: "Heatpump",
      postcode: "2000",
      state: "NSW",
      country: "AU",
      verbal_consent: false,
      consent_status: "not_captured",
      origin: "api",
    });
    // Personal data is not stored in clear.
    const raw = JSON.stringify(row);
    expect(raw).not.toContain(lead.Email);
    expect(raw).not.toContain(lead.Phone.slice(3));

    const events = await t.db
      .selectFrom("lead_events")
      .select(["type", "to_status"])
      .where("lead_id", "=", row.id)
      .execute();
    expect(events).toEqual([{ type: "received", to_status: "queued" }]);
    expect(await submissionsFor(lead.CrediteX_Ref_ID)).toMatchObject([
      { outcome: "accepted", http_status: 200 },
    ]);

    // No Submission_ID: nothing to wait for, so delivery is booked to start at once.
    const jobs = await deliveryJobs(row.id);
    expect(jobs).toHaveLength(1);
    expect(new Date(jobs[0]!.startAfter).getTime()).toBeLessThan(Date.now() + 5_000);
  });

  it("stores a two-product submission as two leads with one group key, not duplicates", async () => {
    const [heatpump, battery] = submission(["Heatpump", "Battery"]);
    const key = heatpump!.Submission_ID;

    const first = await post(heatpump);
    const second = await post(battery);
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(second.json().possible_duplicate).toBe(false);

    const rows = await Promise.all([
      leadRow(heatpump!.CrediteX_Ref_ID),
      leadRow(battery!.CrediteX_Ref_ID),
    ]);
    expect(
      rows.map((r) => [r.product_interest, r.group_key, r.status, r.possible_duplicate_of]),
    ).toEqual([
      ["Heatpump", key, "queued", null],
      ["Battery", key, "received", null],
    ]);

    // Only the first lead carries a job, which waits for the rest of the submission.
    const jobs = await deliveryJobs(rows[0]!.id);
    expect(jobs).toHaveLength(1);
    expect(new Date(jobs[0]!.startAfter).getTime()).toBeGreaterThan(Date.now() + 30_000);
    expect(await deliveryJobs(rows[1]!.id)).toHaveLength(0);
    const events = await t.db
      .selectFrom("lead_events")
      .select(["type", "detail"])
      .where("lead_id", "=", rows[1]!.id)
      .orderBy("id")
      .execute();
    expect(events.map((e) => e.type)).toEqual(["received", "grouped"]);
    expect(events[1]!.detail).toMatchObject({ with_lead_ref: rows[0]!.lead_ref });
  });

  it("answers a resent Ref ID with 200 and changes nothing", async () => {
    const lead = creditexLead();
    const first = await post(lead);
    const again = await post({ ...lead, First_Name: "Changed" });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ lead_ref: first.json().lead_ref, duplicate: true });

    const count = await t.db
      .selectFrom("leads")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("external_lead_id", "=", lead.CrediteX_Ref_ID)
      .executeTakeFirstOrThrow();
    expect(Number(count.n)).toBe(1);
    expect((await leadRow(lead.CrediteX_Ref_ID)).first_name).toBe("Sam");
    expect((await submissionsFor(lead.CrediteX_Ref_ID)).map((s) => s.outcome)).toEqual([
      "accepted",
      "duplicate",
    ]);
  });

  it("flags the same customer from another source as a possible duplicate, still stored", async () => {
    const lead = creditexLead();
    const earlier = await app.inject({
      method: "POST",
      url: "/v1/leads",
      headers: { authorization: `Bearer ${providerKey}` },
      payload: {
        schema_version: "1",
        external_lead_id: `EXT-${seq}`,
        transferred_at: new Date(Date.now() - 60_000).toISOString(),
        customer: { first_name: "Sam", last_name: "Taylor", phone: lead.Phone },
        agent: { external_id: "AG-1" },
        consent: { verbal_consent: true },
      },
    });
    expect(earlier.statusCode).toBe(202);

    const res = await post(lead);
    expect(res.statusCode).toBe(200);
    expect(res.json().possible_duplicate).toBe(true);
    const row = await leadRow(lead.CrediteX_Ref_ID);
    const original = await t.db
      .selectFrom("leads")
      .select("id")
      .where("lead_ref", "=", earlier.json().lead_ref)
      .executeTakeFirstOrThrow();
    expect(row.possible_duplicate_of).toBe(original.id);
  });

  it("flags an earlier Creditex submission by the same customer (different group)", async () => {
    const first = creditexLead();
    first.Submission_ID = first.CrediteX_Ref_ID;
    const later = { ...creditexLead(), Email: first.Email, Phone: first.Phone };
    later.Submission_ID = later.CrediteX_Ref_ID;
    await post(first);
    const res = await post(later);
    expect(res.json().possible_duplicate).toBe(true);
    // A single-product lead (no group key) is flagged the same way.
    const single = { ...creditexLead(), Phone: first.Phone };
    expect((await post(single)).json().possible_duplicate).toBe(true);
  });

  it("stores a lead with an unknown product as sent", async () => {
    const lead = creditexLead({ Products_Selected: ["Hot water"] });
    expect((await post(lead)).statusCode).toBe(200);
    expect((await leadRow(lead.CrediteX_Ref_ID)).product_interest).toBe("Hot water");
  });

  it("answers 400 when the lead field is missing or not JSON, and records the rejection", async () => {
    const before = await t.db
      .selectFrom("submissions")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("http_status", "=", 400)
      .executeTakeFirstOrThrow();
    const send = (payload: string) =>
      app.inject({
        method: "POST",
        url: WEBHOOK_URL,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        payload,
      });
    expect((await send(form({ lead: "{not json" }))).statusCode).toBe(400);
    expect((await send(form({ other: "x" }))).statusCode).toBe(400);
    const after = await t.db
      .selectFrom("submissions")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("http_status", "=", 400)
      .where("outcome", "=", "rejected")
      .executeTakeFirstOrThrow();
    expect(Number(after.n) - Number(before.n)).toBe(2);
  });

  it("answers 422 naming the field when a field is missing or invalid, and stores nothing", async () => {
    const lead: Record<string, unknown> = creditexLead();
    delete lead["Zip_Code"];
    const res = await post(lead);
    expect(res.statusCode).toBe(422);
    expect(JSON.stringify(res.json())).toContain("Zip_Code");

    const ref = String(lead["CrediteX_Ref_ID"]);
    expect(await submissionsFor(ref)).toMatchObject([{ outcome: "rejected", http_status: 422 }]);
    const stored = await t.db
      .selectFrom("leads")
      .select("id")
      .where("external_lead_id", "=", ref)
      .execute();
    expect(stored).toHaveLength(0);

    expect((await post(creditexLead({ CrediteX_Ref_ID: "123" }))).statusCode).toBe(422);
    expect((await post(creditexLead({ Phone: "", Mobile: "" }))).statusCode).toBe(422);
  });

  it("refuses a source IP outside the source's allowed ranges", async () => {
    await t.db
      .updateTable("platforms")
      .set({ allowed_cidrs: ["203.0.113.0/24"] })
      .where("id", "=", creditexId)
      .execute();
    try {
      expect((await post(creditexLead())).statusCode).toBe(403);
    } finally {
      await t.db
        .updateTable("platforms")
        .set({ allowed_cidrs: [] })
        .where("id", "=", creditexId)
        .execute();
    }
  });

  it("answers 503 and stores nothing when the Creditex lead source does not exist", async () => {
    const other = await buildApp({
      config: { ...t.config, CREDITEX_PLATFORM_CODE: "NOSUCH" },
      db: t.db,
      boss,
      logger: false,
    });
    try {
      const lead = creditexLead();
      expect((await post(lead, other)).statusCode).toBe(503);
      expect(await submissionsFor(lead.CrediteX_Ref_ID)).toHaveLength(0);
    } finally {
      await other.close();
    }
  });

  it("treats a Ref ID resent in another letter case or with spaces as the same lead", async () => {
    const lead = creditexLead({ CrediteX_Ref_ID: "CX-CASE01" });
    const first = await post(lead);
    expect(first.statusCode).toBe(200);
    const again = await post({ ...lead, CrediteX_Ref_ID: "cx-case 01" });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ lead_ref: first.json().lead_ref, duplicate: true });
  });

  it("keeps a lead with a bad email or unconfirmed consent, and shows why in its activity", async () => {
    const res = await post(creditexLead({ Email: "sam@example", Consent_checker: false }));
    expect(res.statusCode).toBe(200);
    const row = await leadRow(res.json().external_lead_id);
    expect((await eventsOf(row.id)).map((e) => e.type)).toEqual([
      "received",
      "invalid_email_left_out",
      "consent_not_confirmed",
    ]);
  });

  it("refuses a lead without the right key in the URL, and stores nothing", async () => {
    const lead = creditexLead();
    const send = (url: string) =>
      app.inject({
        method: "POST",
        url,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        payload: form({ lead: JSON.stringify(lead) }),
      });
    expect((await send("/partners/creditex/leads")).statusCode).toBe(401);
    expect((await send("/partners/creditex/leads?key=wrong")).statusCode).toBe(401);
    expect((await send(`/partners/creditex/leads?key=${WEBHOOK_KEY}x`)).statusCode).toBe(401);
    expect(await submissionsFor(lead.CrediteX_Ref_ID)).toHaveLength(0);
  });

  it("refuses every lead while no webhook key is set", async () => {
    const { CREDITEX_WEBHOOK_KEY: _unset, ...config } = t.config;
    const other = await buildApp({ config, db: t.db, boss, logger: false });
    try {
      const lead = creditexLead();
      expect((await post(lead, other)).statusCode).toBe(503);
      expect(await submissionsFor(lead.CrediteX_Ref_ID)).toHaveLength(0);
    } finally {
      await other.close();
    }
  });

  it("keeps form bodies off the provider API", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/leads",
      headers: {
        authorization: `Bearer ${providerKey}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: form({ lead: "{}" }),
    });
    expect(res.statusCode).toBe(415);
  });
});

describe("delivering a multi-product submission", () => {
  it("sends the submission as one CRM lead with all its products", async () => {
    const leads = submission(["Heatpump", "Battery"]);
    for (const l of leads) await post(l);
    const [first, second] = await Promise.all(leads.map((l) => leadRow(l.CrediteX_Ref_ID)));

    expect(await deliver(leads[0]!.CrediteX_Ref_ID)).toBe("delivered");

    const [a, b] = await Promise.all(leads.map((l) => leadRow(l.CrediteX_Ref_ID)));
    expect([a!.status, b!.status]).toEqual(["delivered", "delivered"]);
    expect(b!.destination_ids).toEqual(a!.destination_ids);
    expect(a!.destination_ids["leadId"]).toBe(`mock-lead-${first!.lead_ref}`);

    // One CRM lead, named after the first lead, with both products.
    const records = await t.db
      .selectFrom("mock_destination_records")
      .select(["lead_ref", "payload_enc"])
      .where("lead_ref", "in", [first!.lead_ref, second!.lead_ref])
      .execute();
    expect(records.map((r) => r.lead_ref)).toEqual([first!.lead_ref]);
    const payload = JSON.parse(decrypt(records[0]!.payload_enc, t.config.APP_ENCRYPTION_KEY));
    expect(payload.lead.properties).toMatchObject({
      lim_lead_ref: first!.lead_ref,
      lim_product_interest: "Heatpump;Battery",
      lead_company: "Creditex",
    });

    const memberEvents = await t.db
      .selectFrom("lead_events")
      .select(["type", "detail"])
      .where("lead_id", "=", second!.id)
      .orderBy("id")
      .execute();
    expect(memberEvents.map((e) => e.type)).toEqual(["received", "grouped", "delivered"]);
    expect(memberEvents[2]!.detail).toMatchObject({ delivered_with: first!.lead_ref });
  });

  it("queues one LEAD_ACCEPTED signal per Ref ID once the CRM lead exists", async () => {
    const leads = submission(["Solar", "Aircon"]);
    for (const l of leads) await post(l);
    const [refA, refB] = leads.map((l) => l.CrediteX_Ref_ID) as [string, string];
    const signalsFor = (refs: string[]) =>
      t.db
        .selectFrom("partner_signals")
        .select(["ref_id", "signal", "status", "signal_time", "payload"])
        .where("ref_id", "in", refs)
        .orderBy("ref_id")
        .execute();
    expect(await signalsFor([refA, refB])).toEqual([]);

    expect(await deliver(refA)).toBe("delivered");

    const signals = await signalsFor([refA, refB]);
    expect(signals.map((s) => [s.ref_id, s.signal, s.status])).toEqual([
      [refA, "LEAD_ACCEPTED", "pending"],
      [refB, "LEAD_ACCEPTED", "pending"],
    ]);
    const body = signals[0]!.payload as Record<string, unknown>;
    expect(body).toMatchObject({
      crediteX_ref_id: refA,
      signal: "LEAD_ACCEPTED",
      partner_status: "Lead created",
    });
    expect(body).toMatchObject({ amount: "", remarks: "" });
    expect(body.signal_time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+1[01]:00$/);
    // No personal data in what is sent.
    expect(JSON.stringify(signals.map((s) => s.payload))).not.toMatch(/Sam\b|Taylor|@|\+614/);
  });

  it("queues no signal for a lead from another source", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/leads",
      headers: { authorization: `Bearer ${providerKey}` },
      payload: {
        schema_version: "1",
        external_lead_id: `EXT-SIG-${++seq}`,
        transferred_at: new Date(Date.now() - 60_000).toISOString(),
        customer: { first_name: "Kim", last_name: "Lee", phone: "0491 570 156" },
        agent: { external_id: "AG-1" },
        consent: { verbal_consent: true },
      },
    });
    expect(res.statusCode).toBe(202);
    const row = await t.db
      .selectFrom("leads")
      .select("id")
      .where("lead_ref", "=", res.json().lead_ref)
      .executeTakeFirstOrThrow();
    const outcome = await deliverLead(
      { db: t.db, config: t.config, log },
      { id: "job-other", retryCount: 0, data: { leadId: row.id } },
    );
    expect(outcome).toBe("delivered");
    const signals = await t.db
      .selectFrom("partner_signals")
      .select("id")
      .where("lead_id", "=", row.id)
      .execute();
    expect(signals).toEqual([]);
  });

  it("queues no LEAD_ACCEPTED before delivery succeeds", async () => {
    const [only] = submission(["Heatpump"]);
    await post(only);
    await expect(deliver(only!.CrediteX_Ref_ID, 0, true)).rejects.toThrow();
    const rows = await t.db
      .selectFrom("partner_signals")
      .select("id")
      .where("ref_id", "=", only!.CrediteX_Ref_ID)
      .execute();
    expect(rows).toEqual([]);
  });

  it("adds a lead that arrives while the submission waits for a retry", async () => {
    const [heatpump, battery, solar] = submission(["Heatpump", "Battery", "Solar"]);
    await post(heatpump);
    await post(battery);
    await expect(deliver(heatpump!.CrediteX_Ref_ID, 0, true)).rejects.toThrow("Simulated outage");
    expect((await leadRow(heatpump!.CrediteX_Ref_ID)).status).toBe("retry_scheduled");
    expect((await leadRow(battery!.CrediteX_Ref_ID)).status).toBe("received");

    // Not yet in the CRM: the third product still joins the submission.
    await post(solar);
    expect((await leadRow(solar!.CrediteX_Ref_ID)).status).toBe("received");

    expect(await deliver(heatpump!.CrediteX_Ref_ID, 1)).toBe("delivered");
    const rows = await Promise.all(
      [heatpump, battery, solar].map((l) => leadRow(l!.CrediteX_Ref_ID)),
    );
    expect(rows.map((r) => r.status)).toEqual(["delivered", "delivered", "delivered"]);
    const rec = await t.db
      .selectFrom("mock_destination_records")
      .select("payload_enc")
      .where("lead_ref", "=", rows[0]!.lead_ref)
      .executeTakeFirstOrThrow();
    expect(
      JSON.parse(decrypt(rec.payload_enc, t.config.APP_ENCRYPTION_KEY)).lead.properties
        .lim_product_interest,
    ).toBe("Heatpump;Battery;Solar");
  });

  it("sends a lead on its own, and tells staff, when its submission was already delivered", async () => {
    const [heatpump, battery] = submission(["Heatpump", "Battery"]);
    await post(heatpump);
    await deliver(heatpump!.CrediteX_Ref_ID);

    const res = await post(battery);
    expect(res.statusCode).toBe(200);
    const late = await leadRow(battery!.CrediteX_Ref_ID);
    expect(late.status).toBe("queued");
    const jobs = await deliveryJobs(late.id);
    expect(jobs).toHaveLength(1);
    expect(new Date(jobs[0]!.startAfter).getTime()).toBeLessThan(Date.now() + 5_000);
    const events = await t.db
      .selectFrom("lead_events")
      .select("type")
      .where("lead_id", "=", late.id)
      .orderBy("id")
      .execute();
    expect(events.map((e) => e.type)).toEqual(["received", "late_in_group"]);

    // The notification is raised after the response; give it a moment.
    let logged;
    for (let i = 0; i < 20 && !logged; i++) {
      logged = await t.db
        .selectFrom("notification_log")
        .select("event")
        .where("dedupe_key", "=", `lead.late_in_group:${late.lead_ref}`)
        .executeTakeFirst();
      if (!logged) await new Promise((r) => setTimeout(r, 100));
    }
    expect(logged).toMatchObject({ event: "lead.late_in_group" });

    expect(await deliver(battery!.CrediteX_Ref_ID)).toBe("delivered");
    const first = await leadRow(heatpump!.CrediteX_Ref_ID);
    expect((await leadRow(battery!.CrediteX_Ref_ID)).destination_ids["leadId"]).not.toBe(
      first.destination_ids["leadId"],
    );
  });

  for (const [outcome, deliverFirst] of [
    ["failed", (ref: string) => deliver(ref, 0, "permanent")],
    ["dead_letter", (ref: string) => deliver(ref, t.config.DELIVERY_RETRY_LIMIT, true)],
  ] as const) {
    it(`sends a lead on its own when its submission's first lead is ${outcome}`, async () => {
      const [heatpump, battery] = submission(["Heatpump", "Battery"]);
      await post(heatpump);
      await deliverFirst(heatpump!.CrediteX_Ref_ID).catch(() => {});
      expect((await leadRow(heatpump!.CrediteX_Ref_ID)).status).toBe(outcome);

      expect((await post(battery)).statusCode).toBe(200);
      const late = await leadRow(battery!.CrediteX_Ref_ID);
      expect(late.status).toBe("queued");
      expect(await deliveryJobs(late.id)).toHaveLength(1);
      expect((await eventsOf(late.id)).at(-1)).toMatchObject({
        type: "late_in_group",
        detail: { first_status: outcome },
      });
      expect(await deliver(battery!.CrediteX_Ref_ID)).toBe("delivered");
    });

    it(`releases the leads waiting with a first lead that ends ${outcome}`, async () => {
      const [heatpump, battery, solar] = submission(["Heatpump", "Battery", "Solar"]);
      await post(heatpump);
      await post(battery);
      await post(solar);
      await deliverFirst(heatpump!.CrediteX_Ref_ID).catch(() => {});

      for (const l of [battery, solar]) {
        const row = await leadRow(l!.CrediteX_Ref_ID);
        expect(row.status).toBe("queued");
        expect(await deliveryJobs(row.id)).toHaveLength(1);
        expect((await eventsOf(row.id)).at(-1)).toMatchObject({
          type: "released_from_group",
          detail: { first_status: outcome },
        });
      }
      // Each is sent on its own: nothing else waits with it.
      expect(await deliver(battery!.CrediteX_Ref_ID)).toBe("delivered");
      expect((await leadRow(solar!.CrediteX_Ref_ID)).status).toBe("queued");
      expect(await deliver(solar!.CrediteX_Ref_ID)).toBe("delivered");
    });
  }

  it("keeps waiting leads with a first lead that will be retried", async () => {
    const [heatpump, battery] = submission(["Heatpump", "Battery"]);
    await post(heatpump);
    await post(battery);
    await expect(deliver(heatpump!.CrediteX_Ref_ID, 0, true)).rejects.toThrow("Simulated outage");
    const waiting = await leadRow(battery!.CrediteX_Ref_ID);
    expect(waiting.status).toBe("received");
    expect(await deliveryJobs(waiting.id)).toHaveLength(0);
  });

  it("lists the submission's leads on the admin lead page", async () => {
    const [heatpump, battery, solar] = submission(["Heatpump", "Battery", "Solar"]);
    await post(heatpump);
    await post(battery);
    await deliver(heatpump!.CrediteX_Ref_ID);
    await post(solar); // late: sent on its own
    await deliver(solar!.CrediteX_Ref_ID);

    const ref = (await leadRow(battery!.CrediteX_Ref_ID)).lead_ref;
    const res = await staffGet(`/leads/${ref}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().submission).toEqual({
      key: heatpump!.Submission_ID,
      leads: [
        expect.objectContaining({
          external_lead_id: heatpump!.CrediteX_Ref_ID,
          product_interest: "Heatpump",
          status: "delivered",
          current: false,
          same_crm_lead: true,
        }),
        expect.objectContaining({
          external_lead_id: battery!.CrediteX_Ref_ID,
          current: true,
          same_crm_lead: true,
        }),
        expect.objectContaining({
          external_lead_id: solar!.CrediteX_Ref_ID,
          status: "delivered",
          same_crm_lead: false,
        }),
      ],
    });

    const single = await post(creditexLead());
    expect((await staffGet(`/leads/${single.json().lead_ref}`)).json().submission).toBeNull();
  });
});
