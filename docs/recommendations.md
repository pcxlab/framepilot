# Semantic Editing Recommendations Contract (`v1.0.0`)

`server/recommendations.mjs` generates strictly **read-only, non-auto-applied** editing recommendations from content-understanding output (`v1.0.0`). It never modifies `project.edl`, `project.sync`, `intelligence.json`, or triggers FFmpeg rendering.

## Feature Flag

- `FRAMEPILOT_RECOMMENDATIONS=1` (or `true` / `yes` / `on`)
- Default: **disabled** (`POST /api/intelligence/recommend` returns `403`).

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/intelligence/recommend/status` | Reports feature-flag state, schema version, registered recommenders, and `noAutoApply` / `readOnly` guarantees. |
| `POST` | `/api/intelligence/recommend` | Accepts `{ recommenderId?: string, understanding?: UnifiedDoc, useMockUnderstanding?: boolean }` and returns validated recommendations (`200`). Never modifies project state or approved EDLs. |

## Hard Guarantees

Every recommendations document enforces:
- `guarantees.noAutoApply === true`
- `guarantees.readOnly === true`
- `guarantees.requiresUserApproval === true`
- Every recommendation entry enforces `autoApply === false`, non-empty `evidence[]`, `rationale`, valid `severity` (`info | low | medium | high`), and explicit `confidence` (`{ level: 'low' | 'medium' | 'high' | 'uncalibrated', score: number ∈ [0,1] | null, basis }`).
