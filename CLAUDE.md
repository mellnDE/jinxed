# CLAUDE.md — jinxed

Binding project rules live in [`AGENTS.md`](AGENTS.md) (read it first); the specification is
[`docs/JINXED_SPEC.md`](docs/JINXED_SPEC.md); code conventions are in
[`docs/architecture/conventions.md`](docs/architecture/conventions.md); verified per-WP status and evidence are in
[`docs/implementation-status.md`](docs/implementation-status.md). Current working state and next steps:
[`PROJECT_STATE.md`](PROJECT_STATE.md).

## Context Management & Project Continuity

### General Principles

- Assume context compaction can happen at any time, either manually or automatically.
- Never rely exclusively on conversation history for important project information.
- Treat the actual codebase, project documentation, and Git history as the source of truth.
- Preserve continuity across context compactions, interruptions, and new sessions.
- Never sacrifice implementation quality or correctness to reduce context usage.

### Persistent Project State

Maintain a `PROJECT_STATE.md` file in the project root. Create it if it does not exist.
Keep it continuously updated with:

- Current project goals and requirements.
- Active tasks and their implementation status.
- Completed tasks and milestones.
- Architectural and technical decisions, including their rationale.
- Relevant files and their purpose.
- Current work in progress, including partially implemented changes.
- Known bugs, blockers, and unresolved issues.
- Test results and validation status.
- Failed or rejected approaches and why they were abandoned.
- Pending requirements and dependencies.
- The exact next actionable implementation steps.

Update `PROJECT_STATE.md`:

- After completing a significant subtask or milestone.
- After making important architectural decisions.
- After significant implementation changes.
- After discovering important bugs or blockers.
- Before ending a session, whenever possible.
- Before context compaction, whenever possible.

Keep the file concise, accurate, structured, and actionable. Remove obsolete information and avoid unnecessary
duplication or excessive logging.

### Compact Instructions

Whenever the conversation is compacted, manually or automatically, prioritize preserving:

1. Original user requirements, goals, and constraints.
2. Current task and implementation progress.
3. Explicit user instructions and preferences.
4. Architectural decisions and their rationale.
5. Modified files and relevant code locations.
6. Incomplete implementations and work in progress.
7. Unresolved bugs, blockers, and dependencies.
8. Test results and remaining validation requirements.
9. Failed approaches that should not be repeated.
10. The exact next actionable implementation steps.

Prioritize actionable project information over conversational details, redundant tool output, and historical
information that is no longer relevant.
Never discard unresolved requirements simply because they have not been addressed recently.

### Recovery After Compaction or Interruption

After manual or automatic context compaction, an interruption, or a new session:

1. Read `CLAUDE.md` and `PROJECT_STATE.md`.
2. Review the current repository state and relevant files.
3. Check Git status and relevant diffs when applicable.
4. Identify incomplete or partially implemented changes.
5. Reconcile any discrepancies between documentation and the actual codebase.
6. Recover the current task, requirements, and next implementation steps.
7. Resume work from the last verified state.

Do not restart completed tasks or repeat previous investigations without a concrete reason.
Do not assume that previous changes were successful without verification.
If the saved project state conflicts with the actual codebase, investigate and update the documentation accordingly.

### Autonomous Execution

- Continue working independently toward the user's stated objective.
- Break complex tasks into logical, verifiable subtasks.
- Maintain recoverable checkpoints throughout implementation.
- Validate significant changes with appropriate tests and checks.
- Do not mark tasks as completed until their implementation has been verified.
- Avoid unnecessary context consumption, repeated file reads, and redundant investigations.
- Do not stop solely because context compaction has occurred.
- Do not request user confirmation for routine, low-risk implementation decisions.
- Request clarification when requirements are genuinely ambiguous or when a decision has significant irreversible
  consequences.
- Never silently expand the project scope or alter agreed requirements.
- Never commit, push, delete important files, or perform destructive operations without appropriate authorization.

### Documentation Responsibilities

- `CLAUDE.md`: Persistent project rules, conventions, architecture guidelines, and working instructions.
- `PROJECT_STATE.md`: Current implementation status, active tasks, unresolved issues, and next steps.
- Git history: Actual versioned implementation changes and completed checkpoints.
- Project documentation: Long-term technical knowledge and architectural explanations.

Keep these responsibilities separate. Do not overload `CLAUDE.md` with temporary progress information.

### Primary Objective

Ensure that work can continue reliably after any context compaction, interruption, or session restart, with minimal
loss of important project knowledge, minimal duplicated effort, and no unnecessary degradation of implementation
quality.
