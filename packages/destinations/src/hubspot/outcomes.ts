/**
 * Reads what happened to delivered leads in HubSpot. READ-ONLY: only GET and batch/read calls.
 *
 * Only HubSpot records we created are looked up (by the Lead id saved at delivery), plus the deals
 * linked to them or to their contact. Nothing else in the portal is read.
 *
 * Attribution rules (design doc "Lead performance and sales conversion reporting"):
 *  1. Credit deals linked to the HubSpot Lead, or deals of the same contact created after the
 *     lead was received. Older deals of returning customers are never credited.
 *  2. (applied by the reports) report by the date the lead was received.
 *  3. A sale is a deal in an Assessments or Installations pipeline, or one with a sale_date (or
 *     the deal reached an installation-completed stage), not the "won" flag, unless the deal fell through (a cancelled,
 *     lost or does-not-qualify stage, or closed lost). The sale date is sale_date when set.
 *     Sale value: total_amount, falling back to amount when it is empty.
 */

import { DestinationError } from "@lim/core";
import { HubSpotClient, type HubSpotClientOptions } from "./client.js";

export interface OutcomeLookup {
  hubspotLeadId: string;
  contactId: string | null;
  receivedAt: Date;
}

export interface DealOutcome {
  dealId: string;
  pipeline: string;
  stage: string;
  createdAt: Date | null;
  proposalSentAt: Date | null;
  proposalStatus: string | null;
  lost: boolean;
  lostReason: string | null;
  /** When the deal entered its current (fallen-through) stage, else its close date. */
  lostAt: Date | null;
  sold: boolean;
  /**
   * The deal's sale_date; for older deals without one, the earliest date the deal entered a
   * stage of its (sold) pipeline, when HubSpot records it.
   */
  soldAt: Date | null;
  /** The deal's approval_date. */
  approvedAt: Date | null;
  /**
   * The job is installed: the deal is at or past its pipeline's installation-completed stage (see
   * installedAt below for the date).
   */
  installedAt: Date | null;
  saleValue: number | null;
  saleValueField: "total_amount" | "amount" | null;
  /** What was quoted (total_amount, else amount), whether or not the deal is sold. */
  quoteValue: number | null;
  /** Linked to the HubSpot Lead itself, not only to the lead's contact. */
  linked: boolean;
}

export interface LeadOutcomeRead {
  hubspotLeadId: string;
  /** The HubSpot Lead no longer exists (deleted or merged). */
  missing: boolean;
  leadStageId: string | null;
  leadStage: string | null;
  leadStageEnteredAt: Date | null;
  disqualificationReason: string | null;
  callsAttempted: number;
  callsConnected: number;
  /**
   * When the sales team first spoke to the customer: the Lead first entered a stage past calling
   * (see spokenStages). Null while it is only being called (New, Attempt 1-12, Connected/Voicemail).
   */
  contactedAt: Date | null;
  dealCount: number;
  /** The deal that stands for the lead's outcome (see pickCreditedDeal). */
  deal: DealOutcome | null;
  /** Every deal credited to the lead, so a lead with several sales reports all of them. */
  deals: DealOutcome[];
  /** Product and campaign fields were read (false when the HubSpot Lead is gone). */
  fieldsRead: boolean;
  /** Products of interest ("Activities Interested", else the raw text). */
  products: string[];
  /** "Applied Campaign/Discount" values. */
  campaigns: string[];
  /** A campaign other than Referral is applied: the lead is a retargeting lead. */
  retargeting: boolean;
  /** "Lead Source Sub-Method" on the HubSpot Lead (Google, Meta, Referral...). */
  sourceSubMethod: string | null;
}

/** An existing HubSpot Lead found by its "Lead Company" value. */
export interface CompanyLead {
  hubspotLeadId: string;
  contactId: string | null;
  createdAt: Date;
  /** Set when the lead was created by this system (it is already tracked). */
  limLeadRef: string | null;
  /** What created the Lead in HubSpot: a workflow name, or its record source (CRM_UI, IMPORT...). */
  createdBy: string | null;
}

const SOURCE_PROPS = ["hs_object_source", "hs_object_source_detail_1"];

