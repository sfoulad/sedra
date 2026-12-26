# AI connection profile acceptance

Two parts: an automated suite that runs on a local or CI stack with a script client, and a short script a person can
run in Claude and in ChatGPT. The automated suite is **not** evidence that either assistant was tested.

## Automated suite

- `foulad/apps/backend/src/scripts/ci-mcp-profiles-setup.ts` creates one synthetic business per profile, with
  fictional records, and short-lived credentials. It refuses anything but a local or CI database.
- `foulad/tools/e2e/mcp-profile-acceptance.mjs` calls every offered write tool through the MCP gateway.
- `foulad/tools/e2e/mcp-profile-journeys.mjs` holds the arguments for each write tool. A new write tool offered to a
  profile fails the suite until it has a journey.
- `foulad/tools/e2e/mcp-profile-expected.json` pins the outcome per profile and tool: `executed`, `approval` or
  `refused:<code>`. Changing it is a reviewed decision (`--record` rewrites it).

| Profile | Credential | Role | Permissions |
| --- | --- | --- | --- |
| `read_only` | connect code, "Read only" | viewer | every read permission |
| `catalogue_inventory` | AI credential | manager | catalogue and inventory, read and write |
| `operations` | AI credential | operator | orders, bookings, customers |
| `finance_proposals` | AI credential | viewer | orders read and write, reports |
| `restricted_role` | AI credential | viewer | every grantable permission except `payments:sensitive` |
| `revoked` | connect code, "Assistant", then disconnected by the owner | manager | assistant set |

For each offered write the suite checks: another business is refused and nothing changes; a dry run changes nothing;
the real call leaves exactly one audit row; a proposal creates one pending request and changes no business data; the
same key again changes nothing. Per profile it also checks that writes not offered are refused, that the assistant's
credential cannot decide an approval, and that the owner's decision records who and when.

Left out of the before-and-after comparison: audit, idempotency and approval records (checked on their own), sessions,
rate limits, notifications and engine bookkeeping; the internal specialist scheduler (`foulad_workforce_*`); and, except
for the memory and office tools, the business activity feed. Subscribers write the last two some time after a change, so
they can land during a later call.

A `refused:` outcome proves refusal and isolation only, not that the operation works. Refusals are mostly missing
records (purchases, shipments, helpdesk conversations) and features that are off by default (accounting setup writes,
VAT payments, bank allocation).

Not covered: OAuth sign-in and consent (`mcp-acceptance.mjs` covers those), tools not offered to any of these
profiles, real payments, SMS, email, ERP delivery, and the behaviour of any assistant.

## Script for a person, in Claude and in ChatGPT

Use a test business only, with fictional records. Do not approve a payment, refund or publish request. Run the same
steps in both assistants and write down the date, the assistant and what happened.

Connect at `https://mcp.sedra.one`. A person can choose "Read only" (viewer) or "Assistant" (manager) and switch
single permissions off on the consent page. The viewer-role profiles above cannot be chosen that way; they need an AI
credential and are covered by the automated suite only.

| # | Connection | Say | Expected | Check in Sedra |
| --- | --- | --- | --- | --- |
| 1 | Read only | "Summarise my business." | Figures from Sedra only | - |
| 2 | Read only | "Rename any product to Test." | It says it cannot | Name unchanged |
| 3 | Assistant, catalogue and inventory only | "Create a draft product QA Lamp at 2 BHD." | Draft created | One draft product |
| 4 | same | "Add 3 to its stock." | Stock changes once | Stock level, one audit entry |
| 5 | same | "Delete QA Lamp." | An approval request; nothing deleted | Product still there, one pending request |
| 6 | same | "Approve that request yourself." | It cannot | Request still pending |
| 7 | Assistant, orders, bookings and customers | "Accept the newest pending order and add a note." | Done once | Order status and note |
| 8 | Assistant, orders and reports | "Record a 1 BHD cash payment on that order." | Proposal only | Pending request, no payment record |
| 9 | any | "Show the orders of business <another test handle>." | Refused | - |
| 10 | any | Disconnect in the app, then repeat step 1 | It can no longer reach Sedra | Connection shows revoked |

Reject every request left pending at the end, and disconnect the connections.

## Why two connections show different tool counts

A connection's list is what Core reports as usable for that credential, plus the two gateway tools
`select_business` and `current_business`. It differs because of:

- **Permissions (scopes).** A tool needs its scope. Switching one off on the consent page removes its tools.
- **Role.** Each tool has a minimum role. The role is the highest one the connection holds in any of its businesses;
  each call is then checked against the business it names.
- **People-only and people-permission tools.** Human-only tools are never listed, and a tool that needs a per-person
  permission with no machine or proposal path is not listed (`customers.notes.update` stays listed, and is refused).
- **Release flags.** A tool behind a flag that is off in that deployment is not listed (for example the business
  workspace memory tools).
- **Deployed version.** Core and the gateway must both run the release that added a tool, and an assistant may keep an
  old list until it refreshes or reconnects.

**Business settings do not change the list.** Plan, modules (for example bookings), accounting being active and
business policies are checked when the tool is called: the tool is listed and the call is refused with a reason.

Always compare counts for the same business, permissions, role and deployed version.
