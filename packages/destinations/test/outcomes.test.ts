import { describe, expect, it } from "vitest";
import {
  HubSpotOutcomeReader,
  pickCreditedDeal,
  saleValue,
  spokenAt,
  spokenStages,
  startOfDay,
  toDealOutcome,
  type DealOutcome,
} from "../src/index.js";
import { FakeHubSpotCrm } from "../../../test/fake-hubspot-crm.js";

const received = new Date("2026-11-01T00:00:00Z");

function reader(fake: FakeHubSpotCrm, enabled = true) {
  return new HubSpotOutcomeReader({
    enabled,
    baseUrl: "https://hubspot.fake",
    token: "test-token",
    soldPipelinePattern: /assessment|installation/i,
    fetch: fake.fetch,
    sleep: async () => {},
  });
}

function setup() {
  const fake = new FakeHubSpotCrm();
  fake.leads.set("10", {
    hs_pipeline_stage: "qualified-stage-id",
    hs_calls_attempted_count: "3",
    hs_calls_connected_count: "1",
  });
  fake.leads.set("11", {
    hs_pipeline_stage: "unqualified-stage-id",
    hs_lead_disqualification_reason: "Not interested",
    hs_calls_attempted_count: "2",
  });
  return fake;
}

describe("HubSpot outcome reader", () => {
  it("reads stage, calls and the deal linked to the lead, and only reads", async () => {
    const fake = setup();
    fake.deals.set("500", {
      pipeline: "p-assess",
      dealstage: "a-2",
      createdate: "2026-11-02T00:00:00Z",
      proposal_sent_date: "2026-11-05",
      "hs_v2_date_entered_a-1": "2026-11-10T00:00:00Z",
      "hs_v2_date_entered_a-2": "2026-11-12T00:00:00Z",
      total_amount: "",
      amount: "4500",
    });
    fake.leadDeals.set("10", ["500"]);

    const { outcomes, dealsUnreadable } = await reader(fake).read([
      { hubspotLeadId: "10", contactId: "c1", receivedAt: received },
      { hubspotLeadId: "11", contactId: "c2", receivedAt: received },
    ]);

    expect(dealsUnreadable).toBeNull();
    const [a, b] = outcomes;
    expect(a).toMatchObject({
      missing: false,
      leadStage: "Qualified [Create Deal]",
      callsAttempted: 3,
      callsConnected: 1,
      dealCount: 1,
    });
    expect(a!.deal).toMatchObject({
      dealId: "500",
      pipeline: "VIC Heat Pump - Assessments",
      stage: "Awaiting Photos",
      sold: true,
      lost: false,
      saleValue: 4500,
      saleValueField: "amount",
      quoteValue: 4500,
    });
    expect(a!.deal!.soldAt?.toISOString()).toBe("2026-11-10T00:00:00.000Z");
    expect(a!.deal!.proposalSentAt?.toISOString()).toBe("2026-11-05T00:00:00.000Z");
    expect(b).toMatchObject({
      leadStage: "Disqualified",
      disqualificationReason: "Not interested",
      deal: null,
      dealCount: 0,
    });

    // Read-only: GETs and batch/read POSTs only.
    for (const c of fake.calls) {
      expect(c.method === "GET" || c.path.endsWith("/batch/read")).toBe(true);
    }
  });

  it("uses sale_date and approval_date from the deal", async () => {
    const fake = setup();
    // In a sold pipeline: sale_date wins over the pipeline entry date.
    fake.deals.set("600", {
      pipeline: "p-assess",
      dealstage: "a-1",
      createdate: "2026-11-02T00:00:00Z",
      "hs_v2_date_entered_a-1": "2026-11-20T00:00:00Z",
      sale_date: "2026-11-08",
      approval_date: "2026-11-15",
      installation_date: "2026-11-30",
    });
    // Still in the sales pipeline, but a sale_date is filled in: counts as sold.
    fake.deals.set("601", {
      pipeline: "p-sales",
      dealstage: "s-proposal",
      createdate: "2026-11-02T00:00:00Z",
      sale_date: "2026-11-09",
    });
    fake.leadDeals.set("10", ["600"]);
    fake.leadDeals.set("11", ["601"]);

    const { outcomes } = await reader(fake).read([
      { hubspotLeadId: "10", contactId: null, receivedAt: received },
      { hubspotLeadId: "11", contactId: null, receivedAt: received },
    ]);
    const [a, b] = outcomes;
    expect(a!.deal).toMatchObject({ sold: true });
    expect(a!.deal!.soldAt?.toISOString()).toBe("2026-11-08T00:00:00.000Z");
    expect(a!.deal!.approvedAt?.toISOString()).toBe("2026-11-15T00:00:00.000Z");
    // Its installation date is only a booking: the deal has not reached the completed stage.
    expect(a!.deal!.installedAt).toBeNull();
    expect(b!.deal).toMatchObject({ sold: true, lost: false, installedAt: null });
    expect(b!.deal!.soldAt?.toISOString()).toBe("2026-11-09T00:00:00.000Z");
  });

  it("counts a deal installed only at or past its installation-completed stage", async () => {
    const fake = setup();
    const deal = (stage: string, extra: Record<string, string> = {}) => ({
      pipeline: "p-assess",
      dealstage: stage,
      createdate: "2026-11-02T00:00:00Z",
      ...extra,
    });
    for (const id of ["12", "13", "14"]) fake.leads.set(id, { ...fake.leads.get("10")! });
    // Booked: the installation date is set but the job is not done yet.
    fake.deals.set("610", deal("a-2", { hw_installation_date: "2026-11-28" }));
    // Done: the hot water installation date gives the date.
    fake.deals.set("611", deal("a-done", { hw_installation_date: "2026-11-28" }));
    // A later stage, with the HVAC date.
    fake.deals.set("612", deal("a-paid", { hvac_installation_date: "2026-11-29" }));
    // Done, but the date is in the future: when the deal reached the completed stage instead.
    fake.deals.set(
      "613",
      deal("a-done", {
        installation_date: "2999-01-01",
        "hs_v2_date_entered_a-done": "2026-11-30T03:00:00Z",
      }),
    );
    // Cancelled after the install stage: not installed.
    fake.deals.set("614", deal("a-x", { installation_date: "2026-11-28" }));
    for (const [lead, d] of [
      ["10", "610"],
      ["11", "611"],
      ["12", "612"],
      ["13", "613"],
      ["14", "614"],
    ] as const)
      fake.leadDeals.set(lead, [d]);

    const { outcomes } = await reader(fake).read(
      ["10", "11", "12", "13", "14"].map((id) => ({
        hubspotLeadId: id,
        contactId: null,
        receivedAt: received,
      })),
    );
    const installed = outcomes.map((o) => o.deal!.installedAt?.toISOString() ?? null);
    expect(installed).toEqual([
      null,
      "2026-11-28T00:00:00.000Z",
      "2026-11-29T00:00:00.000Z",
      "2026-11-30T03:00:00.000Z",
      null,
    ]);
    expect(outcomes[0]!.deal).toMatchObject({ sold: true });
    expect(outcomes[4]!.deal).toMatchObject({ sold: false, lost: true });
  });

  it("does not count a deal that fell through as sold, even in a sold pipeline", async () => {
    const fake = setup();
    // Cancelled in an Assessments pipeline, with a sale date: the customer did not go ahead.
    fake.deals.set("700", {
      pipeline: "p-assess",
      dealstage: "a-x",
      createdate: "2026-11-02T00:00:00Z",
      "hs_v2_date_entered_a-1": "2026-11-10T00:00:00Z",
      sale_date: "2026-11-08",
      amount: "4500",
    });
    // Closed lost in a sold pipeline.
    fake.deals.set("701", {
      pipeline: "p-assess",
      dealstage: "a-1",
      createdate: "2026-11-02T00:00:00Z",
      hs_is_closed_lost: "true",
      closed_lost_reason: "Changed mind",
    });
    fake.leadDeals.set("10", ["700"]);
    fake.leadDeals.set("11", ["701"]);

    const { outcomes } = await reader(fake).read([
      { hubspotLeadId: "10", contactId: null, receivedAt: received },
      { hubspotLeadId: "11", contactId: null, receivedAt: received },
    ]);
    const [a, b] = outcomes;
    expect(a!.deal).toMatchObject({
      stage: "Customer Cancelled❌❌",
      sold: false,
      lost: true,
      lostReason: "Customer Cancelled",
      saleValue: null,
      installedAt: null,
    });
    expect(b!.deal).toMatchObject({ sold: false, lost: true, lostReason: "Changed mind" });
  });

  it("finds leads and contacts changed since a time, including through their deals", async () => {
    const fake = setup();
    const old = "2026-11-01T00:00:00Z";
    const at = "2026-11-20T10:00:00Z";
    fake.leads.set("10", { hs_lastmodifieddate: at });
    fake.leads.set("11", { hs_lastmodifieddate: old });
    fake.contacts.set("c1", { lastmodifieddate: at });
    fake.contacts.set("c2", { lastmodifieddate: old });
    fake.deals.set("800", { hs_lastmodifieddate: "2026-11-21T00:00:00Z" });
    fake.leadDeals.set("12", ["800"]);
    fake.contactDeals.set("903", ["800"]);

    const changed = await reader(fake).findChanged(new Date("2026-11-15T00:00:00Z"));
    expect([...changed!.leads.keys()].sort()).toEqual(["10", "12"]);
    expect(changed!.leads.get("12")?.toISOString()).toBe("2026-11-21T00:00:00.000Z");
    expect([...changed!.contacts.keys()].sort()).toEqual(["903", "c1"]);
    for (const c of fake.calls)
      expect(c.method === "GET" || /\/(batch\/read|search)$/.test(c.path)).toBe(true);

    // More changes than one search can list: null, so the caller reads everything.
    fake.leads.set("13", { hs_lastmodifieddate: at });
    const capped = new HubSpotOutcomeReader({
      enabled: true,
      baseUrl: "https://hubspot.fake",
      token: "test-token",
      soldPipelinePattern: /assessment|installation/i,
      fetch: fake.fetch,
      sleep: async () => {},
      searchPage: 1,
      searchLimit: 1,
    });
    expect(await capped.findChanged(new Date("2026-11-15T00:00:00Z"))).toBeNull();

    // Without access to deals, leads and contacts are still found.
    fake.dealsStatus = 403;
    const noDeals = await reader(fake).findChanged(new Date("2026-11-15T00:00:00Z"));
    expect([...noDeals!.leads.keys()].sort()).toEqual(["10", "13"]);
  });

  it("reads products from the lead (else its contact) and campaigns from the lead only", async () => {
    const fake = setup();
    // Lead 10 has its own values: they win over the contact's.
    fake.leads.set("10", {
      ...fake.leads.get("10"),
      activities_interested: "Solar;Battery",
      applied_campaign_discount: "Referral Campaign",
      lead_source_sub_method: "Google",
    });
    fake.contacts.set("c1", {
      activities_interested: "HVAC",
      applied_campaign_discount: "Retargeting Campaign",
      lead_source_sub_method: "Meta",
    });
    // Lead 11 has none: the contact's products are used (raw text when nothing is picked), but not
    // its campaign, which belongs to an earlier lead.
    fake.contacts.set("c2", {
      activities_interested: "",
      activity_interested_raw: "HVAC, Solar",
      applied_campaign_discount: "Referral Campaign;Retargeting Campaign",
      lead_source_sub_method: "Meta",
    });
    const { outcomes } = await reader(fake).read([
      { hubspotLeadId: "10", contactId: "c1", receivedAt: received },
      { hubspotLeadId: "11", contactId: "c2", receivedAt: received },
      { hubspotLeadId: "99", contactId: "c3", receivedAt: received },
    ]);
    expect(outcomes[0]).toMatchObject({
      fieldsRead: true,
      products: ["Solar", "Battery"],
      campaigns: ["Referral Campaign"],
      retargeting: false,
      sourceSubMethod: "Google",
    });
    // The contact's sub-method belongs to an earlier lead too.
    expect(outcomes[1]).toMatchObject({
      products: ["HVAC", "Solar"],
      campaigns: [],
      retargeting: false,
      sourceSubMethod: null,
    });
    expect(outcomes[2]).toMatchObject({
      missing: true,
      fieldsRead: false,
      products: [],
      sourceSubMethod: null,
    });

    // A retargeting campaign on the lead itself marks it retargeting.
    fake.leads.set("11", {
      ...fake.leads.get("11"),
      applied_campaign_discount: "Referral Campaign;Retargeting Campaign",
    });
    const again = await reader(fake).read([
      { hubspotLeadId: "11", contactId: "c2", receivedAt: received },
    ]);
    expect(again.outcomes[0]).toMatchObject({
      campaigns: ["Referral Campaign", "Retargeting Campaign"],
      retargeting: true,
    });
  });

  it("credits a contact's deal only when it was created after the lead arrived", async () => {
    const fake = setup();
    fake.deals.set("600", {
      pipeline: "p-assess",
      dealstage: "a-1",
      createdate: "2025-03-01T00:00:00Z",
      total_amount: "9000",
    });
    fake.deals.set("601", {
      pipeline: "p-sales",
      dealstage: "s-proposal",
      createdate: "2026-11-03T00:00:00Z",
      total_amount: "6400",
    });
    fake.contactDeals.set("c1", ["600", "601"]);

    const { outcomes } = await reader(fake).read([
      { hubspotLeadId: "10", contactId: "c1", receivedAt: received },
    ]);
    expect(outcomes[0]!.dealCount).toBe(1);
    expect(outcomes[0]!.deal).toMatchObject({
      dealId: "601",
      sold: false,
      saleValue: null,
      quoteValue: 6400,
    });
  });

  it("marks lost deals with their reason, and leads deleted in HubSpot as missing", async () => {
    const fake = setup();
    fake.deals.set("700", {
      pipeline: "p-sales",
      dealstage: "s-lost",
      createdate: "2026-11-02T00:00:00Z",
      closed_lost_reason: "Price",
    });
    fake.leadDeals.set("10", ["700"]);
    const { outcomes } = await reader(fake).read([
      { hubspotLeadId: "10", contactId: null, receivedAt: received },
      { hubspotLeadId: "99", contactId: null, receivedAt: received },
    ]);
    expect(outcomes[0]!.deal).toMatchObject({ lost: true, lostReason: "Price", sold: false });
    expect(outcomes[1]).toMatchObject({ missing: true, deal: null });
  });

  it("keeps lead outcomes when deals cannot be read (missing scope)", async () => {
    const fake = setup();
    fake.dealsStatus = 403;
    const { outcomes, dealsUnreadable } = await reader(fake).read([
      { hubspotLeadId: "10", contactId: "c1", receivedAt: received },
    ]);
    expect(dealsUnreadable).toMatch(/^hubspot_403/);
    expect(outcomes[0]).toMatchObject({ leadStage: "Qualified [Create Deal]", deal: null });
  });

  it("makes no request when HubSpot is disabled", async () => {
    const fake = setup();
    await expect(
      reader(fake, false).read([{ hubspotLeadId: "10", contactId: null, receivedAt: received }]),
    ).rejects.toMatchObject({ code: "hubspot_disabled" });
    expect(fake.calls).toHaveLength(0);
  });
});