/** A workflow's name when a workflow created the record, else HubSpot's record source. */
function createdByOf(p: Record<string, string | null | undefined>): string | null {
  const source = text(p["hs_object_source"]);
  const detail = text(p["hs_object_source_detail_1"]);
  if (source === "AUTOMATION_PLATFORM") return detail ?? source;
  return source;
}

/** The contact details of a HubSpot contact (for leads imported from HubSpot). */
export interface ContactDetails {
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  postcode: string | null;
  country: string | null;
}

/**
 * HubSpot records changed since a time, as the HubSpot Lead ids and contact ids they belong to,
 * each with the latest change time. A changed deal counts for its leads and contacts.
 */
export interface ChangedRecords {
  leads: Map<string, Date>;
  contacts: Map<string, Date>;
}

export interface OutcomeReadResult {
  outcomes: LeadOutcomeRead[];
  /** Deals could not be read (for example the key lacks the deals read scope). */
  dealsUnreadable: string | null;
}

interface HsObject {
  id: string;
  properties: Record<string, string | null | undefined>;
}
interface Pipeline {
  id: string;
  label: string;
  stages: { id: string; label: string; displayOrder?: number }[];
}

const LEAD_PROPERTIES = [
  "activities_interested",
  "activity_interested_raw",
  "applied_campaign_discount",
  "lead_source_sub_method",
  "hs_pipeline_stage",
  "hs_lead_disqualification_reason",
  "hs_calls_attempted_count",
  "hs_calls_connected_count",
  "hs_v2_date_entered_current_stage",
];
const DEAL_PROPERTIES = [
  "pipeline",
  "dealstage",
  "createdate",
  "proposal_sent_date",
  "opensolar_proposal_status",
  "closed_lost_reason",
  "hs_is_closed_lost",
  "total_amount",
  "amount",
  "sale_date",
  "approval_date",
  "installation_date",
  "hw_installation_date",
  "hvac_installation_date",
  "hs_v2_date_entered_current_stage",
  "closedate",
];
/**
 * Product fields, read from the HubSpot Lead; older leads that only have them on the contact fall
 * back to the contact. The campaign is read from the Lead only (see segmentFields).
 */
const SEGMENT_PROPERTIES = ["activities_interested", "activity_interested_raw"];
const BATCH = 100;
/** HubSpot search: results per page, and the most one query can page through. */
const SEARCH_PAGE = 100;
const SEARCH_LIMIT = 10_000;

export interface OutcomeReaderOptions extends HubSpotClientOptions {
  /** Deal pipelines whose label matches count as sold. */
  soldPipelinePattern: RegExp;
  /** Time zone of the HubSpot account: date-only properties are days there. */
  timeZone?: string;
  /** HubSpot search paging: results per page and per query (tests use small values). */
  searchPage?: number;
  searchLimit?: number;
}

export class HubSpotOutcomeReader {
  private readonly client: HubSpotClient;

  constructor(private readonly opts: OutcomeReaderOptions) {
    this.client = new HubSpotClient(opts);
  }

