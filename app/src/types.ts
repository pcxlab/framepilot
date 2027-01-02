export type ProductionCategory = 'audio' | 'screen' | 'presenter';
export type SourcePriority = 'primary' | 'secondary';

export type StreamDisposition = {
  default: boolean;
  forced: boolean;
  attachedPicture: boolean;
};

export type Stream = {
  id: string;
  sourceId?: string;
  streamIndex: number;
  type: string;
  codec: string | null;
  codecLongName: string | null;
  profile: string | null;
  codecTag?: string | null;
  enabled: boolean;
  category: ProductionCategory | null;
  priority: SourcePriority | null;
  syncReference: boolean;
  sourceLabel?: string | null;
  role?: string | null;
  legacyRole?: string | null;
  width: number | null;
  height: number | null;
  codedWidth?: number | null;
  codedHeight?: number | null;
  frameRate: string | null;
  nominalFrameRate: string | null;
  sampleAspectRatio?: string | null;
  displayAspectRatio?: string | null;
  fieldOrder?: string | null;
  pixelFormat: string | null;
  level?: number | null;
  bitRate: number | null;
  sampleRate: number | null;
  channels: number | null;
  channelLayout: string | null;
  bitsPerSample?: number | null;
  bitsPerRawSample?: number | null;
  timeBase: string | null;
  language: string | null;
  title: string | null;
  durationSeconds: number | null;
  startTimeSeconds: number | null;
  disposition?: StreamDisposition;
};

export type StreamPatch = {
  enabled?: boolean;
  category?: ProductionCategory | null;
  priority?: SourcePriority | null;
  syncReference?: boolean;
  sourceLabel?: string | null;
};

export type StreamUpdateResponse = Stream & {
  changedStreams?: Stream[];
};

export type MediaStorageKind =
  | 'project_managed_local'
  | 'external_local_reference'
  | 'legacy_unknown';

export type MediaOwnership = 'managed' | 'external' | 'unknown';

export type MediaStorageProvenance =
  | 'upload_copy'
  | 'local_copy'
  | 'external_reference'
  | 'legacy_inferred'
  | 'unknown';

export type MediaPathMode = 'absolute' | 'relative' | 'unknown';

export type MediaStorageStatus =
  | 'explicit'
  | 'legacy_inferred'
  | 'legacy_unknown'
  | 'invalid_fallback';

export type MediaStorageMetadata = {
  schemaVersion?: string;
  kind: MediaStorageKind;
  ownership: MediaOwnership;
  provenance?: MediaStorageProvenance;
  pathMode?: MediaPathMode;
  originPath?: string | null;
  managedPath?: string | null;
  managedRelativePath?: string | null;
};

export type ResolvedMediaStorageMetadata = {
  schemaVersion: string;
  status: MediaStorageStatus;
  kind: MediaStorageKind;
  ownership: MediaOwnership;
  provenance: MediaStorageProvenance;
  pathMode: MediaPathMode;
  referencingProjectId: string | null;
  ownerProjectId: string | null;
  originPath: string | null;
  managedPath: string | null;
  managedRelativePath: string | null;
  errors: string[];
  warnings: string[];
};

export type MediaImportMode = 'reference' | 'copy';

export type PickedLocalFile = {
  path: string;
  name: string;
  sizeBytes: number;
};

export type LocalPickResponse = {
  targetProjectId: string;
  cancelled: boolean;
  files: PickedLocalFile[];
  skipped?: Array<{ name: string; code: string; error: string }>;
};

export type LocalImportResponse = {
  mode: MediaImportMode;
  targetProjectId: string;
  imported: Media[];
  failures: Array<{ name: string; code: string; error: string }>;
};

export type MediaAvailabilityStatus = 'available' | 'missing' | 'unresolved';

export type MediaAvailabilityItem = {
  mediaId: string | null;
  name: string | null;
  status: MediaAvailabilityStatus;
  reason: string | null;
  errorCode: string | null;
  checkedAt: string;
  ownership: MediaOwnership;
  kind: MediaStorageKind;
  metadataStatus: MediaStorageStatus;
  ownerProjectId: string | null;
  isUncPath: boolean;
};

export type MediaAvailabilityResponse = {
  projectId: string | null;
  checkedAt: string;
  counts: {
    total: number;
    available: number;
    missing: number;
    unresolved: number;
  };
  items: MediaAvailabilityItem[];
};

export type MediaRelinkResponse = {
  media: Media;
  availability: MediaAvailabilityItem;
  ownershipChanged: boolean;
};

export type MediaUnlinkResponse = {
  projectId: string;
  mediaId: string;
  removed: true;
  physicalFileRetained: true;
  ownership: MediaOwnership;
  kind: MediaStorageKind;
  warnings: Array<{ code?: string; message?: string; source?: string; evidenceField?: string }>;
  media: Media[];
};

export type MediaDeleteBlocker = {
  code: string;
  message: string;
};

export type MediaDeletePreviewResponse = {
  eligible: boolean;
  projectId: string | null;
  mediaId: string | null;
  fileName: string | null;
  ownership: MediaOwnership;
  kind: MediaStorageKind;
  metadataStatus: MediaStorageStatus;
  sizeBytes: number | null;
  blockers: MediaDeleteBlocker[];
  confirmationToken: string | null;
  expiresAt: string | null;
};

export type MediaDeleteResponse = {
  projectId: string;
  mediaId: string;
  fileName: string | null;
  deletedPhysicalFile: boolean;
  quarantinedForCleanup: boolean;
  removedMediaRecord: true;
  sizeBytesFreed?: number;
  cleanupWarning?: string;
  media: Media[];
};

export type Media = {
  id: string;
  name: string;
  path?: string;
  sizeBytes: number;
  importedAt?: string;
  durationSeconds: number | null;
  startTimeSeconds?: number | null;
  formatName: string | null;
  formatLongName: string | null;
  totalBitRate: number | null;
  streamCount?: number;
  streams: Stream[];
  storage?: MediaStorageMetadata;
};

export type ProductionSourceRef = {
  mediaId: string;
  mediaName: string;
  streamId: string;
  streamIndex: number;
  type: string;
  enabled: boolean;
  category: ProductionCategory | null;
  priority: SourcePriority | null;
  sourceLabel: string | null;
  syncReference: boolean;
};

export type CategorySummary = {
  total: number;
  enabled: number;
  primaryCount: number;
  secondaryCount: number;
  primary: ProductionSourceRef | null;
  secondaries: ProductionSourceRef[];
};

export type ProductionSummary = {
  categories: Record<ProductionCategory, CategorySummary>;
  unclassifiedEnabled: number;
  categoriesMissingPrimary: ProductionCategory[];
  syncReference: ProductionSourceRef | null;
  classificationReady: boolean;
};

export type AgentTaskStatus =
  | 'complete'
  | 'needs_input'
  | 'awaiting_approval'
  | 'blocked'
  | 'unavailable';

export type AgentTask = {
  id: string;
  title: string;
  status: AgentTaskStatus;
  tool?: string;
  live?: boolean;
  detail: string;
};

export type AgentQuestion = {
  id: string;
  prompt: string;
  context: string;
  options: string[];
  answer: string | null;
};

export type AgentApproval = {
  id: string;
  title: string;
  description: string;
  status: 'pending' | 'approved' | 'rejected' | 'locked' | 'unavailable';
  canAct: boolean;
  live: boolean;
};

export type ToolLogEntry = {
  id: string;
  tool: string;
  status: 'ok' | 'warn' | 'info' | 'error';
  timestamp: string;
  summary: string;
};

export type AgentCapability = {
  id: string;
  label: string;
  status: 'live' | 'planned';
};

export type AgentPlanStats = {
  sources: number;
  totalStreams: number;
  enabledStreams: number;
  excludedStreams: number;
  videoStreams: number;
  audioStreams: number;
  otherStreams: number;
  unclassifiedEnabled: number;
  audioCategoryCount: number;
  screenCategoryCount: number;
  presenterCategoryCount: number;
  hasSyncRef: boolean;
  syncReference: ProductionSourceRef | null;
};

