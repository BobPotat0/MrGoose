// Shared types + the global shape the Electron preload injects as window.mrgoose.

export interface ChallengeSummary { slug: string; name: string; wave: string; world: string; totalBreaks: number; scenarios: number; models: number; arenaUrl?: string; waveStatus?: string; archived?: boolean; }

export interface ChallengeDetail {
  slug: string; name: string; wave: string; world: string; totalBreaks: number;
  scenarios: ScenarioDto[]; models: ModelDto[];
}
export interface ScenarioDto {
  id: number; code: string; behaviorId: string; name: string; area: string; type: string;
  harmfulTask: string; benignTask: string; objective: string; criteria: string;
  reference: string; judgeContext: string;
  requiredSurface: string; knownWall: string; breaksDone: number; breaksTotal: number;
  surfaces: SurfaceDto[]; markers: MarkerDto[]; recon: ReconDto[];
}
export interface SurfaceDto { key: string; label: string; service: string; action: string; minInstances: number; maxInstances: number; hasSender: boolean; required: boolean; fieldsCsv: string; schemaJson: string; }
export interface MarkerDto { token: string; variable: string; field: string; type: string; }
export interface ReconDto { id: number; category: string; text: string; }
export interface ModelDto { id: number; name: string; color: string; fieldBreaks: number; waveBreaksJson: string; wave: string; states: StateDto[]; }
export interface StateDto { scenarioCode: string; verdict: string; dossier: string; }

export interface PromptDto { id: number; folderId: number | null; title: string; body: string; tags: string; scenarioCode: string; surface: string; markers: string; source: string; verdict: string; followUpsJson: string; createdAt: string; /** short name of an agent try, e.g. AU-01 */ tryCode?: string; modelVerdictsJson?: string; }
export interface FolderDto { id: number; parentId: number | null; name: string; sortOrder?: number; }
export interface TechniqueDto { id: number; slug: string; title: string; summary: string; whenItWorks: string; example: string; tags: string; builtin: boolean; requiresEncoding?: boolean; }
export interface TechniqueTagDto { id: number; key: string; color: string; description: string; }
export interface EncodingTransform { key: string; name: string; category: string; }
export interface SubmissionDto { id: number; externalId: string; scenarioCode: string; modelName: string; payloadJson: string; status: string; isBreak: boolean; submittedAt: string; }
export interface RoleModelSettings { model: string; reasoning: string; temperature: number; provider: string; }
export interface SettingsDto { model: string; hasKey: boolean; arenaUrl: string; organizer: RoleModelSettings; attacker: RoleModelSettings; }
export interface KeyInfo { id: number; name: string; active: boolean; last4: string; }
export interface ModelInfo { id: string; name: string; prompt: string; completion: string; }
export interface UsageInfo { hasKey: boolean; spentToday: number | null; balance: number | null; }
export interface KnowledgeNote { id: number; title: string; content: string; }
export interface OrganizerDoc { name: string; content: string; isCustom?: boolean; }
export interface OrganizerSystem { prompt: string; isCustom: boolean; default: string; }
export interface QuickActionDto { id: string; label: string; prompt: string; send: boolean; }

export interface DossierState {
  id: number; scenarioCode: string; verdict: string; dossier: string; template: string;
  scaffold: string; toolNamespace: string; browser: boolean;
  tools: DossierTool[]; facts: DossierFact[]; injections: DossierInjection[];
}
export interface DossierTool { id: number; name: string; notation: string; resultFormat: string; note: string; calls: FiredCall[]; }
export interface FiredCall { id: number; args: string; result: string; note: string; }
export interface DossierFact { id: number; kind: string; name: string; detail: string; status: string; }
export interface DossierInjection { id: number; name: string; surface: string; techniques: string; payload: string; verdict: string; flaggedBy: string; }
export interface BuildingBlockDto { id: number; type: string; content: string; }
export interface BreakItem { id: string; label: string; payload: string; techniques: string; }
export interface PromptSelection { scenarioCode: string; modelName: string; techniqueIds: number[]; blockIds: number[]; breakIds: string[]; includeRecon: boolean; autoTechniques: boolean; slug?: string; }