  async read(lookups: OutcomeLookup[]): Promise<OutcomeReadResult> {
    this.client.guard();
    if (lookups.length === 0) return { outcomes: [], dealsUnreadable: null };

    const leadPipelines = await this.pipelines("leads");
    const leadStageLabel = new Map(
      leadPipelines.flatMap((p) => p.stages.map((s) => [s.id, s.label])),
    );
    const spoken = leadPipelines.flatMap(spokenStages);

    const leads = await this.batchRead(
      "leads",
      lookups.map((l) => l.hubspotLeadId),
      [...LEAD_PROPERTIES, ...spoken.map((s) => `hs_v2_date_entered_${s.id}`)],
    );

    let dealsUnreadable: string | null = null;
    let credited = new Map<string, DealOutcome[]>();
    try {
      credited = await this.creditedDeals(lookups, new Set(leads.keys()));
    } catch (err) {
      // Deals are optional: without the deals scope the lead-side outcome is still worth keeping.
      if (err instanceof DestinationError && err.errorClass === "permanent") {
        dealsUnreadable = err.code;
      } else {
        throw err;
      }
    }

    const contactIds = lookups
      .filter((l) => leads.has(l.hubspotLeadId))
      .map((l) => l.contactId)
      .filter((c): c is string => !!c);
    const contacts = await this.batchRead("contacts", [...new Set(contactIds)], SEGMENT_PROPERTIES);

    const outcomes = lookups.map((l): LeadOutcomeRead => {
      const lead = leads.get(l.hubspotLeadId);
      if (!lead) {
        return {
          hubspotLeadId: l.hubspotLeadId,
          missing: true,
          leadStageId: null,
          leadStage: null,
          leadStageEnteredAt: null,
          disqualificationReason: null,
          callsAttempted: 0,
          callsConnected: 0,
          contactedAt: null,
          dealCount: 0,
          deal: null,
          deals: [],
          ...segmentFields(undefined, undefined),
        };
      }
      const p = lead.properties;
      const stageId = text(p["hs_pipeline_stage"]);
      const deals = credited.get(l.hubspotLeadId) ?? [];
      return {
        hubspotLeadId: l.hubspotLeadId,
        missing: false,
        leadStageId: stageId,
        leadStage: stageId ? (leadStageLabel.get(stageId) ?? stageId) : null,
        leadStageEnteredAt: date(p["hs_v2_date_entered_current_stage"]),
        disqualificationReason: text(p["hs_lead_disqualification_reason"]),
        callsAttempted: int(p["hs_calls_attempted_count"]),
        callsConnected: int(p["hs_calls_connected_count"]),
        contactedAt: spokenAt(p, stageId, spoken),
        dealCount: deals.length,
        deal: pickCreditedDeal(deals),
        deals,
        ...segmentFields(lead, l.contactId ? contacts.get(l.contactId) : undefined),
      };
    });
    return { outcomes, dealsUnreadable };
  }

  /**
   * Every HubSpot Lead whose Lead Company (custom property lead_company) equals `company`, oldest
   * first, with its contact. With `since`, only leads created at or after it. Reads only ids,
   * dates and our own reference: no personal data.
   *
   * HubSpot search returns at most 10,000 results per query, so the leads are read in windows:
   * when a query reaches that limit, a new query starts from the last creation date seen.
   */
  async findLeadsByCompany(company: string, since?: Date): Promise<CompanyLead[]> {
    this.client.guard();
    const found: CompanyLead[] = [];
    const seen = new Set<string>();
    const pageSize = this.opts.searchPage ?? SEARCH_PAGE;
    const limit = this.opts.searchLimit ?? SEARCH_LIMIT;
    let from = since ?? null;
    for (;;) {
      let after: string | undefined;
      let inQuery = 0;
      let last: Date | null = null;
      do {
        const page = await this.client.request<{
          results?: HsObject[];
          paging?: { next?: { after?: string } };
        }>("POST", "/crm/v3/objects/leads/search", {
          filterGroups: [
            {
              filters: [
                { propertyName: "lead_company", operator: "EQ", value: company },
                ...(from
                  ? [
                      {
                        propertyName: "hs_createdate",
                        operator: "GTE",
                        value: String(from.getTime()),
                      },
                    ]
                  : []),
              ],
            },
          ],
          properties: ["hs_createdate", "lim_lead_ref", ...SOURCE_PROPS],
          sorts: [{ propertyName: "hs_createdate", direction: "ASCENDING" }],
          limit: pageSize,
          ...(after ? { after } : {}),
        });
        const results = page.results ?? [];
        inQuery += results.length;
        for (const o of results) {
          const createdAt = date(o.properties["hs_createdate"]);
          if (!createdAt) continue;
          last = createdAt;
          if (seen.has(o.id)) continue;
          seen.add(o.id);
          found.push({
            hubspotLeadId: o.id,
            contactId: null,
            createdAt,
            limLeadRef: text(o.properties["lim_lead_ref"]),
            createdBy: createdByOf(o.properties),
          });
        }
        after = page.paging?.next?.after;
      } while (after && inQuery + pageSize <= limit);
      // Done, unless this query stopped at HubSpot's limit with more to read.
      if (!after || !last || (from && last.getTime() <= from.getTime())) break;
      from = last;
    }

    const contacts = await this.associationsTo(
      "leads",
      "contacts",
      found.map((f) => f.hubspotLeadId),
    );
    for (const f of found) f.contactId = contacts.get(f.hubspotLeadId)?.[0] ?? null;
    return found;
  }

