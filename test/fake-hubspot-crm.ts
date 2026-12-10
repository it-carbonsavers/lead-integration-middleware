/**
 * In-memory stand-in for the HubSpot read endpoints used by the outcome reader: pipelines,
 * batch reads (with property history for leads) and searches of leads, contacts and deals, and
 * v4 association batch reads. No
 * network is involved.
 */

type Props = Record<string, string>;

export class FakeHubSpotCrm {
  leads = new Map<string, Props>();
  deals = new Map<string, Props>();
  leadDeals = new Map<string, string[]>();
  contactDeals = new Map<string, string[]>();
  leadContacts = new Map<string, string[]>();
  contacts = new Map<string, Props>();
  /** Property history per lead, as HubSpot returns it for propertiesWithHistory. */
  leadHistory = new Map<string, Record<string, { value: string; timestamp: string }[]>>();
  calls: { method: string; path: string }[] = [];
  /** Like HubSpot, a search query cannot page past this many results (400 beyond it). */
  searchLimit = 10_000;
  /** HTTP status to return for deal and association reads (e.g. 403 when the scope is missing). */
  dealsStatus = 200;
  /** Options of the Lead's lead_source_sub_method property (null: the property read fails). */
  subMethodOptions:
    { label: string; value: string; displayOrder?: number; hidden?: boolean }[] | null = [];

  leadPipelines = [
    {
      id: "lead-pipeline-id",
      label: "Lead pipeline",
      stages: [
        { id: "new-stage-id", label: "New" },
        { id: "connected-stage-id", label: "Connected/Voicemail" },
        { id: "qualified-stage-id", label: "Qualified [Create Deal]" },
        { id: "unqualified-stage-id", label: "Disqualified" },
      ],
    },
  ];
  dealPipelines = [
    {
      id: "p-sales",
      label: "VIC Heat Pump - Sales",
      stages: [
        { id: "s-new", label: "New Deal" },
        { id: "s-proposal", label: "Proposal Sent" },
        { id: "s-lost", label: "Lost Customer" },
      ],
    },
    {
      id: "p-assess",
      label: "VIC Heat Pump - Assessments",
      stages: [
        { id: "a-1", label: "To Be Assessed" },
        { id: "a-2", label: "Awaiting Photos" },
        { id: "a-done", label: "Installation Completed" },
        { id: "a-paid", label: "Customer Payment" },
        { id: "a-x", label: "Customer Cancelled❌❌" },
      ],
    },
  ];

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const p = u.pathname;
    this.calls.push({ method, path: p });

    if (method === "GET" && p === "/crm/v3/pipelines/leads")
      return json(200, { results: this.leadPipelines });
    if (method === "GET" && p === "/crm/v3/pipelines/deals")
      return json(200, { results: this.dealPipelines });
    if (method === "GET" && p === "/crm/v3/properties/leads/lead_source_sub_method")
      return this.subMethodOptions
        ? json(200, { name: "lead_source_sub_method", options: this.subMethodOptions })
        : json(403, { category: "MISSING_SCOPES" });

    const ids = ((body?.inputs ?? []) as { id: string }[]).map((i) => i.id);
    const searchOf = /^\/crm\/v3\/objects\/(leads|contacts|deals)\/search$/.exec(p)?.[1];
    if (searchOf === "deals" && this.dealsStatus !== 200)
      return json(this.dealsStatus, { category: "MISSING_SCOPES" });
    if (method === "POST" && searchOf) {
      const store =
        searchOf === "leads" ? this.leads : searchOf === "deals" ? this.deals : this.contacts;
      const sortBy = (body.sorts?.[0]?.propertyName as string | undefined) ?? "hs_createdate";
      const filters = body.filterGroups[0].filters as {
        propertyName: string;
        operator: "EQ" | "GTE";
        value: string;
      }[];
      const ms = (v: string | undefined) => (v ? new Date(v).getTime() : NaN);
      const hits = [...store.entries()]
        .filter(([, l]) =>
          filters.every((f) =>
            f.operator === "GTE"
              ? ms(l[f.propertyName]) >= Number(f.value)
              : l[f.propertyName] === f.value,
          ),
        )
        .sort(([, a], [, b]) => ms(a[sortBy]) - ms(b[sortBy]));
      const after = Number(body.after ?? 0);
      const limit = Number(body.limit ?? 10);
      if (after + limit > this.searchLimit) return json(400, { category: "VALIDATION_ERROR" });
      const page = hits.slice(after, after + limit);
      const next = after + limit < hits.length ? { next: { after: String(after + limit) } } : {};
      return json(200, {
        total: hits.length,
        results: read(
          store,
          page.map(([id]) => id),
          body.properties,
        ),
        paging: next,
      });
    }
    if (method === "POST" && p === "/crm/v4/associations/leads/contacts/batch/read")
      return json(200, { results: assoc(this.leadContacts, ids) });
    if (method === "POST" && p === "/crm/v3/objects/contacts/batch/read")
      return json(200, { results: read(this.contacts, ids, body.properties) });
    if (method === "POST" && p === "/crm/v3/objects/leads/batch/read") {
      const results = read(this.leads, ids, body.properties);
      const withHistory = (body.propertiesWithHistory ?? []) as string[];
      if (!withHistory.length) return json(200, { results });
      return json(200, {
        results: results.map((r) => {
          const h = this.leadHistory.get(r.id) ?? {};
          return {
            ...r,
            propertiesWithHistory: Object.fromEntries(withHistory.map((k) => [k, h[k] ?? []])),
          };
        }),
      });
    }

    if (this.dealsStatus !== 200 && (p.includes("/deals") || p.includes("/associations/")))
      return json(this.dealsStatus, { category: "MISSING_SCOPES" });

    if (method === "POST" && p === "/crm/v3/objects/deals/batch/read")
      return json(200, { results: read(this.deals, ids, body.properties) });
    if (method === "POST" && p === "/crm/v4/associations/leads/deals/batch/read")
      return json(200, { results: assoc(this.leadDeals, ids) });
    if (method === "POST" && p === "/crm/v4/associations/contacts/deals/batch/read")
      return json(200, { results: assoc(this.contactDeals, ids) });
    if (method === "POST" && p === "/crm/v4/associations/deals/leads/batch/read")
      return json(200, { results: assoc(reverse(this.leadDeals), ids) });
    if (method === "POST" && p === "/crm/v4/associations/deals/contacts/batch/read")
      return json(200, { results: assoc(reverse(this.contactDeals), ids) });

    return json(404, { category: "OBJECT_NOT_FOUND" });
  };
}

function read(store: Map<string, Props>, ids: string[], properties: string[]) {
  return ids
    .filter((id) => store.has(id))
    .map((id) => {
      const all = store.get(id)!;
      return {
        id,
        properties: Object.fromEntries(properties.filter((k) => k in all).map((k) => [k, all[k]])),
      };
    });
}

function assoc(store: Map<string, string[]>, ids: string[]) {
  return ids
    .filter((id) => store.has(id))
    .map((id) => ({
      from: { id },
      to: store.get(id)!.map((d) => ({ toObjectId: Number(d), associationTypes: [] })),
    }));
}

/** Deal id -> the lead (or contact) ids it is associated with. */
function reverse(store: Map<string, string[]>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [from, deals] of store)
    for (const d of deals) out.set(d, [...(out.get(d) ?? []), from]);
  return out;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
