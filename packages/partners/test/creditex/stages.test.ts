import { describe, expect, it } from "vitest";
import {
  creditexMilestones,
  dealForProduct,
  dueSignals,
  productsInPipeline,
  type Milestone,
  type QueuedSignal,
  type StageDeal,
  type StageOutcome,
} from "../../src/index.js";

const TZ = "Australia/Sydney";
const NOW = new Date("2026-12-20T00:00:00Z");
const at = (iso: string) => new Date(iso);

const deal = (over: Partial<StageDeal> = {}): StageDeal => ({
  dealId: "d1",
  products: ["Heatpump"],
  createdAt: at("2026-12-02T00:00:00Z"),
  stage: "New Deal",
  proposalSentAt: null,
  quoteValue: null,
  sold: false,
  soldAt: null,
  installedAt: null,
  saleValue: null,
  lost: false,
  lostAt: null,
  lostReason: null,
  ...over,
});

const outcome = (over: Partial<StageOutcome> = {}): StageOutcome => ({
  leadStage: "New",
  leadStageChangedAt: null,
  disqualificationReason: null,
  contactedAt: null,
  deal: null,
  ...over,
});

const queued = (
  signal: QueuedSignal["signal"],
  iso: string,
  over: Partial<QueuedSignal> = {},
): QueuedSignal => ({ signal, at: at(iso), amount: null, eventDate: null, reason: null, ...over });

const codes = (ms: { signal: string }[]) => ms.map((m) => m.signal);

describe("productsInPipeline", () => {
  it("reads the product from the pipeline name", () => {
    expect(productsInPipeline("VIC Heat Pumps - Installations")).toEqual(["Heatpump"]);
    expect(productsInPipeline("NSW HP - Sales")).toEqual(["Heatpump"]);
    expect(productsInPipeline("VIC AC - Sales")).toEqual(["Aircon"]);
    expect(productsInPipeline("Air Con Installs")).toEqual(["Aircon"]);
    expect(productsInPipeline("VIC - Solar + Battery Sales")).toEqual(["Solar", "Battery"]);
  });

  it("finds none in a name without a product", () => {
    expect(productsInPipeline("VIC - Assessments")).toEqual([]);
    expect(productsInPipeline("HVAC Service")).toEqual([]);
    expect(productsInPipeline("SHIPPING")).toEqual([]);
    expect(productsInPipeline(null)).toEqual([]);
  });
});

describe("dealForProduct", () => {
  const heat = deal({ dealId: "heat", products: ["Heatpump"] });
  const ac = deal({ dealId: "ac", products: ["Aircon"] });
  const solarBattery = deal({ dealId: "sb", products: ["Solar", "Battery"] });
  const unnamed = deal({ dealId: "unnamed", products: [] });

  it("follows the deal for the Ref ID's product", () => {
    expect(dealForProduct("Heatpump", [ac, heat])?.dealId).toBe("heat");
    expect(dealForProduct("Aircon", [ac, heat])?.dealId).toBe("ac");
  });

  it("shares a Solar + Battery deal between both products", () => {
    expect(dealForProduct("Solar", [solarBattery])?.dealId).toBe("sb");
    expect(dealForProduct("Battery", [solarBattery])?.dealId).toBe("sb");
  });

  it("ignores deals only for other products (an upsell, another Ref ID's deal)", () => {
    expect(dealForProduct("Heatpump", [ac, solarBattery])).toBeNull();
  });

  it("falls back to a deal whose pipeline names no product", () => {
    expect(dealForProduct("Heatpump", [ac, unnamed])?.dealId).toBe("unnamed");
    expect(dealForProduct(null, [ac, unnamed])?.dealId).toBe("unnamed");
  });

  it("picks the furthest along of two deals for one product", () => {
    const sold = deal({ dealId: "sold", sold: true, createdAt: at("2026-12-01T00:00:00Z") });
    const open = deal({ dealId: "open", createdAt: at("2026-12-10T00:00:00Z") });
    expect(dealForProduct("Heatpump", [open, sold])?.dealId).toBe("sold");
    const newer = deal({ dealId: "newer", createdAt: at("2026-12-15T00:00:00Z") });
    expect(dealForProduct("Heatpump", [open, newer])?.dealId).toBe("newer");
  });

  it("prefers a deal with a value over a newer duplicate without one", () => {
    const valued = deal({ dealId: "valued", sold: true, saleValue: 10999, quoteValue: 10999 });
    const empty = deal({ dealId: "empty", sold: true, createdAt: at("2026-12-15T00:00:00Z") });
    expect(dealForProduct("Heatpump", [empty, valued])?.dealId).toBe("valued");
  });
});