  /**
   * Leads, contacts and deals modified at or after `since` (read-only searches). Null when more
   * changed than one search can list (HubSpot's 10,000 limit): the caller then reads everything.
   * Deals are skipped when the key cannot read them.
   */
  async findChanged(since: Date): Promise<ChangedRecords | null> {
    this.client.guard();
    const leads = await this.searchModified("leads", "hs_lastmodifieddate", since);
    const contacts = await this.searchModified("contacts", "lastmodifieddate", since);
    if (!leads || !contacts) return null;
    try {
      const deals = await this.searchModified("deals", "hs_lastmodifieddate", since);
      if (!deals) return null;
      const ids = [...deals.keys()];
      const merge = (into: Map<string, Date>, links: Map<string, string[]>) => {
        for (const [dealId, targets] of links) {
          const at = deals.get(dealId)!;
          for (const t of targets) {
            const prev = into.get(t);
            if (!prev || prev < at) into.set(t, at);
          }
        }
      };
      merge(leads, await this.associationsTo("deals", "leads", ids));
      merge(contacts, await this.associationsTo("deals", "contacts", ids));
    } catch (err) {
      if (!(err instanceof DestinationError && err.errorClass === "permanent")) throw err;
    }
    return { leads, contacts };
  }

  /** Ids of records modified at or after `since`, with their change time; null past the limit. */
  private async searchModified(
    objectType: "leads" | "contacts" | "deals",
    property: string,
    since: Date,
  ): Promise<Map<string, Date> | null> {
    const out = new Map<string, Date>();
    const pageSize = this.opts.searchPage ?? SEARCH_PAGE;
    const limit = this.opts.searchLimit ?? SEARCH_LIMIT;
    let after: string | undefined;
    let read = 0;
    do {
      if (read + pageSize > limit) return null;
      const page = await this.client.request<{
        results?: HsObject[];
        paging?: { next?: { after?: string } };
      }>("POST", `/crm/v3/objects/${objectType}/search`, {
        filterGroups: [
          {
            filters: [{ propertyName: property, operator: "GTE", value: String(since.getTime()) }],
          },
        ],
        properties: [property],
        sorts: [{ propertyName: property, direction: "ASCENDING" }],
        limit: pageSize,
        ...(after ? { after } : {}),
      });
      const results = page.results ?? [];
      read += results.length;
      for (const o of results) out.set(o.id, date(o.properties[property]) ?? since);
      after = page.paging?.next?.after;
    } while (after);
    return out;
  }

  /** Contact details for these contact ids (read-only batch read). Missing contacts are left out. */
  /** What created each Lead (see CompanyLead.createdBy). Leads HubSpot no longer has are left out. */
  async readLeadCreators(leadIds: string[]): Promise<Map<string, string | null>> {
    this.client.guard();
    const leads = await this.batchRead("leads", leadIds, SOURCE_PROPS);
    return new Map([...leads].map(([id, o]) => [id, createdByOf(o.properties)]));
  }

  async readContacts(contactIds: string[]): Promise<Map<string, ContactDetails>> {
    this.client.guard();
    const out = new Map<string, ContactDetails>();
    const rows = await this.batchRead(
      "contacts",
      [...new Set(contactIds)],
      [
        "firstname",
        "lastname",
        "email",
        "phone",
        "mobilephone",
        "address",
        "city",
        "state",
        "zip",
        "country",
      ],
    );
    for (const [id, o] of rows) {
      const p = o.properties;
      out.set(id, {
        firstName: text(p["firstname"]),
        lastName: text(p["lastname"]),
        email: text(p["email"]),
        phone: text(p["mobilephone"]) ?? text(p["phone"]),
        address: text(p["address"]),
        city: text(p["city"]),
        state: text(p["state"]),
        postcode: text(p["zip"]),
        country: text(p["country"]),
      });
    }
    return out;
  }

