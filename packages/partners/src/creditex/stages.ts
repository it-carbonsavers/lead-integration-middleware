/**
 * Which status signals a Creditex lead has earned, from what the outcome sync read back from the
 * CRM, and which of them still need to be sent.
 *
 * Each Ref ID follows the deal for its own product (see dealForProduct).
 *
 * Milestones (each with the time the stage changed, never the time we noticed; the partner gets
 * the time each signal is sent, see signal-sender.ts, and this time only orders them):
 *   CONTACTED               the CRM lead first reached a stage where the team spoke to the
 *                           customer (Requested Call Back, Qualified, Disqualified), else the
 *                           Ref ID's deal reached a proposal or a sale
 *   PROPOSAL_SENT           the deal's proposal sent date, else when it entered a "Proposal Sent"
 *                           stage (amount: the quote)
 *   CLOSED_WON              the deal is sold (amount: the sale value; event date: the sale date)
 *   INSTALLATION_COMPLETED  the deal's installation date (amount: the sale value)
 *   CLOSED_LOST             the deal fell through, or (no deal) the CRM lead was disqualified
 *
 * Sending rules (the partner keeps the stage of the newest signal it received):
 *   - every milestone not sent yet, oldest first, unless it would move the partner's stage back:
 *     it is behind a stage already sent, or behind the lead's current stage and dated after it;
 *   - the latest stage sent, with a changed amount, date or reason: sent again, timed when the
 *     change was noticed (an earlier stage's change is not sent: it would move the stage back);
 *   - the lead's current stage entered again later (lost, revived, lost again): sent again with the
 *     new time, when the CRM has that time;
 *   - a lead revived after CLOSED_LOST: its furthest current milestone is sent again, now;
 *   - after INSTALLATION_COMPLETED, only changes to INSTALLATION_COMPLETED.
 */

import {
  PARTNER_SIGNAL_CODES,
  type PartnerSignalCode,
  type PartnerSignalInput,
} from "./signal-body.js";

/** A deal, as the outcome sync stored it (one lead_deals row). */
export interface StageDeal {
  dealId: string;
  /** Products the deal is for (from its pipeline name); empty when the name names none. */
  products: string[];
  createdAt: Date | null;
  stage: string | null;
  proposalSentAt: Date | null;
  quoteValue: number | null;
  sold: boolean;
  soldAt: Date | null;
  installedAt: Date | null;
  saleValue: number | null;
  lost: boolean;
  lostAt: Date | null;
  lostReason: string | null;
}

/** What the outcome sync knows about one Ref ID: its CRM lead, and the deal it follows. */
export interface StageOutcome {
  leadStage: string | null;
  leadStageChangedAt: Date | null;
  disqualificationReason: string | null;
  /** When the team first spoke to the customer (null: not yet, only calling). */
  contactedAt: Date | null;
  /** The deal for the Ref ID's product (see dealForProduct), if there is one. */
  deal: StageDeal | null;
}

/** A stage the lead has reached, ready to become a signal. */
export type Milestone = Omit<PartnerSignalInput, "refId" | "remarks"> & {
  /** `at` is not the CRM's own time for this stage: when we noticed it, or moved to keep stage order. */
  estimated?: boolean;
};

/** A signal already queued for the lead (sent, waiting or failed). */
export interface QueuedSignal {
  signal: PartnerSignalCode;
  at: Date;
  amount: number | null;
  eventDate: string | null;
  reason: string | null;
}

/** A signal to queue now. */
export interface DueSignal extends Milestone {
  /** resent: the current stage sent again on request (staff). */
  kind: "new" | "update" | "reentered" | "reopened" | "resent";
  /** For an update: what changed ("amount", "date won", "installation date", "reason"). */
  changed?: string[];
  /** Older than the latest signal already queued: the partner may ignore it. */
  older: boolean;
}

/** CRM lead stages of calling, before the customer was spoken to. */
const CALLING = /\battempt|voicemail|^\s*new\b/i;
/** CRM lead stages where the customer did not go ahead. */
const LEAD_LOST = /disqualif|unqualif|\blost\b/i;
/** What event_date means for each signal that has one. */
const EVENT_DATE_NAME: Partial<Record<PartnerSignalCode, string>> = {
  CLOSED_WON: "date won",
  INSTALLATION_COMPLETED: "installation date",
};
/** How far along each stage is, for a lead revived after CLOSED_LOST. */
const RANK: Partial<Record<PartnerSignalCode, number>> = {
  CONTACTED: 1,
  PROPOSAL_SENT: 2,
  CLOSED_WON: 3,
  INSTALLATION_COMPLETED: 4,
};

/**
 * The milestones the Ref ID has reached. `now` stands in for a stage time the CRM does not have.
 * Contacted comes from the CRM lead, shared by every Ref ID of a submission. Proposal, won,
 * installed and lost come from the Ref ID's own deal; a Ref ID with no deal is lost when the CRM
 * lead is disqualified or lost.
 */
