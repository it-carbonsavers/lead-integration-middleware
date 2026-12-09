import { describe, expect, it } from "vitest";
import { auStateForPostcode, CREDITEX_FIELDS, normaliseCreditexLead } from "../../src/index.js";

/** A sample Creditex lead. */
export const sampleCreditexLead = (over: Record<string, unknown> = {}) => ({
  First_Name: "Sam",
  Last_Name: "Taylor",
  Full_Name: "Sam Taylor",
  Email: "sam.taylor@example.com",
  Phone: "+61412345678",
  Mobile: "",
  Flat_House_No_Building_Apartment_Name: "",
  Street: "",
  City: "",
  State: "",
  Zip_Code: "2000",
  Country: "Australia",
  Products_Selected: ["Heatpump"],
  CrediteX_Ref_ID: "CX-123456",
  Submission_ID: "CX-123456",
  Consent_checker: true,
  Original_Lead_Creation_Date_and_Time: "2026-12-01T10:15:00+11:00",
  ...over,
});

const opts = { defaultPhoneRegion: "AU", now: new Date("2026-12-01T00:00:00Z") };

const ok = (raw: unknown) => {
  const r = normaliseCreditexLead(raw, opts);
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.errors)}`);
  return r.value;
};
const errors = (raw: unknown) => {
  const r = normaliseCreditexLead(raw, opts);
  if (r.ok) throw new Error("expected errors");
  return r.errors;
};

describe("normaliseCreditexLead", () => {
  it("maps a sample Creditex lead", () => {
    const v = ok(sampleCreditexLead());
    expect(v.groupKey).toBe("CX-123456");
    expect(v.product).toBe("Heatpump");
    expect(v.knownProduct).toBe(true);
    expect(v.lead).toMatchObject({
      external_lead_id: "CX-123456",
      agent: null,
      product_interest: "Heatpump",
      customer: {
        first_name: "Sam",
        last_name: "Taylor",
        phone: "+61412345678",
        email: "sam.taylor@example.com",
        // Only the postcode was given: state comes from it, country from "Australia".
        address: { postcode: "2000", state: "NSW", country: "AU" },
      },
      consent: { verbal_consent: false, captured_at: "2026-12-01T10:15:00+11:00" },
      extra: { creditex_consent: true, creditex_enquiry_at: "2026-12-01T10:15:00+11:00" },
    });
    expect(v.lead.customer.address).not.toHaveProperty("line1");
    expect(v.lead.consentCapturedAt?.toISOString()).toBe("2026-11-30T23:15:00.000Z");
    expect(v.lead.transferredAt).toEqual(opts.now);
  });

  it("treats an empty Submission_ID as a single-product lead", () => {
    expect(ok(sampleCreditexLead({ Submission_ID: "" })).groupKey).toBeNull();
  });

  it("builds address line 1 from the flat/building and street fields", () => {
    const v = ok(
      sampleCreditexLead({
        Flat_House_No_Building_Apartment_Name: "Unit 4",
        Street: "10 Example St",
        City: "Sydney",
        State: "New South Wales",
      }),
    );
    expect(v.lead.customer.address).toEqual({
      line1: "Unit 4, 10 Example St",
      city: "Sydney",
      state: "NSW",
      postcode: "2000",
      country: "AU",
    });
    expect(ok(sampleCreditexLead({ Street: "10 Example St" })).lead.customer.address?.line1).toBe(
      "10 Example St",
    );
  });

  it("leaves the address out when no part of it is given", () => {
    expect(ok(sampleCreditexLead({ Zip_Code: "" })).lead.customer).not.toHaveProperty("address");
  });

  it("turns empty values into missing ones", () => {
    const v = ok(sampleCreditexLead({ Email: "", Original_Lead_Creation_Date_and_Time: "" }));
    expect(v.lead.customer).not.toHaveProperty("email");
    expect(v.lead.consentCapturedAt).toBeNull();
    expect(v.lead.extra).not.toHaveProperty("creditex_enquiry_at");
  });

  it("uses Mobile when Phone is empty, and keeps a second number in extra", () => {
    expect(ok(sampleCreditexLead({ Phone: "", Mobile: "+61491570006" })).lead.customer.phone).toBe(
      "+61491570006",
    );
    expect(ok(sampleCreditexLead({ Mobile: "+61491570006" })).lead.extra).toMatchObject({
      mobile: "+61491570006",
    });
  });

  it("splits Full_Name when the first and last names are empty", () => {
    const v = ok(sampleCreditexLead({ First_Name: "", Last_Name: "", Full_Name: "Sam de Taylor" }));
    expect(v.lead.customer).toMatchObject({ first_name: "Sam", last_name: "de Taylor" });
  });

  it("keeps an unknown product and says so", () => {
    const v = ok(sampleCreditexLead({ Products_Selected: ["Hot water"] }));
    expect(v).toMatchObject({ product: "Hot water", knownProduct: false });
    expect(ok(sampleCreditexLead({ Products_Selected: ["battery"] })).product).toBe("Battery");
  });

  it("rejects a missing field, naming it", () => {
    const lead: Record<string, unknown> = sampleCreditexLead();
    delete lead["Mobile"];
    expect(errors(lead)).toEqual([{ path: "Mobile", code: "missing_field" }]);
    expect(CREDITEX_FIELDS).toHaveLength(17);
  });

  it("rejects a bad Ref ID, a product list without exactly one value, and a bad enquiry time", () => {
    expect(errors(sampleCreditexLead({ CrediteX_Ref_ID: "123456" }))[0]!.path).toBe(
      "CrediteX_Ref_ID",
    );
    expect(errors(sampleCreditexLead({ CrediteX_Ref_ID: 'CX-<a>"#' }))[0]!.path).toBe(
      "CrediteX_Ref_ID",
    );
    expect(errors(sampleCreditexLead({ Products_Selected: [] }))[0]!.path).toBe(
      "Products_Selected",
    );
    expect(errors(sampleCreditexLead({ Products_Selected: ["Solar", "Battery"] }))[0]!.path).toBe(
      "Products_Selected",
    );
    expect(
      errors(sampleCreditexLead({ Original_Lead_Creation_Date_and_Time: "1 Dec 2026" }))[0]!.path,
    ).toBe("Original_Lead_Creation_Date_and_Time");
  });

  it("stores Ref IDs and Submission IDs without spaces, in upper case", () => {
    const v = ok(
      sampleCreditexLead({ CrediteX_Ref_ID: " cx-12 34ab ", Submission_ID: "cx-12 34" }),
    );
    expect(v.lead.external_lead_id).toBe("CX-1234AB");
    expect(v.groupKey).toBe("CX-1234");
  });

  it("keeps a lead with a malformed email, without the email, and warns", () => {
    const v = ok(sampleCreditexLead({ Email: "sam@example" }));
    expect(v.lead.customer).not.toHaveProperty("email");
    expect(v.warnings).toEqual(["invalid_email_left_out"]);
    expect(ok(sampleCreditexLead()).warnings).toEqual([]);
  });

  it("keeps a lead whose consent is not confirmed, and warns", () => {
    const v = ok(sampleCreditexLead({ Consent_checker: false }));
    expect(v.warnings).toEqual(["consent_not_confirmed"]);
    expect(v.lead.extra).toMatchObject({ creditex_consent: false });
    expect(ok(sampleCreditexLead({ Consent_checker: "false" })).warnings).toEqual([
      "consent_not_confirmed",
    ]);
  });

  it("rejects a lead that cannot be worked: no name, no valid phone", () => {
    expect(errors(sampleCreditexLead({ First_Name: "", Last_Name: "", Full_Name: "" }))).toEqual([
      { path: "First_Name", code: "required" },
    ]);
    expect(errors(sampleCreditexLead({ Phone: "12", Mobile: "" }))).toEqual([
      { path: "Phone", code: "invalid_phone" },
    ]);
  });

  it("rejects anything that is not a lead object", () => {
    expect(errors([])).toEqual([{ path: "lead", code: "invalid_type" }]);
    expect(errors("lead")).toEqual([{ path: "lead", code: "invalid_type" }]);
  });
});

describe("auStateForPostcode", () => {
  it.each([
    ["2000", "NSW"],
    ["2600", "ACT"],
    ["2913", "ACT"],
    ["2620", "NSW"],
    ["3000", "VIC"],
    ["4000", "QLD"],
    ["5000", "SA"],
    ["6000", "WA"],
    ["7000", "TAS"],
    ["0800", "NT"],
    ["0200", "ACT"],
    ["abc", null],
  ])("%s → %s", (postcode, state) => {
    expect(auStateForPostcode(postcode)).toBe(state);
  });
});