describe("creditexMilestones", () => {
  it("reaches nothing for a new lead", () => {
    expect(creditexMilestones(outcome(), NOW)).toEqual([]);
  });

  it("is contacted when the CRM lead first reached a stage past calling", () => {
    const [m] = creditexMilestones(
      outcome({
        contactedAt: at("2026-12-01T03:05:00Z"),
        leadStage: "Qualified [Create Deal]",
      }),
      NOW,
    );
    expect(m).toEqual({
      signal: "CONTACTED",
      at: at("2026-12-01T03:05:00Z"),
      partnerStatus: "Qualified [Create Deal]",
    });
  });

  it("without a contacted stage, is contacted by its deal's proposal or sale", () => {
    const ms = creditexMilestones(
      outcome({
        deal: deal({ proposalSentAt: at("2026-12-04T00:00:00Z"), quoteValue: 9800 }),
      }),
      NOW,
    );
    expect(ms.map((m) => [m.signal, m.at])).toEqual([
      ["CONTACTED", at("2026-12-04T00:00:00Z")],
      ["PROPOSAL_SENT", at("2026-12-04T00:00:00Z")],
    ]);
    // An open deal alone (no proposal, no sale) is not contact.
    expect(creditexMilestones(outcome({ deal: deal() }), NOW)).toEqual([]);
  });

  it("sends its deal's quote, sale value and dates", () => {
    const ms = creditexMilestones(
      outcome({
        contactedAt: at("2026-12-01T03:00:00Z"),
        deal: deal({
          stage: "Installed",
          proposalSentAt: at("2026-12-04T00:00:00Z"),
          quoteValue: 9800,
          sold: true,
          soldAt: at("2026-12-08T00:00:00Z"),
          installedAt: at("2027-01-15T00:00:00Z"),
          saleValue: 9650,
        }),
      }),
      NOW,
    );
    expect(codes(ms)).toEqual([
      "CONTACTED",
      "PROPOSAL_SENT",
      "CLOSED_WON",
      "INSTALLATION_COMPLETED",
    ]);
    expect(ms[1]).toMatchObject({ amount: 9800, partnerStatus: "Installed" });
    expect(ms[2]).toMatchObject({ amount: 9650, eventDate: at("2026-12-08T00:00:00Z") });
    expect(ms[3]).toMatchObject({ amount: 9650, eventDate: at("2027-01-15T00:00:00Z") });
  });

  it("is lost with its deal's reason, else the deal's stage", () => {
    const withReason = creditexMilestones(
      outcome({
        deal: deal({
          stage: "Lost Customer",
          lost: true,
          lostAt: at("2026-12-03T00:00:00Z"),
          lostReason: "Chose another provider",
        }),
      }),
      NOW,
    );
    expect(withReason).toEqual([
      {
        signal: "CLOSED_LOST",
        at: at("2026-12-03T00:00:00Z"),
        partnerStatus: "Lost Customer",
        reason: "Chose another provider",
      },
    ]);
    const stageOnly = creditexMilestones(
      outcome({
        deal: deal({ stage: "Customer Cancelled", lost: true, lostAt: at("2026-12-03T00:00:00Z") }),
      }),
      NOW,
    );
    expect(stageOnly[0]!.reason).toBe("Customer Cancelled");
  });

  it("without a deal, is lost when the CRM lead is disqualified or lost", () => {
    const [m] = creditexMilestones(
      outcome({
        leadStage: "Disqualified",
        leadStageChangedAt: at("2026-12-02T00:00:00Z"),
        disqualificationReason: "Renting",
      }),
      NOW,
    );
    expect(m).toMatchObject({
      signal: "CLOSED_LOST",
      reason: "Renting",
      partnerStatus: "Disqualified",
    });
    const [lost] = creditexMilestones(outcome({ leadStage: "Lost" }), NOW);
    expect(lost).toMatchObject({ signal: "CLOSED_LOST", reason: "Lost" });
  });

  it("with a deal, follows the deal even when the CRM lead is disqualified", () => {
    const open = creditexMilestones(
      outcome({
        leadStage: "Disqualified",
        deal: deal({ proposalSentAt: at("2026-12-04T00:00:00Z") }),
      }),
      NOW,
    );
    expect(codes(open)).toEqual(["CONTACTED", "PROPOSAL_SENT"]);
  });
});

