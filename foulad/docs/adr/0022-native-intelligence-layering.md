# ADR 0022: Native intelligence layering and routing

Status: proposed (2026-12-11). Not accepted; needs the owner decisions D1 to D8 in `docs/plans/native-intelligence.md`
section 17. The number 0022 is provisional: 0012 to 0014 are not on `foulad/main`, so renumber if they are published.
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
4. **Data classes C0 to C4.** Audio and images never leave the device. C2 and C3 never reach PCC or L5 (C2 to PCC only by a later
   owner decision). Cloud paths need per-task-class, per-business, revocable consent and are never used from a schedule.
5. **Arabic.** No on-device Arabic generation for real businesses by default (owner decision 3 stands); curated templates remain.
   Arabic drafting for editable fields is owner decision D1.
6. **Model admission.** Specialised Hugging Face models are rejected by default and admitted only through the gates in plan
   section 10 (need, margin, licence, size, runtime, pinned hashes, no remote code, red-team, zero cost).
7. **Additive contracts.** No existing enum value is added or changed. New optional fields are proposed for Core (`engine` as a closed enum on
   usage events, `assisted_by` on prepared-action runs, closed label lists per skill, extraction and proposal input schemas, `provider.describe()`), each marked
   "proposed" until Core agrees.
8. **Cost.** Zero additional spend: K0 and K1 only for the first phases; PCC only if the owner enrols and while Apple charges
   nothing; any fee, paid service or use of product credits for development or evaluation needs a new owner decision.

**Consequences.** Better wording, classification, document capture and voice proposals on capable devices with no new server
cost and no new approval path; older or non-eligible devices and Arabic keep the deterministic and template experience. The
design depends on Apple's frameworks, which change with each iOS version, so a per-OS regression gate is mandatory. PCC
adoption is optional and subject to Apple approval. Rejected: a general agent with write tools, sending images or audio to any
cloud, a second downloadable language model, per-tenant model hosting.
