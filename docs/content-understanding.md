# Content Understanding Layer Contract (`v1.0.0`)

`server/content-intel.mjs` provides a thin, provider-independent abstraction for multimodal video-content understanding. It is **strictly decoupled** from real FFmpeg detection (`server/audio-intel.mjs`, `server/visual-intel.mjs`), EDL planning (`server/edl.mjs`), synchronization (`server/sync.mjs`), and rendering (`server/render.mjs`).

## Feature Flag

Content understanding endpoints are gated behind an explicit opt-in environment variable:

- `FRAMEPILOT_CONTENT_UNDERSTANDING=1` (or `true` / `yes` / `on`)
- Default: **disabled** (`POST /api/intelligence/understand` returns `403`).

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/intelligence/understand/status` | Reports feature-flag state, schema version, and registered providers with capabilities. |
| `POST` | `/api/intelligence/understand` | Runs a registered provider (default `"mock"`) read-only and returns the validated unified schema. Body: `{ providerId?: string, options?: { mergeExistingFfmpeg?: boolean, durationSeconds?: number } }`. |

Running `POST /api/intelligence/understand` **never** runs FFmpeg, **never** writes `intelligence.json`, and **never** modifies `project.edl` or `project.sync`.

## Provider Interface

```js
{
  id: 'my-provider',
  kind: 'mock' | 'deterministic' | 'local-llm' | 'cloud-llm',
  label: 'Human-readable description',
  capabilities: {
    shotBoundaries: false, // optional per provider
    freezes: false,        // optional per provider
    blacks: false,         // optional per provider
    ocrText: false,        // optional per provider
    captions: false,       // optional per provider
    audioEvents: false,    // optional per provider
    topics: true,          // optional per provider
    highlights: true       // optional per provider
  },
  async understand({ project, intelligence, options }) {
    // Must return a valid unified document (unsupported sections as [])
  }
}
```

Register additional providers via `registerContentProvider(provider)`. Unsupported capabilities stay declared `false` with empty `[]` arrays so downstream consumers never mistake missing data for empty detections.

## Unified Output Schema (`v1.0.0`)

```json
{
  "schemaVersion": "1.0.0",
  "projectId": "<project-id>",
  "generatedAt": "<ISO-8601>",
  "provider": {
    "id": "mock",
    "kind": "mock",
    "label": "Deterministic Mock Provider (testing only)",
    "capabilities": {
      "shotBoundaries": true,
      "freezes": true,
      "blacks": true,
      "ocrText": true,
      "captions": true,
      "audioEvents": true,
      "topics": true,
      "highlights": true
    }
  },
  "shotBoundaries": [{ "id": "...", "sourceId": "...", "streamId": "...", "sourceTimeSeconds": 5.0, "timelineTimeSeconds": 5.0, "score": null, "method": "mock" }],
  "freezes": [{ "id": "...", "sourceId": "...", "streamId": "...", "sourceStartSeconds": 0, "sourceEndSeconds": 2, "durationSeconds": 2, "timelineStartSeconds": 0, "timelineEndSeconds": 2, "method": "mock" }],
  "blacks": [{ "id": "...", "sourceId": "...", "streamId": "...", "sourceStartSeconds": 0, "sourceEndSeconds": 1, "durationSeconds": 1, "timelineStartSeconds": 0, "timelineEndSeconds": 1, "method": "mock" }],
  "ocrText": [{ "id": "...", "sourceId": "...", "streamId": "...", "text": "...", "sourceTimeSeconds": 0.5, "timelineTimeSeconds": 0.5, "region": { "x": 40, "y": 40, "width": 320, "height": 64 }, "confidence": null, "method": "mock" }],
  "captions": [{ "id": "...", "sourceId": "...", "streamId": "...", "text": "...", "sourceStartSeconds": 0, "sourceEndSeconds": 3, "durationSeconds": 3, "timelineStartSeconds": 0, "timelineEndSeconds": 3, "method": "mock" }],
  "audioEvents": [{ "id": "...", "sourceId": "...", "streamId": "...", "eventType": "pause", "sourceStartSeconds": 3, "sourceEndSeconds": 4, "durationSeconds": 1, "timelineStartSeconds": 3, "timelineEndSeconds": 4, "method": "mock" }],
  "topics": [{ "id": "...", "title": "...", "summary": "...", "sourceStartSeconds": 0, "sourceEndSeconds": 5, "timelineStartSeconds": 0, "timelineEndSeconds": 5, "basis": "mock" }],
  "highlights": [{ "id": "...", "kind": "callout", "title": "...", "reason": "...", "timelineStartSeconds": 1, "timelineEndSeconds": 4, "basis": "mock" }],
  "provenance": {
    "realFfmpegMerged": false,
    "mockDataIncluded": true,
    "notes": ["..."]
  }
}
```

## Separating Real FFmpeg Detection from Understanding Providers

- Real deterministic detections stay in `workspace/<projectId>/intelligence.json` via `server/audio-intel.mjs` and `server/visual-intel.mjs`.
- `mapExistingIntelligenceToUnified(intelligence)` converts existing real FFmpeg events into the unified contract **without** invoking FFmpeg.
- When `options.mergeExistingFfmpeg: true` is passed alongside a partial provider (e.g., an LLM provider that only declares `topics: true, highlights: true`), existing real FFmpeg detections populate the provider's unsupported sections and `provenance.realFfmpegMerged` is set to `true`.