describe("dueSignals", () => {
  const contacted: Milestone = {
    signal: "CONTACTED",
    at: at("2026-12-01T03:05:00Z"),
    partnerStatus: "Connected",
  };
  const proposal: Milestone = {
    signal: "PROPOSAL_SENT",
    at: at("2026-12-04T00:00:00Z"),
    partnerStatus: "Proposal Sent",
    amount: 9800,
  };
  const won: Milestone = {
    signal: "CLOSED_WON",
    at: at("2026-12-08T00:00:00Z"),
    partnerStatus: "Won",
    amount: 9500,
    eventDate: at("2026-12-08T00:00:00Z"),
  };
  const installed: Milestone = {
    signal: "INSTALLATION_COMPLETED",
    at: at("2027-01-15T00:00:00Z"),
    partnerStatus: "Installed",
    amount: 9650,
    eventDate: at("2027-01-15T00:00:00Z"),
  };
  const accepted = queued("LEAD_ACCEPTED", "2026-12-01T02:20:00Z");

  it("queues every milestone not sent yet, oldest first", () => {
    const due = dueSignals([won, contacted, proposal], [accepted], NOW, TZ);
    expect(codes(due)).toEqual(["CONTACTED", "PROPOSAL_SENT", "CLOSED_WON"]);
    expect(due.every((d) => d.kind === "new" && !d.older)).toBe(true);
  });

  it("queues nothing when everything was sent with the same details", () => {
    const sent = [
      accepted,
      queued("CONTACTED", "2026-12-01T03:05:00Z"),
      queued("PROPOSAL_SENT", "2026-12-04T00:00:00Z", { amount: 9800 }),
    ];
    expect(dueSignals([contacted, proposal], sent, NOW, TZ)).toEqual([]);
  });

  it("sends a change to the latest stage again, timed now, naming what changed", () => {
    const sent = [
      accepted,
      queued("CLOSED_WON", "2026-12-08T00:00:00Z", { amount: 9000, eventDate: "2026-12-07" }),
    ];
    const [d] = dueSignals([won], sent, NOW, TZ);
    expect(d).toMatchObject({
      signal: "CLOSED_WON",
      kind: "update",
      amount: 9500,
      changed: ["amount", "date won"],
    });
    expect(d!.at).toEqual(NOW);
  });

  it("does not send a change to an earlier stage", () => {
    const sent = [
      accepted,
      queued("PROPOSAL_SENT", "2026-12-04T00:00:00Z", { amount: 9000 }),
      queued("CLOSED_WON", "2026-12-08T00:00:00Z", { amount: 9500, eventDate: "2026-12-08" }),
    ];
    expect(dueSignals([proposal, won], sent, NOW, TZ)).toEqual([]);
  });

  it("does not send a change when a later stage goes out in the same run", () => {
    const sent = [accepted, queued("PROPOSAL_SENT", "2026-12-04T00:00:00Z", { amount: 9000 })];
    expect(codes(dueSignals([proposal, won], sent, NOW, TZ))).toEqual(["CLOSED_WON"]);
  });

  it("does not send a stage found late behind one already sent (it would move the stage back)", () => {
    const sent = [
      accepted,
      queued("CLOSED_WON", "2026-12-08T00:00:00Z", { amount: 9500, eventDate: "2026-12-08" }),
    ];
    expect(dueSignals([contacted, proposal, won], sent, NOW, TZ)).toEqual([]);
  });

  it("after a loss, sends only stages that came after it", () => {
    const sent = [accepted, queued("CLOSED_LOST", "2026-12-05T00:00:00Z", { reason: "Price" })];
    const lost: Milestone = {
      signal: "CLOSED_LOST",
      at: at("2026-12-05T00:00:00Z"),
      partnerStatus: "Lost",
      reason: "Price",
    };
    expect(dueSignals([contacted, lost], sent, NOW, TZ)).toEqual([]);
  });

  it("sends the current stage again on request, now", () => {
    const sent = [
      accepted,
      queued("CLOSED_WON", "2026-12-08T00:00:00Z", { amount: 9500, eventDate: "2026-12-08" }),
    ];
    expect(dueSignals([proposal, won], sent, NOW, TZ, true)).toEqual([
      expect.objectContaining({ signal: "CLOSED_WON", kind: "resent", at: NOW, amount: 9500 }),
    ]);
  });

  it("does not count a missing amount or date as a change", () => {
    const sent = [
      accepted,
      queued("CLOSED_WON", "2026-12-08T00:00:00Z", { amount: 9500, eventDate: "2026-12-08" }),
    ];
    expect(dueSignals([{ ...won, amount: null, eventDate: null }], sent, NOW, TZ)).toEqual([]);
  });

  it("after installation, only sends changes to the installation", () => {
    const sent = [
      accepted,
      queued("INSTALLATION_COMPLETED", "2027-01-15T00:00:00Z", {
        amount: 9650,
        eventDate: "2027-01-15",
      }),
    ];
    const lostLater: Milestone = {
      signal: "CLOSED_LOST",
      at: at("2027-02-01T00:00:00Z"),
      partnerStatus: "Lost",
      reason: "Cancelled",
    };
    expect(dueSignals([contacted, lostLater], sent, NOW, TZ)).toEqual([]);
    const changed = dueSignals(
      [{ ...installed, eventDate: at("2027-01-20T00:00:00Z") }],
      sent,
      NOW,
      TZ,
    );
    expect(changed).toMatchObject([
      { signal: "INSTALLATION_COMPLETED", kind: "update", changed: ["installation date"] },
    ]);
  });

  it("does not move the stage back when an earlier stage's date is set after the sale", () => {
    const sent = [
      accepted,
      queued("PROPOSAL_SENT", "2026-12-04T00:00:00Z", { amount: 9800 }),
      queued("CLOSED_WON", "2026-12-08T00:00:00Z", { amount: 9500, eventDate: "2026-12-08" }),
    ];
    const laterProposal = { ...proposal, at: at("2026-12-19T00:00:00Z"), amount: 10000 };
    expect(dueSignals([laterProposal, won], sent, NOW, TZ)).toEqual([]);
  });

  it("does not send a stage first found after the lead moved past it, dated later", () => {
    const noticedContact: Milestone = { ...contacted, at: NOW, estimated: true };
    expect(codes(dueSignals([won, noticedContact], [accepted], NOW, TZ))).toEqual(["CLOSED_WON"]);
  });

  it("sends stages with the same time in stage order", () => {
    const same = at("2026-12-05T00:00:00Z");
    const due = dueSignals(
      [
        { ...proposal, at: same },
        { ...contacted, at: same },
      ],
      [accepted],
      NOW,
      TZ,
    );
    expect(codes(due)).toEqual(["CONTACTED", "PROPOSAL_SENT"]);
  });

  it("moves backwards: lost after a proposal is a new signal", () => {
    const sent = [accepted, queued("PROPOSAL_SENT", "2026-12-04T00:00:00Z", { amount: 9800 })];
    const lost: Milestone = {
      signal: "CLOSED_LOST",
      at: at("2026-12-10T00:00:00Z"),
      partnerStatus: "Lost Customer",
      reason: "Too expensive",
    };
    expect(codes(dueSignals([proposal, lost], sent, NOW, TZ))).toEqual(["CLOSED_LOST"]);
  });

  it("resends the furthest stage, now, when a lost lead is revived", () => {
    const sent = [
      accepted,
      queued("CONTACTED", "2026-12-01T03:05:00Z"),
      queued("PROPOSAL_SENT", "2026-12-04T00:00:00Z", { amount: 9800 }),
      queued("CLOSED_LOST", "2026-12-10T00:00:00Z", { reason: "Too expensive" }),
    ];
    const due = dueSignals([contacted, proposal], sent, NOW, TZ);
    expect(due).toMatchObject([{ signal: "PROPOSAL_SENT", kind: "reopened", amount: 9800 }]);
    expect(due[0]!.at).toEqual(NOW);
  });

  it("sends a stage entered again with its new time, but not a time it only estimated", () => {
    const sent = [
      accepted,
      queued("CLOSED_LOST", "2026-12-10T00:00:00Z", { reason: "Too expensive" }),
      queued("PROPOSAL_SENT", "2026-12-15T00:00:00Z", { amount: 9800 }),
    ];
    const lostAgain: Milestone = {
      signal: "CLOSED_LOST",
      at: at("2026-12-18T00:00:00Z"),
      partnerStatus: "Lost Customer",
      reason: "Too expensive",
    };
    expect(dueSignals([lostAgain], sent, NOW, TZ)).toMatchObject([
      { signal: "CLOSED_LOST", kind: "reentered" },
    ]);
    expect(dueSignals([{ ...lostAgain, estimated: true }], sent, NOW, TZ)).toEqual([]);
  });
});

