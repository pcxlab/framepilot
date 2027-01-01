import { existsSync } from 'node:fs';
import {
  SILENCE_DETECTION_FEATURE_ID,
  WHISPER_TRANSCRIPTION_FEATURE_ID,
  isSilenceDetectionEnabled,
  isWhisperTranscriptionEnabled,
  resolveWhisperModelPath
} from './audio-intel.mjs';
import {
  LOCALIZED_ACTIVITY_FEATURE_ID,
  VISUAL_ANALYSIS_FEATURE_ID,
  isLocalizedActivityEnabled,
  isVisualAnalysisEnabled
} from './visual-intel.mjs';
export {
  SILENCE_DETECTION_FEATURE_ID,
  WHISPER_TRANSCRIPTION_FEATURE_ID,
  VISUAL_ANALYSIS_FEATURE_ID,
  LOCALIZED_ACTIVITY_FEATURE_ID,
  isSilenceDetectionEnabled,
  isWhisperTranscriptionEnabled,
  isVisualAnalysisEnabled,
  isLocalizedActivityEnabled
};

export const PROJECT_TOGGLEABLE_FEATURE_IDS = Object.freeze([
  SILENCE_DETECTION_FEATURE_ID,
  WHISPER_TRANSCRIPTION_FEATURE_ID,
  VISUAL_ANALYSIS_FEATURE_ID,
  LOCALIZED_ACTIVITY_FEATURE_ID
]);
import {
  CONTENT_UNDERSTANDING_FLAG_ENV,
  isContentUnderstandingEnabled
} from './content-intel.mjs';
import { validatePipBorder } from './edl.mjs';
import { detectBrowserExecutable } from './graphics.mjs';
import { resolvePresenterPipGeometry } from './render.mjs';
import {
  RECOMMENDATIONS_FLAG_ENV,
  isRecommendationsEnabled
} from './recommendations.mjs';

export const FEATURE_REGISTRY_SCHEMA_VERSION = '1.0.0';

/**
 * Static, declarative catalog of existing FramePilot features.
 * Strictly read-only metadata — does NOT load plugins, mutate configuration,
 * or alter any existing feature default or behavior.
 */
