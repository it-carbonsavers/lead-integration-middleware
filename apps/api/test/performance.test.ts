import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "kysely";
import {
  createDestination,
  createOrganisation,
  createPlatform,
  issueApiCredential,
  type Actor,
} from "@lim/db";
import type { PgBoss } from "@lim/jobs";
import { buildApp } from "../src/app.js";
import { hashPassword } from "../src/admin/auth.js";
import { createTestDatabase, startTestBoss, type TestDatabase } from "../../../test/helpers.js";

const actor: Actor = { type: "system", label: "test" };
const PW = "correct horse battery staple";
let t: TestDatabase;
let app: FastifyInstance;
let boss: PgBoss;
const keys: Record<string, string> = {};
let seq = 0;

const cookieOf = (res: LightMyRequestResponse) => {
  const c = res.cookies.find((x) => x.name === "lim_admin_session");
  return c ? `lim_admin_session=${c.value}` : "";
};
async function login(email: string, password = PW) {
  const res = await app.inject({
    method: "POST",
    url: "/admin/v1/auth/login",
    headers: { "x-lim-admin": "1" },
    payload: { email, password },
  });
  return cookieOf(res);
}
const get = (cookie: string, url: string) =>
  app.inject({ method: "GET", url: `/admin/v1${url}`, headers: { cookie } });

/** Submits a lead, marks it delivered, and stores its outcome (null = no outcome yet). */
async function lead(
  platform: string,
  outcome: Record<string, unknown> | null,
  campaign = "Spring",
): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/v1/leads",
    headers: { authorization: `Bearer ${keys[platform]}` },
    payload: {
      schema_version: "1",
      external_lead_id: `PERF-${++seq}`,
      transferred_at: new Date(Date.now() - 3_600_000).toISOString(),
      campaign,
      customer: { first_name: "Test", last_name: "Lead", phone: "0491 570 006" },
      agent: { external_id: "AG-1" },
      consent: { verbal_consent: false },
    },
  });
  expect(res.statusCode).toBe(202);
  const ref = res.json().lead_ref as string;
  const row = await t.db
    .updateTable("leads")
    .set({ status: "delivered", delivered_at: new Date() })
    .where("lead_ref", "=", ref)
    .returning("id")
    .executeTakeFirstOrThrow();
  if (outcome) {
    await t.db
      .insertInto("lead_outcomes")
      .values({ lead_id: row.id, hubspot_lead_id: `HS${seq}`, ...outcome })
      .execute();
  }
  return ref;
}

let staff: string;

