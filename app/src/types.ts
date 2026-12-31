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
  role: string | null;
  enabled: boolean;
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
  unassignedEnabled: number;
  hasPrimaryAudio: boolean;
  hasSyncRef: boolean;
};

export type AgentPlan = {
  summary: string;
  nextAction: string;
  tasks: AgentTask[];
  generatedAt?: string;
  mode?: string;
  instruction?: string;
  stats?: AgentPlanStats;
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

export type Project = {
  id: string;
  name: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  media: Media[];
  deliverables?: Deliverable[];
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
  unassignedStreamCount: number;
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

export type WorkspaceView = 'workspace' | 'projects' | 'deliverables';