export type AgentPlan = {
  summary: string;
  nextAction: string;
  tasks: AgentTask[];
  generatedAt?: string;
  mode?: string;
  instruction?: string;
  stats?: AgentPlanStats;
  productionSummary?: ProductionSummary;
  questions?: AgentQuestion[];
  approvals?: AgentApproval[];
  toolLog?: ToolLogEntry[];
  capabilities?: AgentCapability[];
};

export type PlanHistoryEntry = {
  id: string;
  createdAt: string;
  instruction: string;
  summary: string;
  nextAction: string;
  stats?: AgentPlanStats;
};

export type OutputFormat = 'mp4' | 'wav' | 'm4a';

export type RenderOptions = {
  outputFormat?: OutputFormat;
  audioOnlyExtract?: boolean;
  audioBitDepth?: 16 | 24;
  normalizeAudio?: boolean;
  targetLufs?: number;
  targetTruePeak?: number;
  targetLra?: number;
  videoPreset?: string;
  videoCrf?: number;
  audioBitrate?: string;
  edlVersion?: number;
  edlHash?: string;
};

export type ExecutionStage =
  | 'queued'
  | 'validating'
  | 'preparing'
  | 'rendering'
  | 'finalizing'
  | 'validating_output'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export type AuditEventRecord = {
  schemaVersion: string;
  eventId: string;
  sequence: number;
  previousHash: string | null;
  eventHash: string;
  eventType: string;
  timestamp: string;
  projectId: string;
  actor: { type: 'human' | 'system' | 'service'; id: string | null };
  requestId: string | null;
  source: string;
  targetId: string | null;
  edlVersion: number | null;
  edlHash: string | null;
  previousState: string | null;
  newState: string | null;
  outcome: string;
  reason: string | null;
  errorCode: string | null;
};

export type AuditLogResponse = {
  schemaVersion: string;
  projectId: string;
  events: AuditEventRecord[];
  totalEvents: number;
  corruptLines: number;
  chainValid: boolean;
  brokenAtSequence: number | null;
  integrityNote: string;
};

export type ExecutionValidationCheck = {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
};

export type ExecutionValidationReport = {
  schemaVersion: string;
  validatedAt: string;
  status: 'pass' | 'warn' | 'fail';
  checks: ExecutionValidationCheck[];
  warnings: string[];
  findings: {
    blackRegions: Array<{ startSeconds: number; endSeconds: number; durationSeconds: number }>;
    frozenSections: Array<{ startSeconds: number; endSeconds: number; durationSeconds: number }>;
    audioSilences: Array<{ startSeconds: number; endSeconds: number; durationSeconds: number }>;
  };
  metrics: {
    sizeBytes?: number;
    durationSeconds?: number;
    videoDurationSeconds?: number;
    audioDurationSeconds?: number | null;
    avDurationDeltaSeconds?: number | null;
    width?: number | null;
    height?: number | null;
    pixelFormat?: string | null;
    videoCodec?: string | null;
    audioCodec?: string | null;
    fps?: number | null;
  };
  visualVerification: {
    verified: boolean;
    status: string;
    note: string;
  };
};

export type ExecutionQualityCheck = {
  code: string;
  severity: 'info' | 'warn' | 'error';
  target: string;
  message: string;
};

export type ExecutionPlan = {
  schemaVersion: string;
  projectId: string;
  projectName: string;
  edlVersion: number;
  edlHash: string;
  compositionMode: 'continuous-base' | 'multi-segment';
  totalDurationSeconds: number;
  hasAudio: boolean;
  hasGraphics: boolean;
  hasPresenterPip: boolean;
  output: {
    width: number;
    height: number;
    aspectRatio: string;
    frameRate: number;
    container: string;
    videoCodec: string;
    audioCodec: string;
    audioSampleRate: number;
    audioChannels: number;
    audioChannelLayout: string;
    pixelFormat: string;
  };
  audioProcessing: Required<Pick<RenderOptions, 'normalizeAudio' | 'targetLufs' | 'targetTruePeak' | 'targetLra' | 'audioBitrate'>>;
  stages: string[];
  unsupportedOperations: Array<{ code: string; target: string; detail: string }>;
  missingMedia: Array<{ mediaId: string; label: string }>;
  qualityChecks: ExecutionQualityCheck[];
};

export type ExecutionJobRecord = {
  id: string;
  projectId: string;
  edlVersion: number | null;
  edlHash: string | null;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  stage: ExecutionStage;
  phase: string;
  percent: number;
  currentTimeSeconds: number;
  totalDurationSeconds: number;
  speed: string | null;
  frame: number;
  elapsedSeconds: number;
  error: string | null;
  errors?: string[];
  warnings?: string[];
  deliverableId: string | null;
  logPath?: string | null;
  outputPath?: string | null;
  validation?: ExecutionValidationReport | null;
  planSummary?: {
    compositionMode: string;
    segmentCount: number;
    hasAudio: boolean;
    hasGraphics: boolean;
    hasPresenterPip: boolean;
    qualityChecks: ExecutionQualityCheck[];
  } | null;
  options: RenderOptions;
  startedAt: string;
  updatedAt?: string;
  completedAt?: string | null;
  finishedAt: string | null;
};

export type RenderJobStatus = {
  id: string;
  projectId: string;
  edlVersion: number;
  edlHash: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  stage?: ExecutionStage;
  phase: string;
  percent: number;
  currentTimeSeconds: number;
  totalDurationSeconds: number;
  speed: string | null;
  frame: number;
  elapsedSeconds: number;
  error: string | null;
  errors?: string[];
  warnings?: string[];
  deliverableId: string | null;
  validation?: ExecutionValidationReport | null;
  planSummary?: ExecutionJobRecord['planSummary'];
  options: Required<RenderOptions>;
  startedAt: string;
  finishedAt: string | null;
};

export type QaCheckStatus =
  | 'pass'
  | 'fail'
  | 'warning'
  | 'not_verified'
  | 'needs_review'
  | 'not_applicable';

export type QaCheckItem = {
  id: string;
  category: string;
  label: string;
  status: QaCheckStatus;
  confidence: 'high' | 'medium' | 'low';
  detail: string;
};

export type QaFinding = {
  id: string;
  category: string;
  severity: 'high' | 'medium' | 'low';
  status: QaCheckStatus;
  confidence: 'high' | 'medium' | 'low';
  timestampSeconds: number;
  evidenceFrameId?: string;
  message: string;
  recommendedAction: string;
};

export type QaSampledFrame = {
  frameId: string;
  timestampSeconds: number;
  reasons: string[];
  decodeOk: boolean;
  dimensions?: string;
  aspectRatio?: number | null;
  madFromPrevious?: number | null;
  evidenceUrl?: string | null;
  error?: string;
};

export type QaReport = {
  schemaVersion: string;
  qaId: string;
  executionId: string | null;
  projectId: string;
  edlVersion: number;
  edlHash: string;
  inspectedAt: string;
  overallStatus: QaCheckStatus;
  classification:
    | 'technically_valid_quality_verified'
    | 'technically_valid_needs_visual_review'
    | 'technically_valid_quality_failed'
    | 'technically_invalid';
  technicalStatus: QaCheckStatus;
  visualStatus: QaCheckStatus;
  syncStatus: QaCheckStatus;
  captionStatus: QaCheckStatus;
  qualityApproved: boolean;
  humanApproval: {
    status: 'pending' | 'approved' | 'rejected';
    decidedAt: string | null;
    note: string | null;
  };
  visualVerification: {
    automatedPixelInspectionPerformed: boolean;
    semanticReviewPerformed: boolean;
    sampledFrameCount: number;
    note: string;
  };
  technicalChecks: QaCheckItem[];
  visualChecks: QaCheckItem[];
  audioChecks: QaCheckItem[];
  syncChecks: QaCheckItem[];
  captionChecks: QaCheckItem[];
  presenterMaskResults?: Array<{
    segmentId: string;
    timestampSeconds: number;
    evidenceFrameId?: string;
    expectedShape: string;
    rendererShape: string;
    detectedShape: string;
    dimensions: string;
    position: string;
    status: QaCheckStatus;
  }>;
  findings: QaFinding[];
  sampledFrames: QaSampledFrame[];
};

