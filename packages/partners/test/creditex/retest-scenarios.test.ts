/**
 * Creditex's retest (Customers A and B), step by step as the team would do it in HubSpot: after
 * each step the outcome sync runs, the signals are sent, and a stand-in for Creditex applies them
 * with Creditex's rules (a signal older than the last one is ignored; nothing moves a lead out of
 * Installation Completed). The test checks what Creditex ends up with for each Ref ID.
 */

import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDestination, createOrganisation, createPlatform, type Actor } from "@lim/db";
import { sendLeadSignals } from "../../src/index.js";
import { runOutcomeSync } from "../../../../apps/worker/src/handlers/outcomes.js";
import { createTestDatabase, testConfig, type TestDatabase } from "../../../../test/helpers.js";
import { FakeHubSpotCrm } from "../../../../test/fake-hubspot-crm.js";

const actor: Actor = { type: "system", label: "test" };
const log = { info: () => {}, warn: () => {} };
let t: TestDatabase;
let orgId: string;
let creditexId: string;
let hubspotId: string;
let seq = 0;

/** What Creditex holds for one Ref ID, and every body it received. */
interface CreditexRecord {
  stage: string | null;
  lastTime: number;
  amount: string | null;
  eventDate: string | null;
  reason: string | null;
  remarks: string[];
  received: Record<string, string>[];
  ignored: string[];
}
let creditex: Map<string, CreditexRecord>;

/** Every body sent, by test and step: written to RETEST_TRACE (a file path) when it is set. */
const trace: { test: string; step: number; body: Record<string, string>; ignored: boolean }[] = [];
let step = 0;

/** Creditex's processing rules, applied to one body. */
function applyAtCreditex(body: Record<string, string>) {
  const ref = body["crediteX_ref_id"]!;
  const r: CreditexRecord = creditex.get(ref) ?? {
    stage: null,
    lastTime: 0,
    amount: null,
    eventDate: null,
    reason: null,
    remarks: [],
    received: [],
    ignored: [],
  };
  creditex.set(ref, r);
  r.received.push(body);
  const time = Date.parse(body["signal_time"]!);
  const older = time < r.lastTime;
  const leavesInstalled =
    r.stage === "INSTALLATION_COMPLETED" && body["signal"] !== "INSTALLATION_COMPLETED";
  trace.push({
    test: expect.getState().currentTestName ?? "",
    step,
    body,
    ignored: older || leavesInstalled,
  });
  if (older || leavesInstalled) {
    r.ignored.push(body["signal"]!);
    return;
  }
  r.lastTime = time;
  r.stage = body["signal"]!;
  if (body["amount"] && Number(body["amount"]) > 0) r.amount = body["amount"];
  if (body["event_date"]) r.eventDate = body["event_date"];
  if (body["reason"]) r.reason = body["reason"];
  if (body["remarks"]) r.remarks.push(body["remarks"]);
}

const config = () =>
  testConfig(t.url, {
    HUBSPOT_ENABLED: "true",
    OUTCOME_SYNC_ENABLED: "true",
    CREDITEX_PLATFORM_CODE: "CREDITEX",
    CREDITEX_SIGNAL_URL: "http://creditex.test/signals",
  });

/** One step: the outcome sync reads HubSpot, then each lead's signals are sent to "Creditex". */
async function syncAndSend(fake: FakeHubSpotCrm, leadIds: string[]) {
  step++;
  await t.db.deleteFrom("service_status").where("name", "=", "outcome-sync").execute();
  await runOutcomeSync({
    db: t.db,
    config: config(),
    log,
    adapterDeps: { fetch: fake.fetch, env: { HS_TEST_TOKEN: "test-token" }, sleep: async () => {} },
    queuePartnerSignals: async () => {},
  });
  for (const id of leadIds) {
    await sendLeadSignals(
      {
        db: t.db,
        config: config(),
        log: log as never,
        mailer: null,
        fetchImpl: async (_url, init) => {
          applyAtCreditex(JSON.parse(String(init?.body)) as Record<string, string>);
          return new Response("ok", { status: 200 });
        },
      },
      { id: `job-${id}`, retryCount: 0, data: { leadId: id } },
    );
  }
}

/** The signals each Ref ID received in this step (and resets the list). */
function newSignals(...refs: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const ref of refs) {
    const r = creditex.get(ref);
    out[ref] = (r?.received ?? []).map((b) => b["signal"]!);
    if (r) r.received = [];
  }
  return out;
}

