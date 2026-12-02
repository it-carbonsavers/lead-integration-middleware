/**
 * The notification catalogue: every event the system can raise, with its default rule.
 * Organisation admins can change each rule in Settings → Notifications.
 */

export interface NotificationEvent {
  key: string;
  label: string;
  description: string;
  group: string;
  /** Roles that receive it until an admin changes the rule. */
  defaultRoles: string[];
}

export const DEFAULT_ROLES = ["super_admin", "admin"];

export const NOTIFICATION_EVENTS: NotificationEvent[] = [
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
];

export const EVENT_KEYS = NOTIFICATION_EVENTS.map((e) => e.key);

export function eventByKey(key: string): NotificationEvent | undefined {
  return NOTIFICATION_EVENTS.find((e) => e.key === key);
}
