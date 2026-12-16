# Creditex

All the Creditex code is in this folder. The API and worker apps only plug it in.

| File | What it does |
|---|---|
| `lead-webhook.ts` | **API 1, Creditex → us:** `POST /partners/creditex/leads` |
| `lead-format.ts` | Checks the 17 Creditex fields and turns them into our lead |
| `signal-sender.ts` | **API 2, us → Creditex:** posts status signals to `CREDITEX_SIGNAL_URL` |
| `signal-body.ts` | The signal JSON (Ref ID, signal, time, amount, date, reason, remarks) |
| `stages.ts`, `outcome-signals.ts` | Work out which signal is due after each HubSpot outcome sync |

Tests are in `packages/partners/test/creditex/`. Settings are in `packages/config/src/env.ts`.

Creditex sends us leads through a webhook. We store them, send them to HubSpot, then report each
lead's progress back to Creditex as status signals.

1. Creditex posts each lead to `POST /partners/creditex/leads`, one lead per product.
2. Leads from one form submission are sent to HubSpot together, as one HubSpot Lead.
3. Once delivered, each lead gets a `LEAD_ACCEPTED` signal.
4. The outcome sync reads the HubSpot Lead and deals every 15 minutes and sends the stages each lead
   reaches (contacted, proposal, won, installed, lost).

## Lead webhook

`POST /partners/creditex/leads?key=<CREDITEX_WEBHOOK_KEY>`, form-encoded, with one field `lead`
holding the lead as JSON text:

```bash
curl -s -X POST "http://localhost:3000/partners/creditex/leads?key=$CREDITEX_WEBHOOK_KEY" \
  --data-urlencode 'lead={"First_Name":"Sam","Last_Name":"Signal","Full_Name":"","Email":"sam@example.com","Phone":"+61412300001","Mobile":"","Flat_House_No_Building_Apartment_Name":"","Street":"","City":"","State":"","Zip_Code":"2000","Country":"","Products_Selected":["Heatpump"],"CrediteX_Ref_ID":"CX-100001","Submission_ID":"","Consent_checker":true,"Original_Lead_Creation_Date_and_Time":""}'
```

- Every lead is stored under the lead source whose code is `CREDITEX_PLATFORM_CODE`.
- `CrediteX_Ref_ID` is the lead's source reference. Creditex resends failed leads by hand, so the
  same Ref ID again answers 200 and changes nothing. Like Creditex's own lookup, it ignores spaces
  and letter case: Ref IDs and Submission IDs are stored without spaces, in upper case.
- `Products_Selected` holds one product: `Heatpump`, `Aircon`, `Solar` or `Battery`. Another value
  is kept as sent and logged.
- The product fills the HubSpot Lead's **Activities Interested**: Heatpump as "Heat Pump Hot Water
  System", Aircon as "HVAC System", Solar as "Solar PV" and Battery as "Battery". A product with no
  matching option is left out of that field.
- All 17 fields must be present (empty values as `""`). The lead is kept whenever it can still be
  worked: it needs a first name (or full name), a phone or mobile number, and a product. The state
  is worked out from the postcode when it is missing.
- An invalid email doesn't stop the lead: it is kept without the email. `Consent_checker: false`
  is kept too. Both are shown in the lead's activity so staff can follow up.
- Creditex can't send an auth header, so the URL carries a secret key. A wrong or missing key
  answers 401 and nothing is stored. The key stays out of our request logs. Adding Creditex's IP
  ranges to the lead source refuses everyone else as well.

| Answer | When |
|---|---|
| 200 | Stored (or already stored) |
| 400 | No `lead` field, or it isn't JSON |
| 401 | Wrong or missing `key` |
| 403 | Lead source suspended, or the IP address is not allowed |
| 422 | A required field is missing or invalid (each field is named) |
| 503 | `CREDITEX_WEBHOOK_KEY` not set, or no lead source with `CREDITEX_PLATFORM_CODE` |

Rejected requests are listed under Leads → Submissions, like other sources.

## Multi-product submissions

A customer who picks several products arrives as several leads (one Ref ID each) with the same
`Submission_ID`.

- The first lead waits `CREDITEX_GROUP_WAIT_SECONDS` (60 by default) for the others, then they are
  all sent to HubSpot as one HubSpot Lead, with every product in its Activities Interested.
- A lead that arrives after its submission was sent goes to HubSpot on its own, and staff get a
  "Creditex lead sent on its own" notification. So does one whose submission's first lead failed,
  was dead-lettered, held or discarded.
- If the first lead fails for good (failed or dead-lettered), the leads waiting with it are sent on
  their own, so none is left waiting. A first lead that will be retried keeps them waiting.
- Each lead's page shows the others in a **Same submission** card.

## Status signals

Signals are POSTed as JSON to `CREDITEX_SIGNAL_URL`, one per Ref ID per stage. The body holds the
Ref ID, the signal, `signal_time`, our stage name (plain text, no emojis), and where it applies an
amount, a date (`YYYY-MM-DD`), a reason and a remark.

`signal_time` is when the signal is sent (ISO 8601 with seconds and the Sydney offset), each later
than the lead's last one: Creditex ignores a signal older than the last it received. The real dates
go in `event_date` (date won, installation date), always filled for those two (else the send date).
The "Time" column below only decides the order signals are sent in. As Creditex asked, all
eight keys are always sent and every value is text: a field that does not apply is `""`, and the
amount has two decimals (`"12500.00"`). Only HTTP 200 counts as received. It holds no personal
data.

