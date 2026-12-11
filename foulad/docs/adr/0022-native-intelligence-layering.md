# ADR 0022: Native intelligence layering and routing

Status: proposed (2026-12-11). Not yet accepted. The owner decisions D1 to D8 and the language direction D9 were recorded on
2026-12-11 in `docs/plans/native-intelligence.md` section 17.1 and are reflected below; recording them is not acceptance of
this ADR. The number 0022 is provisional: 0012 to 0014 are not on `foulad/main`, so renumber if they are published.
Builds on ADR 0012 and ADR 0013 (AI decisions, cited through the Sedra skills; the files were not available to read) and on
`docs/contracts/apple-fm.md`.

**Context.** Sedra already has a deterministic Core (skills, prepared actions, approvals), an on-device wording and voice layer in
Sedra Apple (Apple Foundation Models, an optional Qwen3 1.7B model, on-device speech), a Core contract for device generation
(`generation-schema`, `validate`, `device-tools`, `routing`, `device-usage`) and a server-side provider interface with a Claude
adapter on reserved credits. Apple Intelligence does not support Arabic; Apple's Private Cloud Compute (PCC) is now offered to
eligible third-party developers through the same Swift API. The owner requires privacy, minimal cost, a deterministic default
and human approval.

**Decision.**

1. **Six layers (L0 to L5), in this order of preference:** Core deterministic engines (L0), Apple on-device Foundation Models (L1), Apple
   on-device frameworks such as Vision, Speech and Natural Language (L2), one specialised downloadable model (L3, today Qwen3
   1.7B), Apple PCC (L4, by exception), external providers behind Core's provider interface (L5, Sedra-run product intelligence only).
2. **The deterministic result always exists first** and is shown when any model path is absent, refuses, times out or is
   rejected. A failing path falls to L0, never upward to a cloud path.
3. **Fill-only generation.** A model fills only `editable[]` fields of a prepared action (existing contract) or typed extraction
   structs a person confirms. It never calls a write capability. Money, publishing and other `humanApproval` actions stay with a
   person; the tool allow-list is Core's read capabilities from `ai.device_tools.list`.
4. **Data classes C0 to C4.** Audio and images never leave the device. C2 and C3 never reach PCC or L5; no customer text and no
   customer-identifying information goes to PCC during the initial pilot (D3, hard rule). PCC eligibility is pursued (D2:
   enrolment submitted) with no production dependency until Apple approves the entitlement and terms are verified. Cloud paths need per-task-class, per-business, revocable consent and are never used from a schedule.
5. **Languages (D1, D9).** English is complete and independent: an Arabic limitation never restricts, delays or reduces an English
   or Apple Intelligence feature. Apple's language model lists no Arabic, so Arabic output follows this order: Core template
   (default and mandatory for finance and legal wording), then an on-device Translation Service (Apple Translation framework
   first; protected-span masking, exact round-trip check, person approves), then English only. Arabic drafting for editable
   fields is approved (D1) after successful Gulf Arabic AND mixed Arabic-English evaluation, separate from the generation
   evaluation. A larger model is adopted for Arabic only if the translation layer fails that evaluation and the owner approves.
6. **Model admission.** Models are rejected by default and admitted only through the gates in plan section 10 (need, margin,
   licence, size, runtime, pinned hashes, no remote code, red-team, zero cost). One optional downloadable general-purpose
   language model (D5); specialised models for image processing, OCR, speech, translation and other distinct capabilities are
   evaluated separately and are not counted against that limit. Commercial licence and dependency verification before adopting
   or distributing any external model (D6). Benchmarks are controlled and Mac-only, with Guardian limits (D7).
   Open Build 17 items (byte cap, mobile-data check) gate any new download.
7. **Additive contracts.** No existing enum value is added or changed. New optional fields are proposed for Core (`engine` as a closed enum on
   usage events, `assisted_by` on prepared-action runs, closed label lists per skill, extraction and proposal input schemas, `provider.describe()`), each marked
   "proposed" until Core agrees.
8. **Cost.** Zero additional spend: K0 and K1 only for the first phases; PCC only if Apple approves the entitlement and while
   Apple charges nothing; any fee, paid service or use of product credits for development or evaluation needs a new owner decision.

9. **Media and model management.** On-device media editing (compression, background removal, enhancement, scanning reuse) and
   Siri or App Intents follow the same order: Apple frameworks first, open-source models only where a stated benchmark shows
   measurable added value. Accounting evidence is never AI-processed and is retained where required (D8); the on-device index
   is excluded from iCloud backup, isolated per tenant and cleared when access is revoked (D4). Siri intents are read-only or
   draft-creating by default; money, publishing, customer contact and deletion open the app for confirmation. Details:
   plan section 19.

**Consequences.** Better wording, classification, document capture and voice proposals on capable devices with no new server
cost and no new approval path; older or non-eligible devices and Arabic keep the deterministic and template experience. The
design depends on Apple's frameworks, which change with each iOS version, so a per-OS regression gate is mandatory. PCC
adoption is optional and subject to Apple approval. Rejected: a general agent with write tools, sending images or audio to any
cloud, a second downloadable general-purpose language model, per-tenant model hosting, restricting English features because of
Arabic limits.
