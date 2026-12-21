# Night Shift Hackathon — Session Handoff

## Project Location & Status
- **Repo root:** `C:\Users\KIIT\night-shift` (git initialized on `main`, MIT licensed)
- **Hackathon:** WeMakeDevs × Sonar × Future AGI — **Night Shift** (`Dec 17–23, 2026`, closes **Wed Dec 23, 11:59 PM IST**)
- **Tools already installed & verified on this PC:**
  - **Omega CLI:** `@future-agi/omega` `v1.9.0` (`omega --version` OK)
  - **Tirion CLI + Desktop:** `v0.5.0.983` at `%LOCALAPPDATA%\Programs\tirion\tirion.exe` (`tirion doctor` OK — Windows restricted-token sandbox, Chrome browser automation, and Git checkpoints all passing)
  - **GitHub CLI (`gh`):** Logged in as `monickverma` (`repo`, `workflow`, `gist`, `read:org`)
  - **Node:** `v26.7.0`, **npm:** `10.9.4`, **pnpm**, **Python 3.13**

## Key Files Already Prepared
- `ARCHITECTURE.md` — Full Aiden Johnston Day 90 ("Agents While You Sleep") + Day 140 Columbia Fleet Dashboard + T3 Code inspired 4-lane architecture on Omega (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`) + Tirion (`tirion --prompt`, Recipe 52) + SonarQube
- `TIRION_PROMPT.md` — Master autonomous prompt ready to feed directly into Tirion (`tirion --prompt "@TIRION_PROMPT.md"`)
- `nightshift.config.json` — Front-loaded authority, budgets, 4 lanes, hook rules, Sonar & dashboard config
- `sonar-project.properties` — Ready for SonarQube Cloud (`monickverma_night-shift`)
- `.env.example`, `.gitignore`, `LICENSE`

## Exact 100-Point Scorecard Targets
1. **Tirion + SonarQube (25 pts):** Build with Tirion; unmodified SonarQube Cloud Quality Gate passing on `main`.
2. **Omega (25 pts):** Use `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` (**never** `@omega/*`); specialist roles + disk checkpoints (`SIGKILL` recovery with zero repeated finished work) + genuine **6+ hour unattended run** in `runs/night-shift.log`.
3. **Both Tools Together — Tie-Breaker (20 pts, "Best" tier):** Omega agents delegate every code change to `tirion --prompt` (Recipe 52) and nothing passes until SonarQube Quality Gate passes.
4. **Real Team Trust (20 pts):** Explaining pre-exec guardrail hooks + isolated git worktrees + draft PRs only (never auto-merge to `main`).
5. **Demo Video ≤ 3 min (10 pts):** Show Tirion building, agents running, and the pull-the-plug test (judges also run pull-the-plug themselves on top finalists).
6. **Bonuses:**
   - **Best Morning Report (AirPods 5):** Clear, useful, brutally honest about failures/skips + 30s spoken briefing audio + Columbia dashboard.
   - **Best Social Post (Keychron):** X (`@SonarSource`, `@FutureAGI_`, `@WeMakeDevs`) + LinkedIn (Sonar, Future AGI, WeMakeDevs).
   - **Apple HomeView Draw:** Star `future-agi/omega` on GitHub.

## Immediate Next Steps in the New Project Session
1. Confirm Tirion provider sign-in (`tirion auth status`).
2. Create public GitHub repo `monickverma/night-shift` and connect SonarQube Cloud (`monickverma_night-shift`) + optional `tirion vortex setup`.
3. Launch Tirion headlessly on `TIRION_PROMPT.md` and iterate until `npm test`, `npm run typecheck`, `npm run build`, `npm run pull-the-plug`, Columbia dashboard, Morning Briefing Report, and SonarQube Quality Gate are all 100% green.
4. Start the real **6+ hour unattended overnight run** (`runs/night-shift.log`) well ahead of the Wed Dec 23 11:59 PM IST deadline.
