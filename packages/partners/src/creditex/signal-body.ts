/**
 * Status signals for a lead partner (Creditex): one JSON body per signal, telling the partner how
 * a lead it sent us is progressing. The body holds no personal data.
 */

export const PARTNER_SIGNAL_CODES = [
  "LEAD_ACCEPTED",
  "CONTACTED",
  "PROPOSAL_SENT",
  "CLOSED_WON",
  "INSTALLATION_COMPLETED",
  "CLOSED_LOST",
] as const;

export type PartnerSignalCode = (typeof PARTNER_SIGNAL_CODES)[number];

/** The longest remark the partner keeps. */
export const SIGNAL_REMARKS_MAX = 2_000;

export interface PartnerSignalInput {
  /** The partner's reference for the lead (CrediteX_Ref_ID). */
  refId: string;
  signal: PartnerSignalCode;
  /** When the stage changed (ours: the partner gets the send time as signal_time). */
  at: Date;
  /** Our CRM stage name that raised the signal. */
  partnerStatus: string;
  /** AUD including GST; only sent when greater than 0. */
  amount?: number | null;
  /** Date won or installation date. */
  eventDate?: Date | null;
  reason?: string | null;
  remarks?: string | null;
}

/**
 * The body Creditex asked for: always all eight keys, every value text. A field that does not
 * apply is "", and the amount has two decimals ("12500.00").
 */
export interface PartnerSignalBody {
  crediteX_ref_id: string;
  signal: PartnerSignalCode;
  signal_time: string;
  amount: string;
  event_date: string;
  reason: string;
  partner_status: string;
  remarks: string;
}

/** The JSON body for one signal, with times in the given (Australian) time zone. */
export function creditexSignalBody(input: PartnerSignalInput, timeZone: string): PartnerSignalBody {
  const amount =
    input.amount != null && Number.isFinite(input.amount) && input.amount > 0
      ? (Math.round(input.amount * 100) / 100).toFixed(2)
      : "";
  return {
    crediteX_ref_id: input.refId,
    signal: input.signal,
    signal_time: zonedIsoTime(input.at, timeZone),
    amount,
    event_date: input.eventDate ? zonedIsoTime(input.eventDate, timeZone).slice(0, 10) : "",
    reason: plainText(input.reason),
    partner_status: plainText(input.partnerStatus),
    remarks: plainText(input.remarks).slice(0, SIGNAL_REMARKS_MAX),
  };
}

/** Signals whose event_date the partner wants always filled (else the send date). */
const DATED: readonly string[] = ["CLOSED_WON", "INSTALLATION_COMPLETED"];

/**
 * The body as it goes out: signal_time is the time it is sent (the partner ignores a signal older
 * than the last one it received), and a won or installed signal without a date gets the send date.
 */
export function atSendTime(
  payload: PartnerSignalBody,
  sentAt: Date,
  timeZone: string,
): PartnerSignalBody {
  const signalTime = zonedIsoTime(sentAt, timeZone);
  return {
    ...payload,
    signal_time: signalTime,
    event_date:
      payload.event_date || !DATED.includes(payload.signal)
        ? payload.event_date
        : signalTime.slice(0, 10),
  };
}

/** CRM text without emojis (the partner's system does not show them cleanly). */
export function plainText(v: string | null | undefined): string {
  return (v ?? "")
    .replace(/\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u200d|\ufe0f|\u20e3/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The amount, date and reason of a stored body. Reads both the current form (text, "" when none)
 * and the earlier one (amount as a number, fields left out).
 */
export function readSignalBody(payload: unknown): {
  amount: number | null;
  eventDate: string | null;
  reason: string | null;
} {
  const p = (payload ?? {}) as Record<string, unknown>;
  const raw = p["amount"];
  const amount =
    typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : null;
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
  return {
    amount: amount != null && Number.isFinite(amount) ? amount : null,
    eventDate: text(p["event_date"]),
    reason: text(p["reason"]),
  };
}

/** ISO 8601 with seconds and the zone's offset at that moment, e.g. 2026-12-01T10:15:00+11:00. */
export function zonedIsoTime(at: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-AU", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  // "GMT+11:00", or "GMT" when the offset is zero.
  const offset = (parts.timeZoneName ?? "GMT").replace("GMT", "") || "+00:00";
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}