export type Deliverable = {
  id: string;
  name: string;
  version?: string;
  edlVersion?: number;
  edlHash?: string;
  outputFormat?: OutputFormat;
  container?: string | null;
  mimeType?: string | null;
  hasVideo?: boolean;
  hasAudio?: boolean;
  audioCodec?: string | null;
  audioSampleRate?: number | null;
  audioChannels?: number | null;
  audioBitDepth?: number | null;
  audioBitrate?: string | null;
  compositionMode?: string;
  status: 'ready' | 'rendering' | 'failed' | 'queued';
  progress?: number;
  createdAt: string;
  outputPath?: string | null;
  logPath?: string | null;
  renderElapsedSeconds?: number | null;
  renderOptions?: RenderOptions | null;
  durationSeconds?: number | null;
  resolution?: string | null;
  pixelFormat?: string | null;
  sizeBytes?: number | null;
  previewUrl?: string | null;
  logUrl?: string | null;
  executionJobId?: string | null;
  validationStatus?: 'pass' | 'warn' | 'fail' | null;
  validationSummary?: {
    status: 'pass' | 'warn' | 'fail';
    warningCount: number;
    visualVerified: boolean;
    validatedAt: string;
  } | null;
  verification?: { label: string; status: 'pass' | 'warn' | 'fail'; detail: string }[];
};

export type AgentState = {
  instruction: string;
  answers: Record<string, string>;
  approvals: Record<string, 'approved' | 'rejected'>;
  planHistory: PlanHistoryEntry[];
  lastPlan: AgentPlan | null;
};

export type SyncStatus = 'reference' | 'synchronized' | 'needs_review' | 'not_synchronized';
export type SyncMethod =
  | 'reference'
  | 'audio-waveform'
  | 'same-source'
  | 'timecode'
  | 'metadata-timestamp'
  | 'manual'
  | 'none';

export type SyncStreamResult = {
  streamId: string;
  mediaId: string;
  mediaName: string;
  streamIndex: number;
  type: string;
  referenceStreamId: string | null;
  offsetSeconds: number | null;
  status: SyncStatus;
  verificationState?: SyncVerificationState;
  verifiedConfidence?: number | null;
  inheritedFrom?: SyncInheritanceProvenance;
  drift?: SyncDriftResult;
  confidence: number;
  method: SyncMethod;
  manual: boolean;
  warnings: string[];
  evidence?: Record<string, unknown>;
  updatedAt?: string;
};

export type SyncState = {
  version: number;
  status: 'idle' | 'complete' | 'needs_review';
  referenceStreamId: string | null;
  referenceSourceName: string | null;
  referenceStreamIndex: number | null;
  referenceMode: 'explicit' | 'primary-audio' | 'primary-video' | null;
  lastRunAt: string | null;
  stale?: boolean;
  staleReason?: string | null;
  timelineStartSeconds?: number;
  timelineDurationSeconds?: number;
  preservedManualCount?: number;
  results: Record<string, SyncStreamResult>;
};

export type EffectiveSyncReference = {
  streamId: string;
  mediaId: string;
  mediaName: string;
  streamIndex: number;
  type: string;
  category: ProductionCategory | null;
  priority: SourcePriority | null;
  sourceLabel: string | null;
  mode: 'explicit' | 'primary-audio' | 'primary-video';
};

export type EdlApprovalStatus = 'pending' | 'approved' | 'rejected' | 'invalidated';
export type EdlPresenterMode = 'pip' | 'switch' | 'presenter-only' | 'screen-only';
export type EdlPipPosition = 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';
export type EdlPipShape = 'rounded-rect' | 'circle' | 'rect';
export type EdlPipBorder = {
  enabled: boolean;
  color: string;
  width: number;
  opacity?: number;
  renderedWidthPx?: number;
};
export type EdlGapFallback = 'secondary-presenter-pip' | 'hold-screen-only' | 'hide-pip';
export type EdlTransitionStyle = 'cut' | 'crossfade';

export type GraphicType = 'lower-third' | 'callout' | 'highlight';
export type GraphicPosition =
  | 'bottom-left'
  | 'bottom-right'
  | 'top-left'
  | 'top-right'
  | 'center'
  | 'custom';

export type GraphicItem = {
  id: string;
  type: GraphicType;
  timelineIn: number;
  timelineOut: number;
  width: number;
  height: number;
  position: GraphicPosition;
  x?: number;
  y?: number;
  marginPx?: number;
  zIndex?: number;
  props: {
    title?: string;
    subtitle?: string;
    body?: string;
    badge?: string;
    label?: string;
    accentColor?: string;
    color?: string;
    backgroundColor?: string;
    textColor?: string;
    strokeWidth?: number;
    borderRadius?: number;
    animation?: string;
  };
};

export type GraphicSuggestResponse = {
  drafts: GraphicItem[];
  provider: { id: string; kind: 'deterministic' | 'model'; label: string };
  note: string;
};

export type GraphicPreviewResponse = {
  graphic: GraphicItem;
  frame: number;
  durationInFrames: number;
  timelineSeconds: number;
  outputWidth: number;
  outputHeight: number;
  coords: { x: number; y: number };
  frameInfo: {
    segmentId: string;
    segmentIndex: number;
    layout: string;
    baseMediaName: string | null;
    baseSourceTimeSeconds: number | null;
    presenterMediaName: string | null;
    presenterSourceTimeSeconds: number | null;
    transition: {
      type: string;
      durationSeconds: number;
      progress: number;
      fromSegmentId: string;
    } | null;
  };
  graphicPngDataUrl: string;
  framePngDataUrl: string;
};

export type EdlSourceRef = {
  mediaId: string;
  mediaName: string;
  streamId: string;
  streamIndex: number;
  type: string;
  category: ProductionCategory | null;
  priority: SourcePriority | null;
  sourceLabel: string | null;
  durationSeconds: number | null;
  offsetSeconds: number | null;
  syncStatus: string;
  verificationState?: SyncVerificationState;
  syncConfidence: number;
  syncMethod: string;
  handling?: string;
  muted?: boolean;
  gainDb?: number;
};

export type SyncVerificationState =
  | 'reference'
  | 'verified_auto'
  | 'inherited_same_source'
  | 'manual_unverified'
  | 'needs_review'
  | 'unaligned';

export type SyncInheritanceProvenance = {
  anchorStreamId: string | null;
  anchorMethod: string | null;
  startTimeDeltaSeconds: number | null;
  anchorVerified: boolean;
};

export type SyncDriftWindow = {
  refStart: number;
  duration: number;
  centerSeconds?: number;
  offsetSeconds: number | null;
  correlation: number | null;
  zScore: number | null;
  reliable: boolean;
};

export type SyncDriftResult = {
  status: 'negligible' | 'drift_detected' | 'inconsistent' | 'insufficient_evidence';
  measuredSpanSeconds: number;
  windowCount: number;
  reliableWindowCount: number;
  driftMs: number | null;
  driftPpm: number | null;
  maxResidualMs: number | null;
  confidence: number;
  startOffsetSeconds: number | null;
  endOffsetSeconds: number | null;
  windows: SyncDriftWindow[];
  summary: string;
};

