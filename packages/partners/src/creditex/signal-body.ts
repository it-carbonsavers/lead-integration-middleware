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
  /** When the stage changed. */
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

export interface PartnerSignalBody {
  crediteX_ref_id: string;
  signal: PartnerSignalCode;
  signal_time: string;
  partner_status: string;
  amount?: number;
  event_date?: string;
  reason?: string;
  remarks?: string;
}

/** The JSON body for one signal, with times in the given (Australian) time zone. */
export function creditexSignalBody(input: PartnerSignalInput, timeZone: string): PartnerSignalBody {
  const body: PartnerSignalBody = {
    crediteX_ref_id: input.refId,
    signal: input.signal,
    signal_time: zonedIsoTime(input.at, timeZone),
    partner_status: input.partnerStatus,
  };
  if (input.amount != null && Number.isFinite(input.amount) && input.amount > 0)
    body.amount = Math.round(input.amount * 100) / 100;
  if (input.eventDate) body.event_date = zonedIsoTime(input.eventDate, timeZone).slice(0, 10);
  const reason = input.reason?.trim();
  if (reason) body.reason = reason;
  const remarks = input.remarks?.trim();
  if (remarks) body.remarks = remarks.slice(0, SIGNAL_REMARKS_MAX);
  return body;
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