async function insertLead(
  crmLeadId: string,
  groupKey: string,
  ref: string,
  product: string,
): Promise<string> {
  seq++;
  // Received before the deals are made: a contact's deal counts only if created after the lead.
  const received = new Date(Date.parse("2026-12-09T09:00:00+11:00") + seq * 1000);
  const row = await t.db
    .insertInto("leads")
    .values({
      lead_ref: `LD-RT${seq}`,
      organisation_id: orgId,
      platform_id: creditexId,
      external_lead_id: ref,
      group_key: groupKey,
      product_interest: product,
      status: "delivered",
      consent_status: "not_captured",
      first_name: "Test",
      last_name: "Retest",
      phone_enc: randomBytes(8),
      phone_bidx: randomBytes(8),
      verbal_consent: false,
      transferred_at: received,
      received_at: received,
      retention_until: new Date(Date.now() + 86_400_000),
      destination_id: hubspotId,
      destination_ids: JSON.stringify({ leadId: crmLeadId, contactId: `7${crmLeadId}` }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

// HubSpot ids are numbers: Lead 71 (contact 771) is Customer A, Lead 72 (contact 772) Customer B.

/** Carbon Savers' NSW pipelines, as named in HubSpot (emojis included). */
function carbonSaversHubSpot(): FakeHubSpotCrm {
  const fake = new FakeHubSpotCrm();
  fake.dealPipelines.push(
    {
      id: "hp-sales",
      label: "NSW Heat Pumps - Sales",
      stages: [
        { id: "hp-new", label: "New Deal" },
        { id: "hp-proposal", label: "Proposal Sent" },
        { id: "hp-sale", label: "COMPLETED SALE ✅✅" },
        { id: "hp-lost", label: "Lost Customer❌❌" },
      ],
    },
    {
      id: "hp-inst",
      label: "NSW Heat Pumps - Installations",
      stages: [
        { id: "hpi-review", label: "New Deal Review" },
        { id: "hpi-sched", label: "Installation Scheduled" },
        { id: "hpi-done", label: "Installation Completed 👷✅" },
        { id: "hpi-pay", label: "Payment Pending" },
      ],
    },
    {
      id: "sb-sales",
      label: "NSW - Solar + Battery Sales",
      stages: [
        { id: "sb-new", label: "New Deal" },
        { id: "sb-proposal", label: "Proposal Sent" },
        { id: "sb-sale", label: "COMPLETED SALE ✅✅" },
        { id: "sb-lost", label: "Lost Customer❌❌" },
      ],
    },
    {
      id: "sb-inst",
      label: "NSW - Solar + Battery Installations",
      stages: [
        { id: "sbi-assess", label: "To Be Assessed" },
        { id: "sbi-sched", label: "Installation Scheduled" },
        { id: "sbi-done", label: "Installation Completed 👷✅" },
        { id: "sbi-pay", label: "Payment Pending" },
      ],
    },
  );
  return fake;
}

const sydney = (ymd: string, hm = "00:00") => new Date(`${ymd}T${hm}:00+11:00`).toISOString();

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
  creditex = new Map();
  step = 0;
  await t.db.deleteFrom("leads").execute();
});

afterAll(async () => {
  if (process.env["RETEST_TRACE"])
    writeFileSync(process.env["RETEST_TRACE"], JSON.stringify(trace));
  await t?.destroy();
});

describe("Creditex retest", () => {
  it("Customer A: heat pump, and Solar + Battery on one deal, through to installed", async () => {
    const HP = "CX-2223MX6T46";
    const SOLAR = "CX-2223MV8Q3A";
    const BATTERY = "CX-2223NCVPAB";
    const ids = [
      await insertLead("71", "SUB-A", HP, "Heatpump"),
      await insertLead("71", "SUB-A", SOLAR, "Solar"),
      await insertLead("71", "SUB-A", BATTERY, "Battery"),
    ];
    const fake = carbonSaversHubSpot();
    fake.leadContacts.set("71", ["771"]);
    fake.contacts.set("771", {});

    // 1. The Lead is qualified (the team spoke to the customer).
    fake.leads.set("71", {
      hs_pipeline_stage: "qualified-stage-id",
      "hs_v2_date_entered_qualified-stage-id": sydney("2026-12-10", "10:00"),
    });
    await syncAndSend(fake, ids);
    expect(newSignals(HP, SOLAR, BATTERY)).toEqual({
      [HP]: ["CONTACTED"],
      // Contacted comes from the Lead, shared by the submission (not in Creditex's list).
      [SOLAR]: ["CONTACTED"],
      [BATTERY]: ["CONTACTED"],
    });

    // 2. A heat pump deal and one Solar + Battery deal (the combined amount), proposals sent.
    //    The Lead keeps only the newest deal; the other stays on the contact.
    fake.deals.set("901", {
      pipeline: "hp-sales",
      dealstage: "hp-proposal",
      createdate: sydney("2026-12-11", "09:00"),
      proposal_sent_date: "2026-12-11",
      amount: "5000",
    });
    fake.deals.set("902", {
      pipeline: "sb-sales",
      dealstage: "sb-proposal",
      createdate: sydney("2026-12-11", "09:30"),
      proposal_sent_date: "2026-12-11",
      amount: "20000",
    });
    fake.leadDeals.set("71", ["902"]);
    fake.contactDeals.set("771", ["901", "902"]);
    await syncAndSend(fake, ids);
    expect(newSignals(HP, SOLAR, BATTERY)).toEqual({
      [HP]: ["PROPOSAL_SENT"],
      [SOLAR]: ["PROPOSAL_SENT"],
      [BATTERY]: ["PROPOSAL_SENT"],
    });

    // 3. Both sales completed; HubSpot's workflow copies each deal into Installations.
    fake.deals.set("901", {
      ...fake.deals.get("901"),
      dealstage: "hp-sale",
      sale_date: "2026-12-12",
    });
    fake.deals.set("902", {
      ...fake.deals.get("902"),
      dealstage: "sb-sale",
      sale_date: "2026-12-12",
    });
    fake.deals.set("903", {
      pipeline: "hp-inst",
      dealstage: "hpi-review",
      createdate: sydney("2026-12-12", "11:00"),
      sale_date: "2026-12-12",
      amount: "5000",
    });
    fake.deals.set("904", {
      pipeline: "sb-inst",
      dealstage: "sbi-assess",
      createdate: sydney("2026-12-12", "11:05"),
      sale_date: "2026-12-12",
      amount: "20000",
    });
    fake.contactDeals.set("771", ["901", "902", "903", "904"]);
    await syncAndSend(fake, ids);
    expect(newSignals(HP, SOLAR, BATTERY)).toEqual({
      [HP]: ["CLOSED_WON"],
      [SOLAR]: ["CLOSED_WON"],
      [BATTERY]: ["CLOSED_WON"],
    });

    // 4. Both installed.
    for (const [id, stage] of [
      ["903", "hpi-done"],
      ["904", "sbi-done"],
    ] as const) {
      fake.deals.set(id, {
        ...fake.deals.get(id),
        dealstage: stage,
        installation_date: "2026-12-13",
        hs_v2_date_entered_current_stage: sydney("2026-12-13", "15:00"),
      });
    }
    await syncAndSend(fake, ids);
    expect(newSignals(HP, SOLAR, BATTERY)).toEqual({
      [HP]: ["INSTALLATION_COMPLETED"],
      [SOLAR]: ["INSTALLATION_COMPLETED"],
      [BATTERY]: ["INSTALLATION_COMPLETED"],
    });

    // Nothing more on another sync.
    await syncAndSend(fake, ids);
    expect(newSignals(HP, SOLAR, BATTERY)).toEqual({ [HP]: [], [SOLAR]: [], [BATTERY]: [] });

    // What Creditex holds: nothing ignored, the amount only on Solar.
    const at = (ref: string) => creditex.get(ref)!;
    expect(at(HP)).toMatchObject({
      stage: "INSTALLATION_COMPLETED",
      amount: "5000.00",
      eventDate: "2026-12-13",
      ignored: [],
    });
    expect(at(SOLAR)).toMatchObject({
      stage: "INSTALLATION_COMPLETED",
      amount: "20000.00",
      eventDate: "2026-12-13",
      remarks: [],
      ignored: [],
    });
    expect(at(BATTERY)).toMatchObject({
      stage: "INSTALLATION_COMPLETED",
      amount: null,
      eventDate: "2026-12-13",
      ignored: [],
    });
    expect(new Set(at(BATTERY).remarks)).toEqual(new Set([`Amount tracked in ${SOLAR}.`]));
  });

  it("Customer B: heat pump lost; Solar proposal, amount corrected, then won", async () => {
    const HP = "CX-2223MX6UYS";
    const SOLAR = "CX-2223MRBV3N";
    const BATTERY = "CX-2223NKPLTH";
    const ids = [
      await insertLead("72", "SUB-B", HP, "Heatpump"),
      await insertLead("72", "SUB-B", SOLAR, "Solar"),
      await insertLead("72", "SUB-B", BATTERY, "Battery"),
    ];
    const fake = carbonSaversHubSpot();
    fake.leadContacts.set("72", ["772"]);
    fake.contacts.set("772", {});

    // 1. The Lead is qualified.
    fake.leads.set("72", {
      hs_pipeline_stage: "qualified-stage-id",
      "hs_v2_date_entered_qualified-stage-id": sydney("2026-12-10", "10:00"),
    });
    await syncAndSend(fake, ids);
    expect(newSignals(HP, SOLAR, BATTERY)).toEqual({
      [HP]: ["CONTACTED"],
      [SOLAR]: ["CONTACTED"],
      // Not what Creditex asked ("no updates"): the Battery shares the submission's Lead.
      [BATTERY]: ["CONTACTED"],
    });

    // 2. The heat pump deal is lost (with a reason); the Solar + Battery proposal is sent.
    fake.deals.set("911", {
      pipeline: "hp-sales",
      dealstage: "hp-lost",
      createdate: sydney("2026-12-11", "09:00"),
      hs_v2_date_entered_current_stage: sydney("2026-12-11", "12:00"),
      closed_lost_reason: "Quoted - Found a Cheaper Quote",
      amount: "6000",
    });
    fake.deals.set("912", {
      pipeline: "sb-sales",
      dealstage: "sb-proposal",
      createdate: sydney("2026-12-11", "09:30"),
      proposal_sent_date: "2026-12-11",
      amount: "15000",
    });
    fake.leadDeals.set("72", ["912"]);
    fake.contactDeals.set("772", ["911", "912"]);
    await syncAndSend(fake, ids);
    expect(newSignals(HP, SOLAR, BATTERY)).toEqual({
      [HP]: ["CLOSED_LOST"],
      [SOLAR]: ["PROPOSAL_SENT"],
      // The Battery follows the shared Solar + Battery deal (no amount).
      [BATTERY]: ["PROPOSAL_SENT"],
    });

    // 3. The proposal amount is corrected.
    fake.deals.set("912", { ...fake.deals.get("912"), amount: "15500" });
    await syncAndSend(fake, ids);
    expect(newSignals(HP, SOLAR, BATTERY)).toEqual({
      [HP]: [],
      [SOLAR]: ["PROPOSAL_SENT"],
      // The Battery has no amount, so nothing changed for it.
      [BATTERY]: [],
    });

    // 4. Won: the sale is completed and copied into Installations.
    fake.deals.set("912", {
      ...fake.deals.get("912"),
      dealstage: "sb-sale",
      sale_date: "2026-12-12",
    });
    fake.deals.set("913", {
      pipeline: "sb-inst",
      dealstage: "sbi-assess",
      createdate: sydney("2026-12-12", "11:00"),
      sale_date: "2026-12-12",
      amount: "15500",
    });
    fake.contactDeals.set("772", ["911", "912", "913"]);
    await syncAndSend(fake, ids);
    expect(newSignals(HP, SOLAR, BATTERY)).toEqual({
      [HP]: [],
      [SOLAR]: ["CLOSED_WON"],
      [BATTERY]: ["CLOSED_WON"],
    });

    const at = (ref: string) => creditex.get(ref)!;
    expect(at(HP)).toMatchObject({
      stage: "CLOSED_LOST",
      reason: "Quoted - Found a Cheaper Quote",
      ignored: [],
    });
    expect(at(SOLAR)).toMatchObject({
      stage: "CLOSED_WON",
      amount: "15500.00",
      eventDate: "2026-12-12",
      remarks: ["Amount has been changed since the last update."],
      ignored: [],
    });
    expect(at(BATTERY)).toMatchObject({ stage: "CLOSED_WON", amount: null, ignored: [] });
  });
});
