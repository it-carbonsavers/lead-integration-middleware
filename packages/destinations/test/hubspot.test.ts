import { describe, expect, it } from "vitest";
import { DestinationError, type CanonicalLead, type DeliveryContext } from "@lim/core";
import { HubSpotAdapter, hubSpotConfigSchema } from "../src/index.js";
import { activitiesInterested } from "../src/hubspot/mapping.js";
import { invalidProperties } from "../src/hubspot/client.js";
import { FakeHubSpot } from "../../../test/fake-hubspot.js";

const canonical = (over: Partial<CanonicalLead> = {}): CanonicalLead => ({
  leadRef: "LD-01TEST000000000000000000001",
  platformCode: "PRV01",
  transferredAt: new Date("2026-11-17T00:00:00Z"),
  customer: {
    firstName: "Alex",
    lastName: "Example",
    phone: "+61491570006",
    email: "alex@example.com",
    address: {
      line1: "1 Example St",
      city: "Sampletown",
      state: "NSW",
      postcode: "2000",
      country: "AU",
    },
  },
  agent: { externalId: "AG-1", name: "Agent One", ownerId: "77" },
  campaign: "Winter",
  productInterest: "solar",
  energyPlan: null,
  consent: { verbal: true, status: "awaiting_recording", recordingRef: "X1" },
  ...over,
});

function ctx(
  existing: Record<string, string> = {},
): DeliveryContext & { saved: Record<string, string> } {
  const saved: Record<string, string> = { ...existing };
  return {
    existing,
    saved,
    saveProgress: async (ids) => {
      Object.assign(saved, ids);
    },
  };
}

const adapter = (
  fake: FakeHubSpot,
  over: Partial<ConstructorParameters<typeof HubSpotAdapter>[0]> = {},
) =>
  new HubSpotAdapter({
    enabled: true,
    baseUrl: "https://hubspot.fake",
    token: "test-token",
    config: hubSpotConfigSchema.parse({}),
    fetch: fake.fetch,
    sleep: async () => {},
    ...over,
  });