export type EdlSegment = {
  id: string;
  index: number;
  label: string;
  segmentationBasis?: 'source-availability';
  reason?: string;
  timelineIn: number;
  timelineOut: number;
  durationSeconds: number;
  layout: 'screen-with-pip' | 'screen-full' | 'presenter-full' | 'gap';
  video: {
    mediaId: string;
    mediaName: string;
    streamId: string;
    streamIndex: number;
    category: ProductionCategory | null;
    priority: SourcePriority | null;
    sourceLabel: string | null;
    sourceDurationSeconds?: number | null;
    sourceIn: number;
    sourceOut: number;
    offsetSeconds: number | null;
    syncStatus: string;
    verificationState?: SyncVerificationState;
    inheritedFrom?: SyncInheritanceProvenance;
    syncConfidence: number;
    syncMethod: string;
    scaleMode: string;
  } | null;
  presenter: {
    visible: boolean;
    role: 'primary' | 'secondary-fallback' | 'none';
    mediaId: string;
    mediaName: string;
    streamId: string;
    streamIndex: number;
    sourceLabel: string | null;
    sourceDurationSeconds?: number | null;
    sourceIn: number;
    sourceOut: number;
    offsetSeconds: number | null;
    syncStatus: string;
    verificationState?: SyncVerificationState;
    inheritedFrom?: SyncInheritanceProvenance;
    syncConfidence: number;
    syncMethod: string;
    placement: {
      position: EdlPipPosition;
      widthRatio: number;
      marginPx: number;
      borderRadiusPx: number;
      shape?: EdlPipShape;
      border?: EdlPipBorder;
    };
  } | null;
  audio: {
    mediaId: string | null;
    mediaName: string | null;
    streamId: string | null;
    streamIndex: number | null;
    sourceLabel: string | null;
    sourceDurationSeconds?: number | null;
    sourceIn: number | null;
    sourceOut: number | null;
    offsetSeconds: number | null;
    syncStatus: string;
    verificationState?: SyncVerificationState;
    inheritedFrom?: SyncInheritanceProvenance;
    gainDb: number;
    muted: boolean;
    role: string;
  };
  transitionIn: {
    type: EdlTransitionStyle | 'none';
    durationSeconds: number;
  };
  warnings: string[];
};

export type EdlOverrides = {
  outputPreset?: string;
  presenterMode?: EdlPresenterMode;
  pipPosition?: EdlPipPosition;
  pipScale?: number;
  pipShape?: EdlPipShape;
  pipBorder?: EdlPipBorder;
  gapFallback?: EdlGapFallback;
  transitionStyle?: EdlTransitionStyle;
  primaryAudioStreamId?: string | null;
  screenStreamId?: string | null;
  presenterPrimaryStreamId?: string | null;
  includeSecondaryAudioAsBackup?: boolean;
  segments?: Record<string, { presenterVisible?: boolean; transitionIn?: EdlTransitionStyle }>;
  graphics?: GraphicItem[];
  captions?: CaptionCue[];
  captionStyle?: CaptionStyle;
};

export type CaptionReviewStatus = 'generated' | 'edited' | 'reviewed' | 'needs_review';
export type CaptionAlignment = 'bottom-center' | 'top-center' | 'bottom-left' | 'bottom-right';

export type CaptionStyle = {
  presetId: 'clean_dark' | 'high_contrast' | 'subtle_bar';
  fontFamily: string;
  fontSizeRatio: number;
  textColor: string;
  outlineColor: string;
  backgroundColor: string;
  backgroundOpacity: number;
  outlineWidth: number;
  shadow: number;
  bold: boolean;
  alignment: CaptionAlignment;
  safeMarginBottomRatio: number;
  safeMarginSideRatio: number;
  maxCharsPerLine: number;
  maxLines: number;
};

export type CaptionCue = {
  id: string;
  text: string;
  startSeconds: number;
  endSeconds: number;
  speaker: string | null;
  language: string | null;
  confidence: number | null;
  reviewStatus: CaptionReviewStatus;
  stylePreset?: string;
  alignment?: CaptionAlignment;
  provenance?: {
    source: string;
    sourceId: string | null;
    streamId: string | null;
    segmentId: string | null;
    sourceStartSeconds: number | null;
    sourceEndSeconds: number | null;
    transcriptRefId: string | null;
  };
};

export type CaptionCollision = {
  type: 'frame_overflow' | 'presenter_overlap' | 'graphic_overlap';
  captionId: string;
  targetId: string;
  startSeconds: number;
  endSeconds: number;
  message: string;
};

export type EdlWarning = {
  id: string;
  severity: 'warning' | 'error';
  streamId: string | null;
  sourceName: string | null;
  message: string;
};

export type EdlUnresolvedDecision = {
  id: string;
  category: string;
  streamId: string | null;
  prompt: string;
  options: string[];
};

export type EdlHistoryEntry = {
  planId: string;
  version: number;
  edlHash: string;
  createdAt: string;
  plannerKind: string;
  instruction: string;
  strategySummary: string;
  totalDurationSeconds: number;
  segmentCount: number;
  warningCount: number;
  unresolvedCount: number;
  approvalStatus: EdlApprovalStatus;
};

export type EdlDocument = {
  schemaVersion: string;
  planId: string;
  projectId: string;
  projectName: string;
  version: number;
  createdAt: string;
  edlHash: string;
  inputFingerprint: string;
  stale: boolean;
  staleReason: string | null;
  instruction: string;
  planner: {
    providerId: string;
    kind: 'deterministic' | 'model';
    label: string;
    modelUsed: string | null;
  };
  output: {
    presetId: string;
    label: string;
    width: number;
    height: number;
    aspectRatio: string;
    frameRate: number;
    container: string;
    videoCodec: string;
    audioCodec: string;
    audioSampleRate: number;
    audioChannels: number;
    audioChannelLayout: string;
  };
  totalDurationSeconds: number;
  timelineStartSeconds: number;
  timelineAnchorShiftSeconds: number;
  segmentationBasis?: 'source-availability';
  synchronization: {
    referenceStreamId: string | null;
    referenceSourceName: string | null;
    referenceStreamIndex: number | null;
    referenceMode: string | null;
    syncStatus: string;
    syncStatusReason?: string;
    hasManualOffsets?: boolean;
    hasInheritedStreams?: boolean;
    hasUnverifiedStreams?: boolean;
    stale: boolean;
    lastRunAt: string | null;
    streams: Array<{
      streamId: string;
      mediaId: string;
      mediaName: string;
      streamIndex: number;
      type: string;
      sourceLabel: string | null;
      offsetSeconds: number | null;
      status: string;
      verificationState?: SyncVerificationState;
      inheritedFrom?: SyncInheritanceProvenance;
      drift?: SyncDriftResult;
      confidence: number;
      verifiedConfidence?: number | null;
      method: string;
      manual: boolean;
    }>;
  };
  sources: {
    screen: EdlSourceRef | null;
    presenterPrimary: EdlSourceRef | null;
    presenterSecondary: EdlSourceRef[];
    audioPrimary: EdlSourceRef | null;
    audioSecondary: EdlSourceRef[];
  };
  audioPlan: {
    continuous: boolean;
    primary: EdlSourceRef | null;
    backupSources: EdlSourceRef[];
  };
  strategy: {
    summary: string;
    presenterMode: EdlPresenterMode;
    pipPosition: EdlPipPosition;
    pipScale: number;
    pipShape?: EdlPipShape;
    pipBorder?: EdlPipBorder;
    gapFallback: EdlGapFallback;
    transitionStyle: EdlTransitionStyle;
    transitionDurationSeconds: number;
    provenance: Record<string, string>;
  };
  overrides: EdlOverrides;
  graphics?: GraphicItem[];
  captions?: CaptionCue[];
  segments: EdlSegment[];
  warnings: EdlWarning[];
  unresolvedDecisions: EdlUnresolvedDecision[];
  validation: { valid: boolean; errors: string[] };
  approval: {
    status: EdlApprovalStatus;
    version: number;
    edlHash: string;
    decidedAt: string | null;
    note: string | null;
    previousApproval: {
      status: string;
      version: number;
      edlHash: string;
      decidedAt: string | null;
      note: string | null;
    } | null;
  };
  history: EdlHistoryEntry[];
};

export type Project = {
  id: string;
  name: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  media: Media[];
  deliverables?: Deliverable[];
  sync?: SyncState;
  edl?: EdlDocument | null;
  agentState?: AgentState;
};

export type ProjectArchiveResponse = {
  projectId: string;
  archived: boolean;
  alreadyArchived?: boolean;
  alreadyActive?: boolean;
  archivedAt?: string | null;
};

