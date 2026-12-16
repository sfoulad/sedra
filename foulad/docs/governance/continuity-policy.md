# Continuity policy

Status: **PROPOSAL, not yet owner-approved and not binding.** No owner decision approving these five rules was
found; related approved decisions are that release and deployment records are maintained (owner 2026-11-29T23:57Z,
section 10) and GitHub Actions is the permanent execution environment (2026-11-29T23:20Z, item 5). If approved, it
applies to every Sedra project, every Claude session (Sedra
Core, Sedra Apple, storefront, developer portal) and every subagent they start.

## Rules

1. **GitHub is the single source of truth.** What is not on a remote branch of a Sedra repository does not
   exist for the next session.
2. These live in the repositories, not elsewhere:
   - persistent handover notes (`foulad/docs/handoff/`);
   - ADRs (`foulad/docs/adr/`) and governance decisions (`foulad/docs/governance/`);
   - branch references with their head commits and status;
   - implementation progress (commits on the working branch, draft PRs);
   - QA evidence (`foulad/docs/test-results.md`, reports under `foulad/docs/reports/`, CI artifacts);
   - deployment records (`foulad/docs/deployment.md` and the release notes of each repository).
3. **Every agent and subagent pushes meaningful progress to its own remote branch regularly**: at least after
   each completed step and before stopping. Work in progress is pushed as a clearly labelled commit,
   never force-pushed over.
4. **Nothing critical lives only** in a local worktree, `/tmp`, a scratchpad, an untracked file or the
   conversation history. If something must stay out of this public repository, it goes to a private Sedra
   repository, never only to a local disk. Secret values go only to the
   owner-controlled secret stores; repositories record their names.
5. **Every project must be recoverable by a new cloud session without any particular local machine**: a fresh
   session with the repository, its handover note and the environment's named secrets can resume the work.
   Each repository keeps its setup (session hook or setup script) and its current handover note up to date.

## How to

- Starting work: read the latest handover note; create your branch from the stated
  base; record the branch in the handover note.
- During work: commit and push after each step; keep the draft PR description current (What, Why, How, Testing).
- Stopping (finished, interrupted or at a usage limit): push, then update the handover note with branch, head
  commit, state, next steps and open owner decisions.
