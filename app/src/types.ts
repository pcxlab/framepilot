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

export type Deliverable = {
  id: string;
  name: string;
  version?: string;
  status: 'ready' | 'rendering' | 'failed' | 'queued';
  progress?: number;
  createdAt: string;
  durationSeconds?: number | null;
  resolution?: string | null;
  sizeBytes?: number | null;
  previewUrl?: string | null;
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

export type Project = {
  id: string;
  name: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  media: Media[];
  deliverables?: Deliverable[];
  sync?: SyncState;
  agentState?: AgentState;
};

export type ProjectSummary = {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  active: boolean;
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

export type WorkspaceView = 'workspace' | 'sync' | 'projects' | 'deliverables';