export function creditexMilestones(
  o: StageOutcome,
  now: Date,
  timeZone = "Australia/Sydney",
): Milestone[] {
  const out: Milestone[] = [];
  const d = o.deal;
  // Spoken to: the CRM lead reached a stage past calling, or the deal has a proposal or sale
  // (whichever came first: a proposal cannot come before the customer was spoken to). A proposal
  // or sale date on the same day as the Lead's stage time does not beat it: such a date is only a
  // day (read as midnight), while the stage time is exact. The later stages then follow it.
  const proof = earliestOf([d?.proposalSentAt, d?.sold ? d.soldAt : null]);
  const day = (x: Date) => new Intl.DateTimeFormat("en-CA", { timeZone }).format(x);
  const reached =
    o.contactedAt && proof && proof < o.contactedAt && day(proof) === day(o.contactedAt)
      ? o.contactedAt
      : earliestOf([o.contactedAt, proof]);
  if (reached) {
    out.push({
      signal: "CONTACTED",
      at: reached,
      // The Lead stage when it shows the customer was spoken to (never a calling stage).
      partnerStatus: o.leadStage && !CALLING.test(o.leadStage) ? o.leadStage : "Contacted",
    });
  }
  if (!d) {
    if (o.leadStage && LEAD_LOST.test(o.leadStage)) {
      out.push({
        signal: "CLOSED_LOST",
        at: o.leadStageChangedAt ?? now,
        ...(o.leadStageChangedAt ? {} : { estimated: true }),
        partnerStatus: o.leadStage,
        reason: o.disqualificationReason ?? o.leadStage,
      });
    }
    return sortMilestones(out);
  }
  const dealStatus = d.stage ?? "Deal";
  if (d.proposalSentAt) {
    out.push({
      signal: "PROPOSAL_SENT",
      at: d.proposalSentAt,
      partnerStatus: dealStatus,
      amount: d.quoteValue,
    });
  }
  if (d.sold) {
    out.push({
      signal: "CLOSED_WON",
      at: d.soldAt ?? now,
      ...(d.soldAt ? {} : { estimated: true }),
      partnerStatus: dealStatus,
      amount: d.saleValue,
      eventDate: d.soldAt,
    });
    if (d.installedAt) {
      out.push({
        signal: "INSTALLATION_COMPLETED",
        at: d.installedAt,
        partnerStatus: dealStatus,
        amount: d.saleValue,
        eventDate: d.installedAt,
      });
    }
  } else if (d.lost) {
    out.push({
      signal: "CLOSED_LOST",
      at: d.lostAt ?? now,
      ...(d.lostAt ? {} : { estimated: true }),
      partnerStatus: dealStatus,
      reason: d.lostReason ?? d.stage,
    });
  }
  return sortMilestones(inStageOrder(out));
}

/**
 * A later stage is never timed before an earlier one: a date-only field (a proposal or installation
 * date) reads as the start of its day, which can fall before a stage timed later that day.
 */
function inStageOrder(ms: Milestone[]): Milestone[] {
  let floor: Date | null = null;
  for (const m of ms
    .filter((x) => RANK[x.signal])
    .sort((a, b) => RANK[a.signal]! - RANK[b.signal]!)) {
    // Moved, the time is not the CRM's own: not a reason to treat the stage as entered again.
    if (floor && m.at < floor) Object.assign(m, { at: floor, estimated: true });
    floor = m.at;
  }
  return ms;
}

const earliestOf = (dates: (Date | null | undefined)[]): Date | null =>
  dates.reduce<Date | null>((a, d) => (d && (!a || d < a) ? d : a), null);

const sortMilestones = (ms: Milestone[]) =>
  ms.sort((a, b) => a.at.getTime() - b.at.getTime() || order(a.signal) - order(b.signal));

/** How far a deal has gone, for picking between deals of one product: sold first, lost last. */
const dealRank = (d: StageDeal) => (d.sold ? 0 : d.lost ? 3 : d.proposalSentAt ? 1 : 2);
/** Whether the deal has a value: a copy or duplicate without one is the weaker choice. */
const hasValue = (d: StageDeal) => ((d.saleValue ?? d.quoteValue ?? 0) > 0 ? 0 : 1);
const bestDeal = (deals: StageDeal[]): StageDeal | null =>
  [...deals].sort(
    (a, b) =>
      dealRank(a) - dealRank(b) ||
      hasValue(a) - hasValue(b) ||
      (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0),
  )[0] ?? null;

/**
 * The deal a Ref ID follows: the deal for its product (the furthest along, if several). When
 * none is for its product, a deal whose pipeline names no product stands in (the furthest along).
 * Deals only for other products (another Ref ID's, or an upsell) are not followed.
 */
export function dealForProduct(product: string | null, deals: StageDeal[]): StageDeal | null {
  const own = product
    ? deals.filter((d) => d.products.some((p) => p.toLowerCase() === product.toLowerCase()))
    : [];
  if (own.length) return bestDeal(own);
  return bestDeal(deals.filter((d) => d.products.length === 0));
}