beforeAll(async () => {
  t = await createTestDatabase({ config: { RATE_LIMIT_IP_PER_MIN: "5000" } });
  boss = await startTestBoss(t);
  app = await buildApp({ config: t.config, db: t.db, boss, logger: false });
  await app.ready();
  const org = await createOrganisation(t.db, { name: "Org", slug: "org" }, actor);
  await createDestination(
    t.db,
    { type: "mock", name: "Mock", isDefault: true, config: {}, credentialRef: "NONE_REQUIRED" },
    actor,
  );
  for (const code of ["PRVA", "PRVB"]) {
    const p = await createPlatform(
      t.db,
      { organisationId: org.id, code, displayName: `Provider ${code}`, rateLimitPerMin: 5000 },
      actor,
    );
    keys[code] = (
      await issueApiCredential(t.db, { platformId: p.id, envTag: "test" }, actor)
    ).token;
  }
  const u = await t.db
    .insertInto("admin_users")
    .values({
      email: "super@test.local",
      name: "Super",
      auth_provider: "local",
      password_hash: await hashPassword(PW),
      status: "active",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await t.db
    .insertInto("admin_user_roles")
    .values({ user_id: u.id, role_code: "super_admin" })
    .execute();
  staff = await login("super@test.local");

  // PRVA: one sale with a value, one sale without, one lost, one still new, one without outcome.
  await lead("PRVA", {
    lead_stage: "Qualified [Create Deal]",
    calls_attempted: 2,
    calls_connected: 1,
    deal_count: 1,
    proposal_sent_at: new Date(),
    sold: true,
    sold_at: new Date(),
    approved_at: new Date(Date.now() + 2 * 86_400_000),
    installed_at: new Date(Date.now() + 5 * 86_400_000),
    sale_value: 9000,
    sale_value_field: "total_amount",
    quote_value: 9000,
  });
  await lead("PRVA", { lead_stage: "Qualified [Create Deal]", deal_count: 1, sold: true });
  await lead("PRVA", {
    lead_stage: "Qualified [Create Deal]",
    calls_connected: 1,
    deal_count: 1,
    proposal_sent_at: new Date(),
    lost: true,
    lost_reason: "Price",
    quote_value: 5000,
  });
  await lead("PRVA", { lead_stage: "New" }, "Winter");
  await lead("PRVA", null);
  // PRVB: one disqualified after a call, one still being called.
  await lead("PRVB", {
    lead_stage: "Disqualified",
    lead_stage_id: "unqualified-stage-id",
    calls_attempted: 1,
    calls_connected: 1,
    disqualification_reason: "Not interested",
  });
  await lead("PRVB", { lead_stage: "Attempt 2", calls_attempted: 2 });
});

afterAll(async () => {
  await app?.close();
  await boss?.stop({ graceful: false, close: true });
  await t?.destroy();
});

describe("performance reports", () => {
  it("builds a cumulative funnel with sale value and coverage", async () => {
    const res = await get(staff, "/performance/summary");
    expect(res.statusCode).toBe(200);
    const s = res.json();
    expect(s.totals).toMatchObject({
      received: 7,
      tracked: 6,
      contacted: 4,
      interested: 3,
      proposal_sent: 3,
      sold: 2,
      // One of the two sales is installed, the other is awaiting install.
      installed: 1,
      install_rate_pct: 50,
      avg_days_to_install: 5,
      lost: 1,
      sale_value: 9000,
      sold_with_value: 1,
      value_coverage_pct: 50,
      // Both quoted proposals were decided (one sold, one lost), so nothing is still open.
      quoted_value: 14000,
      open_quote_value: 0,
    });
    expect(s.by_outcome).toMatchObject({
      sold: 2,
      lost: 1,
      disqualified: 1,
      attempting: 1,
      new: 1,
      not_tracked: 1,
    });
    expect(s.lost_reasons).toEqual([{ reason: "Price", n: 1 }]);
    expect(s.disqualification_reasons).toEqual([{ reason: "Not interested", n: 1 }]);
    expect(s.campaigns).toEqual(["Spring", "Winter"]);
    expect(s.sync).toMatchObject({ enabled: false });
  });

  it("compares sources and filters by source, campaign and outcome", async () => {
    const items = (await get(staff, "/performance/providers")).json().items;
    const a = items.find((r: { platform: string }) => r.platform === "PRVA");
    const b = items.find((r: { platform: string }) => r.platform === "PRVB");
    expect(a).toMatchObject({
      received: 5,
      sold: 2,
      conversion_rate_pct: 40,
      value_per_lead: 1800,
    });
    expect(b).toMatchObject({ received: 2, sold: 0, conversion_rate_pct: 0 });

    expect((await get(staff, "/performance/summary?platform=PRVB")).json().totals.received).toBe(2);
    expect((await get(staff, "/performance/summary?campaign=Winter")).json().totals.received).toBe(
      1,
    );
    expect((await get(staff, "/performance/summary?outcome=sold")).json().totals.received).toBe(2);
  });

  it("exports one row per lead without personal data, and audits it", async () => {
    const res = await get(staff, "/performance/export.csv?platform=PRVA");
    expect(res.statusCode).toBe(200);
    const lines = res.body.trim().split("\r\n");
    expect(lines).toHaveLength(6);
    expect(lines[0]).toContain("lead_ref,source,campaign");
    expect(lines[0]).toContain(",sold,approved,installed,");
    expect(res.body).toContain(",sold,");
    expect(res.body).toContain("9000");
    expect(res.body).not.toContain("Test");
    expect(res.body).not.toContain("0491");
    const audit = await t.db
      .selectFrom("audit_log")
      .select("action")
      .where("action", "=", "performance.export")
      .execute();
    expect(audit).toHaveLength(1);
  });

  it("lists the leads behind a number, by step, outcome, reason and source", async () => {
    const list = async (qs: string) => (await get(staff, `/performance/leads?${qs}`)).json();
    const sold = await list("step=sold");
    expect(sold.total).toBe(2);
    expect(sold.items[0]).toMatchObject({ name: "Test Lead", outcome: "sold", platform: "PRVA" });
    expect((await list("step=proposal_sent")).total).toBe(3);
    const installed = await list("step=installed");
    expect(installed.total).toBe(1);
    expect(installed.items[0].installed_at).toBeTruthy();
    expect(installed.items[0].approved_at).toBeTruthy();
    expect((await list("step=awaiting_install")).total).toBe(1);
    expect((await list("outcome=disqualified")).total).toBe(1);
    const lost = (await list("lost_reason=Price")).items;
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ quote_value: 5000, sale_value: null });
    expect((await list("dq_reason=Not%20interested")).total).toBe(1);
    expect((await list("dq_reason=No%20reason%20given")).total).toBe(0);
    expect((await list("platform=PRVB&step=contacted")).total).toBe(1);
    const paged = await list("pageSize=2&page=2");
    expect(paged).toMatchObject({ total: 7, page: 2, pageSize: 2 });
    expect(paged.items).toHaveLength(2);
  });

  it("shows lead provider users their own source only, with sale values", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/admin/v1/platforms/PRVA/users",
      headers: { cookie: staff, "x-lim-admin": "1" },
      payload: { email: "portal.a@provider.test", name: "Provider A user" },
    });
    expect(created.statusCode).toBe(201);
    const provider = await login("portal.a@provider.test", created.json().temporary_password);

    const summary = (await get(provider, "/performance/summary")).json();
    expect(summary.totals).toMatchObject({ received: 5, sold: 2, sale_value: 9000 });
    expect(summary.sub_methods).toEqual([]);
    expect(summary.sync.deals_unreadable).toBeNull();
    // Asking for another source changes nothing: the provider's scope always applies.
    expect((await get(provider, "/performance/summary?platform=PRVB")).json().totals.received).toBe(
      0,
    );

    const sold = (await get(provider, "/performance/leads?step=sold")).json();
    expect(sold.total).toBe(2);
    expect(sold.items.map((l: { sale_value: number | null }) => l.sale_value)).toContain(9000);
    const all = (await get(provider, "/performance/leads?pageSize=100")).json();
    expect(all.items.every((l: { platform: string }) => l.platform === "PRVA")).toBe(true);

    const csv = await get(provider, "/performance/export.csv");
    expect(csv.statusCode).toBe(200);
    expect(csv.body).toContain("9000");
    expect(csv.body).not.toContain("PRVB");

    // The comparison across sources stays staff only.
    expect((await get(provider, "/performance/providers")).statusCode).toBe(403);
  });

  it("hides features switched off for one lead source, and only for that source", async () => {
    const patch = (code: string, features: Record<string, boolean>) =>
      app.inject({
        method: "PATCH",
        url: `/admin/v1/platforms/${code}`,
        headers: { cookie: staff, "x-lim-admin": "1" },
        payload: { features },
      });
    const userFor = async (code: string, email: string) => {
      const res = await app.inject({
        method: "POST",
        url: `/admin/v1/platforms/${code}/users`,
        headers: { cookie: staff, "x-lim-admin": "1" },
        payload: { email, name: `${code} user` },
      });
      expect(res.statusCode).toBe(201);
      return login(email, res.json().temporary_password);
    };
    const a = await userFor("PRVA", "flags.a@provider.test");
    const b = await userFor("PRVB", "flags.b@provider.test");

    // Everything is on by default.
    const before = (await get(staff, "/platforms")).json();
    const prvb = before.items.find((p: { code: string }) => p.code === "PRVB");
    expect(Object.values(prvb.features).every(Boolean)).toBe(true);
    expect(before.feature_list.map((f: { key: string }) => f.key)).toContain("sale_values");
    expect((await get(b, "/auth/me")).json().features.sale_values).toBe(true);

    // Unknown features are refused.
    expect((await patch("PRVB", { not_a_feature: false })).statusCode).toBe(422);
    expect(
      (
        await patch("PRVB", {
          sale_values: false,
          quoted_values: false,
          disqualification_reasons: false,
          hubspot_details: false,
          performance_export: false,
          reports: false,
          submission_log: false,
        })
      ).statusCode,
    ).toBe(200);

    const me = (await get(b, "/auth/me")).json();
    expect(me.features).toMatchObject({ sale_values: false, reports: false, performance: true });
    const summary = (await get(b, "/performance/summary")).json();
    expect(summary.totals).toMatchObject({ received: 2, sale_value: null, quoted_value: null });
    expect(summary.disqualification_reasons).toEqual([]);
    expect(summary.by_product.every((r: { sale_value: unknown }) => r.sale_value === null)).toBe(
      true,
    );
    const leads = (await get(b, "/performance/leads?pageSize=100")).json();
    expect(leads.items.length).toBeGreaterThan(0);
    for (const l of leads.items)
      expect(l).toMatchObject({
        sale_value: null,
        quote_value: null,
        disqualification_reason: null,
        lead_stage: null,
        deal_stage: null,
      });
    expect((await get(b, "/performance/leads?dq_reason=Not%20interested")).statusCode).toBe(404);
    expect((await get(b, "/performance/export.csv")).statusCode).toBe(404);
    expect((await get(b, "/reports/summary")).statusCode).toBe(404);
    expect((await get(b, "/submissions")).statusCode).toBe(404);

    // The other source and staff are not affected.
    expect((await get(a, "/performance/summary")).json().totals.sale_value).toBe(9000);
    const csvA = await get(a, "/performance/export.csv");
    expect(csvA.statusCode).toBe(200);
    expect(csvA.body.split("\r\n")[0]).toContain("sale_value");
    expect(
      (await get(staff, "/performance/summary?platform=PRVB")).json().totals.quoted_value,
    ).not.toBeNull();

    // Switching the export back on gives a CSV without the hidden columns.
    expect((await patch("PRVB", { performance_export: true })).statusCode).toBe(200);
    const csvB = await get(b, "/performance/export.csv");
    expect(csvB.statusCode).toBe(200);
    const head = csvB.body.split("\r\n")[0]!.split(",");
    expect(head).toContain("outcome");
    for (const col of ["sale_value", "quote_value", "disqualification_reason", "hubspot_deal_ids"])
      expect(head).not.toContain(col);

    const audit = await t.db
      .selectFrom("audit_log")
      .select("detail")
      .where("action", "=", "platform.updated")
      .execute();
    expect(audit.some((x) => JSON.stringify(x.detail).includes("performance_export"))).toBe(true);

    // Back to the defaults for the other tests.
    expect(
      (
        await patch("PRVB", {
          sale_values: true,
          quoted_values: true,
          disqualification_reasons: true,
          hubspot_details: true,
          reports: true,
          submission_log: true,
        })
      ).statusCode,
    ).toBe(200);
    const stored = await t.db
      .selectFrom("platforms")
      .select("features")
      .where("code", "=", "PRVB")
      .executeTakeFirstOrThrow();
    expect(stored.features).toEqual({});
  });
});

