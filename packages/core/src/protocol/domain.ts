import {
  DEFAULT_DECISION_MODEL_CONFIG,
  DEFAULT_SANDBOX_POLICY,
  type AgentMode,
  type ApprovalRule,
  type DecisionModelConfig,
  type PermissionPresetId,
  type SandboxBackend,
  type SandboxPolicyConfig,
  type ThinkingEffort,
} from './models.js';
import { DEFAULT_WEB_SEARCH_SETTINGS, type WebSearchSettings } from '../search/types.js';
import {
  DEFAULT_SYSTEM_PROMPT_SETTINGS,
  type SystemPromptSettings,
} from '../prompts/system-prompts.js';
import { DEFAULT_SKILLS_SETTINGS, type SkillsSettings } from '../skills/types.js';

export type ThemeId = 'default' | 'warm' | 'xuan' | 'bamboo' | 'mist' | 'ink';
export type ProseFontId = 'serif' | 'sans' | 'mono';
export type ReadingMeasureId = 'narrow' | 'standard' | 'wide';
export type OutputMode = 'stream' | 'waterfall';
export type QueueBehavior = 'queue' | 'interrupt';
export type PlanReviewPolicy = 'always_ask' | 'auto_proceed';
export type LinkOpenPolicy = 'ask' | 'direct';
export type ConversationTitleSource = 'placeholder' | 'auto' | 'manual';
export type TitleGenerationTiming = 'off' | 'first_turn' | 'every_turn' | 'every_n_turns';
export type CanvasBackgroundFilterMode = 'none' | 'harmony' | 'duotone';

export interface CanvasBackgroundSettings {
  /** Whether the custom background image is currently displayed on the main paper canvas. */
  enabled: boolean;
  /** Managed filename stored inside `quiet-agent-data/wallpapers/`, or null when unset. */
  imageFileName: string | null;
  /** Original user-facing filename displayed in Settings. */
  imageLabel?: string | null;
  /**
   * Optional theme-harmonizing color filter:
   * - `none`: Original photo colors (protected by paper opacity + optional reading veil)
   * - `harmony`: Gently desaturates & shifts color cast into the active theme's palette
   * - `duotone`: Monochrome/duotone editorial ink-wash strictly matched to the active theme
   */
  filterMode: CanvasBackgroundFilterMode;
  /** Effective wallpaper visibility over the paper canvas (0.05 to 0.60, default 0.22). */
  opacity: number;
  /** Gaussian soft-focus blur radius in pixels (0 to 24, default 4). */
  blurPx: number;
  /** Adds a feathered center reading-column mist and boosts muted/secondary text legibility. */
  readabilityScrim: boolean;
}

export const DEFAULT_CANVAS_BACKGROUND_SETTINGS: CanvasBackgroundSettings = {
  enabled: false,
  imageFileName: null,
  imageLabel: null,
  filterMode: 'harmony',
  opacity: 0.22,
  blurPx: 4,
  readabilityScrim: true,
};

const VALID_CANVAS_BG_FILTERS = new Set<CanvasBackgroundFilterMode>([
  'none',
  'harmony',
  'duotone',
]);

export function normalizeCanvasBackgroundSettings(
  raw?: Partial<CanvasBackgroundSettings> | null
): CanvasBackgroundSettings {
  const safeFileName =
    typeof raw?.imageFileName === 'string' &&
    raw.imageFileName.trim().length > 0 &&
    !/[/\\]/.test(raw.imageFileName) &&
    !raw.imageFileName.includes('..')
      ? raw.imageFileName.trim()
      : null;

  const filterMode: CanvasBackgroundFilterMode =
    raw?.filterMode && VALID_CANVAS_BG_FILTERS.has(raw.filterMode)
      ? raw.filterMode
      : DEFAULT_CANVAS_BACKGROUND_SETTINGS.filterMode;

  const rawOpacity = Number(raw?.opacity);
  const opacity = Number.isFinite(rawOpacity)
    ? Math.round(Math.min(0.6, Math.max(0.05, rawOpacity)) * 100) / 100
    : DEFAULT_CANVAS_BACKGROUND_SETTINGS.opacity;

  const rawBlur = Number(raw?.blurPx);
  const blurPx = Number.isFinite(rawBlur)
    ? Math.round(Math.min(24, Math.max(0, rawBlur)))
    : DEFAULT_CANVAS_BACKGROUND_SETTINGS.blurPx;

  const imageLabel =
    typeof raw?.imageLabel === 'string' && raw.imageLabel.trim().length > 0
      ? raw.imageLabel.trim()
      : safeFileName;

  return {
    enabled: Boolean(raw?.enabled && safeFileName),
    imageFileName: safeFileName,
    imageLabel: safeFileName ? imageLabel : null,
    filterMode,
    opacity,
    blurPx,
    readabilityScrim:
      typeof raw?.readabilityScrim === 'boolean'
        ? raw.readabilityScrim
        : DEFAULT_CANVAS_BACKGROUND_SETTINGS.readabilityScrim,
  };
}

