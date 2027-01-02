# FramePilot — Semantic Provider Integration (Milestone 8A.3)

FramePilot's semantic analysis layer (`server/semantic-provider.mjs`) connects a vendor-neutral, pluggable provider adapter to the validated semantic-events sidecar (`server/semantic-events.mjs`), recommendation engine (`server/recommendation-engine.mjs`), and trim-safety gate (`server/proposed-edl.mjs`).

> **Core safety guarantee:** Semantic output is **evidence only**, never an editing decision. Providers cannot modify `project.edl`, mutate sync state, approve proposals, or force `suggestedAction.autoApply: true`. Analysis runs **only** on explicit trigger (`POST /api/intelligence/semantic/run` or `runSemanticAnalysis()`), never on server startup or `GET` requests.

## 1. Built-in Provider Adapter

| Provider ID | Kind | Protocol | Dependencies |
|---|---|---|---|
| `openai-compatible` | `local-llm` (loopback) or `cloud-llm` (external opt-in) | HTTP `POST <baseUrl>/chat/completions` (`response_format: json_object`) | Zero extra packages (uses Node built-in `fetch`) |

Loopback hosts (`127.0.0.1`, `localhost`, `::1`, `[::1]`) are treated as local/offline (`externalDataTransfer: false`) and require no API key. Any non-loopback host is treated as external (`externalDataTransfer: true`) and is **blocked** with `403 EXTERNAL_CONSENT_REQUIRED` unless both explicit consent and an API key are configured.

## 2. Environment Configuration

| Variable | Purpose | Required |
|---|---|---|
| `FRAMEPILOT_SEMANTIC_PROVIDER` | Default provider ID (e.g., `openai-compatible`) | Yes (unless `providerId` is passed explicitly) |
| `FRAMEPILOT_SEMANTIC_BASE_URL` | Base URL ending before `/chat/completions` (e.g., `http://127.0.0.1:11434/v1`) | Yes |
| `FRAMEPILOT_SEMANTIC_MODEL` | Model identifier served by the endpoint | Yes |
| `FRAMEPILOT_SEMANTIC_API_KEY` | Bearer token; never logged or returned in API/status responses | Required for external endpoints only |
| `FRAMEPILOT_SEMANTIC_ALLOW_EXTERNAL` | Set to `1`/`true` to explicitly permit non-loopback transcript transfer | Required for external endpoints only |
| `FRAMEPILOT_SEMANTIC_TIMEOUT_MS` | Request timeout in ms (default `60000`, clamped `1000..300000`) | Optional |

### Minimal Local Prerequisite (No Automatic Installs or Downloads)
To run genuine real-provider inference locally:
1. Install and start a local OpenAI-compatible server on loopback (e.g., Ollama, LM Studio, or `llama-server`).
2. Load a suitable instruction-following JSON-capable model manually.
3. Configure `FRAMEPILOT_SEMANTIC_PROVIDER=openai-compatible`, `FRAMEPILOT_SEMANTIC_BASE_URL`, and `FRAMEPILOT_SEMANTIC_MODEL`.

## 3. Data Privacy & Payload Scope
- Sends **only** timestamped transcript segment IDs, source/stream IDs, source start/end seconds, and secret-redacted excerpt text (`redactSensitiveText`, max 600 chars per segment).
- Never sends raw video/audio media files.
- Never exposes API keys, key prefixes, or URL query strings/credentials in status responses, prompts, persisted sidecars, or errors.

## 4. API Endpoints

- **`GET /api/intelligence/semantic/status`** (read-only) — Reports `configuredProviderId`, `providers`, `activeJob`, `semanticState`, and `guarantees`.
- **`POST /api/intelligence/semantic/run`** (explicit trigger) — Accepts optional `{ providerId, timeoutMs, analysisConfig }`. Executes analysis under a per-project concurrency lock (`409 JOB_ALREADY_RUNNING`), rechecks the live input fingerprint before writing (`409 STALE_INPUT_DURING_ANALYSIS`), rejects `mock` output (`MOCK_OUTPUT_REJECTED`), and saves atomically.
- **`POST /api/intelligence/semantic/cancel`** — Aborts the active semantic run for the active project (`{ cancelled }`).

