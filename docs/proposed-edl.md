# Proposed EDL Contract (`v1.0.0`)

`server/proposed-edl.mjs` generates a strictly **read-only, pending-approval** proposed EDL from explicitly approved editing recommendations, diffed against the current approved EDL. It **never** auto-modifies, auto-approves, or auto-applies changes to the base EDL.

## Endpoints

- `GET /api/edl/proposals` — lists stored proposals (`workspace/<projectId>/proposals.json`).
- `POST /api/edl/propose`
  - Body: `{ recommendations: Recommendation[], approvedRecommendationIds: string[], persist?: boolean }`
  - Returns: `200 { proposal }` (never modifies `project.edl`).
- `POST /api/edl/proposals/:id/approve`
  - Body: `{ decision: 'approved' | 'rejected', baseEdlHash?: string, note?: string }`
  - Explicitly approves or rejects the stored proposal without touching `project.edl`.
- `POST /api/edl/proposals/:id/apply`
  - Applies an explicitly approved proposal to create a **new EDL version** (`approval.status: 'pending'`), preserving the previous approved EDL in `history`, existing `graphics`, and `project.sync` verbatim. Rejects unapproved proposals, stale `baseEdlHash`, or disallowed recommendation IDs.

## Hard Guarantees

- `proposal.status === 'pending_approval'`
- `proposal.guarantees`: `{ noAutoApply: true, readOnlyOnBaseEdl: true, requiresExplicitApproval: true, baseEdlModified: false }`
- `proposal.proposedEdl.approval.status === 'pending'`
- Every `operation.appliedToBase === false`
- Only recommendation IDs listed in `approvedRecommendationIds` are included.
- `proposal.diff` records exact structural differences (`graphicsAdded`, `graphicsModified`, `graphicsRemoved`, `segmentsChanged`, `totalDurationDeltaSeconds`, `cutCandidates`, `chaptersAdded`, `summary`).
