/**
 * Creditex: everything for this lead source in one folder (see README.md).
 *   API 1, Creditex → us:  lead-webhook.ts   (POST /partners/creditex/leads), lead-format.ts
 *   API 2, us → Creditex:  signal-sender.ts  (status signals), signal-body.ts
 *   Which signal is due:   stages.ts, outcome-signals.ts (run after each HubSpot outcome sync)
 */

export * from "./lead-format.js";
export * from "./lead-webhook.js";
export * from "./signal-body.js";
export * from "./stages.js";
export * from "./outcome-signals.js";
export * from "./signal-sender.js";
