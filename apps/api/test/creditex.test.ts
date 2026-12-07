/**
 * Creditex lead webhook: single and multi-product leads, resends, duplicates and rejections.
 */

import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { QUEUES } from "@lim/core";
import { createOrganisation, createPlatform, issueApiCredential, type Actor } from "@lim/db";
import type { PgBoss } from "@lim/jobs";
import { buildApp } from "../src/app.js";
import { createTestDatabase, startTestBoss, type TestDatabase } from "../../../test/helpers.js";

const actor: Actor = { type: "system", label: "test" };
let t: TestDatabase;
let app: FastifyInstance;
let boss: PgBoss;
let providerKey: string;
let creditexId: string;
let seq = 0;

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
    url: "/partners/creditex/leads",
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

beforeAll(async () => {
  t = await createTestDatabase({ config: { RATE_LIMIT_IP_PER_MIN: "1000" } });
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
      status: "received",
      duplicate: false,
      possible_duplicate: false,
    });

    const row = await leadRow(lead.CrediteX_Ref_ID);
    expect(row).toMatchObject({
      lead_ref: res.json().lead_ref,
      status: "received",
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
    expect(events).toEqual([{ type: "received", to_status: "received" }]);
    expect(await submissionsFor(lead.CrediteX_Ref_ID)).toMatchObject([
      { outcome: "accepted", http_status: 200 },
    ]);

    // Delivery waits for the merge step: no delivery job is booked.
    const jobs = await boss.findJobs<{ leadId: string }>(QUEUES.deliverLead.name);
    expect(jobs.some((j) => j.data.leadId === row.id)).toBe(false);
  });

  it("stores a two-product submission as two leads with one group key, not duplicates", async () => {
    const heatpump = creditexLead({ Products_Selected: ["Heatpump"] });
    const submission = heatpump.CrediteX_Ref_ID;
    const battery = {
      ...creditexLead({ Products_Selected: ["Battery"] }),
      Email: heatpump.Email,
      Phone: heatpump.Phone,
    };
    heatpump.Submission_ID = submission;
    battery.Submission_ID = submission;

    const first = await post(heatpump);
    const second = await post(battery);
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(second.json().possible_duplicate).toBe(false);

    const rows = await Promise.all([
      leadRow(heatpump.CrediteX_Ref_ID),
      leadRow(battery.CrediteX_Ref_ID),
    ]);
    expect(rows.map((r) => [r.product_interest, r.group_key, r.possible_duplicate_of])).toEqual([
      ["Heatpump", submission, null],
      ["Battery", submission, null],
    ]);
    expect(rows[0]!.lead_ref).not.toBe(rows[1]!.lead_ref);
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
        url: "/partners/creditex/leads",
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