export type ProjectDeleteBlocker = {
  code: string;
  message: string;
};

export type ProjectDeleteRetainedFile = {
  mediaId: string | null;
  name: string;
  ownership: MediaOwnership;
  ownerProjectId: string | null;
  reason: string;
};

export type ProjectDeletePreviewResponse = {
  eligible: boolean;
  projectId: string | null;
  projectName: string | null;
  isArchived: boolean;
  candidateCount: number;
  candidateDirectoryCount: number;
  totalCandidateBytes: number;
  candidates: Array<{ relPath: string; category: string; sizeBytes: number }>;
  retainedFiles: ProjectDeleteRetainedFile[];
  blockers: ProjectDeleteBlocker[];
  manifestFingerprint: string | null;
  confirmationToken: string | null;
  expiresAt: string | null;
};

export type ProjectDeleteResponse = {
  projectId: string;
  projectName: string;
  deleted: true;
  quarantinedForCleanup: boolean;
  deletedFileCount: number;
  totalBytesDeleted: number;
  retainedFiles: ProjectDeleteRetainedFile[];
  cleanupWarning?: string;
};

export type ProjectSummary = {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  active: boolean;
  archived?: boolean;
  archivedAt?: string | null;
  mediaCount: number;
  streamCount: number;
  enabledStreamCount: number;
  videoStreamCount: number;
  audioStreamCount: number;
  audioCategoryCount: number;
  screenCategoryCount: number;
  presenterCategoryCount: number;
  unclassifiedStreamCount: number;
  hasSyncRef: boolean;
  classificationReady: boolean;
  deliverableCount: number;
  hasPlan: boolean;
};

export type HealthStatus = {
  status: string;
  ffprobe: boolean;
  ffmpeg: boolean;
  version?: string;
  maxUploadBytes?: number;
  freeDiskBytes?: number | null;
};

export type UploadProgressState = {
  fileName: string;
  fileIndex: number;
  fileCount: number;
  loadedBytes: number;
  totalBytes: number;
  bytesPerSecond: number | null;
  phase: 'uploading' | 'probing';
};

export type WorkspaceView = 'workspace' | 'sync' | 'edl' | 'intelligence' | 'projects' | 'deliverables';

export type TranscriptSegment = {
  id: string;
  sourceId: string;
  streamId: string;
  text: string;
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  durationSeconds: number;
  timelineStartSeconds: number | null;
  timelineEndSeconds: number | null;
};

export type SilenceInterval = {
  id: string;
  sourceId: string;
  streamId: string;
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  durationSeconds: number;
  timelineStartSeconds: number | null;
  timelineEndSeconds: number | null;
};

export type VisualEvent = {
  id: string;
  sourceId: string;
  streamId: string;
  streamIndex: number;
  type: 'scene_change' | 'freeze' | 'black_frame';
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  durationSeconds: number;
  timelineStartSeconds: number | null;
  timelineEndSeconds: number | null;
  detectionMethod: string;
  parameters?: Record<string, unknown>;
  score: number | null;
};

export type VisualKeyframe = {
  id: string;
  sourceId: string;
  streamId: string;
  streamIndex: number;
  relativePath: string;
  reason: string;
  sourceTimeSeconds: number;
  timelineTimeSeconds: number | null;
  width: number;
  sizeBytes: number;
  score: number | null;
};

export type FeatureRegistryEntry = {
  id: string;
  name: string;
  description: string;
  category: 'core' | 'editorial' | 'intelligence';
  core: boolean;
  costTier: 'none-local' | 'external-api';
  defaultEnabled: boolean;
  envFlag: string | null;
  removable: boolean;
  available: boolean;
  enabled: boolean;
  ready: boolean;
  status: 'ready' | 'disabled' | 'unavailable' | 'disabled_and_unavailable';
  enabledSource: 'core' | 'env' | 'project' | 'default';
  reason: string;
  dependencies: Array<{ id: string; label: string; kind: string; satisfied: boolean }>;
};

export type FeatureRegistryResponse = {
  schemaVersion: string;
  readOnly: boolean;
  projectId: string | null;
  summary: { total: number; core: number; optional: number; available: number; enabled: number; ready: number };
  features: FeatureRegistryEntry[];
};

export type IntelligenceDocument = {
  schemaVersion: string;
  projectId: string;
  status: 'complete' | 'partial' | 'failed' | 'no_audio';
  analyzedAt?: string;
  updatedAt?: string;
  stale?: boolean;
  staleReason?: string | null;
  audioSource?: {
    mediaId: string;
    mediaName: string;
    streamId: string;
    streamIndex: number;
    sourceLabel: string | null;
    durationSeconds: number | null;
    sampleRate: number | null;
    channels: number | null;
    channelLayout: string | null;
    selectionReason: string;
  } | null;
  syncMapping?: {
    aligned: boolean;
    offsetSeconds: number | null;
    status: string;
    verificationState: SyncVerificationState;
    manual: boolean;
    confidence: number;
    note?: string | null;
  } | null;
  model?: {
    engine: string;
    file: string;
    language: string;
    useGpu: boolean;
  } | null;
  transcription?: {
    status: string;
    error: string | null;
    wordTimestampsSupported: boolean;
    timestampPrecision: string | null;
    languageCompatibility?: WhisperLanguageCompatibility | null;
    segments: TranscriptSegment[];
  } | null;
  silence?: {
    status: string;
    error: string | null;
    noiseThresholdDb: number;
    minDurationSeconds: number;
    pauses: SilenceInterval[];
    speechIntervals: SilenceInterval[];
  } | null;
  visualAnalysis?: {
    status: string;
    analyzedAt?: string;
    stale?: boolean;
    staleReason?: string | null;
    error?: string | null;
    sources: Array<{
      mediaId: string;
      mediaName: string;
      streamId: string;
      streamIndex: number;
      sourceLabel: string | null;
      selectionReason: string;
      syncMapping?: { verificationState: SyncVerificationState; offsetSeconds: number | null };
    }>;
    events: VisualEvent[];
    keyframes: VisualKeyframe[];
    localizedActivity?: {
      status: 'complete' | 'partial' | 'failed' | 'disabled';
      parameters?: Record<string, unknown>;
      intervals: Array<{
        id: string;
        sourceId: string;
        streamId: string;
        streamIndex: number;
        kind: 'persistent_localized_change' | 'subtle_ui_change' | 'cursor_only';
        meaningful: boolean;
        supportingCueOnly: boolean;
        sourceStartSeconds: number;
        sourceEndSeconds: number;
        durationSeconds: number;
        timelineStartSeconds: number | null;
        timelineEndSeconds: number | null;
        detectionMethod: string;
        metrics: Record<string, number>;
        reason: string;
      }>;
      diagnostics?: Array<Record<string, unknown>>;
      error?: string | null;
    };
  } | null;
};

export type IntelligenceJobStatus = {
  id: string;
  kind?: 'audio' | 'visual';
  projectId: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  phase: string;
  progressMode?: 'determinate' | 'indeterminate';
  percent: number | null;
  currentTimeSeconds: number;
  totalDurationSeconds: number | null;
  sourceName?: string | null;
  activeComponents?: string[];
  error: string | null;
  warningSummary?: string | null;
  intelligenceStatus: string | null;
  startedAt: string;
  finishedAt: string | null;
};