describe("HubSpot adapter", () => {
  it("is disabled by default: no network call at all", async () => {
    const fake = new FakeHubSpot();
    const a = adapter(fake, { enabled: false });
    await expect(a.deliver(canonical(), ctx())).rejects.toMatchObject({
      code: "hubspot_disabled",
      errorClass: "permanent",
    });
    expect((await a.healthCheck()).ok).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it("fills the portal's general Lead fields (address, lead company, contact details)", async () => {
    const fake = new FakeHubSpot();
    await adapter(fake).deliver(
      canonical({
        leadCompany: "TEST Provider",
        notes: "TEST note",
        consent: {
          verbal: true,
          status: "awaiting_recording",
          recordingRef: null,
          date: "2026-11-17",
        },
      }),
      ctx(),
    );
    expect(fake.leads[0]!.properties).toMatchObject({
      customer_name__of_contact_: "Alex Example",
      email_address: "alex@example.com",
      lead_phone_number: "+61491570006",
      address: "1 Example St, Sampletown",
      postal_code: "2000",
      lead_company: "TEST Provider",
      lead_agent_name: "Agent One",
      lead_notes: "TEST note",
      lead_consent_date: "2026-11-17",
    });
    expect(fake.leads[0]!.properties).not.toHaveProperty("stateregion");
    // Empty values are left out, never sent as blanks.
    const bare = new FakeHubSpot();
    await adapter(bare).deliver(
      canonical({ customer: { ...canonical().customer, email: null, address: null } }),
      ctx(),
    );
    const props = bare.leads[0]!.properties;
    for (const k of ["email_address", "address", "lead_company", "lead_notes", "lead_consent_date"])
      expect(props[k]).toBeUndefined();
  });

  it("refreshLead writes only the general Lead fields again", async () => {
    const fake = new FakeHubSpot();
    const lead = canonical({ leadCompany: "TEST Provider" });
    const r = await adapter(fake).deliver(lead, ctx());
    fake.leads[0]!.properties["lead_company"] = "";
    await adapter(fake).refreshLead(lead, r.externalIds);
    expect(fake.leads[0]!.properties["lead_company"]).toBe("TEST Provider");
    const body = fake.calls.at(-1)!.body as { properties: Record<string, string> };
    expect(
      Object.keys(body.properties).every((k) => !k.startsWith("hs_") && !k.startsWith("lim_")),
    ).toBe(true);
    await expect(adapter(fake).refreshLead(lead, {})).rejects.toMatchObject({
      code: "missing_destination_id",
    });
    await expect(
      adapter(fake, { enabled: false }).refreshLead(lead, r.externalIds),
    ).rejects.toMatchObject({
      code: "hubspot_disabled",
    });
  });

  it("fails permanently without a token", async () => {
    const fake = new FakeHubSpot();
    await expect(
      adapter(fake, { token: undefined }).deliver(canonical(), ctx()),
    ).rejects.toMatchObject({
      code: "credential_missing",
    });
    expect(fake.calls).toHaveLength(0);
  });

  it("creates a contact and a lead associated to it, never a deal", async () => {
    const fake = new FakeHubSpot();
    const c = ctx();
    const r = await adapter(fake).deliver(canonical(), c);
    expect(r.steps).toEqual({ contact: "created", lead: "created" });
    expect(fake.contacts).toHaveLength(1);
    expect(fake.leads).toHaveLength(1);
    const l = fake.leads[0]!;
    expect(l.properties).toMatchObject({
      hs_pipeline: "lead-pipeline-id",
      hs_pipeline_stage: "new-stage-id",
      lim_lead_ref: "LD-01TEST000000000000000000001",
      lim_source_platform: "PRV01",
      lim_consent_status: "awaiting_recording",
    });
    expect(l.properties["hubspot_owner_id"]).toBeUndefined(); // owner mapping off by default
    expect(JSON.stringify(l.associations)).toContain(`"id":"${fake.contacts[0]!.id}"`);
    expect(JSON.stringify(l.associations)).toContain("578");
    expect(c.saved).toEqual({ contactId: fake.contacts[0]!.id, leadId: l.id });
    expect(fake.calls.every((x) => x.auth === "Bearer test-token")).toBe(true);
    expect(fake.calls.some((x) => x.path.includes("deal"))).toBe(false);
  });

  it("reuses an existing contact by email and only fills empty properties", async () => {
    const fake = new FakeHubSpot();
    fake.contacts.push({
      id: "55",
      properties: { email: "alex@example.com", firstname: "Alexandra", phone: "" },
    });
    const r = await adapter(fake).deliver(canonical(), ctx());
    expect(r.steps["contact"]).toBe("found_updated");
    expect(fake.contacts).toHaveLength(1);
    expect(fake.contacts[0]!.properties["firstname"]).toBe("Alexandra"); // not overwritten
    expect(fake.contacts[0]!.properties["phone"]).toBe("+61491570006"); // filled
    expect(r.externalIds["contactId"]).toBe("55");
  });

  it("matches by phone when there is no email, and can be told never to update", async () => {
    const fake = new FakeHubSpot();
    fake.contacts.push({ id: "66", properties: { mobilephone: "+61491570006" } });
    const r = await adapter(fake, {
      config: hubSpotConfigSchema.parse({ updateExistingContacts: "never" }),
    }).deliver(canonical({ customer: { ...canonical().customer, email: null } }), ctx());
    expect(r.steps["contact"]).toBe("found");
    expect(fake.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("uses the existing id HubSpot reports on a 409 (search index lag)", async () => {
    const fake = new FakeHubSpot();
    fake.searchLag = true;
    await adapter(fake).deliver(canonical(), ctx());
    const r = await adapter(fake).deliver(
      canonical({ leadRef: "LD-01TEST000000000000000000002" }),
      ctx(),
    );
    expect(r.steps["contact"]).toBe("found");
    expect(fake.contacts).toHaveLength(1);
  });

  it("resumes after a failure between steps without duplicating the contact", async () => {
    const fake = new FakeHubSpot();
    fake.failNext("POST", "/crm/v3/objects/leads", 503, 3);
    const first = ctx();
    const err = await adapter(fake)
      .deliver(canonical(), first)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DestinationError);
    expect((err as DestinationError).errorClass).toBe("retryable");
    expect(first.saved["contactId"]).toBeDefined();

    const second = ctx(first.saved);
    const r = await adapter(fake).deliver(canonical(), second);
    expect(r.steps).toEqual({ contact: "reused", lead: "created" });
    expect(fake.contacts).toHaveLength(1);
    expect(fake.leads).toHaveLength(1);
  });

  it("finds an already-created lead by lim_lead_ref instead of creating a second one", async () => {
    const fake = new FakeHubSpot();
    await adapter(fake).deliver(canonical(), ctx());
    const r = await adapter(fake).deliver(canonical(), ctx({ contactId: fake.contacts[0]!.id }));
    expect(r.steps["lead"]).toBe("found");
    expect(fake.leads).toHaveLength(1);
  });

  it("retries transient errors in-call, then classifies", async () => {
    const fake = new FakeHubSpot();
    fake.failNext("POST", "/crm/v3/objects/contacts/search", 429, 1, undefined, {
      "retry-after": "1",
    });
    await expect(adapter(fake).deliver(canonical(), ctx())).resolves.toBeTruthy();

    const fake2 = new FakeHubSpot();
    fake2.failNext(
      "POST",
      "/crm/v3/objects/contacts/search",
      429,
      5,
      { category: "RATE_LIMITS" },
      { "retry-after": "7" },
    );
    await expect(adapter(fake2).deliver(canonical(), ctx())).rejects.toMatchObject({
      errorClass: "rate_limited",
      code: "hubspot_429_rate_limits",
      retryAfterSeconds: 7,
    });

    const fake3 = new FakeHubSpot();
    fake3.failNext("POST", "/crm/v3/objects/contacts/search", 401, 1);
    await expect(adapter(fake3).deliver(canonical(), ctx())).rejects.toMatchObject({
      errorClass: "permanent",
      httpStatus: 401,
    });
  });

  it("never carries HubSpot response bodies (which may echo personal data) into errors", async () => {
    const fake = new FakeHubSpot();
    fake.failNext("POST", "/crm/v3/objects/contacts/search", 400, 1, {
      category: "VALIDATION_ERROR",
      message: "Property value alex@example.com is invalid",
    });
    const err = (await adapter(fake)
      .deliver(canonical(), ctx())
      .catch((e: unknown) => e)) as DestinationError;
    expect(err.code).toBe("hubspot_400_validation_error");
    expect(JSON.stringify({ m: err.message, c: err.code })).not.toContain("alex@example.com");
  });

  it("sets the owner only when configured and the agent is mapped", async () => {
    const fake = new FakeHubSpot();
    await adapter(fake, { config: hubSpotConfigSchema.parse({ setOwnerFromAgent: true }) }).deliver(
      canonical(),
      ctx(),
    );
    expect(fake.leads[0]!.properties["hubspot_owner_id"]).toBe("77");
  });
});

describe("invalidProperties", () => {
  it("keeps only property names and error codes, never the values", () => {
    const body = {
      message:
        'Property values were not valid: [{"isValid":false,"message":"secret@example.com is not valid","error":"INVALID_EMAIL","name":"email_address"}]',
      errors: [
        {
          message: "secret@example.com is not valid",
          code: "INVALID_EMAIL",
          context: { propertyName: ["email_address"] },
        },
      ],
    };
    expect(invalidProperties(body)).toEqual(["email_address (INVALID_EMAIL)"]);
    expect(invalidProperties({ message: body.message })).toEqual(["email_address (INVALID_EMAIL)"]);
    expect(JSON.stringify(invalidProperties(body))).not.toContain("secret");
    expect(invalidProperties({ errors: [{ context: { propertyName: ["Bad Name!"] } }] })).toEqual(
      [],
    );
  });
});

describe("activitiesInterested", () => {
  it("maps products to the portal's Activities Interested options", () => {
    expect(activitiesInterested("Heatpump")).toBe("Heat Pump Hot Water System");
    expect(activitiesInterested("Heatpump;Aircon")).toBe("Heat Pump Hot Water System;HVAC System");
    expect(activitiesInterested("Solar;Battery")).toBe("Solar PV;Battery");
    expect(activitiesInterested("ev charger")).toBe("EV Charger");
  });

  it("leaves out products with no option, and is empty when none map", () => {
    expect(activitiesInterested("Heatpump;Pool pump")).toBe("Heat Pump Hot Water System");
    expect(activitiesInterested("Pool pump")).toBeNull();
    expect(activitiesInterested(null)).toBeNull();
  });
});
