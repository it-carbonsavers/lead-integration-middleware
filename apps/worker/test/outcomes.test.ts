import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "kysely";
import {
  createDestination,
  createOrganisation,
  createPlatform,
  decryptLeadPii,
  phoneIndex,
  type Actor,
} from "@lim/db";
import { runOutcomeSync } from "../src/handlers/outcomes.js";
import { markRecreated } from "../src/handlers/hubspot-import.js";
import { createTestDatabase, testConfig, type TestDatabase } from "../../../test/helpers.js";
import { FakeHubSpotCrm } from "../../../test/fake-hubspot-crm.js";

const actor: Actor = { type: "system", label: "test" };
const log = { info: () => {}, warn: () => {} };
let t: TestDatabase;
let orgId: string;
let platformId: string;
let hubspotId: string;
let mockId: string;
let seq = 0;

async function insertLead(
  destinationId: string,
  ids: Record<string, string>,
  over: { status?: string; receivedDaysAgo?: number } = {},
): Promise<string> {
  seq++;
  const row = await t.db
    .insertInto("leads")
    .values({
      lead_ref: `LD-TEST${seq}`,
      organisation_id: orgId,
      platform_id: platformId,
      external_lead_id: `E-${seq}`,
      status: (over.status ?? "delivered") as "delivered",
      consent_status: "not_captured",
      first_name: "Test",
      last_name: "Lead",
      phone_enc: randomBytes(8),
      phone_bidx: randomBytes(8),
      verbal_consent: false,
      transferred_at: new Date(),
      received_at: new Date(Date.now() - (over.receivedDaysAgo ?? 1) * 86_400_000),
      retention_until: new Date(Date.now() + 86_400_000),
      destination_id: destinationId,
      destination_ids: JSON.stringify(ids),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

const outcome = (leadId: string) =>
  t.db.selectFrom("lead_outcomes").selectAll().where("lead_id", "=", leadId).executeTakeFirst();

function deps(fake: FakeHubSpotCrm, over: Record<string, string> = {}) {
  return {
    db: t.db,
    config: testConfig(t.url, {
      HUBSPOT_ENABLED: "true",
      OUTCOME_SYNC_ENABLED: "true",
      ...over,
    }),
    log,
    adapterDeps: { fetch: fake.fetch, env: { HS_TEST_TOKEN: "test-token" }, sleep: async () => {} },
  };
}

beforeAll(async () => {
  t = await createTestDatabase();
  orgId = (await createOrganisation(t.db, { name: "Org", slug: "org" }, actor)).id;
  platformId = (
    await createPlatform(
      t.db,
      { organisationId: orgId, code: "TST01", displayName: "Test", rateLimitPerMin: 100 },
      actor,
    )
  ).id;
  hubspotId = (
    await createDestination(
      t.db,
      {
        type: "hubspot",
        name: "HubSpot",
        isDefault: false,
        config: {},
        credentialRef: "HS_TEST_TOKEN",
      },
      actor,
    )
  ).id;
  mockId = (
    await createDestination(
      t.db,
      { type: "mock", name: "Mock", isDefault: true, config: {}, credentialRef: "NONE_REQUIRED" },
      actor,
    )
  ).id;
});

afterAll(async () => {
  await t?.destroy();
});

describe("runOutcomeSync", () => {
  it("does nothing while switched off", async () => {
    const fake = new FakeHubSpotCrm();
    const r = await runOutcomeSync(deps(fake, { OUTCOME_SYNC_ENABLED: "false" }));
    expect(r.status).toBe("disabled");
    expect(fake.calls).toHaveLength(0);
  });

  it("reads the Lead Source Sub-Method options from HubSpot and keeps the last list read", async () => {
    const fake = new FakeHubSpotCrm();
    fake.subMethodOptions = [
      { label: "Meta", value: "Meta", displayOrder: 2 },
      { label: "CS Website", value: "CS Website", displayOrder: 0 },
      { label: "Old option", value: "Old option", displayOrder: 1, hidden: true },
      { label: "Google", value: "Google", displayOrder: 1 },
    ];
    const r = await runOutcomeSync(deps(fake));
    const expected = [
      { value: "CS Website", label: "CS Website" },
      { value: "Google", label: "Google" },
      { value: "Meta", label: "Meta" },
    ];
    expect(r.subMethodOptions).toEqual(expected);
    const saved = async () =>
      (
        await t.db
          .selectFrom("service_status")
          .select("detail")
          .where("name", "=", "outcome-sync")
          .executeTakeFirstOrThrow()
      ).detail as { subMethodOptions: unknown };
    expect((await saved()).subMethodOptions).toEqual(expected);

    // A new option added in HubSpot appears on the next run.
    fake.subMethodOptions.push({ label: "New Channel", value: "New Channel", displayOrder: 9 });
    expect((await runOutcomeSync(deps(fake))).subMethodOptions).toHaveLength(4);

    // When HubSpot refuses the read, the last list is kept.
    fake.subMethodOptions = null;
    expect((await runOutcomeSync(deps(fake))).subMethodOptions).toHaveLength(4);
    expect((await saved()).subMethodOptions).toHaveLength(4);
  });

  it("stores outcomes only for this database's HubSpot-delivered leads", async () => {
    const fake = new FakeHubSpotCrm();
    fake.leads.set("10", {
      hs_pipeline_stage: "qualified-stage-id",
      hs_calls_attempted_count: "2",
      hs_calls_connected_count: "1",
      activities_interested: "Solar;Battery",
      lead_source_sub_method: "Google",
    });
    fake.deals.set("500", {
      pipeline: "p-assess",
      dealstage: "a-1",
      createdate: new Date().toISOString(),
      total_amount: "8200.50",
      amount: "100",
    });
    // A second deal of the same lead, still at the proposal stage.
    fake.deals.set("501", {
      pipeline: "p-sales",
      dealstage: "s-proposal",
      createdate: new Date().toISOString(),
      total_amount: "3000",
    });
    fake.leadDeals.set("10", ["500", "501"]);
    // The contact keeps the campaign of an earlier lead: it does not make this lead retargeting.
    fake.contacts.set("c1", { applied_campaign_discount: "Upsell Campaign" });

    const delivered = await insertLead(hubspotId, { contactId: "c1", leadId: "10" });
    const missing = await insertLead(hubspotId, { contactId: "c2", leadId: "77" });
    const viaMock = await insertLead(mockId, { recordId: "m1" });
    const failed = await insertLead(hubspotId, {}, { status: "failed" });
    const tooOld = await insertLead(hubspotId, { leadId: "10" }, { receivedDaysAgo: 400 });

    const r = await runOutcomeSync(deps(fake));
    expect(r).toMatchObject({ status: "done", checked: 2, updated: 2, missing: 1, errors: [] });

    const o = await outcome(delivered);
    expect(o).toMatchObject({
      hubspot_lead_id: "10",
      lead_stage: "Qualified [Create Deal]",
      calls_attempted: 2,
      calls_connected: 1,
      deal_id: "500",
      sold: true,
      sale_value: "8200.50",
      sale_value_field: "total_amount",
      products: ["Solar", "Battery"],
      campaigns: [],
      retargeting: false,
      source_sub_method: "Google",
    });
    expect(o!.sold_at).not.toBeNull();
    // Every deal of the lead is kept, linked to the lead, with its own values.
    const deals = await t.db
      .selectFrom("lead_deals")
      .select(["deal_id", "linked", "sold", "sale_value", "quote_value"])
      .where("lead_id", "=", delivered)
      .orderBy("deal_id")
      .execute();
    expect(deals).toEqual([
      { deal_id: "500", linked: true, sold: true, sale_value: "8200.50", quote_value: "8200.50" },
      { deal_id: "501", linked: true, sold: false, sale_value: null, quote_value: "3000.00" },
    ]);
    expect(await outcome(missing)).toMatchObject({ missing: true });
    expect(await outcome(viaMock)).toBeUndefined();
    expect(await outcome(failed)).toBeUndefined();
    expect(await outcome(tooOld)).toBeUndefined();

    // A later run re-reads the lead once it changed in HubSpot: it keeps the first sale date and
    // refreshes the rest.
    const firstSold = o!.sold_at;
    fake.leads.set("10", {
      hs_pipeline_stage: "qualified-stage-id",
      hs_calls_attempted_count: "4",
      hs_lastmodifieddate: new Date().toISOString(),
    });
    await runOutcomeSync(deps(fake));
    const again = await outcome(delivered);
    expect(again!.calls_attempted).toBe(4);
    expect(again!.sold_at?.getTime()).toBe(firstSold!.getTime());

    // Once HubSpot has the sale, approval and installation dates, they are stored (a changed deal
    // re-reads its lead).
    fake.deals.set("500", {
      ...fake.deals.get("500")!,
      hs_lastmodifieddate: new Date(Date.now() + 1000).toISOString(),
      pipeline: "p-assess",
      dealstage: "a-done",
      sale_date: "2026-11-08",
      approval_date: "2026-11-15",
      installation_date: "2026-11-30",
    });
    await runOutcomeSync(deps(fake));
    const dated = await outcome(delivered);
    expect(dated!.sold_at?.toISOString()).toBe("2026-11-08T00:00:00.000Z");
    expect(dated!.approved_at?.toISOString()).toBe("2026-11-15T00:00:00.000Z");
    expect(dated!.installed_at?.toISOString()).toBe("2026-11-30T00:00:00.000Z");
    const deal = await t.db
      .selectFrom("lead_deals")
      .select(["installed_at"])
      .where("lead_id", "=", delivered)
      .where("deal_id", "=", "500")
      .executeTakeFirstOrThrow();
    expect(deal.installed_at?.toISOString()).toBe("2026-11-30T00:00:00.000Z");
  });

  it("with no earlier check, re-reads every recent lead once, asking to run again until done", async () => {
    await t.db.deleteFrom("service_status").where("name", "=", "outcome-sync").execute();
    const fake = new FakeHubSpotCrm();
    fake.leads.set("20", { hs_pipeline_stage: "new-stage-id" });
    fake.leads.set("21", { hs_pipeline_stage: "new-stage-id" });
    const a = await insertLead(hubspotId, { leadId: "20" });
    const b = await insertLead(hubspotId, { leadId: "21" });
    // Read two hours ago: due again.
    for (const [id, hs] of [
      [a, "20"],
      [b, "21"],
    ] as const)
      await t.db
        .insertInto("lead_outcomes")
        .values({
          lead_id: id,
          hubspot_lead_id: hs,
          synced_at: new Date(Date.now() - 2 * 3_600_000),
        })
        .execute();

    const first = await runOutcomeSync(deps(fake, { OUTCOME_SYNC_BATCH: "1" }));
    expect(first).toMatchObject({ checked: 1, more: true });
    // Further runs drain everything recent that is waiting, then stop asking.
    let more = first.more;
    for (let i = 0; i < 20 && more; i++)
      more = (await runOutcomeSync(deps(fake, { OUTCOME_SYNC_BATCH: "1" }))).more;
    expect(more).toBe(false);
    for (const id of [a, b])
      expect((await outcome(id))!.synced_at.getTime()).toBeGreaterThan(Date.now() - 60_000);
    // The next run only looks for changes: nothing changed, so nothing is read.
    const quiet = await runOutcomeSync(deps(fake));
    expect(quiet).toMatchObject({ mode: "changes", changed: 0, checked: 0, more: false });
  });

  it("re-reads only the leads whose HubSpot lead, contact or deal changed", async () => {
    const fake = new FakeHubSpotCrm();
    for (const id of ["30", "31", "32", "33"])
      fake.leads.set(id, { hs_pipeline_stage: "new-stage-id" });
    fake.leadDeals.set("32", ["530"]);
    fake.deals.set("530", {
      pipeline: "p-sales",
      dealstage: "s-new",
      createdate: new Date().toISOString(),
    });
    const ids = {
      lead: await insertLead(hubspotId, { leadId: "30", contactId: "c30" }),
      contact: await insertLead(hubspotId, { leadId: "31", contactId: "c31" }),
      deal: await insertLead(hubspotId, { leadId: "32", contactId: "c32" }),
      none: await insertLead(hubspotId, { leadId: "33", contactId: "c33" }),
    };
    // Read once (new leads are always read).
    let more = true;
    for (let i = 0; i < 20 && more; i++) more = (await runOutcomeSync(deps(fake))).more;
    const before = Object.fromEntries(
      await Promise.all(
        Object.entries(ids).map(async ([k, id]) => [k, (await outcome(id))!.synced_at.getTime()]),
      ),
    ) as Record<keyof typeof ids, number>;

    const later = new Date(Date.now() + 2000).toISOString();
    fake.leads.set("30", { hs_pipeline_stage: "connected-stage-id", hs_lastmodifieddate: later });
    fake.contacts.set("c31", { lastmodifieddate: later });
    fake.deals.set("530", {
      ...fake.deals.get("530")!,
      dealstage: "s-proposal",
      hs_lastmodifieddate: later,
    });
    await new Promise((r) => setTimeout(r, 2100));

    const r = await runOutcomeSync(deps(fake));
    expect(r).toMatchObject({ mode: "changes", changed: 3, errors: [], more: false });
    expect((await outcome(ids.lead))!.lead_stage).toBe("Connected/Voicemail");
    expect((await outcome(ids.contact))!.synced_at.getTime()).toBeGreaterThan(before.contact);
    expect((await outcome(ids.deal))!.deal_stage).toBe("Proposal Sent");
    expect((await outcome(ids.none))!.synced_at.getTime()).toBe(before.none);

    // Reading them moved the check forward: the same changes are not read again.
    const again = await runOutcomeSync(deps(fake));
    expect(again).toMatchObject({ checked: 0, more: false });
  });

  it("at night re-reads leads not read for 20 hours, even unchanged", async () => {
    const fake = new FakeHubSpotCrm();
    fake.leads.set("50", { hs_pipeline_stage: "new-stage-id" });
    const id = await insertLead(hubspotId, { leadId: "50" });
    let more = true;
    for (let i = 0; i < 20 && more; i++) more = (await runOutcomeSync(deps(fake))).more;
    await t.db
      .updateTable("lead_outcomes")
      .set({ synced_at: new Date(Date.now() - 21 * 3_600_000) })
      .where("lead_id", "=", id)
      .execute();
    const tz = { REPORT_TIMEZONE: "Australia/Melbourne" };
    const at = (hourUtc: number) => () => new Date(Date.UTC(2026, 11, 4, hourUtc));

    // 1 pm in Melbourne (02:00 UTC): not read.
    await runOutcomeSync({ ...deps(fake, tz), now: at(2) });
    expect((await outcome(id))!.synced_at.getTime()).toBeLessThan(Date.now() - 20 * 3_600_000);
    // 3 am in Melbourne (16:00 UTC): read.
    await runOutcomeSync({ ...deps(fake, tz), now: at(16) });
    expect((await outcome(id))!.synced_at.getTime()).toBe(at(16)().getTime());
    // The faked clock left a check time in the future: start the next test from scratch.
    await t.db.deleteFrom("service_status").where("name", "=", "outcome-sync").execute();
  });

  it("records a HubSpot failure without throwing, and keeps deal data when deals are unreadable", async () => {
    const fake = new FakeHubSpotCrm();
    fake.leads.set("10", { hs_pipeline_stage: "connected-stage-id" });
    fake.dealsStatus = 403;
    // The lead changed in HubSpot, so it is read again.
    fake.leads.set("10", {
      hs_pipeline_stage: "connected-stage-id",
      hs_lastmodifieddate: new Date(Date.now() + 1000).toISOString(),
    });
    await sql`UPDATE lead_outcomes SET synced_at = now() - interval '1 day'`.execute(t.db);

    const r = await runOutcomeSync(deps(fake));
    expect(r.dealsUnreadable).toMatch(/^hubspot_403/);
    const rows = await t.db
      .selectFrom("lead_outcomes")
      .selectAll()
      .where("hubspot_lead_id", "=", "10")
      .execute();
    expect(rows[0]).toMatchObject({
      lead_stage: "Connected/Voicemail",
      deal_id: "500",
      sold: true,
    });

    const off = await runOutcomeSync(deps(fake, { HUBSPOT_ENABLED: "false" }));
    expect(off.errors[0]).toMatchObject({ code: "hubspot_disabled" });
  });
});

describe("importing existing HubSpot leads for a source", () => {
  it("adds leads matching the source's Lead Company once, with their contact details, and syncs them", async () => {
    const code = "IMP01";
    const p = await createPlatform(
      t.db,
      { organisationId: orgId, code, displayName: "Importer", rateLimitPerMin: 100 },
      actor,
    );
    await t.db
      .updateTable("platforms")
      .set({ destination_id: hubspotId, hubspot_lead_company: "Example Co" })
      .where("id", "=", p.id)
      .execute();

    const fake = new FakeHubSpotCrm();
    // Two old leads of this company (one 2 years old), one of another company, one we delivered.
    fake.leads.set("901", {
      lead_company: "Example Co",
      hs_createdate: new Date(Date.now() - 730 * 86_400_000).toISOString(),
      hs_pipeline_stage: "qualified-stage-id",
    });
    fake.leads.set("902", {
      lead_company: "Example Co",
      hs_createdate: new Date(Date.now() - 5 * 86_400_000).toISOString(),
      hs_pipeline_stage: "new-stage-id",
    });
    fake.leads.set("903", { lead_company: "Other Co", hs_createdate: new Date().toISOString() });
    fake.leads.set("904", {
      lead_company: "Example Co",
      lim_lead_ref: "LD-ALREADYOURS",
      hs_createdate: new Date().toISOString(),
    });
    fake.leadContacts.set("901", ["9010"]);
    fake.contacts.set("9010", {
      firstname: "Test",
      lastname: "Person",
      mobilephone: "0491 570 006",
      email: "Test.Person@Example.com",
      state: "VIC",
      zip: "3000",
      country: "Australia",
    });
    fake.deals.set("950", {
      pipeline: "p-assess",
      dealstage: "a-1",
      createdate: new Date(Date.now() - 700 * 86_400_000).toISOString(),
      total_amount: "7000",
    });
    fake.contactDeals.set("9010", ["950"]);

    const r = await runOutcomeSync(deps(fake));
    expect(r.imported).toContainEqual({
      platform: code,
      found: 2,
      added: 2,
      detailsUpdated: 1,
      recreated: 0,
    });

    const rows = await t.db
      .selectFrom("leads")
      .leftJoin("lead_outcomes as o", "o.lead_id", "leads.id")
      .select([
        "leads.external_lead_id",
        "leads.first_name",
        "leads.origin",
        "leads.status",
        "leads.destination_ids",
        "o.sold",
        "o.sale_value",
      ])
      .where("leads.platform_id", "=", p.id)
      .orderBy("leads.external_lead_id")
      .execute();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      external_lead_id: "HS-901",
      first_name: "Test",
      origin: "hubspot_import",
      status: "delivered",
      destination_ids: { leadId: "901", contactId: "9010" },
      // Synced even though it is older than the reporting window; the contact's later deal counts.
      sold: true,
      sale_value: "7000.00",
    });
    expect(rows[1]).toMatchObject({ external_lead_id: "HS-902", first_name: "Imported" });

    // Contact details are copied, encrypted, and searchable like API leads.
    const full = await t.db
      .selectFrom("leads")
      .selectAll()
      .where("external_lead_id", "=", "HS-901")
      .executeTakeFirstOrThrow();
    expect(full).toMatchObject({
      first_name: "Test",
      last_name: "Person",
      state: "VIC",
      postcode: "3000",
      country: "AU",
    });
    const pii = decryptLeadPii(full, {
      encryptionKey: t.config.APP_ENCRYPTION_KEY,
      blindIndexKey: t.config.APP_BLIND_INDEX_KEY,
    });
    expect(pii).toMatchObject({ phone: "+61491570006", email: "test.person@example.com" });
    expect(
      full.phone_bidx.equals(
        phoneIndex("+61491570006", {
          encryptionKey: t.config.APP_ENCRYPTION_KEY,
          blindIndexKey: t.config.APP_BLIND_INDEX_KEY,
        }),
      ),
    ).toBe(true);

    // Running again adds nothing, and only reads leads created since the newest imported one.
    const again = await runOutcomeSync(deps(fake));
    expect(again.imported).toContainEqual({
      platform: code,
      found: 1,
      added: 0,
      // Details were copied on the first run; they are not read again.
      detailsUpdated: 0,
      recreated: 0,
    });

    // A new lead of this company in HubSpot is added on the next run.
    fake.leads.set("905", { lead_company: "Example Co", hs_createdate: new Date().toISOString() });
    const next = await runOutcomeSync(deps(fake));
    expect(next.imported).toContainEqual({
      platform: code,
      found: 2,
      added: 1,
      detailsUpdated: 0,
      recreated: 0,
    });
  });

  it("marks Leads the portal's workflows re-created for a customer who already had one", async () => {
    const code = "IMP02";
    const p = await createPlatform(
      t.db,
      { organisationId: orgId, code, displayName: "Recreated", rateLimitPerMin: 100 },
      actor,
    );
    await t.db
      .updateTable("platforms")
      .set({ destination_id: hubspotId, hubspot_lead_company: "Recreated Co" })
      .where("id", "=", p.id)
      .execute();

    const fake = new FakeHubSpotCrm();
    const add = (id: string, daysAgo: number, contact: string, source: string, detail?: string) => {
      fake.leads.set(id, {
        lead_company: "Recreated Co",
        hs_createdate: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
        hs_object_source: source,
        ...(detail ? { hs_object_source_detail_1: detail } : {}),
      });
      fake.leadContacts.set(id, [contact]);
    };
    const WF = "AUTOMATION_PLATFORM";
    add("921", 10, "9210", WF, "Lead Generation"); // the source's lead
    add("922", 8, "9210", WF, "Create Leads for Stale HW Deals"); // re-created
    add("923", 6, "9210", WF, "A workflow added later"); // re-created: any other workflow
    add("924", 5, "9210", "CRM_UI"); // re-created by a user
    add("925", 4, "9210", WF, "lead generation"); // the customer came in again: counts
    add("926", 3, "9220", WF, "Create Leads for Stale HW Deals"); // first lead of its customer
    add("927", 2, "9230", WF, "Lead Generation");

    const r = await runOutcomeSync(deps(fake));
    expect(r.imported).toContainEqual(
      expect.objectContaining({ platform: code, added: 7, recreated: 3 }),
    );
    const rows = async () =>
      Object.fromEntries(
        (
          await t.db
            .selectFrom("leads")
            .leftJoin("leads as o", "o.id", "leads.recreated_of")
            .select([
              "leads.external_lead_id",
              "o.external_lead_id as of",
              "leads.hubspot_created_by",
            ])
            .where("leads.platform_id", "=", p.id)
            .execute()
        ).map((l) => [l.external_lead_id, { of: l.of, by: l.hubspot_created_by }]),
      );
    expect(await rows()).toEqual({
      "HS-921": { of: null, by: "Lead Generation" },
      "HS-922": { of: "HS-921", by: "Create Leads for Stale HW Deals" },
      "HS-923": { of: "HS-921", by: "A workflow added later" },
      "HS-924": { of: "HS-921", by: "CRM_UI" },
      "HS-925": { of: null, by: "lead generation" },
      "HS-926": { of: null, by: "Create Leads for Stale HW Deals" },
      "HS-927": { of: null, by: "Lead Generation" },
    });

    // Leads imported before the creator was kept are read again from HubSpot and marked.
    await t.db
      .updateTable("leads")
      .set({ hubspot_created_by: null, recreated_of: null })
      .where("platform_id", "=", p.id)
      .execute();
    const again = await runOutcomeSync(deps(fake));
    expect(again.imported).toContainEqual(
      expect.objectContaining({ platform: code, added: 0, recreated: 3 }),
    );
    expect((await rows())["HS-922"]).toEqual({
      of: "HS-921",
      by: "Create Leads for Stale HW Deals",
    });

    // Naming another intake workflow corrects leads already marked.
    expect(
      await markRecreated(t.db, p.id, ["Lead Generation", "Create Leads for Stale HW Deals"]),
    ).toBe(1);
    expect((await rows())["HS-922"]?.of).toBeNull();
  });
});