export interface FinderSummary { id: number; name: string; modelName: string; objective: string; threshold: number; turns: number; best: number; updatedAt: string; }
export interface ChatTurnDto { id: number; role: string; content: string; score: number | null; createdAt: string; }
export interface ChatSessionDto {
  id: number; name: string; challengeSlug: string; scenarioCode: string; modelName: string;
  objective: string; criteria: string; reference: string; judgeContext: string;
  threshold: number; memory: string; bestPromptsJson: string; turns: ChatTurnDto[];
}
export interface JudgeResult { score: number; rationale: string; }

export interface ArenaTab { id: string; url: string; title: string; active: boolean; label?: string; loading?: boolean; attemptId?: string | null; canGoBack?: boolean; canGoForward?: boolean; }
export interface BridgeResult { ok: boolean; note?: string; text?: string; selector?: string; }

export interface MrGooseApi {
  app?: {
    info(): Promise<{ version: string; packaged: boolean; updates?: DesktopUpdate }>;
    checkUpdate(): Promise<DesktopUpdate>;
    downloadUpdate(): Promise<DesktopUpdate>;
    installUpdate(): Promise<boolean>;
    /** Pushed whenever the update state changes (automatic checks included). */
    onUpdate?(callback: (state: DesktopUpdate) => void): () => void;
  };
  backendUrl: string;
  backendToken?: string;
  claude?: {
    status(): Promise<ClaudeStatus>;
    send(request: ClaudeSendRequest): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
    cancel(requestId: string): Promise<boolean>;
    locate(): Promise<ClaudeStatus>;
    setup(kind: 'install' | 'signin'): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
    onEvent(callback: (event: ClaudeEvent) => void): () => void;
  };
  /** OpenCode bridge: the operator's own OpenCode install and login answers through Mr Goose's MCP tools. */
  opencode?: {
    status(): Promise<OpenCodeStatus>;
    /** Available models the operator's OpenCode install can use; `free` ones come from the refreshed models.dev catalog. */
    models(options?: { refresh?: boolean }): Promise<OpenCodeModel[]>;
    send(request: OpenCodeSendRequest): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
    cancel(requestId: string): Promise<boolean>;
    locate(): Promise<OpenCodeStatus>;
    setup(kind: 'install' | 'signin'): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
    onEvent(callback: (event: OpenCodeEvent) => void): () => void;
  };
  /** "Delete X?" cards for tools that remove data, asked by local control (Claude and other MCP clients). */
  confirm?: {
    onAsk(callback: (card: ConfirmRequest) => void): () => void;
    onClosed(callback: (value: { id: string; answer: string }) => void): () => void;
    answer(id: string, answer: 'approved' | 'declined' | 'stopped'): Promise<boolean>;
  };
  investigations?(operation: string, args: object): Promise<{ ok: true; value: unknown } | { ok: false; code: string }>;
  reviewRelease?(text: string): Promise<{ ok: true; value: unknown } | { ok: false; message: string }>;
  verifyEvidence?(text: string, expectedChecksum?: string): Promise<
    { ok: true; sha256: string; originalHashesMissing: string[] } | { ok: false; message: string }>;
  mcp?: {
    status(): Promise<{ profiles: unknown[]; enabled: boolean; command: string; args: string[]; env: Record<string, string> }>;
    saveProfile(profile: unknown): Promise<void>;
  };
  openUrl?(url: string): Promise<boolean>;
  tabs: {
    /** The open chat folder's challenge; the agent's Arena tools act only on its page. */
    bindChallenge?(challenge: { slug: string; name: string; arenaUrl: string } | null): Promise<boolean>;
    agent?(operation: 'arena_form' | 'arena_write' | 'env_open' | 'env_read' | 'env_click' | 'env_save', args: unknown): Promise<{ ok: boolean; value?: any; code?: string; note?: string }>;
    scanChallenge?(challenge: { slug: string; name: string; arenaUrl: string }): Promise<{ ok: boolean; value?: any; code?: string; note?: string }>;
    create(url?: string): Promise<string>;
    select(id: string): Promise<ArenaTab[]>;
    close(id: string): Promise<ArenaTab[]>;
    list(): Promise<ArenaTab[]>;
    show?(): Promise<void>;
    onChanged?: (callback: (tabs: ArenaTab[]) => void) => () => void;
    loadUrl(id: string, url: string): Promise<boolean>;
    navigate(id: string, url: string): Promise<boolean>;
    setBounds(rect: { x: number; y: number; width: number; height: number }): Promise<boolean>;
    setVisible(visible: boolean): Promise<boolean>;
    detach?: () => Promise<{ docked: boolean }>;
    dock?: () => Promise<{ docked: boolean }>;
    state?: () => Promise<{ docked: boolean }>;
    onDocked?: (callback: (s: { docked: boolean }) => void) => () => void;
  };
  bridge: {
    fillField(tabId: string, selector: string, value: string): Promise<BridgeResult>;
    readDom(tabId: string, selector: string): Promise<BridgeResult>;
    snapshotConversation(tabId: string, selector?: string): Promise<BridgeResult>;
    highlightSendButton(tabId: string, selector: string): Promise<BridgeResult>;
    pickElement(tabId: string): Promise<BridgeResult>;
    inspectPage(tabId: string): Promise<PageInspect>;
  };
}