describe("finding a source's leads by Lead Company", () => {
  it("reads past HubSpot's per-query search limit, oldest first, without duplicates", async () => {
    const fake = new FakeHubSpotCrm();
    fake.searchLimit = 4;
    const at = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
    // Eleven leads of this company; two share a creation time across a window boundary.
    const days = [1, 2, 3, 4, 4, 5, 6, 7, 8, 9, 10];
    days.forEach((d, i) =>
      fake.leads.set(String(100 + i), { lead_company: "Example Co", hs_createdate: at(d) }),
    );
    fake.leads.set("200", { lead_company: "Other Co", hs_createdate: at(5) });

    const r = new HubSpotOutcomeReader({
      enabled: true,
      baseUrl: "https://hubspot.fake",
      token: "test-token",
      soldPipelinePattern: /assessment/i,
      fetch: fake.fetch,
      sleep: async () => {},
      searchPage: 2,
      searchLimit: 4,
    });
    const all = await r.findLeadsByCompany("Example Co");
    expect(all.map((f) => f.hubspotLeadId).sort()).toEqual(
      days.map((_, i) => String(100 + i)).sort(),
    );

    // With a start date, only leads created from then on.
    const recent = await r.findLeadsByCompany("Example Co", new Date(at(8)));
    expect(recent.map((f) => f.hubspotLeadId)).toEqual(["108", "109", "110"]);
  });
});

