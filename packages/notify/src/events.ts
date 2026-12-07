/**
 * The notification catalogue: every event the system can raise, with its default rule.
 * Organisation admins can change each rule (and its thresholds) in Settings → Notifications.
 */

export interface EventOption {
  key: string;
  label: string;
  unit: string;
  default: number;
  min: number;
  max: number;
}

export interface NotificationEvent {
  key: string;
  label: string;
  description: string;
  group: string;
  /** Roles that receive it until an admin changes the rule. */
  defaultRoles: string[];
  /** Off by default for noisy or optional events. */
  defaultEnabled?: boolean;
  /** Email off by default (in-app only). */
  defaultEmail?: boolean;
  options?: EventOption[];
}

export const DEFAULT_ROLES = ["super_admin", "admin"];
const OPS_ROLES = ["super_admin", "admin", "operator"];

export const NOTIFICATION_GROUPS = [
  "Keys and access",
  "Lead delivery",
  "Sync and system health",
  "Consent recordings",
  "Lead sources",
  "Summaries",
];

export const NOTIFICATION_EVENTS: NotificationEvent[] = [
  // --- Keys and access ---------------------------------------------------------------
  {
    key: "api_key.expiring",
    label: "API key expiring soon",
    description: "A lead source's API key expires in 7 days, and again 1 day before.",
    group: "Keys and access",
    defaultRoles: DEFAULT_ROLES,
  },
  {
    key: "api_key.expired",
    label: "API key expired",
    description: "A lead source's API key has expired and can no longer send leads.",
    group: "Keys and access",
    defaultRoles: DEFAULT_ROLES,
  },
  {
    key: "source.no_key",
    label: "Lead source has no working key",
    description: "An active lead source's last API key was revoked, so it cannot send leads.",
    group: "Keys and access",
    defaultRoles: DEFAULT_ROLES,
  },
  {
    key: "api_key.issued",
    label: "API key issued",
    description: "Someone issued a new API key for a lead source.",
    group: "Keys and access",
    defaultRoles: DEFAULT_ROLES,
    defaultEnabled: false,
  },
  {
    key: "api_key.revoked",
    label: "API key revoked",
    description: "Someone revoked a lead source's API key.",
    group: "Keys and access",
    defaultRoles: DEFAULT_ROLES,
    defaultEnabled: false,
  },
  {
    key: "account.locked",
    label: "Account locked",
    description: "A user's account was locked after too many failed sign-ins.",
    group: "Keys and access",
    defaultRoles: ["super_admin"],
  },
  {
    key: "user.created",
    label: "New user added",
    description: "Someone added a staff user.",
    group: "Keys and access",
    defaultRoles: ["super_admin"],
    defaultEmail: false,
  },
  {
    key: "user.roles_changed",
    label: "User role changed",
    description: "Someone changed a user's roles.",
    group: "Keys and access",
    defaultRoles: ["super_admin"],
    defaultEmail: false,
  },
  // --- Lead delivery ----------------------------------------------------------------
  {
    key: "delivery.failed",
    label: "Failed lead deliveries",
    description: "Leads that could not be delivered to HubSpot, as one message per hour.",
    group: "Lead delivery",
    defaultRoles: OPS_ROLES,
  },
  {
    key: "lead.late_in_group",
    label: "Multi-product lead sent on its own",
    description:
      "A Creditex lead arrived after the rest of its submission was sent to HubSpot, so it became a separate lead.",
    group: "Lead delivery",
    defaultRoles: OPS_ROLES,
  },
  {
    key: "signal.failed",
    label: "Creditex signal not received",
    description:
      "A status update for a Creditex lead was not received by Creditex after every retry, so it needs resending.",
    group: "Lead delivery",
    defaultRoles: OPS_ROLES,
  },
  {
    key: "delivery.destination_down",
    label: "HubSpot delivery failing",
    description:
      "Every delivery attempt to HubSpot failed in the last hour, so HubSpot may be down or the connection may be broken.",
    group: "Lead delivery",
    defaultRoles: DEFAULT_ROLES,
    options: [
      {
        key: "min_failures",
        label: "At least",
        unit: "failed attempts in an hour",
        default: 5,
        min: 1,
        max: 1_000,
      },
    ],
  },
  // --- Sync and system health --------------------------------------------------------
  {
    key: "sync.failed",
    label: "HubSpot sync problem",
    description:
      "Reading lead outcomes or importing leads from HubSpot failed, or the sync stopped running.",
    group: "Sync and system health",
    defaultRoles: DEFAULT_ROLES,
  },
  {
    key: "worker.down",
    label: "Background worker stopped",
    description:
      "The background worker (deliveries, recordings, sync) has not checked in, so nothing is being processed.",
    group: "Sync and system health",
    defaultRoles: DEFAULT_ROLES,
    options: [
      {
        key: "minutes",
        label: "After",
        unit: "minutes without a check-in",
        default: 10,
        min: 5,
        max: 240,
      },
    ],
  },
  // --- Consent recordings -------------------------------------------------------------
  {
    key: "recording.unmatched",
    label: "Recordings not matched",
    description: "Recording files received that could not be matched to a lead, once a day.",
    group: "Consent recordings",
    defaultRoles: OPS_ROLES,
  },
  {
    key: "recording.sftp_failed",
    label: "SFTP pick-up problem",
    description: "Recordings could not be picked up from a lead source's SFTP folder.",
    group: "Consent recordings",
    defaultRoles: DEFAULT_ROLES,
  },
  {
    key: "consent.overdue",
    label: "Consent recordings overdue",
    description: "Leads still waiting for their consent recording past the deadline, once a day.",
    group: "Consent recordings",
    defaultRoles: OPS_ROLES,
  },
  // --- Lead sources --------------------------------------------------------------------
  {
    key: "source.quiet",
    label: "Lead source gone quiet",
    description: "An active source that normally sends leads has not sent any for a while.",
    group: "Lead sources",
    defaultRoles: DEFAULT_ROLES,
    options: [
      { key: "hours", label: "After", unit: "hours without a lead", default: 24, min: 1, max: 720 },
    ],
  },
  {
    key: "source.rejections",
    label: "High rejection rate",
    description: "A large share of a source's submissions were rejected in the last 24 hours.",
    group: "Lead sources",
    defaultRoles: DEFAULT_ROLES,
    options: [
      { key: "percent", label: "Above", unit: "% rejected", default: 20, min: 1, max: 100 },
      {
        key: "min_submissions",
        label: "With at least",
        unit: "submissions",
        default: 10,
        min: 1,
        max: 10_000,
      },
    ],
  },
  // --- Summaries -----------------------------------------------------------------------
  {
    key: "summary.daily",
    label: "Daily summary",
    description: "Yesterday's leads, deliveries, failures and recordings, each morning at 8am.",
    group: "Summaries",
    defaultRoles: DEFAULT_ROLES,
    defaultEnabled: false,
  },
  {
    key: "summary.weekly",
    label: "Weekly summary",
    description: "Last week's leads, deliveries and sources, on Monday at 8am.",
    group: "Summaries",
    defaultRoles: DEFAULT_ROLES,
  },
];

export const EVENT_KEYS = NOTIFICATION_EVENTS.map((e) => e.key);

export function eventByKey(key: string): NotificationEvent | undefined {
  return NOTIFICATION_EVENTS.find((e) => e.key === key);
}

export type Severity = "urgent" | "warning" | "info";

const SEVERITY: Record<string, Severity> = {
  "api_key.expiring": "warning",
  "api_key.expired": "urgent",
  "source.no_key": "urgent",
  "account.locked": "warning",
  "delivery.failed": "urgent",
  "delivery.destination_down": "urgent",
  "lead.late_in_group": "warning",
  "signal.failed": "urgent",
  "sync.failed": "warning",
  "worker.down": "urgent",
  "recording.unmatched": "warning",
  "recording.sftp_failed": "urgent",
  "consent.overdue": "warning",
  "source.quiet": "warning",
  "source.rejections": "warning",
};

/** How urgent an event is (colours the bell icon and the email label). */
export const severityOf = (event: string): Severity => SEVERITY[event] ?? "info";
