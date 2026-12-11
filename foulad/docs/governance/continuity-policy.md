# Continuity policy

Status: owner-approved, permanent (2026-11-30). Applies to every Sedra project, every Claude session (Sedra
Core, Sedra Apple, storefront, developer portal) and every subagent they start.

## Rules

1. **GitHub is the single source of truth.** What is not on a remote branch of a Sedra repository does not
   exist for the next session.
2. These live in the repositories, not elsewhere:
   - persistent handover notes (`foulad/docs/handoff/`);
   - ADRs (`foulad/docs/adr/`) and governance decisions (`foulad/docs/governance/`);
   - assignment registries (in the private contracts repository);
   - branch references with their head commits and status;
   - implementation progress (commits on the working branch, draft PRs);
   - QA evidence (`foulad/docs/test-results.md`, reports under `foulad/docs/reports/`, CI artifacts);
   - deployment records (`foulad/docs/deployment.md` and the release notes of each repository).
3. **Every agent and subagent pushes meaningful progress to its own remote branch regularly**: at least after
   each completed step and before stopping. Work in progress is pushed as a clearly labelled WIP commit,
   never force-pushed over.
4. **Nothing critical lives only** in a local worktree, `/tmp`, a scratchpad, an untracked file or the
   conversation history. If something must stay out of a public repository (the `sfoulad/sedra` fork is
   public), it goes to a private Sedra repository, never only to a local disk. Secret values go only to the
   owner-controlled secret stores; repositories record their names.
5. **Every project must be recoverable by a new Claude Code cloud session without the Mac mini**: a fresh
   session with the repository, its handover note and the environment's named secrets can resume the work.
   Each repository keeps its setup (session hook or setup script) and its current handover note up to date.

## How to

- Starting work: read the latest handover note and the assignment registry; create your branch from the stated
  base; record the branch in the handover note or the registry.
- During work: commit and push after each step; keep the draft PR description current (What, Why, How, Testing).
- Stopping (finished, interrupted or at a usage limit): push, then update the handover note with branch, head
  commit, state, next steps and open owner decisions.

## Example (2026-11-30)

- [constitution.md](../constitution.md) existed only as uncommitted work in the former Mac mini checkout. It was
  recovered from a preserved WIP branch and is now committed. Nothing else may depend on such a rescue.
