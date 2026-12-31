# Agentic Video Editor — First Cut

A clean-room, local web application foundation for an agent-led video editing workflow. It is not copied from the Hassan repository. The interface runs in a browser; the Node.js backend and media processing run locally. Desktop packaging (Electron/Tauri) can be considered later without changing the product direction.

## First-cut capabilities
- Local React + TypeScript interface.
- Local Node.js API.
- Import media into the project workspace.
- Probe and retain **all** audio/video streams independently using FFprobe.
- Stream metadata includes codec, dimensions, frame rate, sample rate, channels, time base, start time and language where available.
- Initial agent planning boundary, separated from media execution.
- A deterministic starter plan that reports detected sources and identifies the next workflow decisions.

## Requirements
- Node.js 20+
- FFmpeg/FFprobe installed and available on PATH

## Run
```bash
npm install
npm run dev
```
Open http://127.0.0.1:5173

## Verify
```bash
npm test
npm run build
```

## Current limitations
This is the first vertical slice, not a finished editor. Agent planning is currently deterministic; no LLM provider is connected yet. Stream-role assignment, synchronization, timeline/EDL execution, graphics, rendering and render verification are next implementation phases. The 2 GB upload limit is for this initial cut. Imported media is copied into `workspace/`.
