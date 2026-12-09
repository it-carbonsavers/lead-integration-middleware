import { describe, expect, it } from "vitest";
import { creditexSignalBody, SIGNAL_REMARKS_MAX, zonedIsoTime } from "../../src/index.js";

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

  it("builds a LEAD_ACCEPTED body with only the required fields", () => {
    expect(
      creditexSignalBody(
        { refId: "CX-123456", signal: "LEAD_ACCEPTED", at, partnerStatus: "Lead created" },
        TZ,
      ),
    ).toEqual({
      crediteX_ref_id: "CX-123456",
      signal: "LEAD_ACCEPTED",
      signal_time: "2026-12-08T00:30:00+11:00",
      partner_status: "Lead created",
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
    expect(body.amount).toBe(9500.46);
    expect(body.event_date).toBe("2026-12-08");
  });

  it("leaves out a zero or missing amount and blank text", () => {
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
    expect(body).not.toHaveProperty("amount");
    expect(body).not.toHaveProperty("reason");
    expect(body).not.toHaveProperty("remarks");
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
