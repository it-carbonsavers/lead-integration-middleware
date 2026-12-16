# Operations

## Lead sources

- **Add a source:** Lead Sources → Add source, then issue an API key (shown once; send it securely).
- **SFTP:** on the source's Consent recordings tab, choose SSH key or password login, save, then Test connection.
- **Suspend:** a suspended source's API requests and SFTP login are refused.

## Failed deliveries

Open the lead, read the delivery attempts, fix the cause, then **Retry delivery**.

## Failed signals to Creditex

Open the lead, read the **Signals to Creditex** card, fix the cause, then **Resend failed signals**. See the [Creditex README](../packages/partners/src/creditex/README.md).

## Test leads

A super admin can remove a test lead from the portal with **Delete test lead** on its page (type
its source reference to confirm). It removes the lead and its history for good and is audited.
HubSpot and the lead source are not changed. Not possible while the lead is being delivered or when
a consent recording is linked.

## Recordings

- **Not matched:** link the file to its lead from Consent Recordings → Recording files.
- **Rejected:** the reason is shown; ask the provider to resend a correct file.
- **Overdue:** the recording did not arrive within 48 hours; follow up with the provider.

## Users

Add, disable or reset users under Settings → Users & access. Every action is recorded in Settings → Audit log.

## HubSpot

HubSpot delivery stays switched off until approved. Test with a HubSpot sandbox first.

## Notifications

- The bell shows notifications for API keys (expiring, expired, revoked), failed deliveries, HubSpot or sync problems, a stopped worker, recordings, quiet sources, rejection rates, locked accounts and user changes, plus optional daily and weekly summaries. **View all notifications** (from the bell) shows the full history with filters.
- Change who receives each one, how (in-app, email) and its thresholds in Settings → Notifications. Each person can turn emails off in My account.
- Email is sent through Resend (API key and sender set in the hosting settings; the sender's domain must be verified in Resend). Use Send test email to check it.
