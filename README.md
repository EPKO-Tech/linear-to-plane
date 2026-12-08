# linear-to-plane

Migrate your issues from **Linear** to a self-hosted **[Plane](https://plane.so)** instance — with structure, not just a flat dump.

A single, dependency-light TypeScript script. It exports everything from Linear over the GraphQL API and loads it into Plane over the public REST API, then **reconstructs hierarchy** from your Linear labels into Plane **Modules** and **Cycles**.

> Built for a real Linear → self-hosted Plane migration. See [Status](#status).

## What it migrates

- **Projects** (Linear teams/projects → Plane projects, with a generated identifier)
- **Issues** — title, description (Markdown → HTML), priority, due date
- **States** — configurable map; can create custom states (e.g. `In Review`)
- **Labels** — with colors, created on demand
- **Comments** — in chronological order, each with an author/date header
- **Sub-issues** — parent/child relationships (within a project)
- **Assignees** — matched by email against your Plane workspace members
- **Structure from labels** →
  - label prefixes like `epic:` / `phase:` → **Modules** (epics, milestones)
  - label prefixes like `sprint:` → **Cycles** (sprints)
- **A footer** on every issue linking back to the original Linear issue

Everything is **idempotent and resumable**: every object is created with Linear's ID as `external_id`, and a local state file maps `linearId → planeId`. Interrupt and re-run at will — no duplicates.

## Requirements

- Node.js 18+ (uses the built-in `fetch`)
- A self-hosted Plane instance you administer (recent Plane v1.x)
- A Linear **Personal API key** and a Plane **Personal Access Token**

## Setup

```bash
git clone https://github.com/EPKO-Tech/linear-to-plane.git
cd linear-to-plane
npm install

cp .env.example .env
cp migration.config.example.json migration.config.json
```

Fill in `.env`:

```
LINEAR_API_KEY=lin_api_...          # Linear → Settings → Security & access → Personal API keys
PLANE_API_KEY=plane_api_...         # Plane → your profile → Personal Access Tokens
PLANE_BASE_URL=https://plane.example.com
PLANE_WORKSPACE_SLUG=your-workspace # the <slug> in https://plane.example.com/<slug>/
```

> The Plane token owner becomes the creator/owner of everything created. Assignees are matched by email, so **invite (and have people accept) your team in Plane first** if you want issues assigned to them — pending invites don't count. Unmatched assignees are left blank (the original is still recorded in the footer).

## Usage

Always start with a dry run — it writes nothing and prints the full mapping (projects, states, labels, assignees, and the module/cycle plan):

```bash
npm run migrate -- --dry-run
```

Pilot a single project and spot-check it in the UI:

```bash
npm run migrate -- --project "My Project"
```

Full run:

```bash
npm run migrate
```

### Flags

| Flag | Description |
| --- | --- |
| `--dry-run` | Export + mapping tables only, no writes |
| `--project <name>` | Migrate a single project (`General` = issues with no project) |
| `--limit <n>` | Process at most `n` issues |
| `--config <path>` | Config file (default `migration.config.json`) |
| `--state-file <path>` | Resume/state file (default `.linear-plane-migration.json`) |

If a run is interrupted or some items fail, just run the same command again — completed items are skipped, failures retried.

## Configuration

`migration.config.json` controls all the mapping. Copy `migration.config.example.json` and adjust:

```jsonc
{
  "throttleMs": 1250,                  // ~48 req/min, under Plane's default 60/min
  "noProjectName": "General",          // bucket for issues with no Linear project

  "stateMap": {                        // Linear state name -> Plane state name
    "Backlog": "Backlog",
    "Todo": "Todo",
    "In Progress": "In Progress",
    "In Review": "In Review",
    "Done": "Done",
    "Canceled": "Cancelled"
  },
  "fallbackState": "Backlog",          // used for any unmapped state
  "customStates": [                    // states to create if missing
    { "name": "In Review", "group": "started", "color": "#F59E0B" }
  ],

  "priorityMap": { "0": "none", "1": "urgent", "2": "high", "3": "medium", "4": "low" },

  "containers": {
    "modulePrefixes": ["epic:", "phase:"],   // labels -> Plane Modules
    "cyclePrefixes":  ["sprint:"]            // labels -> Plane Cycles
  },

  "footer": true                       // append a "Migrated from Linear" footer
}
```

**How the structure mapping works.** Plane's public API exposes **Modules** and **Cycles** but not native Epics, so this tool maps your label-based structure onto those:

- A label like `epic:booking` becomes a Module named `epic booking`; every issue carrying that label is added to it. An issue can be in several Modules at once, so `epic:` and `phase:` coexist.
- A label like `sprint:1` becomes a Cycle named `sprint 1`. An issue belongs to a single Cycle.
- Names are sanitized (Plane rejects special characters) — `epic:E1-booking` → `epic E1 booking`.

Don't use label-based structure? Set the prefix arrays to `[]` and you'll get a clean issues + labels + sub-issues migration.

## Notes & gotchas

These are baked into the tool, but worth knowing:

- **Rate limit.** Defaults to ~48 req/min. Larger workspaces take a while (roughly two requests per issue, plus comments). Some Plane deployments let you raise `API_KEY_RATE_LIMIT` temporarily.
- **Module/Cycle views** are created disabled by API — the tool enables them per project automatically.
- **Cycles** require the project id in the request body (not just the URL); handled for you.
- **Project/module/cycle names** can't contain special characters in Plane; they're sanitized. Project **identifiers** are derived (uppercased, ≤6 chars).
- Keep **Linear read-only** during and after the migration; footers link back to the originals.

## Status

`v0.1` — used for a real production migration. The core (issues, comments, sub-issues, modules, cycles, resume) is solid; edge cases in other workspaces may surface. This repository is archived and no longer maintained, so it doesn't take issues or pull requests. Fork it if you need changes.

## Disclaimer

Provided **as-is** (MIT). It writes to your Plane instance. **Back up your Plane database** before a full run, and always `--dry-run` first. Not affiliated with Linear or Plane.

## License

[MIT](./LICENSE) © [EPKO](https://epko.tech)

---

Built by **[EPKO](https://epko.tech/en)**. We build custom software, automations and AI assistants for companies, and stay with them after launch. We run our own products in production, so we know what happens to a system in its second and third year. Migrating off SaaS onto your own servers? [Talk to us](https://epko.tech/en/contact).