describe("a proposal and a sale on the same day", () => {
  // Proposal sent date 15 Dec (the start of the day in Sydney); sold at 9:14 am that day.
  const sameDay = outcome({
    contactedAt: at("2026-12-13T23:00:00Z"),
    deal: deal({
      proposalSentAt: at("2026-12-14T13:00:00Z"),
      quoteValue: 4879,
      sold: true,
      soldAt: at("2026-12-14T22:14:55Z"),
      saleValue: 4879,
    }),
  });

  it("sends the proposal, then the sale", () => {
    expect(codes(dueSignals(creditexMilestones(sameDay, NOW), [], NOW, TZ))).toEqual([
      "CONTACTED",
      "PROPOSAL_SENT",
      "CLOSED_WON",
    ]);
  });

  it("does not send a proposal missed before the sale went out", () => {
    const due = dueSignals(
      creditexMilestones(sameDay, NOW),
      [
        queued("CONTACTED", "2026-12-13T23:00:00Z"),
        queued("CLOSED_WON", "2026-12-14T22:14:55Z", { amount: 4879, eventDate: "2026-12-15" }),
      ],
      NOW,
      TZ,
    );
    expect(due).toEqual([]);
  });
});

describe("stage order", () => {
  it("never times a later stage before an earlier one", () => {
    // Sold at 9:14 am; the installation date (a date) reads as midnight that day.
    const ms = creditexMilestones(
      outcome({
        contactedAt: at("2026-12-13T23:00:00Z"),
        deal: deal({
          sold: true,
          soldAt: at("2026-12-14T22:14:55Z"),
          saleValue: 4879,
          installedAt: at("2026-12-14T13:00:00Z"),
        }),
      }),
      NOW,
    );
    const installed = ms.find((m) => m.signal === "INSTALLATION_COMPLETED")!;
    expect(installed.at).toEqual(at("2026-12-14T22:14:55Z"));
    // The installation date sent is unchanged.
    expect(installed.eventDate).toEqual(at("2026-12-14T13:00:00Z"));
  });

  it("sends an amount change for the furthest stage sent, even if a lower one has a later time", () => {
    // Contacted was sent at 9:41; the proposal, found later, was sent timed at midnight.
    const due = dueSignals(
      creditexMilestones(
        outcome({
          contactedAt: at("2026-12-14T22:41:03Z"),
          deal: deal({ proposalSentAt: at("2026-12-14T13:00:00Z"), quoteValue: 12000 }),
        }),
        NOW,
      ),
      [
        queued("PROPOSAL_SENT", "2026-12-14T13:00:00Z", { amount: 11999 }),
        queued("CONTACTED", "2026-12-14T22:41:03Z"),
      ],
      NOW,
      TZ,
    );
    expect(due).toEqual([
      expect.objectContaining({
        signal: "PROPOSAL_SENT",
        kind: "update",
        amount: 12000,
        changed: ["amount"],
        at: NOW,
      }),
    ]);
  });
});