describe("sale value and deal choice", () => {
  it("uses total_amount, falling back to amount; zero or empty counts as no value", () => {
    expect(saleValue({ total_amount: "12000", amount: "500" })).toEqual({
      value: 12000,
      field: "total_amount",
    });
    expect(saleValue({ total_amount: "0", amount: "500" })).toEqual({
      value: 500,
      field: "amount",
    });
    expect(saleValue({ total_amount: "", amount: "" })).toEqual({ value: null, field: null });
  });

  const base = (): DealOutcome => ({
    dealId: "x",
    pipeline: "",
    stage: "",
    createdAt: new Date("2026-11-02"),
    proposalSentAt: null,
    proposalStatus: null,
    lost: false,
    lostReason: null,
    lostAt: null,
    sold: false,
    soldAt: null,
    approvedAt: null,
    installedAt: null,
    saleValue: null,
    saleValueField: null,
    quoteValue: null,
    linked: false,
  });

  it("prefers a sale, then a proposal, then an open deal, then a lost one", () => {
    const lost = { ...base(), dealId: "lost", lost: true };
    const open = { ...base(), dealId: "open" };
    const proposal = { ...base(), dealId: "proposal", proposalSentAt: new Date("2026-11-04") };
    const sold = { ...base(), dealId: "sold", sold: true };
    expect(pickCreditedDeal([lost, open, proposal, sold])!.dealId).toBe("sold");
    expect(pickCreditedDeal([lost, open, proposal])!.dealId).toBe("proposal");
    expect(pickCreditedDeal([lost, open])!.dealId).toBe("open");
    expect(pickCreditedDeal([lost])!.dealId).toBe("lost");
    expect(pickCreditedDeal([])).toBeNull();
  });

  it("takes the lead's own linked deal over the customer's other deals", () => {
    const own = { ...base(), dealId: "own", proposalSentAt: new Date("2026-11-04"), linked: true };
    const other = { ...base(), dealId: "other", sold: true };
    expect(pickCreditedDeal([other, own])!.dealId).toBe("own");
    // Without a linked deal, the customer's deals are ranked as usual.
    expect(pickCreditedDeal([other, { ...own, linked: false }])!.dealId).toBe("other");
  });
});