  private async creditedDeals(
    lookups: OutcomeLookup[],
    existingLeads: Set<string>,
  ): Promise<Map<string, DealOutcome[]>> {
    const live = lookups.filter((l) => existingLeads.has(l.hubspotLeadId));
    const byLead = await this.associations(
      "leads",
      live.map((l) => l.hubspotLeadId),
    );
    const contactIds = [...new Set(live.map((l) => l.contactId).filter((c): c is string => !!c))];
    const byContact = await this.associations("contacts", contactIds);

    const allDealIds = new Set<string>();
    for (const ids of [...byLead.values(), ...byContact.values()])
      ids.forEach((i) => allDealIds.add(i));
    if (allDealIds.size === 0) return new Map();

    const dealPipelines = await this.pipelines("deals");
    const soldPipelines = dealPipelines.filter((p) => this.opts.soldPipelinePattern.test(p.label));
    const enteredProps = [
      ...soldPipelines.flatMap((p) => p.stages),
      ...dealPipelines.flatMap(installedStages),
      ...dealPipelines.flatMap(proposalStages),
    ].map((s) => `hs_v2_date_entered_${s.id}`);
    const deals = await this.batchRead(
      "deals",
      [...allDealIds],
      [...DEAL_PROPERTIES, ...enteredProps],
    );
    const parsed = new Map<string, DealOutcome>();
    for (const d of deals.values())
      parsed.set(
        d.id,
        toDealOutcome(d, dealPipelines, soldPipelines, new Date(), this.opts.timeZone),
      );

    const result = new Map<string, DealOutcome[]>();
    for (const l of live) {
      const ids = new Set(byLead.get(l.hubspotLeadId) ?? []);
      for (const id of byContact.get(l.contactId ?? "") ?? []) {
        const deal = parsed.get(id);
        // Rule 1: a contact's deal is credited only if it was created after the lead arrived.
        if (deal?.createdAt && deal.createdAt.getTime() >= l.receivedAt.getTime()) ids.add(id);
      }
      const linked = new Set(byLead.get(l.hubspotLeadId) ?? []);
      const list = [...ids]
        .map((id) => parsed.get(id))
        .filter((d): d is DealOutcome => !!d)
        .map((d) => ({ ...d, linked: linked.has(d.dealId) }));
      result.set(l.hubspotLeadId, list);
    }
    return result;
  }

  private async pipelines(objectType: "leads" | "deals"): Promise<Pipeline[]> {
    const res = await this.client.request<{ results: Pipeline[] }>(
      "GET",
      `/crm/v3/pipelines/${objectType}`,
    );
    // Stages in pipeline order (installed = at or past the installation-completed stage).
    return (res.results ?? []).map((p) => ({
      ...p,
      stages: [...p.stages].sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0)),
    }));
  }

  private async batchRead(
    objectType: "leads" | "deals" | "contacts",
    ids: string[],
    properties: string[],
  ): Promise<Map<string, HsObject>> {
    const out = new Map<string, HsObject>();
    for (let i = 0; i < ids.length; i += BATCH) {
      const res = await this.client.request<{ results?: HsObject[] }>(
        "POST",
        `/crm/v3/objects/${objectType}/batch/read`,
        { properties, inputs: ids.slice(i, i + BATCH).map((id) => ({ id })) },
      );
      for (const o of res.results ?? []) out.set(o.id, o);
    }
    return out;
  }

  /** Deal ids associated with each lead or contact id. */
  private associations(from: "leads" | "contacts", ids: string[]): Promise<Map<string, string[]>> {
    return this.associationsTo(from, "deals", ids);
  }

  private async associationsTo(
    from: "leads" | "contacts" | "deals",
    to: "deals" | "contacts" | "leads",
    ids: string[],
  ): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    for (let i = 0; i < ids.length; i += BATCH) {
      const res = await this.client.request<{
        results?: { from: { id: string }; to: { toObjectId: string | number }[] }[];
      }>("POST", `/crm/v4/associations/${from}/${to}/batch/read`, {
        inputs: ids.slice(i, i + BATCH).map((id) => ({ id })),
      });
      for (const r of res.results ?? []) {
        out.set(
          String(r.from.id),
          r.to.map((t) => String(t.toObjectId)),
        );
      }
    }
    return out;
  }
}

