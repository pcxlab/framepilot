# FramePilot

A clean-room, local web application foundation for an agent-led video editing workflow. The interface runs in a browser; the Node.js backend and media processing run locally. Desktop packaging can be considered later.

## Version 0.2 — Media Intelligence
- Import multiple local media files into the project workspace.
- Discover every FFprobe stream independently, including audio, video and other stream types.
- Preserve codec/profile, dimensions, frame rate, pixel format, sample rate, channels, channel layout, bitrate, timing, language, title and disposition metadata when available.
- Expand each source to inspect its individual streams.
- Assign generic stream roles and independently enable or exclude streams.
- Persist the project inventory and stream choices in `workspace/project.json`.
- Expose media inspection results to the agent planning boundary.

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

## Notes
Imported media is copied into `workspace/<project-id>/`. Project metadata is stored in `workspace/project.json`. Workspace media and project data are excluded from Git. The initial upload limit is 2 GB per file. Agent planning remains deterministic in this milestone; provider/model integration, synchronization, timeline editing, rendering and render verification are subsequent milestones.