export type EngineRecommendation = {
  id: string;
  projectId: string;
  category: 'pacing' | 'audio' | 'visual' | 'presentation' | 'timeline_sync';
  type: string;
  actionType?: string;
  actionSupported?: boolean;
  executionMode?: 'edl_graphic_patch' | 'manual_review_operation' | 'unsupported';
  title: string;
  description: string;
  severity: 'info' | 'low' | 'medium' | 'high';
  confidence: { level: 'low' | 'medium' | 'high' | 'uncalibrated'; score: number | null; basis: string };
  findingKind: 'verified' | 'inferred' | 'requires_review';
  startTime: number | null;
  endTime: number | null;
  rationale: string;
  expectedEffect?: string;
  risks?: string[];
  contextDependencies?: Array<{
    kind: string;
    label: string;
    matchedText: string;
    captionId: string | null;
    timelineStartSeconds: number;
    timelineEndSeconds: number;
    excerpt: string;
  }>;
  deliberatePause?: { likelyDeliberate: boolean; reasons: string[] };
  safeTrimWindow?: {
    safe: boolean;
    trimStartSeconds: number | null;
    trimEndSeconds: number | null;
    removableSeconds: number;
    speechOverlap: boolean;
    leadingPadSeconds: number;
    trailingPadSeconds: number;
    reason: string;
  };
  timeMapping?: {
    status: string;
    timelineStartSeconds: number | null;
    timelineEndSeconds: number | null;
    sourceStartSeconds: number | null;
    sourceEndSeconds: number | null;
    syncOffsetSeconds: number | null;
    segmentIds: string[];
    note: string;
  };
  noisyVisualBurst?: boolean;
  conflictsWith?: Array<{ recId: string; kind: string; detail: string }>;
  reviewGuidance?: string;
  ranking?: {
    priorityIndex: number;
    tier: 'critical' | 'high' | 'medium' | 'low';
    isProbability: boolean;
    meaning: string;
    factors: Array<{ factor: string; delta: number }>;
  };
  evidence: Array<{
    kind: string;
    refId: string;
    sourceId: string | null;
    streamId: string | null;
    sourceStartSeconds: number | null;
    sourceEndSeconds: number | null;
    timelineStartSeconds: number | null;
    timelineEndSeconds: number | null;
    detail: string;
  }>;
  sourceReferences: Array<{ mediaId: string | null; streamId: string | null; streamIndex: number | null; label: string | null }>;
  status: 'pending' | 'reviewed' | 'dismissed' | string;
  updatedAt?: string;
  reviewedAt?: string | null;
  reviewNote?: string | null;
  autoApply: boolean;
  createdAt: string;
  semanticProvenance?: SemanticProvenance;
  semanticProtection?: SemanticProtection;
};

export type WhisperLanguageCompatibility = {
  status: 'mismatch' | 'english_only_unverified' | 'multilingual_configured' | 'unknown';
  englishOnlyModel: boolean | null;
  configuredLanguage: string | null;
  modelFile: string | null;
  autoLanguageDetectionSupported: boolean;
  reliableForSemanticEvidence: boolean;
  warning: string | null;
};

export type SemanticEventType =
  | 'topic_boundary'
  | 'repeated_explanation'
  | 'false_start'
  | 'restart_retake'
  | 'mistake_correction'
  | 'redundant_candidate'
  | 'meaningful_pause'
  | 'unnecessary_pause_candidate'
  | 'preserve_marker'
  | 'uncertain_interpretation';

export type SemanticClassification = 'preserve' | 'review' | 'candidate_trim' | 'uncertain';
export type SemanticTimeMappingStatus = 'mapped' | 'source_only_unmapped' | 'outside_edl_trim';
export type SemanticProviderKind = 'mock' | 'deterministic' | 'local-llm' | 'cloud-llm';
export type SemanticEnvelopeStatus = 'complete' | 'partial' | 'failed' | 'stale';
export type SemanticLoadState =
  | 'missing'
  | 'current'
  | 'partial'
  | 'stale'
  | 'failed'
  | 'corrupt'
  | 'unsupported_version'
  | 'invalid';

export type SemanticConfidence = {
  level: 'low' | 'medium' | 'high' | 'uncalibrated';
  score: number | null;
  basis: string;
};

export type SemanticHypothesis = {
  label: string;
  explanation: string;
};

export type SemanticTranscriptRef = {
  segmentId: string;
  excerpt: string | null;
};

export type SemanticRelatedEvent = {
  eventId: string;
  relation: string;
};

export type SemanticEvent = {
  schemaVersion: string;
  id: string;
  eventType: SemanticEventType;
  classification: SemanticClassification;
  sourceId: string | null;
  streamId: string | null;
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  timelineStartSeconds: number | null;
  timelineEndSeconds: number | null;
  timeMappingStatus: SemanticTimeMappingStatus;
  transcriptRefs: SemanticTranscriptRef[];
  relatedEvents: SemanticRelatedEvent[];
  hypotheses: SemanticHypothesis[];
  confidence: SemanticConfidence;
  uncertaintyReasons: string[];
  explanation: string;
  suggestedAction: {
    actionType: string;
    autoApply: false;
  };
  provenance: {
    providerId: string;
    providerKind: SemanticProviderKind;
    model: string | null;
    analysisRunId: string;
    analyzedAt: string;
    inputFingerprint: string;
    transcriptLanguageCompatibility: string;
  };
  stale?: boolean;
};

export type SemanticEnvelope = {
  envelopeVersion: string;
  schemaVersion: string;
  projectId: string;
  analysisRunId: string;
  status: SemanticEnvelopeStatus;
  provider: {
    id: string;
    kind: SemanticProviderKind;
    model: string | null;
    externalDataTransfer?: boolean;
    isMock?: boolean;
  };
  inputFingerprint?: {
    fingerprint: string;
    edlIdentityAvailable?: boolean;
    limitations?: string[];
  };
  createdAt: string;
  updatedAt: string;
  semanticEvents: SemanticEvent[];
  validationSummary?: { valid: boolean; eventCount: number; errorCount: number };
  rejectedEvents?: Array<{ index: number; code: string; reason: string }>;
  error?: string | null;
};

export type SemanticAnalysisResponse = {
  schemaVersion: string;
  state: SemanticLoadState;
  currentStatus: SemanticEnvelopeStatus | null;
  lastValidStatus: SemanticEnvelopeStatus | null;
  stale: boolean;
  staleReason: string | null;
  changedComponents: string[];
  current: SemanticEnvelope | null;
  lastValid: SemanticEnvelope | null;
  errors: Array<{ code?: string; message?: string; path?: string } | string>;
};

export type SemanticProviderInfo = {
  id: string;
  kind: SemanticProviderKind | 'unknown';
  label: string;
  configured: boolean;
  ready: boolean;
  externalDataTransfer: boolean;
  externalConsentGranted?: boolean;
  hasApiKey?: boolean;
  baseUrlHost?: string | null;
  model?: string | null;
  timeoutMs?: number;
  supportedLanguages?: string[];
  capabilities?: Record<string, boolean>;
  missingPrerequisites?: string[];
};

export type SemanticActiveJob = {
  analysisRunId: string;
  projectId: string;
  providerId: string;
  status: 'running';
  startedAt: string;
};

export type SemanticStatusResponse = {
  schemaVersion: string;
  configuredProviderId: string | null;
  providers: SemanticProviderInfo[];
  activeJob: SemanticActiveJob | null;
  semanticState: {
    state: SemanticLoadState;
    currentStatus: SemanticEnvelopeStatus | null;
    lastValidStatus: SemanticEnvelopeStatus | null;
    stale: boolean;
    staleReason: string | null;
    changedComponents: string[];
  };
  guarantees: {
    noAutoApply: boolean;
    readOnlyOnEdl: boolean;
    requiresExplicitRun: boolean;
  };
};

export type SemanticRunResponse = {
  envelope: SemanticEnvelope;
  lastValid: SemanticEnvelope | null;
  rejectedCount: number;
};

export type SemanticCancelResponse = {
  cancelled: boolean;
  projectId: string;
};

export type SemanticProvenance = {
  eventId: string;
  eventType: SemanticEventType;
  classification: SemanticClassification;
  sourceId: string | null;
  streamId: string | null;
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  timelineStartSeconds: number | null;
  timelineEndSeconds: number | null;
  timeMappingStatus: SemanticTimeMappingStatus;
  transcriptRefs: SemanticTranscriptRef[];
  relatedEvents: SemanticRelatedEvent[];
  hypotheses: SemanticHypothesis[];
  uncertaintyReasons: string[];
  providerId: string | null;
  providerKind: SemanticProviderKind | null;
  isMock: boolean;
  analysisRunId: string | null;
  inputFingerprint: string | null;
};

