# Physical devices: Foulad ATM readiness

Each vending machine is a `foulad_device` bound to one tenant, with:
- **its own sales channel** (catalog subset and order attribution per machine),
- **its own stock location** (machine inventory, separate from the warehouse),
- a zero-cost "Vend at <code>" fulfillment option reachable only from that channel,
- a secret credential (`sdr_dev_…`, hash stored), plus `X-Device-Timestamp` (±5 min)
  and a single-use `X-Device-Nonce` on every state change (replay → 409).

## Device API (`/sedra/devices/*`)

| Step | Endpoint | Effect |
| --- | --- | --- |
| Price & availability sync | `GET /catalog` | Published products with stock **at this machine** and BHD prices |
| Remote configuration | `GET /config` | Display message, maintenance state (business config only) |
| Selection | `POST /vends` | Validates stock, creates a cart, reserves via payment session |
| Payment confirmation | `POST /vends/:id/payment` | Authorizes (sandbox) and creates the order; **not captured yet** |
| Dispensing confirmed | `POST /vends/:id/dispensed` | Fulfils from the machine location, **then captures** payment |
| Dispensing failed | `POST /vends/:id/failed` | Cancels the order: authorization voided, reservation released, customer not charged |
| Telemetry / maintenance | `POST /telemetry` | Temperature, door, power, error codes, firmware; can request maintenance |
| Stock reconciliation | `POST /reconcile` | Sets platform stock to the physical count and reports discrepancies |

Every device call is recorded as a `foulad_device_event` and in the audit log.

## Safety boundary

The platform records intents and confirmations; it can never actuate hardware.
AI assistants can read device state and change business configuration
(`devices_config_update`), but **no capability dispenses, unlocks or drives motors**.
This is verified by a test. Hardware interlocks stay on the device.

## Simulator

`tools/e2e/acceptance.mjs` (device section) acts as a machine: catalog sync, a
successful vend with stock decrement and capture-after-dispense, a failed dispense
with void and stock restore, replay rejection and telemetry. Real hardware needs
the machine's controller specification and secure credential storage.

## Vending order reference reason (`devices.vends.list`)

`order_reference_reason` is null when the vend's order is visible to the business; otherwise `not_paid_yet`, `cancelled_before_payment`, or `order_not_found` (a paid-or-later vend whose order cannot be found in this business). A paid vend whose `order_id` was never stored is recovered through the cart's order link, only when that order belongs to the business.