describe("deal dates", () => {
  const sales = {
    id: "p-sales",
    label: "NSW - Solar + Battery Sales",
    stages: [
      { id: "s-new", label: "New Deal" },
      { id: "s-prop", label: "PRESENTED - PROPOSAL SENT" },
    ],
  };
  const installs = {
    id: "p-inst",
    label: "NSW Heat Pumps - Installations",
    stages: [
      { id: "i-sched", label: "Installation Scheduled" },
      { id: "i-done", label: "Installation Completed" },
    ],
  };
  const now = new Date("2026-12-20T00:00:00Z");
  const read = (properties: Record<string, string>) =>
    toDealOutcome(
      { id: "d1", properties } as never,
      [sales, installs],
      [installs],
      now,
      "Australia/Sydney",
    );

  it("reads a date property as the start of that day in Sydney", () => {
    expect(startOfDay("2026-12-15", "Australia/Sydney")?.toISOString()).toBe(
      "2026-12-14T13:00:00.000Z",
    );
    // Winter: no daylight saving.
    expect(startOfDay("2026-07-15", "Australia/Sydney")?.toISOString()).toBe(
      "2026-07-14T14:00:00.000Z",
    );
    const d = read({
      pipeline: "p-inst",
      dealstage: "i-sched",
      proposal_sent_date: "2026-12-15",
      sale_date: "2026-12-15",
    });
    expect(d.proposalSentAt?.toISOString()).toBe("2026-12-14T13:00:00.000Z");
    expect(d.soldAt?.toISOString()).toBe("2026-12-14T13:00:00.000Z");
  });

  it("without a proposal sent date, takes when the deal entered a Proposal Sent stage", () => {
    const d = read({
      pipeline: "p-sales",
      dealstage: "s-prop",
      amount: "11999",
      "hs_v2_date_entered_s-prop": "2026-12-15T01:30:00.000Z",
    });
    expect(d.proposalSentAt?.toISOString()).toBe("2026-12-15T01:30:00.000Z");
    expect(d.quoteValue).toBe(11999);
    // Moved on to installations: it keeps the date it entered the sales pipeline's stage.
    const moved = read({
      pipeline: "p-inst",
      dealstage: "i-sched",
      "hs_v2_date_entered_s-prop": "2026-12-15T01:30:00.000Z",
    });
    expect(moved.proposalSentAt?.toISOString()).toBe("2026-12-15T01:30:00.000Z");
    // Never at that stage: no proposal.
    expect(read({ pipeline: "p-sales", dealstage: "s-new" }).proposalSentAt).toBeNull();
    // Created straight into the Proposal Sent stage, with no entry time: when it was created.
    expect(
      read({
        pipeline: "p-sales",
        dealstage: "s-prop",
        createdate: "2026-12-14T22:41:00Z",
      }).proposalSentAt?.toISOString(),
    ).toBe("2026-12-14T22:41:00.000Z");
    // Not at a proposal stage and never entered one: the created date does not count.
    expect(
      read({ pipeline: "p-sales", dealstage: "s-new", createdate: "2026-12-14T22:41:00Z" })
        .proposalSentAt,
    ).toBeNull();
  });

  it("without an Installation Completed stage, counts Payment Pending onwards as installed", () => {
    const solar = {
      id: "p-sb",
      label: "VIC - Solar + Battery Installations",
      stages: [
        { id: "b-review", label: "New Deal Review" },
        { id: "b-lost", label: "Customer Lost" },
        { id: "b-sched", label: "Installation Scheduled" },
        { id: "b-incomplete", label: "Incomplete Installation" },
        { id: "b-pending", label: "Payment Pending" },
        { id: "b-paid", label: "Payment Recieved" },
        { id: "b-handover", label: "Job Handover" },
      ],
    };
    const heatPump = {
      id: "p-hp",
      label: "VIC Heat Pumps - Installations",
      stages: [
        { id: "h-pending", label: "Payment Pending" },
        { id: "h-done", label: "Installation Completed 👷✅" },
      ],
    };
    const at = (pipeline: string, dealstage: string, extra: Record<string, string> = {}) =>
      toDealOutcome(
        { id: "d1", properties: { pipeline, dealstage, ...extra } } as never,
        [solar, heatPump],
        [solar, heatPump],
        now,
        "Australia/Sydney",
      );

    for (const stage of ["b-review", "b-sched", "b-incomplete"])
      expect(at("p-sb", stage).installedAt).toBeNull();
    for (const stage of ["b-pending", "b-paid", "b-handover"])
      expect(at("p-sb", stage).installedAt).not.toBeNull();
    const paid = at("p-sb", "b-paid", {
      "hs_v2_date_entered_b-pending": "2026-12-18T03:00:00.000Z",
    });
    expect(paid.installedAt?.toISOString()).toBe("2026-12-18T03:00:00.000Z");
    expect(
      at("p-sb", "b-pending", { installation_date: "2026-12-17" }).installedAt?.toISOString(),
    ).toBe("2026-12-16T13:00:00.000Z");
    // A pipeline with an Installation Completed stage still waits for it.
    expect(at("p-hp", "h-pending").installedAt).toBeNull();
    expect(at("p-hp", "h-done").installedAt).not.toBeNull();
  });
});