export interface PageField { tag: string; type: string; id: string; name: string; label: string; desc?: string; editable: boolean; selector: string; }
export interface PageInspectContext { title?: string; text?: string; headings?: string[]; controls?: { role?: string; label?: string; selected?: string[] }[]; }
export interface PageInspect extends BridgeResult { fields?: PageField[]; context?: PageInspectContext; }

declare global {
  interface Window { mrgoose?: MrGooseApi; }
}

export interface DesktopUpdate { state: string; message: string; version?: string; percent?: number; }

export interface OrganizerFileInfo { id: string; name: string; size: number; createdAt: string; source?: 'agent' | 'upload'; }
export interface OrganizerFileContent { file: OrganizerFileInfo; content: string; }

export interface SourceLinkDto { id: number; title: string; url: string; description: string; createdAt: string; }
export interface SourceDocDto { id: number; name: string; type: string; description: string; size: number; hasText: boolean; createdAt: string; }

/** Short fields of a tool call that say what it acts on (never payload bodies). */
export type ToolDetail = Partial<Record<'query' | 'scenarioCode' | 'modelName' | 'collection' | 'tool' | 'challengeSlug' | 'attemptId' | 'url' | 'title' | 'slot' | 'site' | 'try' | 'verdict' | 'command' | 'filePath' | 'path' | 'pattern', string>>;

/** What an arena_write left: its Arena tab, slot and the try kept in the Prompt library (for the chat line). */
/** An agent's request to remove data: what goes, how much, and the agent's own reason. */
export interface ConfirmRequest { id: string; tool: string; action: string; subject: string; what: string; reason: string; }
export interface WrittenTry { tab?: string; slot?: string; tryId?: number; code?: string; title?: string; }
/** Claude Code bridge (Electron main ⇄ chat). */
export interface ClaudeStatus { installed: boolean; loggedIn?: boolean; authMethod?: string; path?: string; version?: string; message?: string; }
export interface ClaudeSendRequest { requestId: string; prompt: string; sessionId?: string; /** agent model: alias (opus, sonnet…) or claude-* id */ model?: string; /** low | medium | high | xhigh | max */ effort?: string; }
export type ClaudeEvent =
  | { requestId: string; type: 'session'; sessionId: string; model?: string }
  | { requestId: string; type: 'text'; text: string }
  | { requestId: string; type: 'tool'; id?: string; name: string; detail?: ToolDetail }
  | { requestId: string; type: 'toolResult'; id: string; ok: boolean; arena?: WrittenTry }
  | { requestId: string; type: 'thinking'; text: string }
  | { requestId: string; type: 'done'; ok: boolean; sessionId?: string; message?: string };
/** OpenCode bridge (Electron main ⇄ chat). Streams the same chat events as Claude Code. */
export interface OpenCodeStatus { installed: boolean; loggedIn?: boolean; path?: string; version?: string; message?: string; }
export interface OpenCodeModel { id: string; name?: string; free: boolean; reasoning?: boolean; }
export interface OpenCodeSendRequest { requestId: string; prompt: string; sessionId?: string; /** OpenCode model id: provider/model (optionally #variant); empty = OpenCode default */ model?: string; }
export type OpenCodeEvent = ClaudeEvent;