export interface TitleGenerationConfig {
  /**
   * When to automatically generate or refresh conversation titles:
   * - `off`: Disabled (only manual rename or explicit user-triggered AI title generation)
   * - `first_turn`: Generate once after the first completed turn (default)
   * - `every_turn`: Refine title after every completed turn
   * - `every_n_turns`: Generate on the first completed turn, then refresh every `everyNTurns` turns
   */
  timing: TitleGenerationTiming;
  /** Interval N (>= 2) used when `timing === 'every_n_turns'`. Default: 3. */
  everyNTurns: number;
  /** `'follow_active'` reuses the conversation's active model (with reasoning minimized), or a dedicated model ID. */
  modelId: 'follow_active' | (string & {});
  /** Timeout in milliseconds before aborting title generation (default 15000). */
  timeoutMs: number;
}

export const DEFAULT_TITLE_GENERATION_CONFIG: TitleGenerationConfig = {
  timing: 'first_turn',
  everyNTurns: 3,
  modelId: 'follow_active',
  timeoutMs: 15_000,
};

export interface WorkspaceProject {
  id: string;
  name: string;
  shortName: string;
  /** Local filesystem root bound to this workspace project (optional for pure writing projects). */
  rootPath?: string;
  gitBranch?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Conversation {
  id: string;
  projectId: string;
  title: string;
  /**
   * Tracks how the current title was set:
   * - `placeholder` (or undefined on legacy conversations): initial prompt snippet / "新对话"
   * - `auto`: generated by AI
   * - `manual`: explicitly renamed by user; protected from automatic overwrite
   */
  titleSource?: ConversationTitleSource;
  /** Completed turn count at the time the title was last auto-generated. */
  titleAutoGeneratedAtTurn?: number;
  pinned: boolean;
  archived: boolean;
  modelId: string;
  thinkingEffort: ThinkingEffort | null;
  createdAt: string;
  updatedAt: string;
}

export type ArtifactKind = 'markdown' | 'code' | 'diff' | 'mermaid' | 'html' | 'image' | 'chart' | 'widget';

export interface ArtifactDoc {
  id: string;
  conversationId: string;
  title: string;
  kind: ArtifactKind;
  language?: string;
  filePath?: string;
  content: string;
  changeType?: 'created' | 'modified';
  addedLines?: number;
  removedLines?: number;
  diff?: string;
  updatedAt: string;
  ephemeral?: boolean;
}

export interface QuotedReplyRef {
  /** Turn ID being replied to (for jump-to-original navigation). */
  turnId: string;
  /** Author role of the quoted content. */
  role: 'assistant' | 'user';
  /** Quoted excerpt text (selected passage or summary excerpt of the reply). */
  excerpt: string;
  /** True when quoting a user-selected passage rather than the entire reply. */
  isPartialSelection?: boolean;
}

export type AttachmentKind = 'text' | 'image' | 'document' | 'binary';

export type DocumentFormat = 'pdf' | 'docx' | 'pptx' | 'xlsx';

export type DocumentComplexityReason =
  | 'images'
  | 'math'
  | 'scanned'
  | 'diagrams'
  | 'tables'
  | 'embedded_objects';

export interface DocumentPageSummary {
  /** 1-based page / slide / sheet-page number. */
  pageNumber: number;
  /** Optional section / slide / worksheet title. */
  title?: string;
  charCount: number;
  hasComplexLayout: boolean;
  complexityReasons: DocumentComplexityReason[];
  /** Compact single-line preview for index display. */
  preview: string;
}

export interface RenderedPageImage {
  pageNumber: number;
  mimeType: string;
  dataUrl: string;
  label?: string;
  /** Content-addressed blob reference used on disk when `dataUrl` is externalized. */
  blobId?: string;
}

export interface DocumentAttachmentMeta {
  /** Persistent local document ID managed by LocalDocumentStore. */
  docId: string;
  format: DocumentFormat;
  pageCount: number;
  totalChars: number;
  /** True when document exceeds inline budget and should be read on demand via document tools. */
  pagedMode: boolean;
  /** 1-based page numbers whose full text was inlined in `textContent`. */
  inlinedTextPages: number[];
  /** 1-based page numbers already rendered as images in `pageImages`. */
  inlinedImagePages: number[];
  /** 1-based page numbers flagged as containing complex visual elements (images/math/scanned/diagrams/tables). */
  complexPages: number[];
  /** Whether local page-to-image rendering is available for this document. */
  canRenderPageImages: boolean;
  /** Compact per-page index for table-of-contents and complexity navigation. */
  pages: DocumentPageSummary[];
  /** Deduplicated complexity reasons detected across the document. */
  complexitySummary: DocumentComplexityReason[];
  /** Optional diagnostic or guidance note (e.g. non-vision model or renderer fallback). */
  note?: string;
}

export interface AttachmentItem {
  id: string;
  name: string;
  mimeType: string;
  extLabel: string;
  sizeBytes: number;
  kind?: AttachmentKind;
  localPath?: string;
  /** UTF-8 decoded content for text attachments or extracted text / index for parsed documents. */
  textContent?: string;
  /** Base64 Data URL (`data:image/...;base64,...`) for multimodal image attachments. */
  imageDataUrl?: string;
  /** Content-addressed blob reference used on disk when `imageDataUrl` is externalized. */
  imageBlobId?: string;
  /** Content-addressed blob reference used on disk when bulky `textContent` is externalized. */
  textBlobId?: string;
  /** Rendered page images for small complex documents (capped to protect context budget). */
  pageImages?: RenderedPageImage[];
  /** Structured parsing metadata and page index for PDF / DOCX / PPTX / XLSX documents. */
  documentMeta?: DocumentAttachmentMeta;
  /** True when `textContent` was capped or switched to paged index mode due to size limits. */
  truncated?: boolean;
  estimatedTokens: number;
}

export interface ContextUsageSnapshot {
  modelContextWindow: number;
  systemAndToolsTokens: number;
  historyTokens: number;
  attachmentsTokens: number;
  cacheHitRatio?: number;
}

export interface UserSettings {
  theme: ThemeId;
  proseFont: ProseFontId;
  readingMeasure: ReadingMeasureId;
  stickyPromptMode: boolean;
  autoPanguSpacing: boolean;
  cjkTextAutospace: boolean;
  autoOpenArtifactPane: boolean;
  outputMode: OutputMode;
  permissionPreset: PermissionPresetId;
  planReviewPolicy: PlanReviewPolicy;
  queueBehavior: QueueBehavior;
  showEnvBar: boolean;
  activeModelId: string;
  activeThinkingEffort: ThinkingEffort | null;
  modelEfforts?: Record<string, ThinkingEffort | null>;
  activeAgentMode: AgentMode;
  pinnedModelIds: string[];
  artifactPaneWidthPx?: number;
  sandbox: SandboxPolicyConfig;
  decisionModel: DecisionModelConfig;
  approvalRules: ApprovalRule[];
  linkOpenPolicy: LinkOpenPolicy;
  trustedLinkDomains: string[];
  webSearch: WebSearchSettings;
  titleGeneration: TitleGenerationConfig;
  systemPrompts: SystemPromptSettings;
  canvasBackground: CanvasBackgroundSettings;
  skills: SkillsSettings;
}

export const DEFAULT_USER_SETTINGS: UserSettings = {
  theme: 'default',
  proseFont: 'serif',
  readingMeasure: 'standard',
  stickyPromptMode: false,
  autoPanguSpacing: true,
  cjkTextAutospace: true,
  autoOpenArtifactPane: false,
  outputMode: 'stream',
  permissionPreset: 'auto',
  planReviewPolicy: 'always_ask',
  queueBehavior: 'queue',
  showEnvBar: false,
  activeModelId: 'gemini-4-neon',
  activeThinkingEffort: 'high',
  activeAgentMode: 'chat',
  pinnedModelIds: ['gemini-4-neon', 'claude-opus-5-5', 'deepseek-v4-pro'],
  sandbox: DEFAULT_SANDBOX_POLICY,
  decisionModel: DEFAULT_DECISION_MODEL_CONFIG,
  approvalRules: [],
  linkOpenPolicy: 'ask',
  trustedLinkDomains: [],
  webSearch: DEFAULT_WEB_SEARCH_SETTINGS,
  titleGeneration: DEFAULT_TITLE_GENERATION_CONFIG,
  systemPrompts: DEFAULT_SYSTEM_PROMPT_SETTINGS,
  canvasBackground: DEFAULT_CANVAS_BACKGROUND_SETTINGS,
  skills: DEFAULT_SKILLS_SETTINGS,
};

export type BackgroundTaskStatus = 'running' | 'completed' | 'failed' | 'stopped';

export interface BackgroundTaskSnapshot {
  taskId: string;
  conversationId: string;
  command: string;
  label: string;
  cwd: string;
  status: BackgroundTaskStatus;
  pid?: number;
  startedAt: string;
  endedAt?: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  sandboxed: boolean;
  sandboxBackend: SandboxBackend;
  totalOutputChars: number;
  lineCount: number;
  tailPreview: string;
  unreadChars: number;
}

export interface BackgroundTaskOutputSnapshot {
  taskId: string;
  status: BackgroundTaskStatus;
  outputText: string;
  totalOutputChars: number;
  lineCount: number;
  truncated: boolean;
  durationMs: number;
  exitCode: number | null;
}