export const FEATURE_DEFINITIONS = Object.freeze([
  // --- Core platform capabilities (always enabled; independent of optional intelligence) ---
  {
    id: 'media-ingestion',
    name: 'Media Ingestion & Probing',
    description: 'Streaming large-file uploads and FFprobe stream discovery.',
    category: 'core',
    core: true,
    defaultEnabled: true,
    envFlag: null,
    costTier: 'none-local',
    dependencies: ['ffprobe'],
    removable: false
  },
  {
    id: 'synchronization',
    name: 'Synchronization Engine',
    description: 'Multi-source offset alignment, provenance tracking, and drift detection.',
    category: 'core',
    core: true,
    defaultEnabled: true,
    envFlag: null,
    costTier: 'none-local',
    dependencies: ['ffmpeg', 'ffprobe'],
    removable: false
  },
  {
    id: 'edl-planning',
    name: 'EDL Planning & Approvals',
    description: 'Deterministic versioned EDL generation, history, and hash-bound approvals.',
    category: 'core',
    core: true,
    defaultEnabled: true,
    envFlag: null,
    costTier: 'none-local',
    dependencies: [],
    removable: false
  },
  {
    id: 'rendering',
    name: 'FFmpeg Renderer & Export',
    description: 'Deterministic MP4 audiovisual and native WAV/M4A audio-only rendering.',
    category: 'core',
    core: true,
    defaultEnabled: true,
    envFlag: null,
    costTier: 'none-local',
    dependencies: ['ffmpeg', 'ffprobe'],
    removable: false
  },
  {
    id: 'quality-assurance',
    name: 'Independent Quality Assurance',
    description: 'Post-render technical, visual, sync, caption, and human-approval QA workflow.',
    category: 'core',
    core: true,
    defaultEnabled: true,
    envFlag: null,
    costTier: 'none-local',
    dependencies: ['ffmpeg', 'ffprobe'],
    removable: false
  },
  {
    id: 'audit-log',
    name: 'Audit Log & Integrity Chain',
    description: 'Append-only SHA-256 hash-chained operational and approval audit history.',
    category: 'core',
    core: true,
    defaultEnabled: true,
    envFlag: null,
    costTier: 'none-local',
    dependencies: [],
    removable: false
  },

  // --- Optional editorial / presentation capabilities ---
  {
    id: 'captions',
    name: 'Captions & Subtitles',
    description: 'Transcript-to-caption generation, SRT/WebVTT export, and burned-in ASS rendering.',
    category: 'editorial',
    core: false,
    defaultEnabled: true,
    envFlag: null,
    costTier: 'none-local',
    dependencies: ['ffmpeg'],
    removable: true
  },
  {
    id: 'graphics-overlays',
    name: 'Motion Graphics Overlays',
    description: 'Remotion lower-third, callout, and highlight overlays with frame preview.',
    category: 'editorial',
    core: false,
    defaultEnabled: true,
    envFlag: null,
    costTier: 'none-local',
    dependencies: ['ffmpeg', 'browser-executable'],
    removable: true
  },
  {
    id: 'circular-presenter-border',
    name: 'Circular Presenter Border',
    description: 'Optional configurable border ring around circular Presenter PiP overlays.',
    category: 'editorial',
    core: false,
    defaultEnabled: false,
    envFlag: null,
    costTier: 'none-local',
    dependencies: ['ffmpeg'],
    removable: true
  },

  // --- Optional local intelligence & recommendation capabilities ---
  {
    id: 'silence-detection',
    name: 'Audio Silence Detection',
    description: 'Editorial FFmpeg silencedetect pause and speech-interval analysis.',
    category: 'intelligence',
    core: false,
    defaultEnabled: true,
    envFlag: null,
    costTier: 'none-local',
    dependencies: ['ffmpeg'],
    removable: true
  },
  {
    id: 'whisper-transcription',
    name: 'Local Whisper Transcription',
    description: 'Local FFmpeg built-in whisper.cpp speech-to-text transcription.',
    category: 'intelligence',
    core: false,
    defaultEnabled: true,
    envFlag: null,
    costTier: 'none-local',
    dependencies: ['ffmpeg', 'whisper-model'],
    removable: true
  },
  {
    id: 'visual-analysis',
    name: 'Visual Intelligence Analysis',
    description: 'Local FFmpeg scene-change, freeze-frame, and black-frame detection.',
    category: 'intelligence',
    core: false,
    defaultEnabled: true,
    envFlag: null,
    costTier: 'none-local',
    dependencies: ['ffmpeg'],
    removable: true
  },
  {
    id: 'localized-activity',
    name: 'Localized Screen-Activity Detection',
    description: 'Lightweight downscaled grid frame-differencing to catch typing, code edits, and subtle UI changes missed by global scdet.',
    category: 'intelligence',
    core: false,
    defaultEnabled: true,
    envFlag: null,
    costTier: 'none-local',
    dependencies: ['ffmpeg'],
    removable: true
  },
  {
    id: 'content-understanding',
    name: 'Content Understanding Layer',
    description: 'Provider-independent unified content-understanding API (feature-flagged).',
    category: 'intelligence',
    core: false,
    defaultEnabled: false,
    envFlag: CONTENT_UNDERSTANDING_FLAG_ENV,
    costTier: 'none-local',
    dependencies: [],
    removable: true
  },
  {
    id: 'recommendations',
    name: 'Editing Recommendation Engine',
    description: 'Evidence-backed recommendation generation and conflict analysis (feature-flagged).',
    category: 'intelligence',
    core: false,
    defaultEnabled: false,
    envFlag: RECOMMENDATIONS_FLAG_ENV,
    costTier: 'none-local',
    dependencies: [],
    removable: true
  }
]);

const DEPENDENCY_LABELS = Object.freeze({
  ffmpeg: { label: 'FFmpeg binary', kind: 'binary' },
  ffprobe: { label: 'FFprobe binary', kind: 'binary' },
  'whisper-model': { label: 'Local Whisper model file', kind: 'model' },
  'browser-executable': { label: 'Headless browser for Remotion', kind: 'runtime' }
});

/**
 * Evaluates current environment dependencies as safe booleans only.
 * Never returns filesystem paths, secret values, or raw environment contents.
 */