| Signal | Sent when | Time | Extra |
|---|---|---|---|
| `LEAD_ACCEPTED` | The lead reaches HubSpot | Delivery | |
| `CONTACTED` | The HubSpot Lead reaches Requested Call Back, Qualified or Disqualified (not Attempt 1-12 or Connected/Voicemail; not when disqualified as never reached). Else the deal reaches a proposal or sale | When the Lead first entered that stage | Stage name: that Lead stage, else "Contacted" |
| `PROPOSAL_SENT` | The deal has a proposal sent date, or entered a "Proposal Sent" stage | That date (a date is the start of the day, Sydney) | Quote amount |
| `CLOSED_WON` | The deal is sold | Sale date | Sale amount, date won |
| `INSTALLATION_COMPLETED` | The deal reaches its pipeline's installation-completed stage, or a later one | Installation date (see below) | Sale amount, installation date |
| `CLOSED_LOST` | The deal is lost, or the HubSpot Lead is disqualified with no deal for this product | When it was lost | Reason |

A booked installation date alone doesn't count as installed: the deal has to reach the
"Installation Completed" (or "Job Complete") stage. The installation date sent is the first of
the deal's installation date, hot water installation date and HVAC installation date that is filled
in and not in the future. If none is, it's the date the deal reached that stage.

Stage signals depend on the outcome sync (`OUTCOME_SYNC_ENABLED`), which runs every 15 minutes. A
signal can arrive up to about 15 minutes after the change.

### Which deal a Ref ID follows

Carbon Savers creates one deal per product, in pipelines named after the product (e.g. "VIC Heat
Pumps - Installations", "VIC AC - Sales"). Each Ref ID follows the deal for its product, so one
product can be won while another is lost.

- The product is read from the pipeline name: Heat Pump or HP, AC or Air Con, Solar, Battery.
- Several deals for one product: the one furthest along is followed.
- No deal for the product: a deal whose pipeline names no product stands in.
- Deals for products Creditex didn't send (upsells) are ignored.
- Solar + Battery pipelines cover both products: both Ref IDs follow that deal. The amount goes on
  the Solar Ref ID only; the Battery one has no amount and the remark "Amount tracked in CX-…".
  (A deal shared without Solar: the first Ref ID received gets the amount.)
- `CONTACTED` comes from the HubSpot Lead, so every Ref ID of a submission gets it.
- A disqualified HubSpot Lead marks lost only the Ref IDs that have no deal yet.

### Changes after a signal was sent

Creditex keeps the stage of the newest signal it received, so we never send anything that would
move a lead back.

- **Changed amount, date or reason** on the latest stage: that signal is sent again, timed when the
  change was noticed, with the remark "Amount has been changed since the last update." (naming the
  fields). Changes to earlier stages are not sent.
- **An earlier stage found late** (behind a stage already sent, or dated after the current one) is
  not sent.
- **Lost, then revived:** the furthest stage reached is sent again with the remark "Reopened after
  being lost."
- **After `INSTALLATION_COMPLETED`:** only changes to the installation are sent.
- Creditex leads that are sold but not installed stay in the outcome sync past
  `OUTCOME_SYNC_WINDOW_DAYS`, until they are installed.

### Delivery

- A lead's signals are sent one at a time, oldest first. Only HTTP 200 counts as received.
- Anything else is retried with the same body, up to 10 times, with the wait growing from a minute
  to at most 6 hours. Then the signal is marked failed and staff get a "Creditex signal not
  received" notification.
- A 15-minute sweep sends any signal still waiting.
- A failed signal doesn't hold back the lead's later signals.

## Setup

1. **Lead source:** add a lead source with the code `CREDITEX` (or the value of
   `CREDITEX_PLATFORM_CODE`). No API key is needed. Add Creditex's IP ranges if they provide them.
2. **Webhook key:** generate one (`openssl rand -hex 32`), set it as `CREDITEX_WEBHOOK_KEY` on the
   api service, and give Creditex the full URL: `https://<api domain>/partners/creditex/leads?key=…`.
   Share it like a password.
3. **Environment variables** (see `.env.example`):

   | Variable | Default | Purpose |
   |---|---|---|
   | `CREDITEX_PLATFORM_CODE` | `CREDITEX` | Lead source the webhook stores leads under |
   | `CREDITEX_WEBHOOK_KEY` | not set | Secret key in the webhook URL (32+ characters). While unset, the webhook refuses every lead. |
   | `CREDITEX_GROUP_WAIT_SECONDS` | `60` | How long a submission's first lead waits for the others |
   | `CREDITEX_SIGNAL_URL` | not set | Where signals are sent. A secret: it may carry a token, and it is never logged. While unset, signals wait and are sent once it is set. |

4. **HubSpot:** stage signals need `OUTCOME_SYNC_ENABLED=true` and deal pipeline names that name the
   product.

## Operations

The lead page has a **Signals to Creditex** card listing each signal, what it carried and whether
it was sent, waiting or failed, with the HTTP status and error for failed ones.

When a signal fails, fix the cause (usually on Creditex's side or in `CREDITEX_SIGNAL_URL`), then
press **Resend failed signals** on the lead page (needs the operate permission). The failed signals
are sent again with their original body and time. Each resend is recorded in the lead's activity
and the audit log.

When Creditex missed or ignored an update, press **Resend current status**: the lead's current
stage is built again from HubSpot and sent now. It is recorded the same way.