/** Splits a HubSpot multiple-checkbox value ("Solar;Battery") into its options. */
function options(v: string | null | undefined, sep: RegExp = /;/): string[] {
  return [
    ...new Set(
      (v ?? "")
        .split(sep)
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * Product: from the HubSpot Lead, else from its contact. Campaign and sub-method: from the Lead
 * only, because a contact keeps the values of an earlier lead (a new lead would look retargeted).
 */
export function segmentFields(
  lead: HsObject | undefined,
  contact: HsObject | undefined,
): Pick<
  LeadOutcomeRead,
  "fieldsRead" | "products" | "campaigns" | "retargeting" | "sourceSubMethod"
> {
  if (!lead)
    return {
      fieldsRead: false,
      products: [],
      campaigns: [],
      retargeting: false,
      sourceSubMethod: null,
    };
  const field = (name: string, sep?: RegExp) => {
    const own = options(lead.properties[name], sep);
    return own.length ? own : options(contact?.properties[name], sep);
  };
  const picked = field("activities_interested");
  const products = picked.length ? picked : field("activity_interested_raw", /[;,]/);
  const campaigns = options(lead.properties.applied_campaign_discount);
  return {
    fieldsRead: true,
    products,
    campaigns,
    retargeting: campaigns.some((x) => !/referral/i.test(x)),
    sourceSubMethod: lead.properties.lead_source_sub_method?.trim() || null,
  };
}

/** Deal stages where the customer did not go ahead: "Customer Cancelled", "Lost Customer", "[LOST] - Duplicate Deal", "Does Not Qualify". */
const FELL_THROUGH = /cancel|\blost\b|not qualify|disqualif/i;

/** The stage where the installation is done ("Installation Completed", "Job Complete"). */
const INSTALLED_STAGE = /install\w*\s+complete|job\s+complete/i;
/**
 * In a pipeline with no such stage (e.g. "VIC - Solar + Battery Installations"), the job is
 * installed from "Payment Pending" onwards, as confirmed by Carbon Savers.
 */
const PAID_STAGE = /payment\s+pending/i;
/**
 * Deal properties holding the installation date: the general one, then the hot water (heat pump)
 * and HVAC (air conditioning) ones. They are filled in when the job is booked, so they only give
 * the date once the deal has reached an installed stage.
 */
const INSTALLATION_DATES = ["installation_date", "hw_installation_date", "hvac_installation_date"];

/** Stages where the proposal has gone out ("Proposal Sent", "PRESENTED - PROPOSAL SENT"). */
const PROPOSAL_STAGE = /proposal\s+sent/i;
function proposalStages(pipeline: Pipeline): Pipeline["stages"] {
  return pipeline.stages.filter((s) => PROPOSAL_STAGE.test(s.label) && !FELL_THROUGH.test(s.label));
}

/**
 * Lead stages that mean the sales team has spoken to the customer: Requested Call Back, Qualified
 * and Disqualified. Calling stages (New, Attempt 1-12) do not count, nor does Connected/Voicemail:
 * the phone system sets it on any call, answered or not.
 */
const SPOKEN_STAGE = /call\s*-?\s*back|qualified/i;
const CALLING_STAGE = /\battempt|voicemail|^\s*new\b/i;
const DISQUALIFIED_STAGE = /disqualif|unqualif/i;
/** A disqualification for never reaching the customer (e.g. after 12 attempts). */
const UNREACHED =
  /uncontact|unreach|not\s+contactable|no\s+answer|no\s+response|unable\s+to\s+(contact|reach)|could\s*n[o']?t\s+(contact|reach)|never\s+(answered|reached|contacted)|wrong\s+number|invalid\s+(phone|number)/i;

export function spokenStages(pipeline: Pipeline): Pipeline["stages"] {
  return pipeline.stages.filter((s) => SPOKEN_STAGE.test(s.label) && !CALLING_STAGE.test(s.label));
}

/**
 * When the Lead first reached a spoken stage (HubSpot keeps the last time each stage was entered).
 * A Lead disqualified because the customer was never reached has not been spoken to.
 */
export function spokenAt(
  p: Record<string, string | null | undefined>,
  stageId: string | null,
  spoken: Pipeline["stages"],
): Date | null {
  const unreached = UNREACHED.test(text(p["hs_lead_disqualification_reason"]) ?? "");
  const counts = spoken.filter((s) => !(unreached && DISQUALIFIED_STAGE.test(s.label)));
  const first = earliest(counts.map((s) => date(p[`hs_v2_date_entered_${s.id}`])));
  if (first) return first;
  // At a spoken stage without its entry date: when it reached the current stage.
  return stageId && counts.some((s) => s.id === stageId)
    ? date(p["hs_v2_date_entered_current_stage"])
    : null;
}

/**
 * The pipeline's installation-completed stage and every stage after it, cancelled ones aside.
 * Without that stage, Payment Pending and every stage after it.
 */
function installedStages(pipeline: Pipeline): Pipeline["stages"] {
  const completed = pipeline.stages.findIndex((s) => INSTALLED_STAGE.test(s.label));
  const from =
    completed >= 0 ? completed : pipeline.stages.findIndex((s) => PAID_STAGE.test(s.label));
  return from < 0 ? [] : pipeline.stages.slice(from).filter((s) => !FELL_THROUGH.test(s.label));
}

export function toDealOutcome(
  d: HsObject,
  pipelines: Pipeline[],
  soldPipelines: Pipeline[],
  now: Date = new Date(),
  timeZone?: string,
): DealOutcome {
  const p = d.properties;
  // Date properties ("2026-12-15") are days in the account's time zone.
  const day = (k: string) => date(p[k], timeZone);
  const pipelineId = text(p["pipeline"]) ?? "";
  const stageId = text(p["dealstage"]) ?? "";
  const pipeline = pipelines.find((x) => x.id === pipelineId);
  const stageLabel = pipeline?.stages.find((s) => s.id === stageId)?.label ?? stageId;
  const soldPipeline = soldPipelines.find((x) => x.id === pipelineId);
  const saleDate = day("sale_date");
  // A deal that fell through (cancelled, lost, does not qualify) is never a sale, even in a sold
  // pipeline or with a sale date: the customer did not go ahead.
  const fellThrough = p["hs_is_closed_lost"] === "true" || FELL_THROUGH.test(stageLabel);
  // Installed: at or past the installation-completed stage. The date is the installation date
  // field when it is filled in and not in the future, else when the deal reached that stage.
  const done = pipeline ? installedStages(pipeline) : [];
  const installed = !fellThrough && done.some((s) => s.id === stageId);
  const installedAt = installed
    ? (INSTALLATION_DATES.map(day).find((x) => !!x && x <= now) ??
      earliest(done.map((s) => date(p[`hs_v2_date_entered_${s.id}`]))) ??
      date(p["hs_v2_date_entered_current_stage"]) ??
      now)
    : null;
  // Sold: in a sold pipeline, a sale date is filled in, or the job is installed.
  const sold = !fellThrough && (!!soldPipeline || !!saleDate || installed);
  const entered = soldPipeline
    ? soldPipeline.stages
        .map((s) => date(p[`hs_v2_date_entered_${s.id}`]))
        .filter((x): x is Date => !!x)
    : [];
  const lost = fellThrough;
  const sale = saleValue(p);
  return {
    dealId: d.id,
    pipeline: pipeline?.label ?? pipelineId,
    stage: stageLabel,
    createdAt: date(p["createdate"]),
    // The proposal sent date, else when the deal entered a "Proposal Sent" stage (in any pipeline:
    // a deal moved on to an installation pipeline keeps the date it entered the sales one).
    // A deal created straight into a "Proposal Sent" stage (e.g. by a workflow) has no entry time
    // for it: then when it reached its current stage, else when it was created.
    proposalSentAt:
      day("proposal_sent_date") ??
      earliest(
        pipelines.flatMap(proposalStages).map((s) => date(p[`hs_v2_date_entered_${s.id}`])),
      ) ??
      (pipeline && proposalStages(pipeline).some((s) => s.id === stageId)
        ? (date(p["hs_v2_date_entered_current_stage"]) ?? date(p["createdate"]))
        : null),
    proposalStatus: text(p["opensolar_proposal_status"]),
    lost,
    // No closed-lost reason (common for cancelled deals): the stage says why, e.g. "Customer Cancelled".
    lostReason: lost ? (text(p["closed_lost_reason"]) ?? plainLabel(stageLabel)) : null,
    lostAt: lost ? (date(p["hs_v2_date_entered_current_stage"]) ?? date(p["closedate"])) : null,
    sold,
    // Date won: the sale date, else when it entered the sold pipeline, else (a deal created straight
    // into that pipeline, e.g. by a workflow, has no entry time) when the deal was created.
    soldAt:
      saleDate ??
      (entered.length ? new Date(Math.min(...entered.map((x) => x.getTime()))) : null) ??
      (sold ? date(p["createdate"]) : null),
    approvedAt: day("approval_date"),
    installedAt: sold ? installedAt : null,
    saleValue: sold ? sale.value : null,
    saleValueField: sold ? sale.field : null,
    quoteValue: sale.value,
    linked: false,
  };
}

/** Sale value: total_amount (the quote total), falling back to amount. Zero counts as empty. */
export function saleValue(p: Record<string, string | null | undefined>): {
  value: number | null;
  field: "total_amount" | "amount" | null;
} {
  for (const field of ["total_amount", "amount"] as const) {
    const n = Number(p[field]);
    if (p[field] != null && p[field] !== "" && Number.isFinite(n) && n > 0)
      return { value: n, field };
  }
  return { value: null, field: null };
}

/**
 * The deal that represents the lead's outcome: a sale first (earliest), then an open deal with a
 * proposal, then any open deal, then a lost one. Ties go to the most recently created deal.
 */
export function pickCreditedDeal(all: DealOutcome[]): DealOutcome | null {
  // A deal linked to the lead itself in HubSpot wins over the contact's other deals, so a
  // returning customer's later deal (for example from another provider's lead) is not taken.
  const own = all.filter((d) => d.linked);
  const deals = own.length ? own : all;
  const rank = (d: DealOutcome) => (d.sold ? 0 : d.lost ? 3 : d.proposalSentAt ? 1 : 2);
  const sorted = [...deals].sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    if (a.sold && b.sold)
      return (a.soldAt?.getTime() ?? Infinity) - (b.soldAt?.getTime() ?? Infinity);
    return (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
  });
  return sorted[0] ?? null;
}

/** A stage label without emoji and extra spaces, so "Customer Cancelled❌❌ " reads "Customer Cancelled". */
export function plainLabel(label: string): string | null {
  const t = label
    .replace(/[^\p{L}\p{N}\s\-[\]/&()+.,']/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return t || null;
}

function text(v: string | null | undefined): string | null {
  return v == null || v === "" ? null : v;
}
function int(v: string | null | undefined): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}
/** HubSpot returns ISO datetimes, YYYY-MM-DD dates, or epoch milliseconds. */
/**
 * A HubSpot date or datetime. A date-only value ("2026-12-15", a date property) is a calendar day:
 * with a time zone it is read as the start of that day there, so a proposal dated the 15th comes
 * before a sale at 9am on the 15th (read as UTC it would be 11am in Sydney).
 */
export function date(v: string | null | undefined, timeZone?: string): Date | null {
  if (v == null || v === "") return null;
  if (timeZone && /^\d{4}-\d{2}-\d{2}$/.test(v)) return startOfDay(v, timeZone);
  const d = /^\d{11,}$/.test(v) ? new Date(Number(v)) : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Midnight at the start of `ymd` in `timeZone`. */
export function startOfDay(ymd: string, timeZone: string): Date | null {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  const utc = Date.UTC(y, m - 1, d);
  if (Number.isNaN(utc)) return null;
  // The zone's offset at a moment, in ms (positive east of UTC).
  const offset = (t: number) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    }).formatToParts(new Date(t));
    const n = (type: string) => Number(parts.find((x) => x.type === type)?.value);
    return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second")) - t;
  };
  // Twice, so a day that starts just after a daylight-saving change still lands on midnight.
  const first = utc - offset(utc);
  return new Date(utc - offset(first));
}

const earliest = (dates: (Date | null)[]): Date | null =>
  dates.reduce<Date | null>((a, d) => (d && (!a || d < a) ? d : a), null);
