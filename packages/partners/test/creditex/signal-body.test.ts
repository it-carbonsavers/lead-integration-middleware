import { describe, expect, it } from "vitest";
import {
  creditexSignalBody,
  readSignalBody,
  SIGNAL_REMARKS_MAX,
  zonedIsoTime,
} from "../../src/index.js";

const TZ = "Australia/Sydney";

describe("zonedIsoTime", () => {
  it("writes Sydney summer time with seconds and +11:00", () => {
    expect(zonedIsoTime(new Date("2026-11-30T23:15:00Z"), TZ)).toBe("2026-12-01T10:15:00+11:00");
  });

  it("writes Sydney winter time with +10:00", () => {
    expect(zonedIsoTime(new Date("2026-07-01T02:05:09Z"), TZ)).toBe("2026-07-01T12:05:09+10:00");
  });

  it("writes midnight as 00, not 24", () => {
    expect(zonedIsoTime(new Date("2026-12-01T13:00:00Z"), TZ)).toBe("2026-12-02T00:00:00+11:00");
  });

  it("writes a zero offset as +00:00", () => {
    expect(zonedIsoTime(new Date("2026-12-01T10:15:00Z"), "UTC")).toBe("2026-12-01T10:15:00+00:00");
  });
});

describe("creditexSignalBody", () => {
  const at = new Date("2026-12-07T13:30:00Z"); // 8 Dec, 00:30 in Sydney

  it("builds a LEAD_ACCEPTED body with every field, unused ones empty", () => {
    expect(
      creditexSignalBody(
        { refId: "CX-123456", signal: "LEAD_ACCEPTED", at, partnerStatus: "Lead created" },
        TZ,
      ),
    ).toEqual({
      crediteX_ref_id: "CX-123456",
      signal: "LEAD_ACCEPTED",
      signal_time: "2026-12-08T00:30:00+11:00",
      amount: "",
      event_date: "",
      reason: "",
      partner_status: "Lead created",
      remarks: "",
    });
  });

  it("rounds the amount to cents and dates the event in local time", () => {
    const body = creditexSignalBody(
      {
        refId: "CX-123456",
        signal: "CLOSED_WON",
        at,
        partnerStatus: "Won",
        amount: 9500.456,
        eventDate: at,
      },
      TZ,
    );
    expect(body.amount).toBe("9500.46");
    expect(body.event_date).toBe("2026-12-08");
  });

  it("sends a whole amount with two decimals", () => {
    const body = creditexSignalBody(
      { refId: "CX-1", signal: "PROPOSAL_SENT", at, partnerStatus: "Quote sent", amount: 12500 },
      TZ,
    );
    expect(body.amount).toBe("12500.00");
  });

  it("sends a zero or missing amount and blank text as empty", () => {
    const body = creditexSignalBody(
      {
        refId: "CX-123457",
        signal: "CLOSED_LOST",
        at,
        partnerStatus: "Lost",
        amount: 0,
        reason: "  ",
        remarks: null,
      },
      TZ,
    );
    expect(body.amount).toBe("");
    expect(body.reason).toBe("");
    expect(body.remarks).toBe("");
  });

  it("cuts remarks to the length the partner keeps", () => {
    const body = creditexSignalBody(
      {
        refId: "CX-1",
        signal: "CONTACTED",
        at,
        partnerStatus: "Contact made",
        remarks: "x".repeat(2_500),
      },
      TZ,
    );
    expect(body.remarks).toHaveLength(SIGNAL_REMARKS_MAX);
  });
});

describe("plain text", () => {
  it("drops emojis from stage names, reasons and remarks", () => {
    const b = creditexSignalBody(
      {
        refId: "CX-1",
        signal: "CLOSED_LOST",
        at: new Date("2026-12-01T00:00:00Z"),
        partnerStatus: "Installation Completed 👷🏽‍♂️✅",
        reason: "Lost Customer❌❌",
        remarks: "COMPLETED SALE ✅✅ ",
      },
      "Australia/Sydney",
    );
    expect([b.partner_status, b.reason, b.remarks]).toEqual([
      "Installation Completed",
      "Lost Customer",
      "COMPLETED SALE",
    ]);
  });
});

describe("readSignalBody", () => {
  it("reads the current body, with empty fields as none", () => {
    expect(readSignalBody({ amount: "12500.00", event_date: "2026-12-08", reason: "" })).toEqual({
      amount: 12500,
      eventDate: "2026-12-08",
      reason: null,
    });
    expect(readSignalBody({ amount: "", event_date: "", reason: "" })).toEqual({
      amount: null,
      eventDate: null,
      reason: null,
    });
  });

  it("reads a body stored in the earlier form", () => {
    expect(readSignalBody({ amount: 4400, reason: "Too expensive" })).toEqual({
      amount: 4400,
      eventDate: null,
      reason: "Too expensive",
    });
  });
});