describe("environment notice routing", () => {
  it("reports HubSpot as on when the worker has it on, with the sources routed to it", async () => {
    const me = async () => (await get(staff, "/auth/me")).json();
    expect(await me()).toMatchObject({ hubspot_enabled: false, hubspot_sources: [] });

    await t.db
      .insertInto("service_status")
      .values({ name: "worker", detail: JSON.stringify({ hubspot_enabled: true }) })
      .onConflict((oc) =>
        oc.column("name").doUpdateSet({ detail: JSON.stringify({ hubspot_enabled: true }) }),
      )
      .execute();
    const hs = await createDestination(
      t.db,
      { type: "hubspot", name: "HubSpot", isDefault: false, config: {}, credentialRef: "HS_X" },
      actor,
    );
    await t.db
      .updateTable("platforms")
      .set({ destination_id: hs.id })
      .where("code", "=", "PRVB")
      .execute();
    expect(await me()).toMatchObject({
      hubspot_enabled: true,
      hubspot_sources: ["PRVB"],
      hubspot_all_sources: false,
    });
  });

  it("reports the outcome sync as on when the worker has it on", async () => {
    const sync = async () => (await get(staff, "/performance/summary")).json().sync;
    expect(await sync()).toMatchObject({ enabled: false });
    await t.db
      .updateTable("service_status")
      .set({ detail: JSON.stringify({ outcome_sync_enabled: true }) })
      .where("name", "=", "worker")
      .execute();
    expect(await sync()).toMatchObject({ enabled: true });
  });
});

