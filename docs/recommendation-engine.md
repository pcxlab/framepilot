# Intelligent Editing Recommendation Engine (`v1.0.0`)

`server/recommendation-engine.mjs` is FramePilot's provider-independent recommendation layer that consumes Content Understanding output (or existing `intelligence.json` detections) and produces reproducible, evidence-backed editing recommendations without ever modifying `project.edl` or `project.sync`.

## Architecture

```mermaid
flowchart LR
  Intel["intelligence.json / Unified Understanding v1.0.0"] --> Engine["server/recommendation-engine.mjs"]
  Engine --> Store["workspace/<projectId>/recommendations.json"]
  Store --> Bridge["convertRecommendationsToProposedEdl"]
  Bridge --> Proposal["server/proposed-edl.mjs (Milestone 5)"]
  Proposal --> Approve["Explicit User Approval"]
  Approve --> Apply["New EDL Version (prior EDL immutable)"]
```

- **Backward compatible:** Existing Milestone 4 mock recommender (`server/recommendations.mjs`) remains available unchanged.
- **No auto-apply:** Recommendations always carry `autoApply: false`, `status: "pending"`, and never write `project.edl` or `project.sync`.

## Feature Flag

- `FRAMEPILOT_RECOMMENDATIONS=1` (or `true` / `yes` / `on`)
- Default: **disabled** (`403` on recommendation endpoints).

## Recommendation Categories

- **`pacing`** — `long_silence`, `excessive_pause`, `poor_pacing_density`
- **`audio`** — `audio_analysis_incomplete`, `audio_discontinuity` (muted/missing segments; no invented loudness metrics)
- **`visual`** — `freeze_frame`, `black_frame`, `scene_transition`
- **`presentation`** — `presenter_gap`, `chapter_opportunity`, `callout_opportunity`, `highlight_opportunity`
- **`timeline_sync`** — `sync_uncertainty` (from real `verificationState`), `timeline_discontinuity`

## Data Contract (`v1.0.0`)

Each recommendation includes:
- `id` — deterministic content-based hash (`rec-<12hex>`) preventing duplicate accumulation across repeated runs.
- `projectId`, `category`, `type`, `actionType`, `title`, `description`, `rationale`, `status` (`"pending"`), `autoApply` (`false`), `createdAt`.
- `severity`: `'info' | 'low' | 'medium' | 'high'`.
- `confidence`: `{ level: 'low' | 'medium' | 'high' | 'uncalibrated', score: number ∈ [0,1] | null, basis }`.
- `findingKind`: `'verified' | 'inferred' | 'requires_review'`.
- `startTime`, `endTime` (`number | null`).
- `evidence[]`: `{ kind, refId, sourceId, streamId, sourceStartSeconds, sourceEndSeconds, timelineStartSeconds, timelineEndSeconds, detail }`.
- `sourceReferences[]`: `{ mediaId, streamId, streamIndex, label }`.

## Provider Interface

```js
{
  id: 'my-provider',
  kind: 'deterministic' | 'local-llm' | 'cloud-llm',
  label: 'Provider description',
  async generate({ project, understanding, intelligence }) {
    return [/* Recommendation[] */];
  }
}
```

Register providers with `registerRecommendationProvider(provider)`.

## API Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/intelligence/recommend/status` | Reports flag state, registered mock & engine providers, persistence path, and guarantees. |
| `POST` | `/api/intelligence/recommend` | Runs Milestone 4 mock recommender (default) OR the deterministic engine (`{ useEngine: true }` / `{ mode: "engine" }` / `{ providerId: "deterministic" }`). |
| `GET` | `/api/intelligence/recommendations` | Lists deduplicated persisted recommendations for the active project (`workspace/<projectId>/recommendations.json`). |
| `GET` | `/api/intelligence/recommendations/:id` | Returns one persisted recommendation by ID. |
| `POST` | `/api/intelligence/recommendations/propose` | Converts explicitly approved recommendation IDs into a Milestone 5 `pending_approval` proposal (never applies automatically). |

## Persistence & Duplicate Prevention

- Stored separately in `workspace/<projectId>/recommendations.json`.
- Repeated runs deduplicate by deterministic `id`, preserving prior entries and reporting `addedThisRun` and `duplicatesSkipped`.

## Proposed EDL Integration & Approval Lifecycle

1. Call `POST /api/intelligence/recommend` with `{ useEngine: true }`.
2. User reviews recommendations via `GET /api/intelligence/recommendations`.
3. Call `POST /api/intelligence/recommendations/propose` with `{ approvedRecommendationIds: [...] }`.
4. Explicitly approve via `POST /api/edl/proposals/:id/approve` (bound to exact `baseEdlHash`).
5. Apply via `POST /api/edl/proposals/:id/apply` to create a new EDL version while keeping the previous approved EDL immutable in history and leaving `project.sync` untouched.

## Known Limitations

- Deterministic rules only in this milestone (no LLM/cloud provider wired yet).
- No UI panel for reviewing recommendations yet.
- Loudness inconsistency detection requires persisted `ebur128` measurements (not yet collected during `audio-intel`).
