# Night Shift engineering workflow

When Codex leads development on this project, Codex owns investigation, design, implementation planning, acceptance criteria, test strategy, and final review.

- Codex prepares a scoped implementation brief for Tirion with the relevant files, expected behavior, constraints, and verification steps.
- Tirion implements the requested changes and tests. A Tirion worker executes its assigned brief directly without delegating it again.
- Codex inspects the actual diff, runs the relevant checks independently, and sends any corrections back to Tirion. If Tirion cannot run, Codex diagnoses the blocker and reports it before taking over implementation.

At runtime, Omega coordinates Night Shift's lanes, checkpoints, and review. Tirion executes the live coding tasks. Distinguish simulated demo results from live execution when reporting evidence.