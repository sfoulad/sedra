# Khalid intelligence, round 1 (Living Workforce)

Eight new default-on Khalid skills (team performance and hand-offs, objective pace, unusual sales days, financial health, setup and accounting readiness, subscription and business continuity, policy check on requests, monthly insights). They notify once, say what happened, why it matters, what Khalid recommends, which specialist can help and what the merchant can do, and record recommendations people accept or decline. No new endpoints or screens: they use the existing Inbox notifications, Activity, tasks, recommendations and approvals. A deploy script switches the new defaults on for existing businesses (never overwriting a stored setting). Contract: docs/living-workforce-engine.md.

Prepared actions: advice carries optional `prepared` actions (capability, input, preview, requires_approval, target) and the recommendation carries the first as `proposed_action`. Additive; the merchant runs them through the normal capability path.