describe("HubSpot Lead Company setting on a source", () => {
  it("saves, shows and clears the value, and audits the change", async () => {
    const patch = (value: string | null) =>
      app.inject({
        method: "PATCH",
        url: "/admin/v1/platforms/PRVA",
        headers: { cookie: staff, "x-lim-admin": "1" },
        payload: { hubspot_lead_company: value },
      });
    const prva = async () =>
      (await get(staff, "/platforms"))
        .json()
        .items.find((p: { code: string }) => p.code === "PRVA");
    expect((await patch("  Example Co  ")).statusCode).toBe(200);
    expect(await prva()).toMatchObject({ hubspot_lead_company: "Example Co", imported_count: 0 });
    expect((await patch("")).statusCode).toBe(200);
    expect(await prva()).toMatchObject({ hubspot_lead_company: null });
    const audits = await t.db
      .selectFrom("audit_log")
      .select("detail")
      .where("action", "=", "platform.updated")
      .execute();
    expect(audits.length).toBeGreaterThanOrEqual(2);
  });
});

describe("a deal shared by several leads of the same customer", () => {
  it("is credited to one lead only: the lead it is linked to, else the earliest", async () => {
    const at = async (ref: string, minutesAgo: number) =>
      t.db
        .updateTable("leads")
        // received_at is never updated by the app; tests move it to order the leads.
        .set({ received_at: sql<Date>`now() - make_interval(mins => ${minutesAgo})` } as never)
        .where("lead_ref", "=", ref)
        .execute();
    const sale = (dealId: string, value: number, linked: boolean) => ({
      lead_stage: "Qualified [Create Deal]",
      deal_count: 1,
      deal_id: dealId,
      deal_linked: linked,
      proposal_sent_at: new Date(),
      sold: true,
      sold_at: new Date(),
      sale_value: value,
      sale_value_field: "total_amount" as const,
      quote_value: value,
    });
    // Deal D1: PRVA sent the customer first, but the deal is linked to PRVB's later lead.
    await at(await lead("PRVA", sale("D1", 7000, false), "Shared"), 30);
    await at(await lead("PRVB", sale("D1", 7000, true), "Shared"), 20);
    // Deal D2: PRVA sent the same customer twice; neither lead is linked, so the first gets it.
    const first = await lead("PRVA", sale("D2", 3000, false), "Shared");
    await at(first, 15);
    await at(await lead("PRVA", sale("D2", 3000, false), "Shared"), 10);

    const totals = (platform?: string) =>
      get(
        staff,
        `/performance/summary?campaign=Shared${platform ? `&platform=${platform}` : ""}`,
      ).then((r) => r.json().totals);
    expect(await totals()).toMatchObject({
      received: 4,
      sold: 2,
      sale_value: 10000,
      quoted_value: 10000,
    });
    expect(await totals("PRVB")).toMatchObject({ received: 1, sold: 1, sale_value: 7000 });
    expect(await totals("PRVA")).toMatchObject({ received: 3, sold: 1, sale_value: 3000 });

    // The PRVA lead that sold D2 is the first one; its repeat shows no deal.
    const sold = (
      await get(staff, "/performance/leads?campaign=Shared&platform=PRVA&step=sold")
    ).json().items as { lead_ref: string; sale_value: number | null }[];
    expect(sold).toEqual([expect.objectContaining({ lead_ref: first, sale_value: 3000 })]);
  });
});

