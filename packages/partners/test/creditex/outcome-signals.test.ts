/**
 * Creditex status signals raised by the outcome sync: stages read back from HubSpot become queued
 * signals, with HubSpot's times, amounts on the submission's first Ref ID only, changed values, and
 * sold-but-not-installed leads kept in the sync.
 */

import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDestination, createOrganisation, createPlatform, type Actor } from "@lim/db";
import { changedRemark } from "../../src/index.js";
import { runOutcomeSync } from "../../../../apps/worker/src/handlers/outcomes.js";
import { createTestDatabase, testConfig, type TestDatabase } from "../../../../test/helpers.js";
import { FakeHubSpotCrm } from "../../../../test/fake-hubspot-crm.js";

const actor: Actor = { type: "system", label: "test" };
const log = { info: () => {}, warn: () => {} };
let t: TestDatabase;
let orgId: string;
let creditexId: string;
let otherId: string;
let hubspotId: string;
let seq = 0;
let queued: string[] = [];

async function insertLead(
  platformId: string,
  crm: { leadId: string; contactId?: string },
  over: { groupKey?: string; receivedDaysAgo?: number; ref?: string; product?: string } = {},
): Promise<{ id: string; ref: string }> {
  seq++;
  const ref = over.ref ?? `CX-${800000 + seq}`;
  const received = new Date(Date.now() - (over.receivedDaysAgo ?? 1) * 86_400_000 + seq * 1000);
  const row = await t.db
    .insertInto("leads")
    .values({
      lead_ref: `LD-CXO${seq}`,
      organisation_id: orgId,
      platform_id: platformId,
      external_lead_id: ref,
      group_key: over.groupKey ?? null,
      product_interest: over.product ?? "Heatpump",
      status: "delivered",
      consent_status: "not_captured",
      first_name: "Test",
      last_name: "Lead",
      phone_enc: randomBytes(8),
      phone_bidx: randomBytes(8),
      verbal_consent: false,
      transferred_at: received,
      received_at: received,
      retention_until: new Date(Date.now() + 86_400_000),
      destination_id: hubspotId,
      destination_ids: JSON.stringify(crm),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { id: row.id, ref };
}

/** Adds product pipelines as Carbon Savers names them, and one that names no product. */
function withPipelines(fake: FakeHubSpotCrm): FakeHubSpotCrm {
  fake.dealPipelines.push(
    {
      id: "p-ac",
      label: "VIC AC - Sales",
      stages: [
        { id: "ac-new", label: "New Deal" },
        { id: "ac-lost", label: "Lost" },
      ],
    },
    {
      id: "p-sb",
      label: "VIC - Solar + Battery Sales",
      stages: [{ id: "sb-proposal", label: "Proposal Sent" }],
    },
    {
      id: "p-general",
      label: "General Enquiries",
      stages: [{ id: "g-proposal", label: "Proposal Sent" }],
    },
  );
  return fake;
}

/** Runs the sync as a full re-read, so every lead in the pool is read again. */
async function sync(fake: FakeHubSpotCrm) {
  await t.db.deleteFrom("service_status").where("name", "=", "outcome-sync").execute();
  return runOutcomeSync({
    db: t.db,
    config: testConfig(t.url, { HUBSPOT_ENABLED: "true", OUTCOME_SYNC_ENABLED: "true" }),
    log,
    adapterDeps: { fetch: fake.fetch, env: { HS_TEST_TOKEN: "test-token" }, sleep: async () => {} },
    queuePartnerSignals: async (leadId) => queued.push(leadId),
  });
}

/**
 * The fields a body carries, for comparing values: empty ones left out and the amount as a number
 * (signal-body.test.ts checks the exact text Creditex receives).
 */
const values = (payload: unknown) =>
  Object.fromEntries(
    Object.entries(payload as Record<string, string>)
      .filter(([, v]) => v !== "")
      .map(([k, v]) => [k, k === "amount" ? Number(v) : v]),
  );

const signals = async (leadId: string) =>
  (
    await t.db
      .selectFrom("partner_signals")
      .select(["signal", "signal_time", "payload", "status"])
      .where("lead_id", "=", leadId)
      .orderBy("signal_time")
      .orderBy("created_at")
      .execute()
  ).map((s) => ({ ...s, payload: values(s.payload) }));

beforeAll(async () => {
  t = await createTestDatabase();
  orgId = (await createOrganisation(t.db, { name: "Org", slug: "org" }, actor)).id;
  creditexId = (
    await createPlatform(
      t.db,
      { organisationId: orgId, code: "CREDITEX", displayName: "Creditex" },
      actor,
    )
  ).id;
  otherId = (
    await createPlatform(t.db, { organisationId: orgId, code: "TST01", displayName: "Test" }, actor)
  ).id;
  hubspotId = (
    await createDestination(
      t.db,
      {
        type: "hubspot",
        name: "HubSpot",
        isDefault: true,
        config: {},
        credentialRef: "HS_TEST_TOKEN",
      },
      actor,
    )
  ).id;
});

beforeEach(async () => {
  queued = [];
  // Each test reads only its own leads.
  await t.db.deleteFrom("leads").execute();
});

afterAll(async () => {
  await t?.destroy();
});

describe("Creditex signals from the outcome sync", () => {
  it("queues the stages reached, oldest first, with HubSpot's times, and later changes", async () => {
    const fake = new FakeHubSpotCrm();
    const lead = await insertLead(creditexId, { leadId: "20", contactId: "c20" });
    // Called (Connected/Voicemail), then spoken to: asked for a call back, then qualified.
    fake.leads.set("20", {
      hs_pipeline_stage: "qualified-stage-id",
      hs_calls_attempted_count: "3",
      hs_calls_connected_count: "2",
      "hs_v2_date_entered_connected-stage-id": "2026-11-30T23:00:00.000Z",
      "hs_v2_date_entered_callback-stage-id": "2026-12-01T03:05:00.000Z",
      "hs_v2_date_entered_qualified-stage-id": "2026-12-02T01:00:00.000Z",
    });
    fake.deals.set("600", {
      pipeline: "p-sales",
      dealstage: "s-proposal",
      createdate: new Date().toISOString(),
      proposal_sent_date: "2026-12-04",
      total_amount: "9800",
    });
    fake.leadDeals.set("20", ["600"]);

    await sync(fake);

    const first = await signals(lead.id);
    expect(first.map((s) => s.payload)).toEqual([
      {
        crediteX_ref_id: lead.ref,
        signal: "CONTACTED",
        signal_time: "2026-12-01T14:05:00+11:00",
        partner_status: "Qualified [Create Deal]",
      },
      {
        crediteX_ref_id: lead.ref,
        signal: "PROPOSAL_SENT",
        signal_time: "2026-12-04T00:00:00+11:00",
        partner_status: "Proposal Sent",
        amount: 9800,
      },
    ]);
    expect(queued).toEqual([lead.id]);
    const o = await t.db
      .selectFrom("lead_outcomes")
      .select("contacted_at")
      .where("lead_id", "=", lead.id)
      .executeTakeFirstOrThrow();
    expect(o.contacted_at?.toISOString()).toBe("2026-12-01T03:05:00.000Z");

    // Nothing changed: nothing new, and the lead is read once.
    fake.calls = [];
    await sync(fake);
    expect(await signals(lead.id)).toHaveLength(2);
    expect(fake.calls.filter((c) => c.path === "/crm/v3/objects/leads/batch/read")).toHaveLength(1);

    // The quote changed: PROPOSAL_SENT again, timed when the sync noticed.
    fake.deals.set("600", { ...fake.deals.get("600")!, total_amount: "9900" });
    const before = Date.now();
    await sync(fake);
    const after = await signals(lead.id);
    expect(after).toHaveLength(3);
    expect(after.at(-1)!.payload).toMatchObject({
      crediteX_ref_id: lead.ref,
      signal: "PROPOSAL_SENT",
      partner_status: "Proposal Sent",
      amount: 9900,
      remarks: "Amount has been changed since the last update.",
    });
    expect(after.at(-1)!.signal_time.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it("sends each Ref ID its own product's deal: one won, the other lost", async () => {
    const fake = withPipelines(new FakeHubSpotCrm());
    const heat = await insertLead(creditexId, { leadId: "30" }, { groupKey: "CX-SUB1" });
    const ac = await insertLead(
      creditexId,
      { leadId: "30" },
      { groupKey: "CX-SUB1", product: "Aircon" },
    );
    fake.leads.set("30", { hs_pipeline_stage: "qualified-stage-id" });
    fake.deals.set("700", {
      pipeline: "p-assess",
      dealstage: "a-1",
      createdate: new Date().toISOString(),
      sale_date: "2026-12-08",
      total_amount: "15000",
    });
    fake.deals.set("701", {
      pipeline: "p-ac",
      dealstage: "ac-lost",
      createdate: new Date().toISOString(),
      hs_v2_date_entered_current_stage: "2026-12-09T00:00:00.000Z",
      closed_lost_reason: "Too expensive",
      total_amount: "6000",
    });
    fake.leadDeals.set("30", ["700", "701"]);

    await sync(fake);

    expect((await signals(heat.id)).map((s) => s.payload)).toEqual([
      // No time for the Lead's stage: the sale shows the customer was spoken to.
      {
        crediteX_ref_id: heat.ref,
        signal: "CONTACTED",
        signal_time: "2026-12-08T00:00:00+11:00",
        partner_status: "Qualified [Create Deal]",
      },
      {
        crediteX_ref_id: heat.ref,
        signal: "CLOSED_WON",
        signal_time: "2026-12-08T00:00:00+11:00",
        partner_status: "To Be Assessed",
        amount: 15000,
        event_date: "2026-12-08",
      },
    ]);
    expect((await signals(ac.id)).map((s) => s.payload)).toEqual([
      {
        crediteX_ref_id: ac.ref,
        signal: "CLOSED_LOST",
        signal_time: "2026-12-09T11:00:00+11:00",
        partner_status: "Lost",
        reason: "Too expensive",
      },
    ]);
    expect(queued.sort()).toEqual([heat.id, ac.id].sort());
  });

  it("puts a shared Solar + Battery deal's amount on Solar only; Battery names it", async () => {
    const fake = withPipelines(new FakeHubSpotCrm());
    const solar = await insertLead(
      creditexId,
      { leadId: "31" },
      { groupKey: "CX-SUB2", product: "Solar" },
    );
    const battery = await insertLead(
      creditexId,
      { leadId: "31" },
      { groupKey: "CX-SUB2", product: "Battery" },
    );
    fake.leads.set("31", { hs_pipeline_stage: "qualified-stage-id" });
    fake.deals.set("710", {
      pipeline: "p-sb",
      dealstage: "sb-proposal",
      createdate: new Date().toISOString(),
      proposal_sent_date: "2026-12-04",
      total_amount: "21000",
    });
    fake.leadDeals.set("31", ["710"]);

    await sync(fake);

    const proposalOf = async (id: string) =>
      (await signals(id)).find((x) => x.payload.signal === "PROPOSAL_SENT");
    const s = await proposalOf(solar.id);
    const b = await proposalOf(battery.id);
    expect(s!.payload).toEqual(expect.objectContaining({ signal: "PROPOSAL_SENT", amount: 21000 }));
    expect(s!.payload).not.toHaveProperty("remarks");
    expect(b!.payload).toMatchObject({
      signal: "PROPOSAL_SENT",
      remarks: `Amount tracked in ${solar.ref}.`,
    });
    expect(b!.payload).not.toHaveProperty("amount");
  });

  it("loses only the Ref IDs without a deal when the CRM lead is disqualified", async () => {
    const fake = withPipelines(new FakeHubSpotCrm());
    const heat = await insertLead(creditexId, { leadId: "32" }, { groupKey: "CX-SUB3" });
    const ac = await insertLead(
      creditexId,
      { leadId: "32" },
      { groupKey: "CX-SUB3", product: "Aircon" },
    );
    fake.leads.set("32", {
      hs_pipeline_stage: "unqualified-stage-id",
      hs_v2_date_entered_current_stage: "2026-12-10T00:00:00.000Z",
      hs_lead_disqualification_reason: "Only wanted a heat pump",
    });
    fake.deals.set("720", {
      pipeline: "p-sales",
      dealstage: "s-proposal",
      createdate: new Date().toISOString(),
      proposal_sent_date: "2026-12-04",
      total_amount: "9800",
    });
    // A battery upsell: not a product Creditex sent, so ignored.
    fake.deals.set("721", {
      pipeline: "p-sb",
      dealstage: "sb-proposal",
      createdate: new Date().toISOString(),
      proposal_sent_date: "2026-12-05",
      total_amount: "12000",
    });
    fake.leadDeals.set("32", ["720", "721"]);

    await sync(fake);

    expect((await signals(heat.id)).map((s) => s.payload)).toEqual([
      {
        crediteX_ref_id: heat.ref,
        signal: "CONTACTED",
        signal_time: "2026-12-04T00:00:00+11:00",
        partner_status: "Disqualified",
      },
      {
        crediteX_ref_id: heat.ref,
        signal: "PROPOSAL_SENT",
        signal_time: "2026-12-04T00:00:00+11:00",
        partner_status: "Proposal Sent",
        amount: 9800,
      },
    ]);
    expect((await signals(ac.id)).map((s) => s.payload)).toEqual([
      // Disqualified for a reason given by the customer: spoken to.
      {
        crediteX_ref_id: ac.ref,
        signal: "CONTACTED",
        signal_time: "2026-12-10T11:00:00+11:00",
        partner_status: "Disqualified",
      },
      {
        crediteX_ref_id: ac.ref,
        signal: "CLOSED_LOST",
        signal_time: "2026-12-10T11:00:00+11:00",
        partner_status: "Disqualified",
        reason: "Only wanted a heat pump",
      },
    ]);
  });

  it("falls back to a deal whose pipeline names no product, shared by every Ref ID", async () => {
    const fake = withPipelines(new FakeHubSpotCrm());
    const heat = await insertLead(creditexId, { leadId: "33" }, { groupKey: "CX-SUB4" });
    const ac = await insertLead(
      creditexId,
      { leadId: "33" },
      { groupKey: "CX-SUB4", product: "Aircon" },
    );
    fake.leads.set("33", { hs_pipeline_stage: "qualified-stage-id" });
    fake.deals.set("730", {
      pipeline: "p-general",
      dealstage: "g-proposal",
      createdate: new Date().toISOString(),
      proposal_sent_date: "2026-12-04",
      total_amount: "5000",
    });
    fake.leadDeals.set("33", ["730"]);

    await sync(fake);

    const proposalOf = async (id: string) =>
      (await signals(id)).find((x) => x.payload.signal === "PROPOSAL_SENT")!;
    // No Solar Ref ID: the amount goes on the first one received.
    expect((await proposalOf(heat.id)).payload).toMatchObject({
      signal: "PROPOSAL_SENT",
      amount: 5000,
    });
    expect((await proposalOf(heat.id)).payload).not.toHaveProperty("remarks");
    expect((await proposalOf(ac.id)).payload).toMatchObject({
      signal: "PROPOSAL_SENT",
      remarks: `Amount tracked in ${heat.ref}.`,
    });
    expect((await proposalOf(ac.id)).payload).not.toHaveProperty("amount");
  });

  it("sends CLOSED_LOST with the time the deal entered its lost stage", async () => {
    const fake = new FakeHubSpotCrm();
    const lead = await insertLead(creditexId, { leadId: "40" });
    fake.leads.set("40", { hs_pipeline_stage: "qualified-stage-id" });
    fake.deals.set("800", {
      pipeline: "p-sales",
      dealstage: "s-lost",
      createdate: new Date().toISOString(),
      hs_v2_date_entered_current_stage: "2026-12-03T22:10:00.000Z",
      closed_lost_reason: "Customer chose another provider",
    });
    fake.leadDeals.set("40", ["800"]);

    await sync(fake);

    expect((await signals(lead.id)).map((s) => s.payload)).toEqual([
      {
        crediteX_ref_id: lead.ref,
        signal: "CLOSED_LOST",
        signal_time: "2026-12-04T09:10:00+11:00",
        partner_status: "Lost Customer",
        reason: "Customer chose another provider",
      },
    ]);
  });

  it("keeps reading a sold Creditex lead past the sync window until it is installed", async () => {
    const fake = new FakeHubSpotCrm();
    const sold = await insertLead(creditexId, { leadId: "50" }, { receivedDaysAgo: 400 });
    const installed = await insertLead(creditexId, { leadId: "51" }, { receivedDaysAgo: 400 });
    const other = await insertLead(
      otherId,
      { leadId: "52" },
      { receivedDaysAgo: 400, ref: "E-52" },
    );
    for (const [l, installedAt] of [
      [sold, null],
      [installed, new Date("2026-01-10T00:00:00Z")],
      [other, null],
    ] as const) {
      await t.db
        .insertInto("lead_outcomes")
        .values({
          lead_id: l.id,
          hubspot_lead_id: "x",
          sold: true,
          sold_at: new Date("2025-12-01T00:00:00Z"),
          installed_at: installedAt,
          synced_at: new Date(Date.now() - 2 * 86_400_000),
        })
        .execute();
    }
    for (const id of ["50", "51", "52"]) {
      fake.leads.set(id, { hs_pipeline_stage: "qualified-stage-id" });
      fake.deals.set(`9${id}`, {
        pipeline: "p-assess",
        dealstage: "a-done",
        createdate: new Date().toISOString(),
        sale_date: "2025-12-01",
        installation_date: "2026-11-30",
        total_amount: "12000",
      });
      fake.leadDeals.set(id, [`9${id}`]);
    }

    // Read at night, when leads not read for 20 hours are due.
    await t.db.deleteFrom("service_status").where("name", "=", "outcome-sync").execute();
    await runOutcomeSync({
      db: t.db,
      config: testConfig(t.url, { HUBSPOT_ENABLED: "true", OUTCOME_SYNC_ENABLED: "true" }),
      log,
      adapterDeps: {
        fetch: fake.fetch,
        env: { HS_TEST_TOKEN: "test-token" },
        sleep: async () => {},
      },
      now: () => new Date("2026-12-20T16:00:00Z"), // 3 am in Sydney
      queuePartnerSignals: async (leadId) => queued.push(leadId),
    });

    const installedAt = async (id: string) =>
      (
        await t.db
          .selectFrom("lead_outcomes")
          .select("installed_at")
          .where("lead_id", "=", id)
          .executeTakeFirstOrThrow()
      ).installed_at;
    expect((await installedAt(sold.id))?.toISOString()).toBe("2026-11-29T13:00:00.000Z");
    expect((await signals(sold.id)).map((s) => s.payload)).toContainEqual(
      expect.objectContaining({ signal: "INSTALLATION_COMPLETED", event_date: "2026-11-30" }),
    );
    // Already installed, and other sources: left alone past the window.
    expect((await installedAt(installed.id))?.toISOString()).toBe("2026-01-10T00:00:00.000Z");
    expect(await installedAt(other.id)).toBeNull();
  });

  it("raises nothing for another source's leads, and reads no call history for them", async () => {
    const fake = new FakeHubSpotCrm();
    const lead = await insertLead(otherId, { leadId: "60" }, { ref: "E-60" });
    fake.leads.set("60", {
      hs_pipeline_stage: "connected-stage-id",
      hs_calls_connected_count: "1",
    });

    await sync(fake);

    expect(await signals(lead.id)).toEqual([]);
    expect(queued).toEqual([]);
    expect(fake.calls.filter((c) => c.path === "/crm/v3/objects/leads/batch/read")).toHaveLength(1);
  });
});

describe("changedRemark", () => {
  it("names what changed", () => {
    expect(changedRemark(["amount"])).toBe("Amount has been changed since the last update.");
    expect(changedRemark(["installation date"])).toBe(
      "Installation date has been changed since the last update.",
    );
    expect(changedRemark(["amount", "date won", "reason"])).toBe(
      "Amount, date won and reason have been changed since the last update.",
    );
  });
});
