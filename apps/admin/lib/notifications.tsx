"use client";

import {
  AlertOctagon,
  BarChart3,
  FileAudio,
  KeyRound,
  Lock,
  PlugZap,
  RefreshCw,
  Send,
  ServerCrash,
  TrendingDown,
  UserPlus,
  type LucideIcon,
} from "lucide-react";
import { cx } from "@/components/ui";

export interface NotificationItem {
  id: string;
  event: string;
  title: string;
  body: string;
  link: string | null;
  created_at: string;
  read_at: string | null;
}

export interface NotificationPage {
  items: NotificationItem[];
  total: number;
  unread: number;
}

/** Fired after notifications are marked read elsewhere, so the bell refreshes its count. */
export const NOTIFICATIONS_CHANGED = "lim:notifications-changed";

export type Severity = "urgent" | "warning" | "info";

const KIND: Record<string, { icon: LucideIcon; severity: Severity }> = {
  "api_key.expiring": { icon: KeyRound, severity: "warning" },
  "api_key.expired": { icon: KeyRound, severity: "urgent" },
  "source.no_key": { icon: KeyRound, severity: "urgent" },
  "api_key.issued": { icon: KeyRound, severity: "info" },
  "api_key.revoked": { icon: KeyRound, severity: "info" },
  "account.locked": { icon: Lock, severity: "warning" },
  "user.created": { icon: UserPlus, severity: "info" },
  "user.roles_changed": { icon: UserPlus, severity: "info" },
  "delivery.failed": { icon: Send, severity: "urgent" },
  "delivery.destination_down": { icon: PlugZap, severity: "urgent" },
  "sync.failed": { icon: RefreshCw, severity: "warning" },
  "worker.down": { icon: ServerCrash, severity: "urgent" },
  "recording.unmatched": { icon: FileAudio, severity: "warning" },
  "recording.sftp_failed": { icon: FileAudio, severity: "urgent" },
  "consent.overdue": { icon: FileAudio, severity: "warning" },
  "source.quiet": { icon: TrendingDown, severity: "warning" },
  "source.rejections": { icon: AlertOctagon, severity: "warning" },
  "summary.daily": { icon: BarChart3, severity: "info" },
  "summary.weekly": { icon: BarChart3, severity: "info" },
};

export const NOTIFICATION_GROUPS = [
  "Keys and access",
  "Lead delivery",
  "Sync and system health",
  "Consent recordings",
  "Lead sources",
  "Summaries",
];

const TONE: Record<Severity, string> = {
  urgent: "bg-red-50 text-red-600 ring-red-100",
  warning: "bg-amber-50 text-amber-600 ring-amber-100",
  info: "bg-slate-100 text-slate-500 ring-slate-200",
};

export const kindOf = (event: string) =>
  KIND[event] ?? { icon: BarChart3, severity: "info" as const };

/** Round icon coloured by how urgent the notification is. */
export function NotificationIcon({ event, size = "md" }: { event: string; size?: "sm" | "md" }) {
  const k = kindOf(event);
  return (
    <span
      className={cx(
        "flex shrink-0 items-center justify-center rounded-full ring-1",
        TONE[k.severity],
        size === "sm" ? "h-8 w-8" : "h-9 w-9",
      )}
      aria-hidden
    >
      <k.icon className="h-4 w-4" />
    </span>
  );
}