describe("a lead with several deals", () => {
  it("adds up every deal credited to the lead, each deal once, and exports the deal ids", async () => {
    const dealRow = (dealId: string, v: { sold?: boolean; linked?: boolean; quote: number }) => ({
      deal_id: dealId,
      linked: v.linked ?? false,
      pipeline: v.sold ? "Assessments" : "Sales",
      stage: v.sold ? "To Be Assessed" : "Proposal Sent",
      proposal_sent_at: new Date(),
      sold: v.sold ?? false,
      sale_value: v.sold ? v.quote : null,
      quote_value: v.quote,
    });
    const idOf = async (ref: string) =>
      (
        await t.db
          .selectFrom("leads")
          .select("id")
          .where("lead_ref", "=", ref)
          .executeTakeFirstOrThrow()
      ).id;
    const main = {
      lead_stage: "Qualified [Create Deal]",
      deal_count: 2,
      deal_id: "D3",
      deal_linked: true,
      proposal_sent_at: new Date(),
      sold: true,
      sale_value: 5000,
      quote_value: 5000,
    };
    // One lead: a sale of 5000 (D3) and an open proposal of 2000 (D4).
    const a = await lead("PRVA", main, "Multi");
    await t.db
      .insertInto("lead_deals")
      .values([
        { lead_id: await idOf(a), ...dealRow("D3", { sold: true, linked: true, quote: 5000 }) },
        { lead_id: await idOf(a), ...dealRow("D4", { linked: true, quote: 2000 }) },
      ])
      .execute();
    // A later lead of the same customer sees D3 through the contact: it is not counted again.
    const b = await lead("PRVA", { ...main, deal_linked: false, deal_count: 1 }, "Multi");
    await t.db
      .insertInto("lead_deals")
      .values({ lead_id: await idOf(b), ...dealRow("D3", { sold: true, quote: 5000 }) })
      .execute();

    const totals = (await get(staff, "/performance/summary?campaign=Multi")).json().totals;
    expect(totals).toMatchObject({
      received: 2,
      sold: 1,
      sold_deals: 1,
      sale_value: 5000,
      quoted_value: 7000,
      open_quote_value: 2000,
      value_coverage_pct: 100,
    });

    const csv = (await get(staff, "/performance/export.csv?campaign=Multi")).body
      .trim()
      .split("\r\n");
    const head = csv[0]!.split(",");
    const col = head.indexOf("hubspot_deal_ids");
    expect(col).toBeGreaterThan(-1);
    const byRef = new Map(csv.slice(1).map((l) => [l.split(",")[0], l.split(",")]));
    expect(byRef.get(a)![col]).toBe("D3 D4");
    expect(byRef.get(b)![col]).toBe("");
  });
});