export type SemanticProtection = {
  blocked: boolean;
  code: string;
  reason: string;
  blockingEvents?: Array<{
    eventId?: string;
    eventType?: string;
    classification?: string;
    reason?: string;
  }>;
};

export type RecommendationUpstreamSemanticStatus = {
  state: SemanticLoadState | string;
  currentStatus: SemanticEnvelopeStatus | null;
  lastValidStatus: SemanticEnvelopeStatus | null;
  trusted: boolean;
  isMock: boolean;
  stale: boolean;
  staleReason: string | null;
  providerId: string | null;
  providerKind: SemanticProviderKind | null;
  analysisRunId: string | null;
  inputFingerprint: string | null;
};

export type RecommendationUpstreamStatus = {
  source: 'understanding' | 'intelligence_sidecar';
  stale: boolean;
  partial: boolean;
  audioStatus: string | null;
  silenceStatus: string | null;
  transcriptionStatus: string | null;
  visualStatus: string | null;
  languageCompatibility?: WhisperLanguageCompatibility | null;
  semantic?: RecommendationUpstreamSemanticStatus | null;
  warnings: string[];
};

export type RecommendationStatusResponse = {
  enabled: boolean;
  flagEnv: string;
  schemaVersion: string;
  engineSchemaVersion?: string;
  defaultRecommender: string;
  savedCount?: number;
  guarantees: { noAutoApply: boolean; readOnly: boolean; requiresUserApproval: boolean };
};

export type RecommendationListResponse = {
  projectId: string;
  recommendations: EngineRecommendation[];
  stats: {
    total: number;
    generatedThisRun: number;
    addedThisRun: number;
    duplicatesSkipped: number;
    requiresReviewCount?: number;
    conflictCount?: number;
  };
  noRecommendationReasons?: string[];
  upstreamStatus?: RecommendationUpstreamStatus | null;
  updatedAt: string | null;
  provider: { id: string; kind: string; label: string } | null;
};

export type VisualActivityAssessment = {
  classification: 'meaningful_visual_demo' | 'natural_pause' | 'dead_air_candidate' | 'uncertain';
  trimEligible: boolean;
  requiresManualReview: boolean;
  sceneChangeCount: number;
  freezeCovered: boolean;
  blackCovered: boolean;
  reason: string;
};

export type ProposedEdlOperation = {
  id: string;
  recommendationId: string;
  actionType: string;
  executionStatus?: 'executable' | 'blocked' | 'review_only';
  blockedCode?: string | null;
  blockedReason?: string | null;
  description: string;
  rationale: string;
  target: { section: string; id: string | null; timelineStartSeconds: number; timelineEndSeconds: number };
  sourceRange?: {
    sourceId: string | null;
    streamId: string | null;
    sourceStartSeconds: number | null;
    sourceEndSeconds: number | null;
  };
  evidence?: Array<{ kind?: string; refId: string; detail?: string; sourceStartSeconds?: number | null; sourceEndSeconds?: number | null }>;
  confidence?: { level: string; score: number | null; basis: string };
  findingKind?: string;
  safeTrimWindow?: {
    safe: boolean;
    trimStartSeconds: number | null;
    trimEndSeconds: number | null;
    removableSeconds: number;
    speechOverlap: boolean;
    leadingPadSeconds: number;
    trailingPadSeconds: number;
    reason: string;
  };
  visualActivityAssessment?: VisualActivityAssessment;
  risks?: string[];
  expectedEffect?: string;
  reviewGuidance?: string;
  requiresManualReview?: boolean;
  appliedToBase: boolean;
};

export type ProposedEdlDocument = {
  schemaVersion: string;
  proposalId: string;
  proposalKey?: string;
  projectId: string;
  createdAt: string;
  baseEdl: { version: number; edlHash: string; approvalStatus: string };
  evidenceSnapshot?: RecommendationUpstreamStatus | {
    source?: string;
    analyzedAt?: string | null;
    audioStatus?: string | null;
    visualStatus?: string | null;
    stale?: boolean;
    partial?: boolean;
    languageCompatibility?: WhisperLanguageCompatibility | null;
    warnings?: string[];
  };
  status: 'pending_approval' | 'approved' | 'rejected' | 'applied';
  guarantees: { noAutoApply: boolean; readOnlyOnBaseEdl: boolean; requiresExplicitApproval: boolean; baseEdlModified: boolean };
  approvedRecommendationIds: string[];
  operations: ProposedEdlOperation[];
  diff: {
    baseEdlHash: string | null;
    proposedEdlHash: string | null;
    hasChanges: boolean;
    summary: string;
    graphicsAdded: string[];
    graphicsModified: string[];
    graphicsRemoved: string[];
    segmentsChanged?: boolean;
    segmentsBeforeCount?: number;
    segmentsAfterCount?: number;
    totalDurationDeltaSeconds?: number;
    removedRanges?: Array<{
      startSeconds: number;
      endSeconds: number;
      durationSeconds: number;
      recommendationIds?: string[];
    }>;
    executableTrimCount?: number;
    blockedTrimCount?: number;
    reviewOnlyCount?: number;
    graphicsShiftedCount?: number;
    captionsShiftedCount?: number;
    blockedReasons?: Array<{ operationId: string; recommendationId: string; code: string; reason: string }>;
    cutCandidates: string[];
    chaptersAdded: string[];
    operationsCount: number;
  };
  proposedEdl: EdlDocument;
  approval?: {
    status: 'approved' | 'rejected';
    proposalId?: string;
    baseEdlVersion?: number | null;
    baseEdlHash?: string | null;
    proposedEdlHash?: string | null;
    decidedAt: string;
    note: string | null;
  };
  applied?: {
    appliedAt: string;
    newEdlVersion: number;
    newEdlHash: string;
    baseEdlVersion: number;
    baseEdlHash: string;
  };
};

export type StorageCategoryKey =
  | 'media'
  | 'deliverables'
  | 'logs_executions'
  | 'snapshots_metadata'
  | 'qa_reports'
  | 'temp_cache'
  | 'other';

export type StorageReferenceClassification =
  | 'single_reference'
  | 'repeated_reference_same_project'
  | 'shared_across_projects'
  | 'missing_file'
  | 'path_unresolved'
  | 'weak_duplicate_candidate'
  | 'unknown';

export type StorageCategorySummary = {
  key: StorageCategoryKey;
  label: string;
  bytes: number;
  files: number;
};

export type StorageWarning = {
  code: string;
  message: string;
  path?: string;
};

export type StorageScanMeta = {
  scannedAt: string;
  durationMs: number;
  workspaceLabel: string;
  partial: boolean;
  complete: boolean;
  rootExists: boolean;
  projectsDirExists: boolean;
  filesCounted: number;
  directoriesVisited: number;
  entriesVisited: number;
  entriesLimitHit: boolean;
  depthLimitHit: boolean;
  hashingPerformed: boolean;
  mediaContentsRead: boolean;
  warningCount: number;
  warnings: StorageWarning[];
  limitations: string[];
};

export type StorageTotals = {
  projectsScanned: number;
  projectDirectoriesFound: number;
  physicalBytes: number;
  physicalFiles: number;
  logicalProjectBytes: number;
  sharedMediaBytes: number;
  sharedMediaFiles: number;
  workspaceOverheadBytes: number;
  workspaceOverheadFiles: number;
  unclassifiedBytes: number;
  unclassifiedFiles: number;
};

export type StorageProjectSummary = {
  projectId: string;
  projectName: string;
  isActive: boolean;
  snapshotFound: boolean;
  directoryExists: boolean;
  updatedAt: string | null;
  ownedPhysicalBytes: number;
  ownedPhysicalFiles: number;
  referencedExternalMediaBytes: number;
  sharedMediaBytes: number;
  logicalBytes: number;
  categories: Record<StorageCategoryKey, { bytes: number; files: number }>;
  mediaReferenceCount: number;
  missingMediaCount: number;
  unresolvedMediaCount: number;
  sharedMediaCount: number;
  repeatedReferenceCount: number;
  weakDuplicateCount: number;
  warnings: StorageWarning[];
};

