/**
 * Lead performance: what happened to leads after delivery (from lead_outcomes, filled by the
 * read-only sync-outcomes job). Lead provider users see the same report for their own source
 * only (every query goes through scopeLeads), including sale values, which their payment is based
 * on; the comparison across sources is staff only.
 *
 *   GET /performance/summary      funnel totals, outcome and lost-reason breakdowns, sync status
 *   GET /performance/providers    the funnel per source, for comparison
 *   GET /performance/leads        the leads behind any number on the page (paged)
 *   GET /performance/export.csv   one row per lead (no personal data), audited
 *
 * Funnel stages are cumulative: a sold lead also counts as contacted, interested and proposal
 * sent. The stage and outcome rules below are provisional until the HubSpot specialist confirms
 * the mapping (design doc, open question 6).
 */

import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { sql, type SelectQueryBuilder } from "kysely";
import { z } from "zod";
import { problems } from "@lim/core";
import { writeAudit, type Database } from "@lim/db";
import type { FeatureKey } from "@lim/core";
import { hasFeature, requireFeature, requirePermission, type AdminContext } from "../auth.js";
import {
  applyLeadFilters,
  baseLeadQuery,
  dayEnd,
  dayStart,
  filterToQuery,
  isProviderUser,
  leadFilterSchema,
} from "../lead-query.js";
import type { AdminRouteOptions } from "./index.js";

const OUTCOMES = [
  "sold",
  "lost",
  "disqualified",
  "proposal_sent",
  "interested",
  "contacted",
  "attempting",
  "new",
  "missing",
  "not_tracked",
] as const;
type Outcome = (typeof OUTCOMES)[number];

const LEAD_TYPES = ["new", "retargeting", "all"] as const;
/** Leads whose contact has no product in HubSpot. */
const NO_PRODUCT = "Not set";
/** Leads with neither a provider campaign nor an Applied Campaign/Discount in HubSpot. */
const NO_CAMPAIGN = "No campaign";
/** Leads whose HubSpot Lead has no Lead Source Sub-Method. */
const NO_SUB_METHOD = "Not set";

const performanceQuery = leadFilterSchema.pick({ from: true, to: true, platform: true }).extend({
  campaign: z.string().trim().max(200).optional(),
  outcome: z.enum(OUTCOMES).optional(),
  product: z.string().trim().max(200).optional(),
  /** HubSpot Lead Source Sub-Method. */
  sub_method: z.string().trim().max(200).optional(),
  // Retargeting leads are shown apart so a returning customer is not counted twice.
  lead_type: z.enum(LEAD_TYPES).default("new"),
});
type PerformanceQuery = z.infer<typeof performanceQuery>;

const NO_REASON = "No reason given";

/**
 * Response fields (and CSV columns) that belong to a feature a lead source can have switched off.
 * A switched-off field is sent as null (or left out of the CSV), so it is hidden everywhere.
 */
const FIELD_FEATURES: Record<string, FeatureKey> = {
  sale_value: "sale_values",
  value_per_lead: "sale_values",
  value_coverage_pct: "sale_values",
  sold_with_value: "sale_values",
  quoted_value: "quoted_values",
  open_quote_value: "quoted_values",
  quote_value: "quoted_values",
  lost_reason: "lost_reasons",
  disqualification_reason: "disqualification_reasons",
  lead_stage: "hubspot_details",
  deal_pipeline: "hubspot_details",
  deal_stage: "hubspot_details",
  hubspot_deal_ids: "hubspot_details",
  lead_source_sub_method: "hubspot_details",
};
/** The fields this user may not see. */
const hiddenFields = (admin: AdminContext) =>
  new Set(Object.keys(FIELD_FEATURES).filter((k) => !hasFeature(admin, FIELD_FEATURES[k]!)));
/** The row with hidden fields set to null. */
function redact<T extends object>(row: T, hidden: Set<string>): T {
  if (hidden.size === 0) return row;
  return Object.fromEntries(
    Object.entries(row).map(([k, v]) => [k, hidden.has(k) ? null : v]),
  ) as T;
}
const STEPS = [
  "called",
  "contacted",
  "interested",
  "proposal_sent",
  "sold",
  "installed",
  "awaiting_install",
  "lost",
] as const;