describe("product and lead type", () => {
  it("splits by product and keeps retargeting leads apart from new leads", async () => {
    await lead("PRVB", { lead_stage: "New", products: ["Solar", "Battery"] }, "Split");
    await lead(
      "PRVB",
      {
        lead_stage: "Qualified [Create Deal]",
        deal_count: 1,
        proposal_sent_at: new Date(),
        sold: true,
        sale_value: 3000,
        quote_value: 3000,
        products: ["Solar"],
      },
      "Split",
    );
    await lead(
      "PRVB",
      { lead_stage: "New", products: ["HVAC"], campaigns: ["Upsell Campaign"], retargeting: true },
      "Split",
    );
    await lead("PRVB", { lead_stage: "New" }, "Split");

    // New leads only by default.
    const s = (await get(staff, "/performance/summary?campaign=Split")).json();
    expect(s.totals.received).toBe(3);
    expect(s.lead_types).toEqual({ new: 3, retargeting: 1 });
    const byProduct = Object.fromEntries(
      s.by_product.map((r: { product: string; received: number; sold: number }) => [
        r.product,
        [r.received, r.sold],
      ]),
    );
    // Each lead once, under its primary product: Solar outranks Battery.
    expect(byProduct).toEqual({ Solar: [2, 1], "Not set": [1, 0] });
    expect(s.by_product[0].also_picked).toEqual([{ product: "Batteries", n: 1 }]);

    const retargeting = (
      await get(staff, "/performance/summary?campaign=Split&lead_type=retargeting")
    ).json();
    expect(retargeting.totals.received).toBe(1);
    expect(retargeting.by_product[0]).toMatchObject({ product: "HVAC", received: 1 });

    const all = (await get(staff, "/performance/summary?campaign=Split&lead_type=all")).json();
    expect(all.totals.received).toBe(4);

    const solar = (await get(staff, "/performance/summary?campaign=Split&product=Solar")).json();
    expect(solar.totals).toMatchObject({ received: 2, sold: 1, sale_value: 3000 });
    const none = (await get(staff, "/performance/summary?campaign=Split&product=Not%20set")).json();
    expect(none.totals.received).toBe(1);

    const csv = (await get(staff, "/performance/export.csv?campaign=Split&lead_type=all")).body
      .trim()
      .split("\r\n");
    const head = csv[0]!.split(",");
    expect(head).toEqual(expect.arrayContaining(["lead_type", "products", "applied_campaigns"]));
    const rows = csv.slice(1).map((l) => l.split(","));
    const typeCol = head.indexOf("lead_type");
    const prodCol = head.indexOf("products");
    expect(rows.filter((r) => r[typeCol] === "retargeting")).toHaveLength(1);
    expect(rows.map((r) => r[prodCol]).sort()).toEqual(["", "HVAC", "Solar", "Solar; Battery"]);
    const primaryCol = head.indexOf("primary_product");
    expect(rows.map((r) => r[primaryCol]).sort()).toEqual(["HVAC", "Not set", "Solar", "Solar"]);
  });

  it("counts each lead once under its highest-ranked product, with the products bundled with it", async () => {
    const picks = [
      ["Solar PV", "Battery", "Full Home Electrification"],
      ["Solar PV & Battery System", "EV Charger"],
      ["Solar PV", "Heat Pump Hot Water System"],
      ["Battery", "EV Charger"],
      ["HVAC System", "Heat Pump Hot Water System"],
      ["Heat Pump Hot Water System"],
      ["Home Energy Assessment"],
    ];
    for (const products of picks) await lead("PRVB", { lead_stage: "New", products }, "Bundle");

    const s = (await get(staff, "/performance/summary?campaign=Bundle")).json();
    const rows = s.by_product.map(
      (r: { product: string; received: number; also_picked: unknown }) => [
        r.product,
        r.received,
        r.also_picked,
      ],
    );
    // In rank order; the totals add up to the number of leads.
    expect(rows).toEqual([
      [
        "Full Home Electrification",
        1,
        [
          { product: "Solar", n: 1 },
          { product: "Batteries", n: 1 },
        ],
      ],
      [
        "Solar",
        2,
        [
          { product: "Batteries", n: 1 },
          { product: "EV Chargers", n: 1 },
          { product: "Heat Pumps", n: 1 },
        ],
      ],
      ["HVAC", 1, [{ product: "Heat Pumps", n: 1 }]],
      ["Batteries", 1, [{ product: "EV Chargers", n: 1 }]],
      ["Heat Pumps", 1, []],
      ["Other", 1, []],
    ]);
    expect(rows.reduce((n: number, r: [string, number]) => n + r[1], 0)).toBe(s.totals.received);
    // Picking a product shows the leads counted under it.
    const solar = (await get(staff, "/performance/summary?campaign=Bundle&product=Solar")).json();
    expect(solar.totals.received).toBe(2);
  });

  it("counts sales and installs by deal product, by when they happened, from any lead", async () => {
    const leadId = async (ref: string) =>
      (
        await t.db
          .selectFrom("leads")
          .select("id")
          .where("lead_ref", "=", ref)
          .executeTakeFirstOrThrow()
      ).id;
    const deal = async (ref: string, deal_id: string, deal: Record<string, unknown>) =>
      t.db
        .insertInto("lead_deals")
        .values({ lead_id: await leadId(ref), deal_id, ...deal })
        .execute();
    const x = await lead("PRVB", { lead_stage: "New", products: ["HVAC System"] }, "Deals");
    const y = await lead("PRVB", { lead_stage: "New", products: ["Solar PV"] }, "Deals");
    const z = await lead("PRVB", { lead_stage: "New", products: ["Battery"] }, "Deals");
    // An HVAC lead's heat pump deal: sold and installed in the week.
    await deal(x, "D-HP", {
      pipeline: "VIC Heat Pumps - Installations",
      products: ["Heatpump"],
      sold: true,
      sold_at: new Date("2026-12-08T02:00:00Z"),
      installed_at: new Date("2026-12-10T02:00:00Z"),
      sale_value: 4000,
    });
    // A Solar + Battery deal sold in the week, on two leads of the same customer: counted once,
    // under both products, with its value under Solar.
    const sb = {
      pipeline: "VIC - Solar + Battery Installations",
      products: ["Solar", "Battery"],
      sold: true,
      sold_at: new Date("2026-12-09T02:00:00Z"),
      sale_value: 20000,
    };
    await deal(y, "D-SB", sb);
    await deal(z, "D-SB", sb);
    // Sold earlier, installed in the week.
    await deal(z, "D-AC", {
      pipeline: "VIC AC - Installations",
      products: ["Aircon"],
      sold: true,
      sold_at: new Date("2026-11-01T02:00:00Z"),
      installed_at: new Date("2026-12-12T02:00:00Z"),
      sale_value: 9000,
    });
    // Sold after the week, and a deal never sold: not counted.
    await deal(x, "D-LATE", {
      products: ["Heatpump"],
      sold: true,
      sold_at: new Date("2026-12-20T02:00:00Z"),
      sale_value: 5000,
    });
    await deal(y, "D-OPEN", { products: ["Solar"], sold_at: new Date("2026-12-09T02:00:00Z") });

    const s = (
      await get(staff, "/performance/summary?campaign=Deals&from=2026-12-07&to=2026-12-13")
    ).json();
    expect(s.sales_by_product).toEqual([
      { product: "Solar", sold: 1, installed: 0, sale_value: 20000 },
      { product: "HVAC", sold: 0, installed: 1, sale_value: 0 },
      { product: "Batteries", sold: 1, installed: 0, sale_value: 0 },
      { product: "Heat Pumps", sold: 1, installed: 1, sale_value: 4000 },
    ]);
    // The leads themselves came in outside the week.
    expect(s.totals.received).toBe(0);
    const hp = (
      await get(
        staff,
        "/performance/summary?campaign=Deals&from=2026-12-07&to=2026-12-13&product=Heat%20Pumps",
      )
    ).json();
    expect(hp.sales_by_product).toEqual([
      { product: "Heat Pumps", sold: 1, installed: 1, sale_value: 4000 },
    ]);
  });

  it("counts as contacted only once the team has spoken to the customer", async () => {
    const stages: [string, Record<string, unknown>, boolean][] = [
      ["New", {}, false],
      ["Attempt 12", { calls_attempted: 12 }, false],
      // The phone system sets Connected/Voicemail on any call, answered or not.
      ["Connected/Voicemail", { calls_attempted: 1, calls_connected: 1 }, false],
      ["Requested Call Back", {}, true],
      ["Qualified [Create Deal]", {}, true],
      ["Disqualified", { disqualification_reason: "Not interested" }, true],
      ["Disqualified", { disqualification_reason: "Uncontactable after 12 attempts" }, false],
    ];
    for (const [lead_stage, extra] of stages)
      await lead("PRVB", { lead_stage, ...extra }, "Spoken");
    const s = (await get(staff, "/performance/summary?campaign=Spoken")).json();
    expect(s.totals.received).toBe(stages.length);
    expect(s.totals.contacted).toBe(stages.filter((x) => x[2]).length);
  });

  it("filters by the HubSpot Lead Source Sub-Method", async () => {
    await lead("PRVB", { lead_stage: "New", source_sub_method: "Google" }, "SubM");
    await lead(
      "PRVB",
      { lead_stage: "Qualified [Create Deal]", sold: true, source_sub_method: "Google" },
      "SubM",
    );
    await lead("PRVB", { lead_stage: "New", source_sub_method: "Meta" }, "SubM");
    await lead("PRVB", { lead_stage: "New" }, "SubM");

    const s = (await get(staff, "/performance/summary?campaign=SubM")).json();
    expect(s.sub_methods).toEqual(["Google", "Meta", "Not set"]);
    const google = (
      await get(staff, "/performance/summary?campaign=SubM&sub_method=Google")
    ).json();
    expect(google.totals).toMatchObject({ received: 2, sold: 1 });
    // The list keeps every sub-method while one is picked.
    expect(google.sub_methods).toEqual(["Google", "Meta", "Not set"]);
    const notSet = (
      await get(staff, "/performance/summary?campaign=SubM&sub_method=Not%20set")
    ).json();
    expect(notSet.totals.received).toBe(1);
    expect(
      (await get(staff, "/performance/leads?campaign=SubM&sub_method=Meta")).json().total,
    ).toBe(1);

    const csv = (await get(staff, "/performance/export.csv?campaign=SubM&sub_method=Google")).body
      .trim()
      .split("\r\n");
    const head = csv[0]!.split(",");
    const col = head.indexOf("lead_source_sub_method");
    expect(col).toBeGreaterThan(-1);
    expect(csv.slice(1).map((l) => l.split(",")[col])).toEqual(["Google", "Google"]);
  });

  it("filters by HubSpot's Applied Campaign/Discount as well as the provider's campaign", async () => {
    // Imported from HubSpot: no provider campaign, only an applied campaign (or none).
    const imported = async (outcome: Record<string, unknown>) => {
      const ref = await lead("PRVA", outcome);
      await t.db.updateTable("leads").set({ campaign: null }).where("lead_ref", "=", ref).execute();
    };
    await imported({ lead_stage: "New", campaigns: ["Expired Quote"], retargeting: true });
    await imported({
      lead_stage: "New",
      campaigns: ["Expired Quote", "Referral"],
      retargeting: true,
    });
    await imported({ lead_stage: "New", campaigns: ["Referral"], retargeting: false });
    await imported({ lead_stage: "New" });

    const all = (await get(staff, "/performance/summary?lead_type=all")).json();
    expect(all.campaigns).toEqual(expect.arrayContaining(["Expired Quote", "Referral", "Spring"]));
    expect(all.campaigns.at(-1)).toBe("No campaign");

    const quoted = (
      await get(staff, "/performance/summary?campaign=Expired%20Quote&lead_type=retargeting")
    ).json();
    expect(quoted.totals.received).toBe(2);
    expect(
      (await get(staff, "/performance/summary?campaign=Referral")).json().totals.received,
    ).toBe(1);
    const none = (await get(staff, "/performance/summary?campaign=No%20campaign")).json();
    expect(none.totals.received).toBe(1);
    // The provider's campaign still works.
    const spring = (await get(staff, "/performance/summary?campaign=Spring&lead_type=all")).json();
    expect(spring.totals.received).toBeGreaterThan(0);
  });

  it("counts a re-created Lead as retargeting when it has a retargeting campaign, else not at all", async () => {
    // A HubSpot workflow re-created Leads for a customer who already had one.
    const original = await lead("PRVA", {
      lead_stage: "Connected",
      products: ["EV Charger"],
    });
    const recreated = async (outcome: Record<string, unknown>) => {
      const ref = await lead("PRVA", outcome);
      const orig = await t.db
        .selectFrom("leads")
        .select("id")
        .where("lead_ref", "=", original)
        .executeTakeFirstOrThrow();
      await t.db
        .updateTable("leads")
        .set({ campaign: null, recreated_of: orig.id })
        .where("lead_ref", "=", ref)
        .execute();
    };
    await recreated({
      lead_stage: "New",
      products: ["EV Charger"],
      campaigns: ["Retargeting - Sale Cancelled"],
      retargeting: true,
    });
    // A stale-deal copy with no campaign stays out.
    await recreated({ lead_stage: "New", products: ["EV Charger"] });

    const q = "/performance/summary?product=EV%20Chargers";
    const fresh = (await get(staff, `${q}&lead_type=new`)).json();
    expect(fresh.totals.received).toBe(1);
    expect(fresh.lead_types).toEqual({ new: 1, retargeting: 1 });
    const again = (await get(staff, `${q}&lead_type=retargeting`)).json();
    expect(again.totals.received).toBe(1);
    expect(again.campaigns).toEqual(["Retargeting - Sale Cancelled"]);
    expect((await get(staff, `${q}&lead_type=all`)).json().totals.received).toBe(2);
  });
});