export function probeFeatureDependencies({
  ffmpegAvailable = false,
  ffprobeAvailable = false,
  whisperModelAvailable = undefined,
  browserAvailable = undefined
} = {}) {
  const hasWhisper =
    typeof whisperModelAvailable === 'boolean'
      ? whisperModelAvailable
      : existsSync(resolveWhisperModelPath());
  const hasBrowser =
    typeof browserAvailable === 'boolean'
      ? browserAvailable
      : Boolean(detectBrowserExecutable());

  return {
    ffmpeg: Boolean(ffmpegAvailable),
    ffprobe: Boolean(ffprobeAvailable),
    'whisper-model': hasWhisper,
    'browser-executable': hasBrowser
  };
}

function resolveEnabledState(def, { project = null, env = process.env } = {}) {
  if (def.core) {
    return { enabled: true, enabledSource: 'core' };
  }

  // Existing env-flagged capabilities preserve their exact existing helpers & defaults.
  if (def.id === 'content-understanding') {
    return {
      enabled: isContentUnderstandingEnabled(env),
      enabledSource: env?.[CONTENT_UNDERSTANDING_FLAG_ENV] != null ? 'env' : 'default'
    };
  }
  if (def.id === 'recommendations') {
    return {
      enabled: isRecommendationsEnabled(env),
      enabledSource: env?.[RECOMMENDATIONS_FLAG_ENV] != null ? 'env' : 'default'
    };
  }

  // Per-EDL circular PiP border: match the exact canonical location & logic used by `server/render.mjs`
  // (`seg.presenter.placement.border` evaluated via `resolvePresenterPipGeometry` on visible presenter segments).
  if (def.id === 'circular-presenter-border') {
    const edl = project?.edl;
    if (edl && typeof edl === 'object') {
      const outW = edl.output?.width || 1920;
      const outH = edl.output?.height || 1080;
      const visiblePresenterSegs = Array.isArray(edl.segments)
        ? edl.segments.filter(seg => seg?.presenter?.visible)
        : [];
      if (visiblePresenterSegs.length > 0) {
        const hasRenderedBorder = visiblePresenterSegs.some(seg =>
          Boolean(resolvePresenterPipGeometry(seg.presenter.placement, outW, outH).border?.enabled)
        );
        return { enabled: hasRenderedBorder, enabledSource: 'project' };
      }
      // Fallback when no visible presenter segment exists yet: only report enabled if effective shape is circle
      // and a valid border config explicitly sets enabled=true (never let an empty/partial override shadow it).
      const effectiveShape = edl.strategy?.pipShape ?? edl.overrides?.pipShape ?? null;
      const strategyCheck = validatePipBorder(edl.strategy?.pipBorder);
      const overrideCheck = validatePipBorder(edl.overrides?.pipBorder);
      const effectiveBorder =
        strategyCheck.valid && strategyCheck.normalized && typeof edl.strategy?.pipBorder?.enabled === 'boolean'
          ? strategyCheck.normalized
          : overrideCheck.valid && overrideCheck.normalized && typeof edl.overrides?.pipBorder?.enabled === 'boolean'
            ? overrideCheck.normalized
            : null;
      if (effectiveShape === 'circle' && effectiveBorder) {
        return { enabled: effectiveBorder.enabled, enabledSource: 'project' };
      }
    }
    return { enabled: false, enabledSource: 'default' };
  }

  // Milestones B & D: project-level toggleable optional intelligence features.
  if (def.id === SILENCE_DETECTION_FEATURE_ID) {
    const hasExplicit =
      project?.features &&
      typeof project.features === 'object' &&
      typeof project.features[SILENCE_DETECTION_FEATURE_ID] === 'boolean';
    return {
      enabled: isSilenceDetectionEnabled(project),
      enabledSource: hasExplicit ? 'project' : 'default'
    };
  }
  if (def.id === WHISPER_TRANSCRIPTION_FEATURE_ID) {
    const hasExplicit =
      project?.features &&
      typeof project.features === 'object' &&
      typeof project.features[WHISPER_TRANSCRIPTION_FEATURE_ID] === 'boolean';
    return {
      enabled: isWhisperTranscriptionEnabled(project),
      enabledSource: hasExplicit ? 'project' : 'default'
    };
  }
  if (def.id === VISUAL_ANALYSIS_FEATURE_ID) {
    const hasExplicit =
      project?.features &&
      typeof project.features === 'object' &&
      typeof project.features[VISUAL_ANALYSIS_FEATURE_ID] === 'boolean';
    return {
      enabled: isVisualAnalysisEnabled(project),
      enabledSource: hasExplicit ? 'project' : 'default'
    };
  }
  if (def.id === LOCALIZED_ACTIVITY_FEATURE_ID) {
    const hasExplicit =
      project?.features &&
      typeof project.features === 'object' &&
      typeof project.features[LOCALIZED_ACTIVITY_FEATURE_ID] === 'boolean';
    return {
      enabled: isLocalizedActivityEnabled(project),
      enabledSource: hasExplicit ? 'project' : 'default'
    };
  }

  // Note: other optional features without an active env flag or EDL field do NOT currently read `project.features`
  // at runtime, so the registry intentionally reports only their actual runtime default.
  return { enabled: def.defaultEnabled, enabledSource: 'default' };
}