/** Which leads to list: a funnel step, a lost or disqualification reason (plus the page filters). */
const leadListQuery = performanceQuery.extend({
  step: z.enum(STEPS).optional(),
  lost_reason: z.string().max(300).optional(),
  dq_reason: z.string().max(300).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

/**
 * lead_outcomes with deals credited fairly. Several leads of the same customer can point to the
 * same HubSpot deal, and one lead can have several deals:
 *  - Each deal is credited to one lead: the lead it is linked to in HubSpot, else the earliest
 *    lead received. It counts (and its value is added) once.
 *  - A lead's values are the total of all deals credited to it (lead_deals), so a lead with two
 *    sales reports both. Leads not yet synced with lead_deals keep their single-deal values.
 *  - The lead's outcome (sold, lost, proposal...) follows its main deal; a lead whose main deal
 *    went to another lead keeps its calls and lead stage only.
 */
const creditedOutcomes = sql`(
  WITH ranked AS (
    SELECT d.*, row_number() OVER (
      PARTITION BY d.deal_id ORDER BY d.linked DESC, cl.received_at ASC, cl.id ASC
    ) AS rn
    FROM lead_deals d
    JOIN leads cl ON cl.id = d.lead_id
  ),
  per_lead AS (
    SELECT lead_id,
      sum(sale_value) FILTER (WHERE sold) AS sale_value,
      sum(quote_value) FILTER (WHERE sold OR proposal_sent_at IS NOT NULL
        OR stage ILIKE '%proposal sent%') AS quote_value,
      sum(quote_value) FILTER (WHERE NOT sold AND NOT lost AND (proposal_sent_at IS NOT NULL
        OR stage ILIKE '%proposal sent%')) AS open_quote_value,
      count(*) FILTER (WHERE sold)::int AS sold_deals,
      count(*) FILTER (WHERE sold AND sale_value IS NOT NULL)::int AS sold_deals_with_value,
      string_agg(deal_id, ' ' ORDER BY deal_created_at NULLS LAST, deal_id) AS deal_ids
    FROM ranked WHERE rn = 1
    GROUP BY lead_id
  ),
  synced AS (SELECT DISTINCT lead_id FROM lead_deals),
  main AS (
    SELECT lo.*,
      lo.deal_id IS NULL OR row_number() OVER (
        PARTITION BY lo.deal_id
        ORDER BY lo.deal_linked DESC, ml.received_at ASC, ml.id ASC
      ) = 1 AS credited
    FROM lead_outcomes lo
    JOIN leads ml ON ml.id = lo.lead_id
  )
  SELECT x.lead_id, x.hubspot_lead_id, x.missing, x.lead_stage_id, x.lead_stage,
    x.lead_stage_changed_at, x.disqualification_reason, x.calls_attempted, x.calls_connected,
    x.synced_at, x.created_at, x.products, x.campaigns, x.retargeting, x.source_sub_method,
    CASE WHEN x.credited THEN x.deal_count ELSE 0 END AS deal_count,
    CASE WHEN x.credited THEN x.deal_id END AS deal_id,
    CASE WHEN x.credited THEN x.deal_pipeline END AS deal_pipeline,
    CASE WHEN x.credited THEN x.deal_stage END AS deal_stage,
    CASE WHEN x.credited THEN x.deal_created_at END AS deal_created_at,
    CASE WHEN x.credited THEN x.proposal_sent_at END AS proposal_sent_at,
    CASE WHEN x.credited THEN x.proposal_status END AS proposal_status,
    x.credited AND x.lost AS lost,
    CASE WHEN x.credited THEN x.lost_reason END AS lost_reason,
    x.credited AND x.sold AS sold,
    CASE WHEN x.credited THEN x.sold_at END AS sold_at,
    CASE WHEN x.credited AND x.sold THEN x.approved_at END AS approved_at,
    CASE WHEN x.credited AND x.sold THEN x.installed_at END AS installed_at,
    CASE WHEN x.credited THEN x.sale_value_field END AS sale_value_field,
    x.credited AND x.deal_linked AS deal_linked,
    -- Values: every deal credited to the lead once synced, else its main deal.
    CASE WHEN s.lead_id IS NOT NULL THEN p.sale_value
      WHEN x.credited AND x.sold THEN x.sale_value END AS sale_value,
    CASE WHEN s.lead_id IS NOT NULL THEN p.quote_value
      WHEN x.credited AND (x.sold OR x.proposal_sent_at IS NOT NULL
        OR x.deal_stage ILIKE '%proposal sent%') THEN x.quote_value END AS quote_value,
    CASE WHEN s.lead_id IS NOT NULL THEN p.open_quote_value
      WHEN x.credited AND NOT x.sold AND NOT x.lost AND (x.proposal_sent_at IS NOT NULL
        OR x.deal_stage ILIKE '%proposal sent%') THEN x.quote_value END AS open_quote_value,
    CASE WHEN s.lead_id IS NOT NULL THEN coalesce(p.sold_deals, 0)
      WHEN x.credited AND x.sold THEN 1 ELSE 0 END AS sold_deals,
    CASE WHEN s.lead_id IS NOT NULL THEN coalesce(p.sold_deals_with_value, 0)
      WHEN x.credited AND x.sold AND x.sale_value IS NOT NULL THEN 1 ELSE 0 END
      AS sold_deals_with_value,
    CASE WHEN s.lead_id IS NOT NULL THEN p.deal_ids
      WHEN x.credited THEN x.deal_id END AS deal_ids
  FROM main x
  LEFT JOIN synced s ON s.lead_id = x.lead_id
  LEFT JOIN per_lead p ON p.lead_id = x.lead_id
)`;

// --- Stage rules (on alias o = lead_outcomes) -------------------------------------
const qualifiedStage = sql<boolean>`(o.lead_stage ILIKE '%qualified%' AND o.lead_stage NOT ILIKE 'disqualified%')`;
const disqualifiedStage = sql<boolean>`(o.lead_stage_id = 'unqualified-stage-id' OR o.lead_stage ILIKE 'disqualified%')`;
const interested = sql<boolean>`(o.sold OR o.deal_count > 0 OR ${qualifiedStage})`;
/** A disqualification for never reaching the customer (e.g. after 12 attempts). */
const UNREACHED =
  "uncontact|unreach|not\\s+contactable|no\\s+answer|no\\s+response|unable\\s+to\\s+(contact|reach)|could\\s*n[o']?t\\s+(contact|reach)|never\\s+(answered|reached|contacted)|wrong\\s+number|invalid\\s+(phone|number)";
/**
 * Contacted: the sales team has spoken to the customer. The Lead is at Requested Call Back,
 * Qualified or Disqualified (unless disqualified for never being reached), or has a deal. New,
 * Attempt 1-12 and Connected/Voicemail are not contacted: the phone system sets Connected on any
 * call, answered or not. The same rule as the Creditex CONTACTED signal.
 */
const contacted = sql<boolean>`(${interested}
  OR (o.lead_stage ~* 'call\\s*-?\\s*back|qualified'
    AND NOT (${disqualifiedStage} AND coalesce(o.disqualification_reason, '') ~* ${UNREACHED})))`;
const proposal = sql<boolean>`(o.sold OR o.proposal_sent_at IS NOT NULL OR o.deal_stage ILIKE '%proposal sent%')`;
const installed = sql<boolean>`(o.sold AND o.installed_at IS NOT NULL)`;

/** One outcome per lead: the furthest point it reached, or why it stopped. */
const outcomeOf = sql<Outcome>`CASE
  WHEN o.lead_id IS NULL THEN 'not_tracked'
  WHEN o.missing THEN 'missing'
  WHEN o.sold THEN 'sold'
  WHEN o.lost THEN 'lost'
  WHEN ${disqualifiedStage} THEN 'disqualified'
  WHEN ${proposal} THEN 'proposal_sent'
  WHEN ${interested} THEN 'interested'
  WHEN ${contacted} THEN 'contacted'
  WHEN o.calls_attempted > 0 OR o.lead_stage ILIKE 'attempt%' OR o.lead_stage ILIKE '%connected%'
    THEN 'attempting'
  ELSE 'new'
END`;

/** A lead's campaigns: the one its provider sent, plus its Applied Campaign/Discount in HubSpot. */
const campaignsOf = sql`array_remove(coalesce(o.campaigns, '{}'::text[]) || leads.campaign, NULL)`;
const campaignOf = sql`LATERAL unnest(CASE WHEN cardinality(${campaignsOf}) > 0
  THEN ${campaignsOf} ELSE ARRAY[${NO_CAMPAIGN}]::text[] END)`;

/**
 * Products, highest ranked first: a lead counts once, under the highest-ranked product it picked
 * (its primary product), so the product totals add up to the number of leads. Each is matched
 * on the Activities Interested options (e.g. "Solar PV & Battery System" is Solar and Batteries).
 */
const PRODUCT_GROUPS = [
  { name: "Full Home Electrification", pattern: "electrif|full\\s*home" },
  { name: "Solar", pattern: "solar" },
  { name: "HVAC", pattern: "hvac|air\\s*-?\\s*con|space\\s*conditioning" },
  { name: "Batteries", pattern: "batter" },
  { name: "EV Chargers", pattern: "\\mev\\M|charger" },
  { name: "Heat Pumps", pattern: "heat\\s*pump|hot\\s*water|water\\s*heating" },
] as const;
/** Leads whose products match none of the groups (e.g. only "Home Energy Assessment"). */
const OTHER_PRODUCT = "Other";
const productText = sql`coalesce(array_to_string(o.products, ' | '), '')`;
const picked = (pattern: string) => sql<boolean>`(${productText} ~* ${pattern})`;
/** The lead's primary product (on alias o). */
const primaryProduct = sql<string>`CASE
  ${sql.join(
    PRODUCT_GROUPS.map((g) => sql`WHEN ${picked(g.pattern)} THEN ${g.name}::text`),
    sql` `,
  )}
  WHEN coalesce(cardinality(o.products), 0) = 0 THEN ${NO_PRODUCT}::text
  ELSE ${OTHER_PRODUCT}::text
END`;
const PRODUCT_ORDER: string[] = [...PRODUCT_GROUPS.map((g) => g.name), OTHER_PRODUCT, NO_PRODUCT];

/**
 * Sales and installs by deal product: every HubSpot deal credited to a lead (each deal once, see
 * creditedOutcomes), under the product of its pipeline ("VIC Heat Pumps - Installations" is Heat
 * Pumps), counted by when it was sold or installed, whenever the lead came in.
 */
const creditedDeals = sql`(
  SELECT z.* FROM (
    SELECT d.*, row_number() OVER (
      PARTITION BY d.deal_id ORDER BY d.linked DESC, cl.received_at ASC, cl.id ASC
    ) AS rn
    FROM lead_deals d
    JOIN leads cl ON cl.id = d.lead_id
  ) z WHERE z.rn = 1
)`;
/** Deal products (lead_deals.products, from the pipeline name) as report products, highest ranked first. */
const DEAL_PRODUCTS = [
  ["Solar", "Solar"],
  ["Aircon", "HVAC"],
  ["Battery", "Batteries"],
  ["Heatpump", "Heat Pumps"],
] as const;
const dealProductOf = sql`LATERAL unnest(CASE WHEN cardinality(d.products) > 0
  THEN d.products ELSE ARRAY[${OTHER_PRODUCT}]::text[] END)`;
const dealProductName = sql<string>`CASE dp
  ${sql.join(
    DEAL_PRODUCTS.map(([code, name]) => sql`WHEN ${code}::text THEN ${name}::text`),
    sql` `,
  )}
  ELSE ${OTHER_PRODUCT}::text
END`;
/** A deal for several products (Solar + Battery) has its value counted once, under the highest ranked. */
const dealMainProduct = sql`CASE
  ${sql.join(
    DEAL_PRODUCTS.map(([code]) => sql`WHEN ${code}::text = ANY(d.products) THEN ${code}::text`),
    sql` `,
  )}
  ELSE ${OTHER_PRODUCT}::text
END`;

const funnel = () => [
  sql<number>`count(*)::int`.as("received"),
  sql<number>`count(o.lead_id) FILTER (WHERE NOT o.missing)::int`.as("tracked"),
  sql<number>`count(*) FILTER (WHERE o.calls_attempted > 0 OR ${contacted})::int`.as("called"),
  sql<number>`count(*) FILTER (WHERE ${contacted})::int`.as("contacted"),
  sql<number>`count(*) FILTER (WHERE ${interested})::int`.as("interested"),
  sql<number>`count(*) FILTER (WHERE ${proposal})::int`.as("proposal_sent"),
  sql<number>`count(*) FILTER (WHERE o.sold)::int`.as("sold"),
  // Sold leads split by whether the job is installed (HubSpot installation_date).
  sql<number>`count(*) FILTER (WHERE ${installed})::int`.as("installed"),
  sql<number>`count(*) FILTER (WHERE o.lost)::int`.as("lost"),
  // Average days from the lead arriving to the sale, and from the sale to the install.
  sql<number | null>`round((avg(extract(epoch FROM o.sold_at - leads.received_at)) FILTER (
    WHERE o.sold AND o.sold_at >= leads.received_at) / 86400)::numeric, 1)::float`.as(
    "avg_days_to_sale",
  ),
  sql<number | null>`round((avg(extract(epoch FROM o.installed_at - o.sold_at)) FILTER (
    WHERE ${installed} AND o.installed_at >= o.sold_at) / 86400)::numeric, 1)::float`.as(
    "avg_days_to_install",
  ),
  // Values add up every deal credited to the leads (each deal once), see creditedOutcomes.
  sql<number>`coalesce(sum(o.sold_deals), 0)::int`.as("sold_deals"),
  sql<number>`coalesce(sum(o.sold_deals_with_value), 0)::int`.as("sold_with_value"),
  sql<number>`coalesce(sum(o.sale_value), 0)::float`.as("sale_value"),
  // What was quoted on every proposal sent, and the part still open (not sold, not lost).
  sql<number>`coalesce(sum(o.quote_value), 0)::float`.as("quoted_value"),
  sql<number>`coalesce(sum(o.open_quote_value), 0)::float`.as("open_quote_value"),
];

interface FunnelRow {
  received: number;
  tracked: number;
  called: number;
  contacted: number;
  interested: number;
  proposal_sent: number;
  sold: number;
  installed: number;
  lost: number;
  avg_days_to_sale: number | null;
  avg_days_to_install: number | null;
  sold_deals: number;
  sold_with_value: number;
  sale_value: number;
  quoted_value: number;
  open_quote_value: number;
}

const pct = (n: number, d: number) => (d === 0 ? null : Math.round((n / d) * 1000) / 10);
const rates = (f: FunnelRow) => ({
  contact_rate_pct: pct(f.contacted, f.received),
  conversion_rate_pct: pct(f.sold, f.received),
  proposal_to_sale_pct: pct(f.sold, f.proposal_sent),
  install_rate_pct: pct(f.installed, f.sold),
  value_per_lead: f.received ? Math.round((f.sale_value / f.received) * 100) / 100 : null,
  value_coverage_pct: pct(f.sold_with_value, f.sold_deals),
});

type PerfQB = SelectQueryBuilder<
  Database & {
    o: Database["lead_outcomes"] & {
      open_quote_value: string | null;
      sold_deals: number;
      sold_deals_with_value: number;
      deal_ids: string | null;
    };
  },
  "leads" | "platforms" | "o",
  object
>;

export async function adminPerformanceRoutes(app: FastifyInstance, opts: AdminRouteOptions) {
  const { db, config } = opts;
  const r = app.withTypeProvider<ZodTypeProvider>();
  const tz = config.REPORT_TIMEZONE;

  /** The comparison across sources is for staff; a provider only ever sees its own source. */
  const staffOnly = async (req: { admin?: AdminContext }) => {
    if (req.admin?.platformId) throw problems.forbidden("Not available for lead provider users");
  };
  const pre = [requirePermission("reports.read"), requireFeature("performance")];

  const base = (q: PerformanceQuery, admin: AdminContext): PerfQB => {
    let qb = applyLeadFilters(
      baseLeadQuery(db, admin),
      {
        from: q.from,
        to: q.to,
        platform: q.platform,
        dateField: "received_at",
        status: [],
        recreated: "show",
      },
      config,
    ).leftJoin(creditedOutcomes.as("o"), (j) =>
      j.onRef(sql.ref("o.lead_id"), "=", sql.ref("leads.id")),
    ) as unknown as PerfQB;
    // Only leads that went to a destination can have an outcome.
    qb = qb.where("leads.status", "=", "delivered");
    // A Lead a HubSpot workflow re-created for an existing customer is not a new lead. It counts
    // only when it carries a retargeting campaign: then it is a retargeting lead.
    qb = qb.where(sql<boolean>`(leads.recreated_of IS NULL OR coalesce(o.retargeting, false))`);
    if (q.campaign)
      qb = qb.where(
        q.campaign === NO_CAMPAIGN
          ? sql<boolean>`cardinality(${campaignsOf}) = 0`
          : sql<boolean>`${q.campaign} = ANY(${campaignsOf})`,
      );
    if (q.outcome) qb = qb.where(outcomeOf, "=", q.outcome);
    if (q.lead_type !== "all")
      qb = qb.where(
        sql<boolean>`coalesce(o.retargeting, false) = ${q.lead_type === "retargeting"}`,
      );
    if (q.product) qb = qb.where(sql<boolean>`${primaryProduct} = ${q.product}`);
    if (q.sub_method)
      qb =
        q.sub_method === NO_SUB_METHOD
          ? qb.where("o.source_sub_method", "is", null)
          : qb.where("o.source_sub_method", "=", q.sub_method);
    return qb;
  };

  const syncStatus = async (provider: boolean) => {
    const s = await db
      .selectFrom("service_status")
      .select(["last_seen_at", "detail"])
      .where("name", "=", "outcome-sync")
      .executeTakeFirst();
    const detail = (s?.detail ?? {}) as { status?: string; dealsUnreadable?: string | null };
    // The sync runs in the worker: its setting (reported on every heartbeat) is what counts.
    const worker = await db
      .selectFrom("service_status")
      .select(sql<boolean | null>`(detail->>'outcome_sync_enabled')::boolean`.as("on"))
      .where("name", "=", "worker")
      .executeTakeFirst();
    return {
      enabled: config.OUTCOME_SYNC_ENABLED || worker?.on === true,
      last_run_at: s?.last_seen_at ?? null,
      // Internal error detail is not shown to provider users.
      deals_unreadable: provider ? null : (detail.dealsUnreadable ?? null),
    };
  };

  r.get(
    "/performance/summary",
    { preHandler: pre, schema: { querystring: performanceQuery } },
    async (req) => {
      const q = req.query;
      const [totals] = await base(q, req.admin!).select(funnel()).execute();
      const byOutcome = await base(q, req.admin!)
        .select([outcomeOf.as("outcome"), sql<number>`count(*)::int`.as("n")])
        .groupBy(sql`1`)
        .execute();
      const lostReasons = await base(q, req.admin!)
        .where("o.lost", "=", true)
        .select([
          sql<string>`coalesce(o.lost_reason, ${NO_REASON})`.as("reason"),
          sql<number>`count(*)::int`.as("n"),
        ])
        .groupBy(sql`1`)
        .orderBy(sql`2`, "desc")
        .limit(10)
        .execute();
      const disqualified = await base(q, req.admin!)
        .where(disqualifiedStage)
        .select([
          sql<string>`coalesce(o.disqualification_reason, ${NO_REASON})`.as("reason"),
          sql<number>`count(*)::int`.as("n"),
        ])
        .groupBy(sql`1`)
        .orderBy(sql`2`, "desc")
        .limit(10)
        .execute();
      const campaignRows = await base({ ...q, campaign: undefined, outcome: undefined }, req.admin!)
        .innerJoin(campaignOf.as("applied"), (j) => j.onTrue())
        .select(sql<string>`applied`.as("campaign"))
        .distinct()
        .orderBy(sql`1`)
        .limit(200)
        .execute();
      // "No campaign" goes last.
      const campaigns = campaignRows
        .map((c) => c.campaign)
        .sort((a, b) => Number(a === NO_CAMPAIGN) - Number(b === NO_CAMPAIGN));
      // Sub-methods seen with the other filters applied; "Not set" goes last.
      const subMethodRows = await base(
        { ...q, sub_method: undefined, outcome: undefined },
        req.admin!,
      )
        .select(sql<string>`coalesce(o.source_sub_method, ${NO_SUB_METHOD})`.as("sub_method"))
        .distinct()
        .orderBy(sql`1`)
        .limit(200)
        .execute();
      const subMethods = subMethodRows
        .map((s) => s.sub_method)
        .sort((a, b) => Number(a === NO_SUB_METHOD) - Number(b === NO_SUB_METHOD));
      // One row per primary product (each lead once), with the other products that came with it.
      const productRows = await base({ ...q, product: undefined }, req.admin!)
        .select([
          primaryProduct.as("product"),
          ...funnel(),
          ...PRODUCT_GROUPS.map((g, i) =>
            sql<number>`count(*) FILTER (WHERE ${picked(g.pattern)})::int`.as(`also_${i}`),
          ),
        ])
        .groupBy(sql`1`)
        .execute();
      const byProduct = productRows
        .map((row) => {
          const r = row as unknown as Record<string, unknown> & FunnelRow & { product: string };
          const also = PRODUCT_GROUPS.map((g, i) => ({
            product: g.name,
            n: r[`also_${i}`] as number,
          })).filter((a) => a.product !== r.product && a.n > 0);
          const funnelOnly = Object.fromEntries(
            Object.entries(r).filter(([k]) => !k.startsWith("also_")),
          ) as unknown as FunnelRow & { product: string };
          return { ...funnelOnly, ...rates(funnelOnly), also_picked: also };
        })
        .sort((a, b) => PRODUCT_ORDER.indexOf(a.product) - PRODUCT_ORDER.indexOf(b.product));
      // Deals sold or installed in the dates picked, from any lead (the other filters still apply).
      const within = (col: string) =>
        sql<boolean>`(${sql.ref(col)} IS NOT NULL
          ${q.from ? sql`AND ${sql.ref(col)} >= ${dayStart(q.from, tz)}` : sql``}
          ${q.to ? sql`AND ${sql.ref(col)} < ${dayEnd(q.to, tz)}` : sql``})`;
      const soldIn = sql<boolean>`(d.sold AND ${within("d.sold_at")})`;
      const installedIn = sql<boolean>`(d.sold AND ${within("d.installed_at")})`;
      const dealRows = await base(
        { ...q, from: undefined, to: undefined, product: undefined, outcome: undefined },
        req.admin!,
      )
        .innerJoin(creditedDeals.as("d"), (j) => j.on(sql<boolean>`d.lead_id = leads.id`))
        .innerJoin(dealProductOf.as("dp"), (j) => j.onTrue())
        .where(sql<boolean>`(${soldIn} OR ${installedIn})`)
        .select([
          dealProductName.as("product"),
          sql<number>`count(*) FILTER (WHERE ${soldIn})::int`.as("sold"),
          sql<number>`count(*) FILTER (WHERE ${installedIn})::int`.as("installed"),
          sql<number>`coalesce(sum(d.sale_value) FILTER (
            WHERE ${soldIn} AND dp = ${dealMainProduct}), 0)::float`.as("sale_value"),
        ])
        .groupBy(sql`1`)
        .execute();
      const salesByProduct = dealRows
        .filter((r) => !q.product || r.product === q.product)
        .sort((a, b) => PRODUCT_ORDER.indexOf(a.product) - PRODUCT_ORDER.indexOf(b.product));
      const [types] = await base({ ...q, lead_type: "all" }, req.admin!)
        .select([
          sql<number>`count(*) FILTER (WHERE NOT coalesce(o.retargeting, false))::int`.as("new"),
          sql<number>`count(*) FILTER (WHERE o.retargeting)::int`.as("retargeting"),
        ])
        .execute();
      const t = totals as FunnelRow;
      const hidden = hiddenFields(req.admin!);
      return {
        range: { from: q.from ?? null, to: q.to ?? null, timezone: tz },
        totals: redact({ ...t, ...rates(t) }, hidden),
        by_outcome: Object.fromEntries(
          OUTCOMES.map((o) => [o, byOutcome.find((b) => b.outcome === o)?.n ?? 0]),
        ),
        lost_reasons: hidden.has("lost_reason") ? [] : lostReasons,
        disqualification_reasons: hidden.has("disqualification_reason") ? [] : disqualified,
        campaigns,
        // HubSpot marketing detail: staff only.
        sub_methods: isProviderUser(req.admin!) ? [] : subMethods,
        by_product: byProduct.map((row) => redact(row, hidden)),
        sales_by_product: salesByProduct.map((row) => redact(row, hidden)),
        lead_types: types ?? { new: 0, retargeting: 0 },
        sync: await syncStatus(isProviderUser(req.admin!)),
      };
    },
  );

  r.get(
    "/performance/leads",
    {
      preHandler: [...pre, requirePermission("leads.read")],
      schema: { querystring: leadListQuery },
    },
    async (req) => {
      const q = req.query;
      const hidden = hiddenFields(req.admin!);
      // Listing by a reason the user may not see would show it anyway.
      if (
        (q.lost_reason !== undefined && hidden.has("lost_reason")) ||
        (q.dq_reason !== undefined && hidden.has("disqualification_reason"))
      )
        throw problems.notFound();
      let qb = base(q, req.admin!);
      const stepRule = {
        called: sql<boolean>`(o.calls_attempted > 0 OR ${contacted})`,
        contacted,
        interested,
        proposal_sent: proposal,
        sold: sql<boolean>`o.sold`,
        installed,
        awaiting_install: sql<boolean>`(o.sold AND o.installed_at IS NULL)`,
        lost: sql<boolean>`o.lost`,
      } as const;
      if (q.step) qb = qb.where(stepRule[q.step]);
      if (q.lost_reason !== undefined) {
        qb = qb.where("o.lost", "=", true);
        qb =
          q.lost_reason === NO_REASON
            ? qb.where("o.lost_reason", "is", null)
            : qb.where("o.lost_reason", "=", q.lost_reason);
      }
      if (q.dq_reason !== undefined) {
        qb = qb.where(disqualifiedStage);
        qb =
          q.dq_reason === NO_REASON
            ? qb.where("o.disqualification_reason", "is", null)
            : qb.where("o.disqualification_reason", "=", q.dq_reason);
      }
      const [count] = await qb.select(sql<number>`count(*)::int`.as("n")).execute();
      const rows = await qb
        .select([
          "leads.lead_ref",
          "leads.first_name",
          "leads.last_name",
          "leads.campaign",
          "leads.received_at",
          "platforms.code as platform",
          "platforms.display_name as platform_name",
          outcomeOf.as("outcome"),
          "o.lead_stage",
          "o.calls_attempted",
          "o.calls_connected",
          "o.disqualification_reason",
          "o.deal_pipeline",
          "o.deal_stage",
          "o.proposal_sent_at",
          "o.lost_reason",
          "o.sold_at",
          "o.approved_at",
          "o.installed_at",
          "o.sale_value",
          "o.quote_value",
          "o.products",
          sql<boolean>`coalesce(o.retargeting, false)`.as("retargeting"),
        ])
        .orderBy("leads.received_at", "desc")
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute();
      return {
        items: rows.map((row) =>
          redact(
            {
              ...row,
              name: `${row.first_name} ${row.last_name}`.trim(),
              sale_value: row.sale_value === null ? null : Number(row.sale_value),
              quote_value: row.quote_value === null ? null : Number(row.quote_value),
            },
            hidden,
          ),
        ),
        total: count?.n ?? 0,
        page: q.page,
        pageSize: q.pageSize,
      };
    },
  );

  r.get(
    "/performance/providers",
    { preHandler: [...pre, staffOnly], schema: { querystring: performanceQuery } },
    async (req) => {
      const q = req.query;
      const rows = await base(q, req.admin!)
        .select([
          "platforms.code as platform",
          "platforms.display_name as platform_name",
          ...funnel(),
        ])
        .groupBy(["platforms.code", "platforms.display_name"])
        .orderBy("platforms.code")
        .execute();
      return {
        items: rows.map((row) => ({
          ...row,
          ...rates(row as FunnelRow),
          drilldown: filterToQuery({ platform: row.platform, from: q.from, to: q.to }),
        })),
      };
    },
  );

  r.get(
    "/performance/export.csv",
    {
      preHandler: [...pre, requirePermission("leads.export"), requireFeature("performance_export")],
      schema: { querystring: performanceQuery },
    },
    async (req, reply) => {
      const MAX = 20_000;
      const q = req.query;
      const rows = await base(q, req.admin!)
        .select([
          "leads.lead_ref",
          "platforms.code as platform",
          "leads.campaign",
          sql<string>`to_char(leads.received_at AT TIME ZONE ${tz}, 'YYYY-MM-DD HH24:MI')`.as(
            "received",
          ),
          outcomeOf.as("outcome"),
          "o.lead_stage",
          "o.calls_attempted",
          "o.calls_connected",
          "o.disqualification_reason",
          "o.deal_pipeline",
          "o.deal_stage",
          sql<string | null>`to_char(o.proposal_sent_at AT TIME ZONE ${tz}, 'YYYY-MM-DD')`.as(
            "proposal_sent",
          ),
          "o.lost_reason",
          sql<string | null>`to_char(o.sold_at AT TIME ZONE ${tz}, 'YYYY-MM-DD')`.as("sold"),
          sql<string | null>`to_char(o.approved_at AT TIME ZONE ${tz}, 'YYYY-MM-DD')`.as(
            "approved",
          ),
          sql<string | null>`to_char(o.installed_at AT TIME ZONE ${tz}, 'YYYY-MM-DD')`.as(
            "installed",
          ),
          "o.sale_value",
          "o.quote_value",
          "o.deal_ids",
          sql<string | null>`array_to_string(o.products, '; ')`.as("products"),
          primaryProduct.as("primary_product"),
          sql<string | null>`array_to_string(o.campaigns, '; ')`.as("campaigns"),
          "o.source_sub_method",
          sql<string>`CASE WHEN o.retargeting THEN 'retargeting' ELSE 'new' END`.as("lead_type"),
          sql<string | null>`to_char(o.synced_at AT TIME ZONE ${tz}, 'YYYY-MM-DD HH24:MI')`.as(
            "updated",
          ),
        ])
        .orderBy("leads.received_at", "desc")
        .limit(MAX + 1)
        .execute();
      if (rows.length > MAX)
        throw problems.badRequest(`Export limited to ${MAX} rows; narrow the filters`);

      // Each column with its value; columns for features switched off are left out.
      const columns: [string, (row: (typeof rows)[number]) => unknown][] = [
        ["lead_ref", (r) => r.lead_ref],
        ["source", (r) => r.platform],
        ["campaign", (r) => r.campaign],
        ["lead_type", (r) => r.lead_type],
        ["primary_product", (r) => r.primary_product],
        ["products", (r) => r.products],
        ["applied_campaigns", (r) => r.campaigns],
        ["lead_source_sub_method", (r) => r.source_sub_method],
        ["received", (r) => r.received],
        ["outcome", (r) => r.outcome],
        ["lead_stage", (r) => r.lead_stage],
        ["calls_attempted", (r) => r.calls_attempted],
        ["calls_connected", (r) => r.calls_connected],
        ["disqualification_reason", (r) => r.disqualification_reason],
        ["deal_pipeline", (r) => r.deal_pipeline],
        ["deal_stage", (r) => r.deal_stage],
        ["proposal_sent", (r) => r.proposal_sent],
        ["lost_reason", (r) => r.lost_reason],
        ["sold", (r) => r.sold],
        ["approved", (r) => r.approved],
        ["installed", (r) => r.installed],
        ["sale_value", (r) => r.sale_value],
        ["quote_value", (r) => r.quote_value],
        ["hubspot_deal_ids", (r) => r.deal_ids],
        ["updated_from_hubspot", (r) => r.updated],
      ];
      const hidden = hiddenFields(req.admin!);
      const shown = columns.filter(([name]) => !hidden.has(name));
      const lines = [shown.map(([name]) => name).join(",")];
      for (const row of rows) lines.push(shown.map(([, value]) => csvCell(value(row))).join(","));
      await writeAudit(db, {
        actorType: "admin",
        actorId: req.admin!.id,
        actorLabel: req.admin!.email,
        organisationId: req.admin!.organisationId,
        action: "performance.export",
        requestId: req.id,
        ip: req.ip,
        detail: { rows: rows.length, filters: q },
      });
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      return reply
        .header("content-type", "text/csv; charset=utf-8")
        .header("content-disposition", `attachment; filename="lead-performance-${stamp}.csv"`)
        .send(lines.join("\r\n") + "\r\n");
    },
  );
}

/** CSV cell with formula-injection protection (values starting = + - @ are prefixed). */
function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
