/**
 * Features that can be switched on or off for each lead source. They decide what that source's
 * portal users can see and do; staff always see everything. Every feature is on unless an
 * administrator switches it off, so a new source (or a new feature) changes nothing by default.
 *
 * To add a feature: add it here, then check it in the API (requireFeature for a whole route, or
 * hasFeature where a response leaves fields out) and in the portal (hasFeature in lib/me.tsx).
 */

export const FEATURES = [
  {
    key: "performance",
    group: "Pages",
    label: "Performance page",
    description: "What happened to their leads in HubSpot: calls, proposals, sales and installs.",
  },
  {
    key: "reports",
    group: "Pages",
    label: "Reports page",
    description: "Lead volumes, delivery times, consent recordings and agent performance.",
  },
  {
    key: "sale_values",
    group: "Performance data",
    label: "Sale values",
    description:
      "Sale amounts, value per lead and the sale value columns, on screen and in exports.",
  },
  {
    key: "quoted_values",
    group: "Performance data",
    label: "Quoted values",
    description: "Proposal amounts and the value still open, on screen and in exports.",
  },
  {
    key: "lost_reasons",
    group: "Performance data",
    label: "Lost reasons",
    description: "Why proposals were rejected.",
  },
  {
    key: "disqualification_reasons",
    group: "Performance data",
    label: "Disqualification reasons",
    description: "Why leads were disqualified.",
  },
  {
    key: "hubspot_details",
    group: "Performance data",
    label: "HubSpot details",
    description: "Lead stage, deal pipeline and stage, and HubSpot deal ids.",
  },
  {
    key: "lead_export",
    group: "Exports",
    label: "Leads CSV export",
    description: "Download the lead list as a CSV file.",
  },
  {
    key: "performance_export",
    group: "Exports",
    label: "Performance CSV export",
    description: "Download the performance report as a CSV file.",
  },
  {
    key: "lead_form",
    group: "Actions",
    label: "Submit leads in the portal",
    description: "The New lead form. Leads sent through the API are not affected.",
  },
  {
    key: "recording_upload",
    group: "Actions",
    label: "Upload consent recordings",
    description: "Upload recording files in the portal. SFTP transfers are not affected.",
  },
  {
    key: "submission_log",
    group: "Actions",
    label: "Submission log",
    description: "Every submission received from them, including rejected ones and why.",
  },
] as const;

export type FeatureKey = (typeof FEATURES)[number]["key"];
export const FEATURE_KEYS = FEATURES.map((f) => f.key) as FeatureKey[];
export type Features = Record<FeatureKey, boolean>;

/** Every feature on: what staff, and sources with nothing switched off, get. */
export const ALL_FEATURES: Features = Object.fromEntries(
  FEATURE_KEYS.map((k) => [k, true]),
) as Features;

/**
 * A source's features from its stored settings: only an explicit `false` switches a feature off.
 * Unknown keys (e.g. a feature since removed) are ignored.
 */
export function resolveFeatures(stored: unknown): Features {
  const s = stored && typeof stored === "object" ? (stored as Record<string, unknown>) : {};
  return Object.fromEntries(FEATURE_KEYS.map((k) => [k, s[k] !== false])) as Features;
}
