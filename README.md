# Jobber AI Booking (n8n + Jobber GraphQL API)

Two n8n workflows that let an AI phone receptionist (or a chatbot, or a web form) book visits straight into
**Jobber**, the field service software used by plumbing, HVAC and cleaning companies:

1. **Free visit slots**: "which 2-hour windows are still open on Monday?"
2. **Book visit**: finds the caller in Jobber by phone number (or creates the client), checks the slot again,
   and creates a request with a scheduled on-site assessment and the call summary for the technician.

This is a **demo**: it runs on a Jobber developer test account for a fictional company, and every caller
in it is made up. The workflows themselves are real and talk to the real Jobber API.

Demo video (89 s): `demo_jobber_booking.mp4` (shows both workflows, the live answers, and the result in Jobber).

```
AI receptionist tool call â”€â”€> n8n webhook â”€â”€> Jobber GraphQL API (OAuth2)
  POST /webhook/jobber-free-slots   {date}                 -> scheduledItems for that day
  POST /webhook/jobber-book         {name, phone, address,  -> find client by phone / clientCreate
                                     problem, urgency,         -> scheduledItems again (slot still free?)
                                     summary, start}           -> requestCreate with assessment
```

![Book visit workflow](demo/shots/n8n_book_visit.png)

## What the booking workflow checks

| Check | Why |
|---|---|
| Phone must have exactly 10 digits (a leading 1 is dropped) | A misheard number makes a client nobody can call back. Nothing is booked; the receptionist is told to ask again. |
| Existing client found by phone, exact last 10 digits | Jobber's search is fuzzy, so the workflow compares the digits itself. No duplicate client for a returning customer. |
| Clients created in the last 24 hours are checked too | Found in testing: Jobber's client search lags a few seconds behind a new client, so a caller who books twice in a row got a second client. |
| The slot is read again right before booking | Two callers can be offered the same window. The second one gets "That window was just taken. Offer another one." |
| Unassigned visits count as busy | Found in testing: Jobber's `scheduledItems` leaves out unassigned items unless `includeUnassigned: true` is sent, so every slot looked free. |
| Only fixed windows (08, 10, 12, 14), weekdays, Eastern time with daylight saving | The receptionist can only offer what the business really works. |

## Test results (2026-12-18, Jobber test account)

| Test | Result |
|---|---|
| Free slots on a day with one booking | 3 windows offered, the booked one left out |
| New caller books 10:00 | client + request + assessment created, Jobber link returned |
| Returning caller (phone written differently) | booked on the existing client, no new client |
| Same new caller books twice in a row | one client, two requests |
| Window already taken | refused, 400 |
| 9-digit phone | refused: "phone must have 10 digits (got 9)" |
| 09:00 (not a window) | refused, lists the allowed windows |
| Saturday | no slots, "No visits on weekends" |

## Example

```http
POST /webhook/jobber-book
{ "name": "Linda Park (TEST)", "phone": "(614) 555-0168", "street": "230 Walnut St", "city": "Columbus",
  "state": "OH", "zip": "43215", "problem": "Furnace not turning on", "urgency": "urgent",
  "summary": "House is cold, furnace clicks but no flame.", "start": "2026-12-28T10:00" }

200 { "ok": true, "booked": true, "client": "Linda Park (TEST)", "new_client": true,
      "when": "2026-12-28 10:00-12:00 Eastern",
      "jobber_link": "https://secure.getjobber.com/work_requests/37137193" }
```

## Set up

1. Create an app in the Jobber Developer Center with read and write access to clients and requests.
   Localhost callbacks are allowed automatically.
2. In n8n, create an **OAuth2 API** credential named `Jobber (test account)`:
   Authorization URL `https://api.getjobber.com/api/oauth/authorize`,
   Access Token URL `https://api.getjobber.com/api/oauth/token`, your client ID and secret,
   Authentication = Body. Save, then Connect.
3. Deploy both workflows (Node 18+):
   ```
   N8N_URL=http://localhost:5678 N8N_EMAIL=... N8N_PASSWORD=... node scripts/setup_n8n_jobber.mjs
   ```
   It writes `n8n/*.json`, links the credential, and replaces and activates the two workflows.
   `--file-only` just writes the JSON files so you can import them by hand.
4. `node scripts/last_errors.mjs` prints the latest failed executions when something goes wrong.

The API version header is `X-JOBBER-GRAPHQL-VERSION: 2026-05-12`. Time zone, windows and the credential
name are constants at the top of `scripts/setup_n8n_jobber.mjs`.

## Not included yet

- The voice agent itself is in [ai-voice-receptionist](https://github.com/mkaku2400-lang/ai-voice-receptionist)
  (Vapi). In this demo the webhooks were called by a test script, with the same requests its tools send.
- Housecall Pro and ServiceTitan versions.

Built by Khan Automation.