describe("when the team first spoke to the customer", () => {
  const pipeline = {
    id: "lp",
    label: "Lead pipeline",
    stages: [
      { id: "new", label: "New" },
      { id: "a1", label: "Attempt 1" },
      { id: "a12", label: "Attempt 12" },
      { id: "cv", label: "Connected/Voicemail" },
      { id: "cb", label: "Requested Call Back" },
      { id: "q", label: "Qualified [Create Deal]" },
      { id: "dq", label: "Disqualified" },
    ],
  };
  const spoken = spokenStages(pipeline);
  const entered = (id: string, iso: string) => ({ [`hs_v2_date_entered_${id}`]: iso });

  it("counts Requested Call Back, Qualified and Disqualified, not calling stages", () => {
    expect(spoken.map((s) => s.label)).toEqual([
      "Requested Call Back",
      "Qualified [Create Deal]",
      "Disqualified",
    ]);
  });

  it("is when the Lead first reached one of them", () => {
    const p = {
      ...entered("a1", "2026-12-01T00:00:00Z"),
      ...entered("cv", "2026-12-01T01:00:00Z"),
      ...entered("cb", "2026-12-02T00:00:00Z"),
      ...entered("q", "2026-12-03T00:00:00Z"),
    };
    expect(spokenAt(p, "q", spoken)?.toISOString()).toBe("2026-12-02T00:00:00.000Z");
    // Only called so far.
    expect(spokenAt({ ...entered("cv", "2026-12-01T01:00:00Z") }, "cv", spoken)).toBeNull();
    // At a spoken stage with no entry date: when it reached the current stage.
    expect(
      spokenAt({ hs_v2_date_entered_current_stage: "2026-12-04T00:00:00Z" }, "q", spoken),
    ).toEqual(new Date("2026-12-04T00:00:00Z"));
  });

  it("does not count a Lead disqualified because the customer was never reached", () => {
    const after12 = {
      ...entered("a12", "2026-12-05T00:00:00Z"),
      ...entered("dq", "2026-12-06T00:00:00Z"),
      hs_lead_disqualification_reason: "Uncontactable - 12 attempts",
    };
    expect(spokenAt(after12, "dq", spoken)).toBeNull();
    const notInterested = { ...after12, hs_lead_disqualification_reason: "Not interested" };
    expect(spokenAt(notInterested, "dq", spoken)?.toISOString()).toBe("2026-12-06T00:00:00.000Z");
    // Qualified earlier, later disqualified as unreachable: still spoken to back then.
    expect(
      spokenAt(
        { ...after12, ...entered("q", "2026-12-02T00:00:00Z") },
        "dq",
        spoken,
      )?.toISOString(),
    ).toBe("2026-12-02T00:00:00.000Z");
  });
});

describe("date won", () => {
  const installs = {
    id: "p-inst",
    label: "NSW - Solar + Battery Installations",
    stages: [{ id: "i-new", label: "New Deal Review" }],
  };
  const read = (properties: Record<string, string>) =>
    toDealOutcome({ id: "d1", properties } as never, [installs], [installs], new Date(), "UTC");

  it("is the sale date, else when it entered the sold pipeline, else when the deal was created", () => {
    const base = { pipeline: "p-inst", dealstage: "i-new", createdate: "2026-12-14T22:31:00Z" };
    expect(read({ ...base, sale_date: "2026-12-15" }).soldAt?.toISOString()).toBe(
      "2026-12-15T00:00:00.000Z",
    );
    expect(
      read({ ...base, "hs_v2_date_entered_i-new": "2026-12-14T23:00:00Z" }).soldAt?.toISOString(),
    ).toBe("2026-12-14T23:00:00.000Z");
    // Created straight into the sold pipeline, with no entry time.
    expect(read(base).soldAt?.toISOString()).toBe("2026-12-14T22:31:00.000Z");
  });
});
