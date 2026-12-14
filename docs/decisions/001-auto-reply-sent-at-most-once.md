# 001: Auto-replies are sent at most once

Status: accepted, 2026-12-14

## Situation

The auto-resolve job asked the model for a reply, saved it, marked the ticket
resolved and then sent the email, all in one job. If sending failed, the job
set the ticket back to `open` and threw, so pg-boss retried the whole job: it
asked the model again and could email the customer a second, different reply.
A failure after a successful send would have the same effect.

## Options

1. **Keep the single job and add retries around the email call.** Small change,
   but a retry of the whole job still re-runs the model, and the ticket status
   still flips back to `open` after a reply was saved.
2. **Claim the ticket in the database, then hand the email to its own job.**
   The job first checks `autoResolved`, then claims the ticket with
   `updateMany ... where autoResolved = false` in the same transaction that saves
   the reply. Only the claiming run enqueues one `send-reply-email` job, which
   has its own retries.
3. **Transactional outbox.** Write the email to an outbox table in the same
   transaction and have a relay send it. This is the most robust option, but it
   adds a table, a relay and a migration for a project of this size.

## Decision

Option 2. A ticket can be auto-resolved once, and the model is not called
again after a reply is saved. Retries of the email itself happen in the email
job, without involving the model.

## What it costs

- Between the commit and the enqueue there is a small window. A crash there
  leaves a saved reply with no email. The job logs this as needing a manual
  resend instead of retrying. That is the trade: a rare missing email is
  visible and fixable; a duplicate or contradictory email to a customer is not.
- The email job can still send twice if SendGrid accepts a message and the
  response is lost. Fixing that needs SendGrid-side deduplication or the outbox.

## Revisit when

Auto-replies become a large share of volume, or a missing email is reported.
Then move to the outbox (option 3).
