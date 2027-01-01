# FramePilot Playwright E2E Testing

The E2E suite runs deterministic browser tests against an **isolated temporary workspace** (`os.tmpdir()/framepilot-e2e-run/workspace`) using dedicated ports (`4399` backend / `5199` Vite UI) and synthetic FFmpeg-generated fixtures.

It **never** reads from or writes to `workspace/` or the `Prod Ready Trial` production project. The backend enforces a hard startup guard when `FRAMEPILOT_TEST_MODE=1`.

## Prerequisites

- Node.js 22+ and `npm`
- FFmpeg & FFprobe available on `PATH`
- Google Chrome installed (default), **or** Playwright's bundled Chromium:

```bash
npm run test:e2e:install
```

## Running Tests

```bash
# Using system Google Chrome (default on Windows dev machines)
npm run test:e2e

# Headed mode for visual debugging
npm run test:e2e:headed

# Using Playwright-bundled Chromium instead of system Chrome
E2E_USE_CHROMIUM=1 npm run test:e2e
```

## Artifacts

Failure screenshots, traces, and videos are written under `test-results/e2e/` and HTML reports under `playwright-report/`. Neither mixes with production deliverables.
