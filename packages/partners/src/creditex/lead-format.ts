/**
 * Creditex lead webhook payload.
 *
 * One lead per request: 17 fields, always present, empty values sent as "". One product per lead;
 * leads from one form submission share a Submission_ID. Only the postcode is reliably filled in.
 *
 * Lenient: keeps anything a lead can still be worked with; rejects only what makes it unusable.
 */

import { z } from "zod";
import { cleanText, toE164, type FieldError, type IntakeLead } from "@lim/core";

export const CREDITEX_FIELDS = [
  "First_Name",
  "Last_Name",
  "Full_Name",
  "Email",
  "Phone",
  "Mobile",
  "Flat_House_No_Building_Apartment_Name",
  "Street",
  "City",
  "State",
  "Zip_Code",
  "Country",
  "Products_Selected",
  "CrediteX_Ref_ID",
  "Submission_ID",
  "Consent_checker",
  "Original_Lead_Creation_Date_and_Time",
] as const;

export const CREDITEX_PRODUCTS = ["Heatpump", "Aircon", "Solar", "Battery"] as const;
export type CreditexProduct = (typeof CREDITEX_PRODUCTS)[number];

const textField = z.string().max(500);

/** A Creditex id in one form: no spaces, upper case. */
function refForm(v: string): string {
  return v.replace(/\s+/g, "").toUpperCase();
}

const creditexLeadSchema = z.object({
  First_Name: textField,
  Last_Name: textField,
  Full_Name: textField,
  Email: textField,
  Phone: textField,
  Mobile: textField,
  Flat_House_No_Building_Apartment_Name: textField,
  Street: textField,
  City: textField,
  State: textField,
  Zip_Code: textField,
  Country: textField,
  Products_Selected: z.array(z.string().max(100)).length(1),
  // Creditex looks Ref IDs up ignoring spaces and letter case, so they are stored in one form:
  // no spaces, upper case (e.g. "cx-12 34" is CX-1234), and only the characters other sources'
  // external lead ids allow.
  CrediteX_Ref_ID: z
    .string()
    .transform(refForm)
    .pipe(
      z
        .string()
        .max(100)
        .regex(/^CX-[A-Z0-9._:/-]+$/, { message: "must start with CX- (letters, digits, ._:/-)" }),
    ),
  Submission_ID: z.string().transform(refForm).pipe(z.string().max(100)),
  Consent_checker: z.union([z.boolean(), z.enum(["true", "false"]).transform((v) => v === "true")]),
  Original_Lead_Creation_Date_and_Time: z.union([z.literal(""), z.iso.datetime({ offset: true })]),
});

/** A Creditex lead ready to store, plus what the intake route needs to know about it. */
export interface CreditexLead {
  lead: IntakeLead;
  /** Submission_ID, or null for a single-product submission. */
  groupKey: string | null;
  product: string;
  /** False when the product is not one of CREDITEX_PRODUCTS (kept, and logged by the caller). */
  knownProduct: boolean;
  /**
   * The lead is kept, but staff should know (shown in its activity):
   *   invalid_email_left_out  the email was not a valid address, so the lead was kept without it
   *   consent_not_confirmed   Consent_checker was false (Creditex sends true for every lead)
   */
  warnings: CreditexWarning[];
}

export type CreditexWarning = "invalid_email_left_out" | "consent_not_confirmed";

export type CreditexResult =
  { ok: true; value: CreditexLead } | { ok: false; errors: FieldError[] };

const COUNTRIES: Record<string, string> = { australia: "AU", au: "AU", aus: "AU" };

const STATES: Record<string, string> = {
  "new south wales": "NSW",
  victoria: "VIC",
  queensland: "QLD",
  "south australia": "SA",
  "western australia": "WA",
  tasmania: "TAS",
  "northern territory": "NT",
  "australian capital territory": "ACT",
};

/** The state an Australian postcode belongs to (Australia Post ranges), or null. */
export function auStateForPostcode(postcode: string): string | null {
  if (!/^\d{4}$/.test(postcode)) return null;
  const n = Number(postcode);
  const within = (ranges: [number, number][]) => ranges.some(([lo, hi]) => n >= lo && n <= hi);
  if (
    within([
      [200, 299],
      [2600, 2618],
      [2900, 2920],
    ])
  )
    return "ACT";
  if (
    within([
      [1000, 2599],
      [2619, 2899],
      [2921, 2999],
    ])
  )
    return "NSW";
  if (
    within([
      [3000, 3999],
      [8000, 8999],
    ])
  )
    return "VIC";
  if (
    within([
      [4000, 4999],
      [9000, 9999],
    ])
  )
    return "QLD";
  if (within([[5000, 5999]])) return "SA";
  if (within([[6000, 6999]])) return "WA";
  if (within([[7000, 7999]])) return "TAS";
  if (within([[800, 999]])) return "NT";
  return null;
}

/**
 * Validates one decoded `lead` object and maps it to an intake lead. Errors name the Creditex
 * field and a code, never the value.
 */