export type StorageReferenceSummary = {
  counts: {
    total: number;
    single_reference: number;
    repeated_reference_same_project: number;
    shared_across_projects: number;
    missing_file: number;
    path_unresolved: number;
    weak_duplicate_candidate: number;
    unknown: number;
  };
  exactDuplicateGroupCount: number;
  weakDuplicateGroupCount: number;
};

export type StorageSummaryResponse = {
  schemaVersion: string;
  readOnly: true;
  freeDiskBytes: number | null;
  scan: StorageScanMeta;
  totals: StorageTotals;
  categories: StorageCategorySummary[];
  projects: StorageProjectSummary[];
  referenceSummary: StorageReferenceSummary;
};

export type StorageMediaReference = {
  projectId: string;
  projectName: string;
  mediaId: string | null;
  mediaName: string | null;
  storedPath: string | null;
  canonicalPath: string | null;
  identityKey: string | null;
  workspaceRelativePath: string | null;
  ownerProjectId: string | null;
  storageMetadata?: ResolvedMediaStorageMetadata;
  inWorkspace: boolean;
  pathIdentity: 'known' | 'uncertain';
  resolutionReason: string | null;
  exists: boolean | null;
  isRegularFile: boolean | null;
  isSymlink: boolean;
  sizeBytes: number | null;
  declaredSizeBytes: number | null;
  mtimeIso: string | null;
  importedAt: string | null;
  statErrorCode: string | null;
  roles: string[];
  enabledStreamCount: number;
  totalStreamCount: number;
  edlReferenced: boolean;
  edlPresent: boolean;
  syncReferenced: boolean;
  syncPresent: boolean;
  referenceCount: number;
  projectCount: number;
  sameProjectReferenceCount: number;
  referencingProjectIds: string[];
  repeatedSameProject: boolean;
  sharedAcrossProjects: boolean;
  weakDuplicateCandidate: boolean;
  weakDuplicateGroupKey: string | null;
  weakDuplicateDisclaimer: string | null;
  classification: StorageReferenceClassification;
  flags: StorageReferenceClassification[];
};

export type StorageDuplicateGroup = {
  identityKey: string;
  canonicalPath: string | null;
  workspaceRelativePath: string | null;
  matchBasis: 'exact_canonical_path';
  physicalCopiesInWorkspace: number;
  referenceCount: number;
  projectCount: number;
  sharedAcrossProjects: boolean;
  sizeBytes: number | null;
  exists: boolean | null;
  projectIds: string[];
  projectNames: string[];
  mediaIds: string[];
};

export type StorageWeakDuplicateCandidate = {
  groupKey: string;
  matchBasis: 'filename_and_size_only';
  provenIdentical: false;
  disclaimer: string;
  fileName: string | null;
  sizeBytes: number;
  distinctPathCount: number;
  referenceCount: number;
  projectIds: string[];
  paths: Array<string | null>;
  entries: Array<{
    projectId: string;
    projectName: string;
    mediaId: string | null;
    mediaName: string | null;
    canonicalPath: string | null;
    workspaceRelativePath: string | null;
    sizeBytes: number | null;
    exists: boolean | null;
  }>;
};

export type StorageMediaReferencesResponse = {
  schemaVersion: string;
  readOnly: true;
  scan: StorageScanMeta;
  totals: StorageTotals;
  referenceSummary: StorageReferenceSummary;
  references: StorageMediaReference[];
  duplicateGroups: StorageDuplicateGroup[];
  weakDuplicateCandidates: StorageWeakDuplicateCandidate[];
};

export type DuplicateSkipReason =
  | 'missing'
  | 'unresolved'
  | 'unc_network'
  | 'cloud_unsupported'
  | 'path_escape'
  | 'symlink_or_reparse'
  | 'not_regular_file'
  | 'active_operation'
  | 'operation_state_unavailable'
  | 'unstable_during_hash'
  | 'permission_denied'
  | 'ambiguous_ownership'
  | 'read_error'
  | 'stat_error';

export type DuplicateReferenceItem = {
  projectId: string;
  projectName: string;
  mediaId: string | null;
  mediaName: string | null;
  ownership: MediaOwnership;
  kind: MediaStorageKind;
  provenance: MediaStorageProvenance;
  metadataStatus: MediaStorageStatus;
  ownerProjectId: string | null;
  edlReferenced: boolean;
  syncReferenced: boolean;
  sidecarActiveCount: number;
  sidecarPendingCount: number;
  sidecarHistoricalCount: number;
  displayPath: string;
};

export type ExactDuplicateFile = {
  displayPath: string;
  fileName: string;
  inWorkspace: boolean;
  sizeBytes: number;
  mtimeIso: string | null;
  aliasCount: number;
  references: DuplicateReferenceItem[];
};

export type ExactDuplicateGroup = {
  groupKey: string;
  algorithm: string;
  hash: string;
  sizeBytes: number;
  physicalFileCount: number;
  workspacePhysicalFileCount: number;
  externalPhysicalFileCount: number;
  redundantCopies: number;
  workspaceRedundantCopies: number;
  externalRedundantCopies: number;
  crossBoundaryCopies: number;
  estimatedReclaimableBytes: number;
  workspaceReclaimableBytes: number;
  externalReclaimableBytes: number;
  reclaimNote: string;
  projectIds: string[];
  files: ExactDuplicateFile[];
};

export type WeakDuplicateCandidateGroup = {
  groupKey: string;
  label: string;
  matchBasis: 'filename_and_size_only';
  provenIdentical: false;
  contentStatus: 'hashes_differ' | 'partial' | 'unavailable_or_skipped' | 'not_attempted';
  estimatedReclaimableBytes: 0;
  fileName: string | null;
  sizeBytes: number;
  distinctPathCount: number;
  hashedCount: number;
  skippedCount: number;
  entries: Array<{
    projectId: string;
    projectName: string;
    mediaId: string | null;
    mediaName: string | null;
    displayPath: string;
    verificationStatus: string;
  }>;
};

export type SharedPhysicalFileGroup = {
  groupKey: string;
  displayPath: string;
  fileName: string | null;
  inWorkspace: boolean;
  sizeBytes: number | null;
  contentVerified: boolean;
  algorithm: string | null;
  hash: string | null;
  isDuplicateCopy: false;
  estimatedReclaimableBytes: 0;
  note: string;
  projectCount: number;
  projectIds: string[];
  referenceCount: number;
  references: DuplicateReferenceItem[];
};

export type DuplicateSkippedItem = {
  id: string;
  fileName: string | null;
  displayPath: string;
  reason: DuplicateSkipReason;
  reasonLabel: string;
  detail: string;
  projectIds: string[];
  projectNames: string[];
  mediaIds: string[];
  ownership: string;
  kind: string;
};

export type StorageDuplicatesResponse = {
  schemaVersion: string;
  readOnly: true;
  hashAlgorithm: string;
  scan: {
    scannedAt: string;
    durationMs: number;
    status: 'complete' | 'partial';
    complete: boolean;
    partial: boolean;
    hashingPerformed: boolean;
    hashesComputed: number;
    bytesHashed: number;
    streamBufferBytes: number;
    cacheUsed: false;
    warningCount: number;
    warnings: StorageWarning[];
    limitations: string[];
  };
  summary: {
    uniquePhysicalFilesConsidered: number;
    exactDuplicateGroups: number;
    filesInExactDuplicateGroups: number;
    redundantPhysicalCopies: number;
    estimatedReclaimableBytes: number;
    workspaceReclaimableBytes: number;
    externalReclaimableBytes: number;
    crossBoundaryCopies: number;
    weakCandidateGroups: number;
    sharedReferenceGroups: number;
    skippedFiles: number;
  };
  exactDuplicateGroups: ExactDuplicateGroup[];
  weakCandidateGroups: WeakDuplicateCandidateGroup[];
  sharedReferenceGroups: SharedPhysicalFileGroup[];
  skipped: DuplicateSkippedItem[];
};