/**
 * Evaluates a single static feature definition into an explicit read-only status record.
 * Strictly separates `available`, `enabled`, and `ready` (`available && enabled`).
 */
export function evaluateFeatureEntry(def, { deps, project = null, env = process.env }) {
  const dependencies = def.dependencies.map(depId => {
    const meta = DEPENDENCY_LABELS[depId] ?? { label: depId, kind: 'runtime' };
    const satisfied = Boolean(deps?.[depId]);
    return {
      id: depId,
      label: meta.label,
      kind: meta.kind,
      satisfied
    };
  });

  const missingDeps = dependencies.filter(d => !d.satisfied).map(d => d.label);
  const available = missingDeps.length === 0;
  const { enabled, enabledSource } = resolveEnabledState(def, { project, env });
  const ready = available && enabled;

  let status;
  let reason;
  if (ready) {
    status = 'ready';
    reason = 'Enabled and all required dependencies are available.';
  } else if (!enabled && !available) {
    status = 'disabled_and_unavailable';
    reason = `Disabled (${enabledSource === 'env' ? `flag ${def.envFlag}` : 'configuration'}) and missing: ${missingDeps.join(', ')}.`;
  } else if (!enabled) {
    status = 'disabled';
    reason =
      enabledSource === 'env' && def.envFlag
        ? `Disabled by environment flag ${def.envFlag}.`
        : def.envFlag
          ? `Disabled by default (set ${def.envFlag}=1 to enable).`
        : def.id === 'circular-presenter-border'
          ? 'Disabled by default in the active EDL.'
          : PROJECT_TOGGLEABLE_FEATURE_IDS.includes(def.id)
            ? 'Disabled for this project. Previously generated results are preserved.'
            : 'Disabled in project configuration.';
  } else {
    status = 'unavailable';
    reason = `Missing required dependency: ${missingDeps.join(', ')}.`;
  }

  return {
    id: def.id,
    name: def.name,
    description: def.description,
    category: def.category,
    core: def.core,
    costTier: def.costTier,
    defaultEnabled: def.defaultEnabled,
    envFlag: def.envFlag,
    removable: def.removable,
    available,
    enabled,
    ready,
    status,
    enabledSource,
    reason,
    dependencies
  };
}

/**
 * Produces the complete read-only feature registry snapshot for `GET /api/features`.
 * Safe with older/missing project files (never mutates `project`).
 */
export function buildFeatureRegistryReport({
  project = null,
  env = process.env,
  deps = null,
  ffmpegAvailable = false,
  ffprobeAvailable = false,
  whisperModelAvailable = undefined,
  browserAvailable = undefined
} = {}) {
  const resolvedDeps =
    deps ??
    probeFeatureDependencies({
      ffmpegAvailable,
      ffprobeAvailable,
      whisperModelAvailable,
      browserAvailable
    });

  const features = FEATURE_DEFINITIONS.map(def =>
    evaluateFeatureEntry(def, { deps: resolvedDeps, project, env })
  );

  return {
    schemaVersion: FEATURE_REGISTRY_SCHEMA_VERSION,
    readOnly: true,
    projectId: typeof project?.id === 'string' ? project.id : null,
    summary: {
      total: features.length,
      core: features.filter(f => f.core).length,
      optional: features.filter(f => !f.core).length,
      available: features.filter(f => f.available).length,
      enabled: features.filter(f => f.enabled).length,
      ready: features.filter(f => f.ready).length
    },
    features
  };
}