## 5. Error, Freshness & `lastValid` Semantics
- **HTTP & format failures:** `401/403` → `AUTH_FAILED`, `429` → `RATE_LIMITED`, network error → `PROVIDER_UNAVAILABLE`, empty/malformed JSON → `EMPTY_OUTPUT`/`MALFORMED_OUTPUT`, timeout → `504 TIMEOUT`, cancel → `499 CANCELLED`.
- **Language compatibility:** Whisper `mismatch` (e.g., English-only model configured for Hindi) fails closed with `400 UNSUPPORTED_LANGUAGE`. English-only unverified transcripts record an explicit uncertainty reason on emitted events.
- **Unmapped sources:** When no EDL exists or an event cannot map cleanly, `timeMappingStatus` stays `'source_only_unmapped'` with `null` timeline timestamps (never fabricated).
- **Confidence:** Remains `{ level: 'uncalibrated', score: null }` unless the provider explicitly declares `capabilities.calibratedConfidence === true`.
- **`lastValid` protection:** Only schema-valid `status: 'complete'` runs matching the live input fingerprint promote `lastValid`. Partial, failed, stale, rejected-mock, timed-out, or cancelled runs never overwrite a prior complete `lastValid`.

## 6. How to Verify a Real Provider Run
1. Check `GET /api/intelligence/semantic/status` and confirm `ready: true` and expected `externalDataTransfer`.
2. Ensure current audio intelligence (`transcription.status === 'ok'`) exists for the target disposable project.
3. Run `POST /api/intelligence/semantic/run` (or click **Run semantic analysis** in the Intelligence view).
4. Confirm response `envelope.status === 'complete'`, `envelope.provider.kind` is `'local-llm'` or `'cloud-llm'` (not `'mock'`), and downstream `runRecommendationEngine` reports `upstreamStatus.semantic.trusted === true`.

## 7. Intelligence UI Integration (Milestone 8A.4)
- **Where it appears:**
  - **Intelligence → Overview:** Compact **Semantic Analysis Provider** panel showing configured provider ID, kind (`Local LLM` vs `Cloud / external LLM` vs `Mock / test only`), backend readiness, model ID, supported languages/capabilities, external data transfer & consent notice, explicit **Run semantic analysis** button, and conditional **Cancel** button (visible only while a job is actively running).
  - **Intelligence → Semantic tab:** Full semantic lifecycle banner, privacy/verification notice, `lastValid` preservation summary, classification filter chips (`All`, `Protective`, `Review only`, `Trim candidates`, `Uncertain`), and expandable event rows with evidence/transcript excerpts, competing hypotheses, uncertainty reasons, uncalibrated confidence display, and provenance.
  - **Intelligence → Recommendations tab:** Surfaces `upstreamStatus.semantic` banner, `semanticProtection` blocked-trim reasons, `semanticProvenance` badges (including mock-vs-real distinction and source-only warning), hypotheses, and uncertainty inside each recommendation card.
- **Explicit run & cancellation:** Analysis never starts automatically on tab open, project load, polling, or recommendation refresh. Duplicate runs are blocked while active. External endpoints clearly warn that redacted transcript text may leave the machine and require backend consent. No progress percentage is fabricated while running.
- **Source vs. timeline ranges:** Source intervals are labeled `src MM:SS.ss→MM:SS.ss`. Canonical timeline intervals (`tl ...`) and jump actions appear **only** when `timeMappingStatus === 'mapped'`; `source_only_unmapped` and `outside_edl_trim` events never show fabricated timeline coordinates or jump links.
- **Lifecycle states shown:** `not_configured`, `unavailable` / `consent required`, `idle` (`Not analyzed`), `running`, `complete`, `partial`, `failed`, `stale`, `unsupported` (`Unsupported schema`), `corrupt`, and `invalid`. Mock/test runs are explicitly labeled untrusted and excluded from recommendation trust.
- **Safety:** Semantic events are strictly review-only (`autoApply: false`) with no direct apply button. `topic_boundary` remains a review-only suggestion (no chapter export/rendering). Existing proposal approval remains the sole path for EDL changes.

## 8. Known Limitations & Deferred Work
- **No real-provider execution was run on this host** during Milestones 8A.3–8A.4 (no local LLM binary/model or external credentials/consent configured; network calls disallowed). The UI truthfully reports real-provider evidence as unverified until a real backend run returns `status: 'complete'` from a non-mock provider.
- **Deferred to Milestone 8A.5:** Real-recording semantic evaluation and prompt/quality calibration (including multilingual model benchmarking).