describe("contacted and a proposal on the same day", () => {
  it("keeps the Lead's exact stage time and times the proposal after it", () => {
    // Qualified at 9:41 am Sydney; the proposal date (15 Dec) reads as midnight that day.
    const ms = creditexMilestones(
      outcome({
        contactedAt: at("2026-12-14T22:41:03Z"),
        deal: deal({ proposalSentAt: at("2026-12-14T13:00:00Z"), quoteValue: 11999 }),
      }),
      NOW,
      TZ,
    );
    expect(ms.map((m) => [m.signal, m.at])).toEqual([
      ["CONTACTED", at("2026-12-14T22:41:03Z")],
      ["PROPOSAL_SENT", at("2026-12-14T22:41:03Z")],
    ]);
  });

  it("takes a proposal from an earlier day as the contact time", () => {
    const ms = creditexMilestones(
      outcome({
        contactedAt: at("2026-12-09T23:00:00Z"),
        deal: deal({ proposalSentAt: at("2026-12-03T13:00:00Z") }),
      }),
      NOW,
      TZ,
    );
    expect(ms.map((m) => [m.signal, m.at])).toEqual([
      ["CONTACTED", at("2026-12-03T13:00:00Z")],
      ["PROPOSAL_SENT", at("2026-12-03T13:00:00Z")],
    ]);
  });
});

describe("contacted stage name", () => {
  it("never sends a calling stage (voicemail) as the stage name", () => {
    const ms = creditexMilestones(
      outcome({
        leadStage: "Connected/Voicemail",
        deal: deal({ proposalSentAt: at("2026-12-03T13:00:00Z") }),
      }),
      NOW,
      TZ,
    );
    expect(ms.find((m) => m.signal === "CONTACTED")?.partnerStatus).toBe("Contacted");
  });

  it("sends the Lead stage once the customer was spoken to", () => {
    const ms = creditexMilestones(
      outcome({ leadStage: "Qualified [Create Deal]", contactedAt: at("2026-12-03T23:00:00Z") }),
      NOW,
      TZ,
    );
    expect(ms.find((m) => m.signal === "CONTACTED")?.partnerStatus).toBe("Qualified [Create Deal]");
  });
});