export function normaliseCreditexLead(
  raw: unknown,
  opts: { defaultPhoneRegion: string; now?: Date },
): CreditexResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: [{ path: "lead", code: "invalid_type" }] };
  }
  const missing = CREDITEX_FIELDS.filter((f) => !(f in raw));
  if (missing.length) {
    return { ok: false, errors: missing.map((path) => ({ path, code: "missing_field" })) };
  }
  const parsed = creditexLeadSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => ({
        path: i.path.length ? String(i.path[0]) : "lead",
        code: i.code,
      })),
    };
  }
  const f = parsed.data;
  const errors: FieldError[] = [];
  const c = (v: string) => cleanText(v);

  let firstName = c(f.First_Name);
  let lastName = c(f.Last_Name);
  if (!firstName && !lastName) {
    const [first = "", ...rest] = c(f.Full_Name).split(/\s+/);
    firstName = first;
    lastName = rest.join(" ");
  }
  if (!firstName) errors.push({ path: "First_Name", code: "required" });
  if (firstName.length > 100) errors.push({ path: "First_Name", code: "too_big" });
  if (lastName.length > 100) errors.push({ path: "Last_Name", code: "too_big" });

  const mobile = toE164(c(f.Mobile), opts.defaultPhoneRegion);
  const phone = toE164(c(f.Phone), opts.defaultPhoneRegion) ?? mobile;
  if (!phone) errors.push({ path: "Phone", code: "invalid_phone" });

  // A bad email doesn't stop the lead being worked (the phone is there), and Creditex doesn't
  // resend: keep the lead without it, and say so.
  const warnings: CreditexWarning[] = [];
  const emailRaw = c(f.Email).toLowerCase();
  const emailValid = !emailRaw || z.email().max(254).safeParse(emailRaw).success;
  const email = emailValid ? emailRaw : "";
  if (!emailValid) warnings.push("invalid_email_left_out");
  if (!f.Consent_checker) warnings.push("consent_not_confirmed");

  const postcode = c(f.Zip_Code);
  if (postcode && !/^[A-Za-z0-9 -]{3,10}$/.test(postcode)) {
    errors.push({ path: "Zip_Code", code: "invalid_format" });
  }

  const product = c(f.Products_Selected[0]!);
  if (!product) errors.push({ path: "Products_Selected", code: "required" });

  if (errors.length) return { ok: false, errors };

  const countryRaw = c(f.Country);
  const country =
    COUNTRIES[countryRaw.toLowerCase()] ??
    (/^[A-Za-z]{2}$/.test(countryRaw) ? countryRaw.toUpperCase() : countryRaw ? null : "AU");
  const stateRaw = c(f.State);
  const state =
    STATES[stateRaw.toLowerCase()] ??
    (stateRaw || (country === "AU" && postcode ? auStateForPostcode(postcode) : null));
  const line1 = [c(f.Flat_House_No_Building_Apartment_Name), c(f.Street)]
    .filter(Boolean)
    .join(", ");
  const city = c(f.City);
  const address = {
    ...(line1 ? { line1: line1.slice(0, 200) } : {}),
    ...(city ? { city: city.slice(0, 100) } : {}),
    ...(state ? { state: state.slice(0, 50) } : {}),
    ...(postcode ? { postcode } : {}),
    ...(country ? { country } : {}),
  };
  const hasAddress = Boolean(line1 || city || state || postcode);

  const known = CREDITEX_PRODUCTS.find((p) => p.toLowerCase() === product.toLowerCase());
  const enquiryAt = f.Original_Lead_Creation_Date_and_Time || null;
  const groupKey = f.Submission_ID || null;
  const now = opts.now ?? new Date();

  const extra: Record<string, string | boolean> = {
    creditex_consent: f.Consent_checker,
    ...(enquiryAt ? { creditex_enquiry_at: enquiryAt } : {}),
    ...(mobile && mobile !== phone ? { mobile } : {}),
    ...(countryRaw && !country ? { country: countryRaw.slice(0, 500) } : {}),
  };

  return {
    ok: true,
    value: {
      groupKey,
      product: known ?? product,
      knownProduct: known !== undefined,
      warnings,
      lead: {
        external_lead_id: f.CrediteX_Ref_ID,
        transferred_at: now.toISOString(),
        transferredAt: now,
        customer: {
          first_name: firstName,
          last_name: lastName,
          phone: phone!,
          ...(email ? { email } : {}),
          ...(hasAddress ? { address } : {}),
        },
        agent: null,
        product_interest: (known ?? product).slice(0, 100),
        // Consent is the form's disclaimer, not a recorded call: no recording is ever expected.
        consent: { verbal_consent: false, ...(enquiryAt ? { captured_at: enquiryAt } : {}) },
        consentCapturedAt: enquiryAt ? new Date(enquiryAt) : null,
        extra,
      },
    },
  };
}

/** Pipeline name keywords for each product (e.g. "VIC Heat Pumps - Installations", "VIC AC - Sales"). */
const PRODUCT_IN_PIPELINE: [CreditexProduct, RegExp][] = [
  ["Heatpump", /heat\s*pumps?|\bHP\b/i],
  ["Aircon", /\bAC\b|air\s*-?\s*con/i],
  ["Solar", /solar/i],
  ["Battery", /batter(y|ies)/i],
];

/** The products a deal pipeline is for, from its name. Empty when the name names none. */
export function productsInPipeline(pipeline: string | null | undefined): CreditexProduct[] {
  if (!pipeline) return [];
  return PRODUCT_IN_PIPELINE.filter(([, re]) => re.test(pipeline)).map(([p]) => p);
}