/** The signals to queue now, oldest first, given what was queued before. */
export function dueSignals(
  milestones: Milestone[],
  queued: QueuedSignal[],
  now: Date,
  timeZone: string,
  /** Staff asked to send the current stage again: it is sent now, when nothing else is due. */
  resendCurrent = false,
): DueSignal[] {
  const byTime = [...queued].sort((a, b) => a.at.getTime() - b.at.getTime());
  const latest = byTime.at(-1);
  // The partner's stage now: lost if that was sent last, else the furthest stage sent. Not simply
  // the latest time: a stage found late can be sent with an earlier time than one before it.
  const sentStage =
    latest?.signal === "CLOSED_LOST"
      ? latest
      : (byTime
          .filter((q) => RANK[q.signal])
          .sort((a, b) => RANK[a.signal]! - RANK[b.signal]! || a.at.getTime() - b.at.getTime())
          .at(-1) ?? latest);
  const lastOf = (code: PartnerSignalCode) => byTime.filter((q) => q.signal === code).at(-1);
  const day = (d: Date | null | undefined) =>
    d ? new Intl.DateTimeFormat("en-CA", { timeZone }).format(d) : null;
  const amount = (v: number | null | undefined) =>
    v != null && v > 0 ? Math.round(v * 100) / 100 : null;

  // The lead's current stage: lost, else the furthest one reached.
  const current =
    milestones.find((m) => m.signal === "CLOSED_LOST") ??
    milestones.filter((m) => RANK[m.signal]).sort((a, b) => RANK[b.signal]! - RANK[a.signal]!)[0];
  // An earlier stage dated after the current one (e.g. a proposal date set after the sale).
  const behind = (m: Milestone) =>
    !!current && m.signal !== current.signal && m.at.getTime() > current.at.getTime();
  // Behind a stage already sent: sent now, it would move the partner's stage back (a stage found
  // late, e.g. Contacted after the proposal was sent). After a loss, only what came after it.
  const passed = (m: Milestone) =>
    !!sentStage &&
    (sentStage.signal === "CLOSED_LOST"
      ? m.signal !== "CLOSED_LOST" && m.at.getTime() <= sentStage.at.getTime()
      : !!RANK[sentStage.signal] &&
        (RANK[m.signal] ?? 0) < RANK[sentStage.signal]! &&
        m.signal !== "CLOSED_LOST");

  const installed = byTime.some((q) => q.signal === "INSTALLATION_COMPLETED");
  const due: DueSignal[] = [];
  const updates: { m: Milestone; changed: string[] }[] = [];
  for (const m of milestones) {
    if (installed && m.signal !== "INSTALLATION_COMPLETED") continue;
    const last = lastOf(m.signal);
    const older = !!latest && m.at.getTime() < latest.at.getTime();
    if (!last) {
      if (!behind(m) && !passed(m)) due.push({ ...m, kind: "new", older });
      continue;
    }
    // Entered again: the current stage, queued before another one, now with a newer time.
    const movedOn = byTime.some((q) => q.signal !== m.signal && q.at.getTime() > last.at.getTime());
    const reentered = m.signal === current?.signal && movedOn && !m.estimated && m.at > last.at;
    if (reentered) {
      due.push({ ...m, kind: "reentered", older: false });
      continue;
    }
    // No amount or date now is not a change (the partner keeps the one it has).
    const changed = [
      amount(m.amount) != null && amount(m.amount) !== last.amount ? "amount" : null,
      m.eventDate && day(m.eventDate) !== last.eventDate ? EVENT_DATE_NAME[m.signal] : null,
      (m.reason?.trim() || null) !== last.reason ? "reason" : null,
    ].filter((f): f is string => !!f);
    if (changed.length) updates.push({ m, changed });
  }

  // A changed amount, date or reason is sent only for the latest stage, as a new signal timed when
  // it was noticed: the same code keeps the partner's stage. An earlier stage's change is not
  // sent (with a newer time it would move the partner's stage back).
  const newerDue = due.some((d) => latest && d.at.getTime() > latest.at.getTime());
  for (const u of updates) {
    if (u.m.signal === sentStage?.signal && !newerDue)
      due.push({ ...u.m, at: now, kind: "update", changed: u.changed, older: false });
  }

  // Revived after CLOSED_LOST, with no newer stage to show it: resend the furthest stage, now.
  const lostNow = milestones.some((m) => m.signal === "CLOSED_LOST");
  if (latest?.signal === "CLOSED_LOST" && !lostNow && !newerDue) {
    const furthest = milestones
      .filter((m) => RANK[m.signal])
      .sort((a, b) => RANK[b.signal]! - RANK[a.signal]!)[0];
    if (furthest) due.push({ ...furthest, at: now, kind: "reopened", older: false });
  }
  if (resendCurrent && !due.length && current && lastOf(current.signal))
    due.push({ ...current, at: now, kind: "resent", older: false });
  return due.sort((a, b) => a.at.getTime() - b.at.getTime() || order(a.signal) - order(b.signal));
}

/** Signals with the same time go in stage order. */
const order = (code: PartnerSignalCode) => PARTNER_SIGNAL_CODES.indexOf(code);
