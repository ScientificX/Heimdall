# Heimdall — Drafted Plans & Backlog Synchronization

Store the detailed outline for every drafted **non-trivial plan** (multi-step feature, architectural/schema/security/infra change, multi-file refactor, or roadmap/backlog initiative—even when deferred or not yet scheduled for execution) in this directory so product direction, context, and locked decisions are never lost across sessions.

Trivial edits (typos, single-line fixes, or pure Q&A) do not need a plan file unless the user explicitly asks for one.

## Naming & Legacy Paths

- Name new plan files chronologically as `docs/plans/YYYY-MM-DD-<topic-slug>.md` (e.g., `docs/plans/2026-12-17-nightly-scheduler.md`).
- Pre-existing plans (`docs/MULTI_USER_AND_ENRICHMENT_PLAN.md` and `docs/LOOKBOOK_REGEN_AND_QUEUE_PACKING_PLAN.md`) remain at their legacy paths unless deliberately relocated with all inbound links updated.

## Required Plan Structure

Open every plan with a metadata header:

```markdown
# <Title>

- **Status:** Draft | Proposed | Approved | In Progress | Partially Implemented | Implemented | Superseded | Abandoned
- **Date:** `YYYY-MM-DD`
- **Repo Baseline:** `<HEAD sha/branch>` (plus any relevant uncommitted prerequisite)
- **Backlog IDs:** `HD-*` and/or `findings.md` `[C-*]`–`[L-*]` (list deferred IDs if applicable)
- **Related / Supersedes:** relative links to overlapping or replaced plans and docs
- **Execution Order:** *(required for multi-part plans)*
```

Follow with these sections (keep concise and concrete):

1. **Context & Product-Direction Rationale** — problem statement and why now.
2. **Locked Decisions & Non-Goals** — resolved choices and explicitly deferred scope.
3. **Current Baseline, Constraints & Risks** — structural traps, invariants, and prerequisites.
4. **Target Design** — contracts, schemas, and exact files/symbols affected.
5. **Ordered Execution Steps** — sequenced phases/steps.
6. **Verification & Test Plan** — exact commands and expected outcomes.
7. **Required Doc Updates** — matching sources of truth to update on completion.
8. **Open Questions** — remaining unresolved items, if any.

## Sync Overarching Trackers *On Draft*

Do not wait until implementation finishes. Whenever drafting or revising a plan, update every applicable tracker in the same turn/change with the updated direction/status and a direct link to the full plan:

- **`docs/ROADMAP_AND_BACKLOG.md`** — add new sequential `HD-*` entry/entries (or update existing ones) with scope, affected files, status, and a relative link (`plans/<file>.md`); update intro/blueprint links, release roadmap, or baseline status whenever the plan changes sequencing, dependencies, or product direction.
- **`findings.md`** *(gitignored, local-only—never commit)* — whenever a plan addresses, mitigates, revises, or uncovers an audit finding (`[C-*]`–`[L-*]`), update its status/note and reference `docs/plans/<file>.md`.
- **`AGENTS.md`** — update Section 6 (*Active Risks*) if the plan changes listed open criticals or idle config flags (keep `AGENTS.md` `<= 20,000` bytes).
- **Related or superseded plans** (`docs/plans/` and legacy `docs/*_PLAN.md`) — cross-link overlapping plans and mark superseded ones with a pointer to the replacement.
- **Core architecture/user docs** (`docs/HIGH_LEVEL_DESIGN.md`, `docs/LOW_LEVEL_DESIGN.md`, `docs/DESIGN_SYSTEM.md`, `docs/VPS_DEPLOYMENT.md`, `README.md`) — update only when the change ships or if a doc already makes conflicting directional claims; label drafted work clearly as `Draft`/`Proposed`/`Planned` and never present unimplemented behavior as shipped.

### Read-Only Planning Mode Caveat

If drafting a plan while file edits are disabled, include writing `docs/plans/<file>.md` and updating the overarching trackers above as the first explicit step upon approval/execution (or ask the user to persist them before moving on) so no drafted plan lives solely in chat history.

## Lifecycle & Secret Hygiene

- Check existing `docs/plans/` (and legacy `docs/*_PLAN.md`) before drafting new work in the same area.
- Keep `Status` and linked backlog entries synchronized as work progresses. Never delete completed, superseded, or abandoned plans—update their `Status` (with the implementing commit or superseding plan link) to preserve history.
- **No secrets in tracked plans:** `docs/plans/*.md` is committed to Git—never include credentials, tokens, private host details from `docs/ENVIRONMENTS_CHEATSHEET.md`, or sensitive unpatched exploit payloads from gitignored `findings.md` (reference findings by ID and high-level remediation scope instead).
