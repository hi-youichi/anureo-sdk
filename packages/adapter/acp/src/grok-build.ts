import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ClientApp } from '@agentclientprotocol/sdk';
import type { CompactStartParams, HistoryPage, HistoryReadParams, InitializeParams, InitializeResult, JsonObject, MaintenanceResult, RevertResult, SessionOpenParams, SessionRevertParams } from '@anureo/protocol';
import { HarnessSdkError, waitForRequest, type BackendSession, type SessionEventSink } from '@anureo/sdk';
import { AcpAdapter, type AcpBackendSession } from './adapter';
import { GROK_QUEUE_EVENTS, GrokSessionEvents, type GrokQueueCommand, type GrokQueueCommandResult, type GrokQueueSnapshot } from './grok-events';
import { DEFAULT_STDERR_TAIL_LINES } from './diagnostics';
import { GROK_FOLDER_TRUST_EXTENSION, GROK_PLAN_REVIEW_EXTENSION, grokFolderTrust, grokPlanApproval, grokUserQuestion } from './grok-interactions';
import { grokPromptIdentity, grokPrompts, grokReplay, readGrokHistory, verifyGrokPrefix, verifyGrokPromptHistory } from './grok-history';
import { record } from './mapping';
import { GROK_TASKS_EXTENSION, GrokTaskState, grokTaskList, grokTaskStopReceipt, type GrokBackgroundTask, type GrokBackgroundTaskStopReceipt } from './grok-tasks';
import { GROK_SUBAGENTS_EXTENSION, grokCancelReceipt, grokChildSnapshot, grokChildUpdate, grokMessageReceipt, grokRunningChildren, publicGrokChild, type GrokChild, type GrokSubagent, type GrokSubagentCancelReceipt, type GrokSubagentMessageReceipt } from './grok-subagents';
import { GROK_MCP_EXTENSION, GrokMcpRegistry, isGrokMcpNotification } from './grok-mcp';
import { GROK_TERMINALS_EXTENSION, GrokTerminals, type GrokForegroundShell, type GrokShellBackgroundResult } from './grok-terminals';
import { GROK_USAGE_EXTENSION, grokSessionUsage, type GrokSessionUsage } from './grok-usage';
import {
  GROK_COMMANDS_EXTENSION, GROK_SESSION_INFO_EXTENSION, GROK_SESSION_READERS, GROK_WORKSPACE_SESSIONS,
  GROK_WORKSPACE_SESSION_SEARCH, GROK_WORKSPACE_SESSION_FIND, grokCommandCatalog, grokSessionInfo, grokWorkspaceSessionPage,
  grokWorkspaceSessionSearchPage, grokWorkspaceSessionMatch,
  type GrokCommandCatalog, type GrokSessionInfo, type GrokWorkspaceSession, type GrokWorkspaceSessionPage, type GrokWorkspaceSessionSearchPage,
} from './grok-session-details';
import {
  GROK_SKILLS_EXTENSION, GROK_WORKFLOWS_EXTENSION, GROK_HOOKS_EXTENSION, GROK_PLUGIN_CATALOG_EXTENSION,
  GROK_HOOKS_CONTROL_EXTENSION, GROK_PLUGIN_CONTROL_EXTENSION, grokSkills, grokWorkflows, grokHookCatalog,
  grokPluginCatalog, grokExtensionActionReceipt, type GrokSkillDescriptor, type GrokWorkflowDescriptor,
  type GrokHooksCatalog, type GrokPluginDescriptor, type GrokExtensionActionReceipt,
} from './grok-extensions-catalog';
import {
  GROK_HUNK_FILES, GROK_HUNKS, GROK_HUNK_ACTION, grokTrackedPath, isLocalGrokTrackedPath, grokTrackedFiles, grokTrackedHunks, grokHunkActionReceipt,
  GROK_HUNK_SUMMARY, GROK_HUNK_CONTENTS, GROK_HUNK_BULK_ACTIONS, grokTrackedSummary, grokHunkSelection, grokTrackedContents,
  type GrokHunkTrackingMode, type GrokTrackedFile, type GrokTrackedHunk,
  type GrokTrackedSummary, type GrokTrackedFileContents, type GrokHunkSelection,
} from './grok-hunks';
import {
  GROK_GIT_ROOT, GROK_GIT_STATUS, GROK_GIT_FILE, GROK_GIT_DIFF, GROK_GIT_INFO, GROK_GIT_BRANCHES, GROK_GIT_HEAD,
  GROK_GIT_WRITES, GROK_GIT_REPOSITORY_COMMANDS, grokCommitReceipt, grokCheckoutReceipt,
  grokGitMutationReceipt, withGrokGitIndex, isGrokGitWorkspaceFile,
  grokGitRoot, grokGitStatus, grokGitFile, grokGitDiff, grokGitInfo,
  type GrokGitStatus, type GrokGitInfo, type GrokGitFile, type GrokGitDiff, type GrokGitFileVersion, type GrokGitDiffTarget, type GrokGitFileCommand, type GrokGitFileCommandResult, type GrokGitRepositoryCommand, type GrokGitRepositoryCommandResult,
} from './grok-git';
import {
  GROK_WORKTREE_LIST, GROK_WORKTREE_SHOW, GROK_WORKTREE_DB_PATH, GROK_WORKTREE_DB_STATS, GROK_WORKTREE_READERS,
  GROK_WORKTREE_WRITES, grokWorktreeUnconfirmed, assertGrokWorktreeCreation, grokWorktreeForkPath, grokWorktreeApplyReceipt, grokWorktreeRemovalReceipt,
  grokWorktreeRepository, grokNativeWorktrees, grokNativeWorktree, grokWorktreeStore,
  type GrokNativeWorktree, type GrokWorktreeStoreInfo, type GrokNativeWorktreeCommand, type GrokNativeWorktreeCommandResult,
} from './grok-worktrees';
import { errorFromNative } from './request-error';
import type { AcpAdapterOptions } from './options';

/** Authentication methods Grok Build advertises that work without a human: an API key or an already cached token. */
const GROK_NON_INTERACTIVE_AUTH = ['xai.api_key', 'cached_token'] as const;
const runGit = promisify(execFile);
const GROK_AUTH_HINT = 'Run `grok login` once, or set XAI_API_KEY (Cursor-based builds: CURSOR_API_KEY). Interactive sign-in methods such as grok.com are never used.';
const INTERJECT_EXTENSION = { name: 'x-anureo/session-interject', version: '1' } as const;
const GROK_PROMPT_HISTORY_EXTENSION = { name: 'x-anureo/grok-prompt-history', version: '1', method: '_x.ai/prompt_history' } as const;
const GROK_TITLE_EXTENSION = { name: 'x-anureo/grok-session-title', version: '1', method: '_x.ai/session/rename' } as const;
const GROK_RECAP_EXTENSION = { name: 'x-anureo/grok-recap', version: '1', method: '_x.ai/recap' } as const;
const GROK_PROMPT_SUGGESTION_EXTENSION = { name: 'x-anureo/grok-prompt-suggestion', version: '1', method: '_x.ai/suggestPrompt' } as const;
const GROK_SIDE_QUESTION_EXTENSION = { name: 'x-anureo/grok-side-question', version: '1', method: '_x.ai/btw' } as const;
const GROK_SIDE_QUESTION_PROMOTION = { name: 'x-anureo/grok-side-question-promotion', version: '1', method: '_x.ai/btw/promote' } as const;
const GROK_LIVE_EXTENSIONS = [...GROK_SESSION_READERS, GROK_SKILLS_EXTENSION, GROK_WORKFLOWS_EXTENSION, GROK_PROMPT_HISTORY_EXTENSION, GROK_TITLE_EXTENSION, GROK_RECAP_EXTENSION, GROK_PROMPT_SUGGESTION_EXTENSION, GROK_SIDE_QUESTION_EXTENSION, GROK_SIDE_QUESTION_PROMOTION, GROK_HOOKS_EXTENSION, GROK_PLUGIN_CATALOG_EXTENSION, GROK_HOOKS_CONTROL_EXTENSION, GROK_PLUGIN_CONTROL_EXTENSION] as const;
const GROK_GIT_EXTENSIONS = [GROK_GIT_ROOT, GROK_GIT_STATUS, GROK_GIT_FILE, GROK_GIT_DIFF, GROK_GIT_INFO, GROK_GIT_BRANCHES, GROK_GIT_HEAD, ...Object.values(GROK_GIT_WRITES), ...Object.values(GROK_GIT_REPOSITORY_COMMANDS)] as const;
const GROK_HUNK_EXTENSIONS = [GROK_HUNK_FILES, GROK_HUNKS, GROK_HUNK_ACTION, GROK_HUNK_SUMMARY, GROK_HUNK_CONTENTS,
  ...Object.values(GROK_HUNK_BULK_ACTIONS)] as const;

export interface GrokSideAnswer {
  answer: string;
  forkId?: string;
}

/** Configure the Grok Build command, session metadata and approval policy alongside ACP's host ports and transport options. */
export interface GrokBuildAcpOptions extends Omit<AcpAdapterOptions, 'command' | 'args' | 'authenticate' | 'sessionMeta'> {
  /** `grok` executable; defaults to `grok` on PATH (the installer puts it in `~/.grok/bin`). */
  command?: string;
  /**
   * Set the child's GROK_HOME, which owns credentials, sessions and config. An explicit env.GROK_HOME entry
   * takes precedence, including undefined. Otherwise the child inherits the host's GROK_HOME, or `~/.grok`.
   */
  grokHome?: string;
  /** Pin one advertised authentication method instead of taking the first non-interactive one. */
  authMethodId?: string;
  /** Use native JSON Schema on compatible Grok builds with a schema-capable model endpoint. Defaults to the MCP output path. */
  nativeStructuredOutput?: boolean;
  /** Let an approval-capable client make explicit Grok workspace trust decisions. */
  interactiveFolderTrust?: boolean;
  /** Opt into Grok's native tracking for changes made in this workspace. */
  hunkTracking?: GrokHunkTrackingMode;
  /**
   * Opt into the allow-once policy for unattended hosts, overriding autoRespondPermission. The decision stays
   * on the client side and emits an ACP_PERMISSION_AUTO_ANSWERED notice. Requests without a matching option
   * still fall back to interactive handling. Defaults to false.
   */
  autoApprove?: boolean;
  /**
   * Start the agent with `--always-approve`, so Grok skips tool approval itself. Unlike autoApprove this leaves no
   * adapter-side audit notice; Grok deny rules and hooks still apply. Defaults to false.
   */
  alwaysApprove?: boolean;
  /** Extra agent flags inserted after `agent` and before the `stdio` mode, for example `['--agent-profile', 'review.toml']`. */
  agentArgs?: readonly string[];
  /** Extra rules appended to the system prompt (`session/new` `_meta.rules`). */
  rules?: string;
  /** Replacement system prompt (`_meta.systemPromptOverride`). */
  systemPromptOverride?: string;
  /** Agent profile name or inline profile object (`_meta.agentProfile`). */
  agentProfile?: string | JsonObject;
  /** Plugin directories trusted for these sessions (`_meta.pluginDirs`). */
  pluginDirs?: readonly string[];
}

/** Grok Build ACP adapter with a session-scoped native interjection operation. */
export class GrokBuildAcpAdapter extends AcpAdapter {
  private folderTrustAvailable = false;

  constructor(options: AcpAdapterOptions, hasNativeStructuredOutput?: ConstructorParameters<typeof AcpAdapter>[1], private readonly interactiveFolderTrust = false, private readonly hunkTracking?: GrokHunkTrackingMode) {
    super(options, hasNativeStructuredOutput);
  }

  protected override vendorClientCapabilities(params: InitializeParams): JsonObject {
    this.folderTrustAvailable = this.interactiveFolderTrust && params.clientCapabilities?.interactions?.includes('approval') === true;
    return {
      ...(this.folderTrustAvailable ? { 'x.ai/folderTrust': { interactive: true } } : {}),
      ...(this.hunkTracking ? { 'x.ai/hunkTracker': { mode: this.hunkTracking } } : {}),
    };
  }
  override async initialize(params: InitializeParams): Promise<InitializeResult> {
    const result = await super.initialize(params);
    if (this.folderTrustAvailable && !this.capabilities.extensions?.some(extension => extension.name === GROK_FOLDER_TRUST_EXTENSION.name)) {
      this.capabilities.extensions = [...(this.capabilities.extensions ?? []), GROK_FOLDER_TRUST_EXTENSION];
      result.capabilities.extensions = structuredClone(this.capabilities.extensions);
    }
    if (this.interjectionAvailable && !result.capabilities.extensions?.some(extension => extension.name === INTERJECT_EXTENSION.name)) {
      this.capabilities.extensions = [...(this.capabilities.extensions ?? []), INTERJECT_EXTENSION];
      result.capabilities.extensions = structuredClone(this.capabilities.extensions);
    }
    if (!this.capabilities.extensions?.some(extension => extension.name === GROK_QUEUE_EVENTS.name)) {
      this.capabilities.extensions = [...(this.capabilities.extensions ?? []), GROK_QUEUE_EVENTS];
      result.capabilities.extensions = structuredClone(this.capabilities.extensions);
    }
    if (!this.capabilities.extensions?.some(extension => extension.name === GROK_PLAN_REVIEW_EXTENSION.name)) {
      this.capabilities.extensions = [...(this.capabilities.extensions ?? []), GROK_PLAN_REVIEW_EXTENSION];
      result.capabilities.extensions = structuredClone(this.capabilities.extensions);
    }
    if (this.backgroundTasksAvailable && !this.capabilities.extensions?.some(extension => extension.name === GROK_TASKS_EXTENSION.name)) {
      this.capabilities.extensions = [...(this.capabilities.extensions ?? []), GROK_TASKS_EXTENSION];
      result.capabilities.extensions = structuredClone(this.capabilities.extensions);
    }
    if (this.subagentsAvailable && !this.capabilities.extensions?.some(extension => extension.name === GROK_SUBAGENTS_EXTENSION.name)) {
      this.capabilities.extensions = [...(this.capabilities.extensions ?? []), GROK_SUBAGENTS_EXTENSION];
      result.capabilities.extensions = structuredClone(this.capabilities.extensions);
    }
    if (this.mcpAvailable && !this.capabilities.extensions?.some(extension => extension.name === GROK_MCP_EXTENSION.name)) {
      this.capabilities.extensions = [...(this.capabilities.extensions ?? []), GROK_MCP_EXTENSION];
      result.capabilities.extensions = structuredClone(this.capabilities.extensions);
    }
    if (this.terminalsAvailable && !this.capabilities.extensions?.some(extension => extension.name === GROK_TERMINALS_EXTENSION.name)) {
      this.capabilities.extensions = [...(this.capabilities.extensions ?? []), GROK_TERMINALS_EXTENSION];
      result.capabilities.extensions = structuredClone(this.capabilities.extensions);
    }
    if (this.usageAvailable && !this.capabilities.extensions?.some(extension => extension.name === GROK_USAGE_EXTENSION.name)) {
      this.capabilities.extensions = [...(this.capabilities.extensions ?? []), GROK_USAGE_EXTENSION];
      result.capabilities.extensions = structuredClone(this.capabilities.extensions);
    }
    for (const { name, version } of [...GROK_LIVE_EXTENSIONS, ...GROK_GIT_EXTENSIONS, ...GROK_WORKTREE_READERS, ...Object.values(GROK_WORKTREE_WRITES), ...(this.hunkTracking ? GROK_HUNK_EXTENSIONS : [])]) {
      if (this.unavailableLiveExtensions.has(name) || this.capabilities.extensions?.some(extension => extension.name === name)) continue;
      this.capabilities.extensions = [...(this.capabilities.extensions ?? []), { name, version }];
      result.capabilities.extensions = structuredClone(this.capabilities.extensions);
    }
    const interactions = [...new Set([...(this.capabilities.interactions ?? []), 'userInput' as const])];
    this.capabilities.interactions = interactions;
    result.capabilities.interactions = [...interactions];
    this.capabilities.compact = result.capabilities.compact = this.compactionAvailable;
    const fork = this.forkAvailable ? ['before', 'through'] as const : [];
    const revert = this.rewindAvailable ? ['conversation'] as const : [];
    this.capabilities.session = { ...this.capabilities.session, fork: [...fork], revert: [...revert], history: this.replayAvailable };
    result.capabilities.session = { ...result.capabilities.session, fork: [...fork], revert: [...revert], history: this.replayAvailable };
    return result;
  }

  private interjectionAvailable = true;
  private compactionAvailable = true;
  private forkAvailable = true;
  private replayAvailable = true;
  private rewindAvailable = true;
  private backgroundTasksAvailable = true;
  private readonly backgroundTasks = new WeakMap<AcpBackendSession, GrokTaskState>();
  private subagentsAvailable = true;
  private subagentMessagingAvailable = true;
  private readonly sideQuestions = new WeakMap<AcpBackendSession, Map<string, {title:string; receipt:Promise<void>} | null>>();
  private readonly subagents = new WeakMap<AcpBackendSession, Map<string, GrokChild>>();
  private mcpAvailable = true;
  private terminalsAvailable = true;
  private usageAvailable = true;
  private readonly unavailableLiveExtensions = new Set<string>();
  private promptSuggestionGeneration = 0;
  readonly nativeTerminals = new GrokTerminals((method, params) => this.call(method, params),
    (params, onLateReply) => this.createNativeTerminal(params, onLateReply), sessionId => {
      if (!this.terminalsAvailable) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
      return this.liveSession(sessionId);
    }, async () => {
      this.terminalsAvailable = false;
      this.capabilities.extensions = this.capabilities.extensions?.filter(extension => extension.name !== GROK_TERMINALS_EXTENSION.name);
      await Promise.allSettled([...this.sessions.values()].map(session => session.withdrawCapabilityExtension(GROK_TERMINALS_EXTENSION.name)));
    });
  readonly mcp = new GrokMcpRegistry((method, params) => this.call(method, params), sessionId => {
    if (!this.mcpAvailable) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    return this.liveSession(sessionId);
  }, async () => {
    this.mcpAvailable = false;
    this.capabilities.extensions = this.capabilities.extensions?.filter(extension => extension.name !== GROK_MCP_EXTENSION.name);
    await Promise.allSettled([...this.sessions.values()].map(session => session.withdrawCapabilityExtension(GROK_MCP_EXTENSION.name)));
  });
  private readonly observations = new WeakMap<AcpBackendSession, GrokSessionEvents>();

  private eventsFor(session: AcpBackendSession): GrokSessionEvents {
    let events = this.observations.get(session);
    if (!events) { events = new GrokSessionEvents(); this.observations.set(session, events); }
    return events;
  }

  override vendorPromptPending(session: AcpBackendSession): boolean { return this.eventsFor(session).hasPendingPrompt; }

  override async vendorPromptUpdate(session: AcpBackendSession, update: Record<string, unknown>, metadata: Record<string, unknown>): Promise<boolean> {
    if (update.sessionUpdate === 'available_commands_update') {
      if (!this.unavailableLiveExtensions.has(GROK_COMMANDS_EXTENSION.name)) {
        await session.sink.emit({ type: 'extension', payload: {
          name: GROK_COMMANDS_EXTENSION.name, version: GROK_COMMANDS_EXTENSION.version, method: 'catalog/changed', data: {},
        } });
      }
      return true;
    }
    if (!session.hydrating) this.nativeTerminals.observeShell(session, session.interactionTurn, update);
    return this.eventsFor(session).promptUpdate(session, update, metadata);
  }

  listForegroundShells(sessionId: string): GrokForegroundShell[] {
    return this.nativeTerminals.listForegroundShells(sessionId, this.liveSession(sessionId).interactionTurn);
  }

  backgroundForegroundShell(sessionId: string, toolCallId: string): Promise<GrokShellBackgroundResult> {
    return this.nativeTerminals.backgroundForegroundShell(sessionId, this.liveSession(sessionId).interactionTurn, toolCallId);
  }

  /** Totals are scoped to the current Grok process and its attached session. */
  async readSessionUsage(sessionId: string): Promise<GrokSessionUsage> {
    if (!this.usageAvailable) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    const session = this.liveSession(sessionId);
    try {
      const response = await this.call('_x.ai/session/usage', { sessionId: session.nativeId });
      if (!session.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED');
      return grokSessionUsage(response);
    } catch (error) {
      if (error instanceof HarnessSdkError && error.details?.nativeCode === -32601) {
        this.usageAvailable = false;
        this.capabilities.extensions = this.capabilities.extensions?.filter(extension => extension.name !== GROK_USAGE_EXTENSION.name);
        await Promise.allSettled([...this.sessions.values()].map(value => value.withdrawCapabilityExtension(GROK_USAGE_EXTENSION.name)));
      }
      throw error;
    }
  }

  async readCommands(sessionId: string): Promise<GrokCommandCatalog> {
    const session = this.liveSession(sessionId);
    return grokCommandCatalog(await this.readSessionDetails(session, GROK_COMMANDS_EXTENSION));
  }

  async readSessionInfo(sessionId: string): Promise<GrokSessionInfo> {
    const session = this.liveSession(sessionId);
    return grokSessionInfo(await this.readSessionDetails(session, GROK_SESSION_INFO_EXTENSION), session.nativeId);
  }

  async listSkills(sessionId: string, refresh = false): Promise<GrokSkillDescriptor[]> {
    const session = this.liveSession(sessionId);
    return grokSkills(await this.readSessionDetails(session, GROK_SKILLS_EXTENSION, { cwd: session.cwd, refresh }));
  }

  async listWorkflows(sessionId: string): Promise<GrokWorkflowDescriptor[]> {
    const session = this.liveSession(sessionId);
    return grokWorkflows(await this.readSessionDetails(session, GROK_WORKFLOWS_EXTENSION));
  }

  async readPromptHistory(sessionId: string): Promise<string[]> {
    const session = this.liveSession(sessionId);
    const scope = { cwd: session.cwd, sessionId: session.nativeId };
    const reply = record(await this.readSessionDetails(session, GROK_PROMPT_HISTORY_EXTENSION, {
      cwd: scope.cwd, filter_session_id: scope.sessionId,
    }));
    const prompts = record(reply.result ?? reply).prompts;
    if (!Array.isArray(prompts) || prompts.some(value => typeof value !== 'string')) {
      throw new HarnessSdkError('GROK_PROMPT_HISTORY_BAD_RESPONSE');
    }
    const history = await verifyGrokPromptHistory(this.call.bind(this), scope, prompts);
    if (!session.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED');
    return history;
  }

  async setSessionTitle(sessionId: string, title: string | null): Promise<{ title: string | null }> {
    const session = this.liveSession(sessionId);
    if (this.unavailableLiveExtensions.has(GROK_TITLE_EXTENSION.name)) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    const cleanTitle = title === null ? null : title.trim();
    if (cleanTitle !== null && (!cleanTitle || [...cleanTitle].length > 100 || /[\p{Cc}\p{Cs}]/u.test(cleanTitle))) {
      throw new HarnessSdkError('INVALID_PARAMS', 'The title must contain 1–100 characters on one line');
    }
    const params = { sessionId: session.nativeId, cwd: session.cwd, ...(cleanTitle === null ? { resetToAuto: true } : { title: cleanTitle }) };
    let reply: Record<string, unknown>;
    try { reply = record(await this.call(GROK_TITLE_EXTENSION.method, params)); }
    catch (error) {
      await this.withdrawLiveExtension(GROK_TITLE_EXTENSION.name, error);
      throw error;
    }
    if (record(reply.result ?? reply).success !== true || !session.acceptsPeerTraffic) {
      throw new HarnessSdkError('GROK_SESSION_TITLE_UNCONFIRMED', 'Grok did not confirm the session title', false, true);
    }
    // When automatic titles are already active, Grok acknowledges a reset without changing its title.
    if (cleanTitle !== null) await session.update({ sessionUpdate: 'session_info_update', title: cleanTitle }, {});
    return { title: cleanTitle };
  }

  async requestRecap(sessionId: string): Promise<{ status: 'queued' }> {
    const session = this.liveSession(sessionId);
    const reply = record(await this.readSessionDetails(session, GROK_RECAP_EXTENSION, { auto: false }));
    const result = record(reply.result ?? reply);
    if (result.disabled === true) {
      await this.removeLiveExtension(GROK_RECAP_EXTENSION.name);
      throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    }
    if (result.ok !== true) throw new HarnessSdkError('GROK_RECAP_UNCONFIRMED', 'Grok did not acknowledge the recap', false, true);
    return { status: 'queued' };
  }

  async suggestNextPrompt(sessionId: string, model?: string): Promise<{ suggestion: string | null }> {
    const session = this.liveSession(sessionId);
    const generation = ++this.promptSuggestionGeneration;
    const reply = record(await this.readSessionDetails(session, GROK_PROMPT_SUGGESTION_EXTENSION, {
      generation, ...(model ? { model } : {}),
    }));
    const { suggestion, generation: echoed } = record(reply.result ?? reply);
    if (echoed !== generation || (suggestion !== null && typeof suggestion !== 'string')) {
      throw new HarnessSdkError('GROK_SUGGEST_PROMPT_BAD_RESPONSE');
    }
    return { suggestion };
  }

  async askSideQuestion(sessionId: string, question: string): Promise<GrokSideAnswer> {
    const session = this.liveSession(sessionId);
    if (!question.trim()) throw new HarnessSdkError('INVALID_PARAMS');
    const reply = record(await this.readSessionDetails(session, GROK_SIDE_QUESTION_EXTENSION, { question }));
    const result = record(reply.result ?? reply);
    if (typeof result.answer !== 'string' || !result.answer.trim()) throw new HarnessSdkError('GROK_SIDE_QUESTION_BAD_RESPONSE');
    const forkId = typeof result.forkId === 'string' && result.forkId ? result.forkId : undefined;
    if (forkId) {
      let questions = this.sideQuestions.get(session);
      if (!questions) this.sideQuestions.set(session, questions = new Map());
      if (!questions.has(forkId)) questions.set(forkId, null);
    }
    return { answer: result.answer, ...(forkId ? { forkId } : {}) };
  }

  /** Promote a fork returned by a side question on this live parent session. */
  async promoteSideQuestion(sessionId: string, forkId: string, title: string): Promise<NonNullable<SessionOpenParams['binding']['nativeRef']>> {
    const session = this.liveSession(sessionId);
    if (!title.trim()) throw new HarnessSdkError('INVALID_PARAMS');
    const questions = this.sideQuestions.get(session);
    const promotion = questions?.get(forkId);
    if (!questions || promotion === undefined) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
    if (promotion && promotion.title !== title) throw new HarnessSdkError('SIDE_QUESTION_ALREADY_PROMOTED');
    const promoted = promotion ?? { title, receipt: this.sendSideQuestionPromotion(forkId, title) };
    if (!promotion) questions.set(forkId, promoted);
    try { await promoted.receipt; }
    catch (error) {
      if (error instanceof HarnessSdkError && !error.outcomeUnknown && questions.get(forkId) === promoted) {
        questions.set(forkId, null);
      }
      throw error;
    }
    if (!session.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED', 'The parent session closed during promotion', false, true);
    return { provider: 'acp', value: forkId };
  }

  private async sendSideQuestionPromotion(forkId: string, title: string): Promise<void> {
    const { name, method } = GROK_SIDE_QUESTION_PROMOTION;
    if (this.unavailableLiveExtensions.has(name)) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    let receipt: unknown;
    try {
      // The promotion endpoint addresses the fork itself.
      receipt = await this.call(method, { sessionId: forkId, title });
    } catch (error) {
      await this.withdrawLiveExtension(name, error);
      throw error;
    }
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || record(record(receipt).result ?? receipt).success === false) {
      throw new HarnessSdkError('GROK_SIDE_QUESTION_PROMOTION_UNCONFIRMED', 'Grok did not confirm the side question promotion', false, true);
    }
  }



  async listNativeWorktrees(sessionId: string, includeAll = false): Promise<GrokNativeWorktree[]> {
    const session = this.liveSession(sessionId);
    const repo = await this.nativeWorktreeRepository(session);
    return this.readNativeWorktrees(session, repo, includeAll);
  }

  async showNativeWorktree(sessionId: string, id: string): Promise<GrokNativeWorktree> {
    const session = this.liveSession(sessionId);
    const repo = await this.nativeWorktreeRepository(session);
    const registered = (await this.readNativeWorktrees(session, repo, true)).find(tree => tree.id === id);
    if (!registered) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
    return grokNativeWorktree(await this.readSessionDetails(session, GROK_WORKTREE_SHOW, { idOrPath: id }, 'runtime'), registered);
  }

  async readNativeWorktreeStore(sessionId: string): Promise<GrokWorktreeStoreInfo> {
    const session = this.liveSession(sessionId);
    const [path, stats] = await Promise.all([
      this.readSessionDetails(session, GROK_WORKTREE_DB_PATH), this.readSessionDetails(session, GROK_WORKTREE_DB_STATS),
    ]);
    return grokWorktreeStore(path, stats);
  }


  async applyNativeWorktreeCommand(sessionId: string, command: GrokNativeWorktreeCommand): Promise<GrokNativeWorktreeCommandResult> {
    if (this.options.connect) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    const session = this.liveSession(sessionId);
    const repository = await this.nativeWorktreeRepository(session);
    if (relative(repository, resolve(session.cwd))) throw new HarnessSdkError('GROK_GIT_REPOSITORY_SCOPE_REQUIRED');
    this.assertGitWriteReady(session);
    return withGrokGitIndex(repository, async () => {
      this.assertGitWriteReady(session);
      if (command.type === 'create') {
        return { type: 'create', worktree: await this.createNativeWorktree(session, repository, command.name, command.baseRef) };
      }
      const worktree = await this.showNativeWorktree(sessionId, command.worktreeId);
      this.assertGitWriteReady(session);
      if (worktree.status === 'alive') await this.verifyNativeCheckout(session, repository, worktree.path);
      this.assertGitWriteReady(session);
      if (command.type === 'fork') {
        if (worktree.status !== 'alive') throw new HarnessSdkError('GROK_WORKTREE_NOT_READY');
        return { type: 'fork', worktree: await this.forkNativeWorktree(session, repository, worktree, command) };
      }
      if (command.type === 'apply') {
        if (worktree.status !== 'alive') throw new HarnessSdkError('GROK_WORKTREE_NOT_READY');
        const reply = await this.worktreeWrite(session, GROK_WORKTREE_WRITES.apply, {
          worktreePath: worktree.path, sourcePath: worktree.path, targetPath: repository, sourceGitRoot: repository,
        });
        return { type: 'apply', worktreeId: worktree.id, files: grokWorktreeApplyReceipt(reply, repository) };
      }
      const dryRun = command.dryRun ?? false;
      const reply = await this.worktreeWrite(session, GROK_WORKTREE_WRITES.remove, {
        worktreePath: worktree.path, force: command.force ?? false, dryRun,
      });
      return { type: 'remove', worktreeId: worktree.id, ...grokWorktreeRemovalReceipt(reply, worktree.path, dryRun) };
    });
  }

  private async createNativeWorktree(
    session: AcpBackendSession, repository: string, title?: string, baseRef?: string,
  ): Promise<GrokNativeWorktree> {
    const name = this.nativeWorktreeName(title, baseRef);
    const worktreePath = resolve(await realpath(dirname(repository)), basename(repository) + '-' + name);
    try {
      await lstat(worktreePath);
      throw new HarnessSdkError('GROK_WORKTREE_NAME_CONFLICT');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.assertGitWriteReady(session);
    const reply = await this.worktreeWrite(session, GROK_WORKTREE_WRITES.create, {
      sourcePath: repository, worktreePath, worktreeType: 'git', groveWorktree: false, ...(baseRef ? { gitRef: baseRef } : {}),
    });
    assertGrokWorktreeCreation(reply, repository, worktreePath, session.nativeId);
    return this.awaitNativeWorktree(session, repository, worktreePath);
  }

  private async forkNativeWorktree(
    session: AcpBackendSession, repository: string, source: GrokNativeWorktree,
    command: Extract<GrokNativeWorktreeCommand, { type: 'fork' }>,
  ): Promise<GrokNativeWorktree> {
    const { copyMode, baseRef, background = false } = command;
    const label = this.nativeWorktreeName(command.name, baseRef);
    if ((copyMode !== 'clean' && copyMode !== 'dirty') || (baseRef && copyMode !== 'clean')) {
      throw new HarnessSdkError('INVALID_PARAMS');
    }
    const newSessionId = randomUUID();
    const extension = background ? GROK_WORKTREE_WRITES.fork : GROK_WORKTREE_WRITES.forkSync;
    const reply = await this.worktreeWrite(session, extension, {
      sourceWorktreePath: source.path, newSessionId, label, copyMode, worktreeType: 'git', groveWorktree: false,
      ...(baseRef ? { gitRef: baseRef } : {}),
    }, 'runtime');
    const path = grokWorktreeForkPath(reply, source.path, newSessionId, background);
    const fork = await this.awaitNativeWorktree(session, repository, path);
    if (fork.kind !== 'fork' || fork.id === source.id) throw grokWorktreeUnconfirmed();
    return fork;
  }

  private nativeWorktreeName(title?: string, baseRef?: string): string {
    const name = title ?? 'wt-' + randomUUID().slice(0, 8);
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name) || baseRef !== undefined
        && (!baseRef || baseRef.startsWith('-') || /[\s\x00-\x1f]/.test(baseRef))) {
      throw new HarnessSdkError('INVALID_PARAMS');
    }
    return name;
  }

  private async verifyNativeCheckout(session: AcpBackendSession, repository: string, path: string): Promise<void> {
    const real = await realpath(path).catch(() => undefined);
    if (!real || relative(real, path) || !relative(repository, real)) throw new HarnessSdkError('GROK_WORKTREE_PATH_INVALID');
    const info = await this.readSessionDetails(session, GROK_GIT_STATUS, { gitRoot: real });
    if (relative(repository, grokWorktreeRepository(info, real))) throw new HarnessSdkError('GROK_WORKTREE_PATH_INVALID');
  }

  private async awaitNativeWorktree(session: AcpBackendSession, repository: string, worktreePath: string): Promise<GrokNativeWorktree> {
    const deadline = Date.now() + Math.min(this.options.requestTimeoutMs ?? 30_000, 30_000);
    while (Date.now() < deadline && session.acceptsPeerTraffic) {
      const found = (await this.readNativeWorktrees(session, repository, true)).find(tree => !relative(worktreePath, tree.path));
      if (found?.status === 'alive') {
        try { await this.verifyNativeCheckout(session, repository, found.path); }
        catch { throw grokWorktreeUnconfirmed(); }
        return found;
      }
      if (found?.status === 'dead' || found?.status === 'removed') throw grokWorktreeUnconfirmed();
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw grokWorktreeUnconfirmed();
  }

  private async worktreeWrite(
    session: AcpBackendSession, extension: typeof GROK_WORKTREE_WRITES[keyof typeof GROK_WORKTREE_WRITES], params: JsonObject,
    scope: 'session' | 'runtime' = 'session',
  ): Promise<unknown> {
    try {
      return await this.readSessionDetails(session, extension, params, scope);
    } catch (error) {
      if (error instanceof HarnessSdkError && error.code === 'SESSION_CLOSED') throw grokWorktreeUnconfirmed();
      throw error;
    }
  }

  private async nativeWorktreeRepository(session: AcpBackendSession): Promise<string> {
    const root = await this.readGitRoot(session);
    if (relative(root, resolve(session.cwd))) throw new HarnessSdkError('GROK_GIT_REPOSITORY_SCOPE_REQUIRED');
    return grokWorktreeRepository(await this.readSessionDetails(session, GROK_GIT_STATUS, { gitRoot: root }), root);
  }

  private async readNativeWorktrees(session: AcpBackendSession, repository: string, includeAll: boolean): Promise<GrokNativeWorktree[]> {
    const [reply, inventory] = await Promise.all([
      this.readSessionDetails(session, GROK_WORKTREE_LIST, { includeAll }, 'runtime'),
      this.options.connect ? undefined : runGit('git', ['-C', repository, 'worktree', 'list', '--porcelain', '-z'], {
        windowsHide: true, timeout: 8_000, maxBuffer: 2 * 1024 * 1024,
      }).catch(() => undefined),
    ]);
    const linked = inventory?.stdout.split('\0').filter(field => field.startsWith('worktree ')).map(field => field.slice(9));
    return grokNativeWorktrees(reply, repository, linked);
  }

  async readGitStatus(sessionId: string): Promise<GrokGitStatus> {
    const session = this.liveSession(sessionId), root = await this.readGitRoot(session);
    const reply = await this.readSessionDetails(session, GROK_GIT_STATUS, {
      gitRoot: root, includeUntracked: true, includeStats: true, includePatches: false,
    });
    return grokGitStatus(reply, root, session.cwd);
  }

  async readGitInfo(sessionId: string): Promise<GrokGitInfo> {
    const session = this.liveSession(sessionId), root = await this.readGitRoot(session);
    const [info, branches, head] = await Promise.all([
      this.readSessionDetails(session, GROK_GIT_INFO, { gitRoot: root }),
      this.readSessionDetails(session, GROK_GIT_BRANCHES, { gitRoot: root }),
      this.readSessionDetails(session, GROK_GIT_HEAD, { gitRoot: root }),
    ]);
    return grokGitInfo(info, branches, head, root);
  }

  async readGitFile(sessionId: string, file: string, version: GrokGitFileVersion): Promise<GrokGitFile> {
    if (version !== 'HEAD' && version !== 'working' && version !== 'staged') throw new HarnessSdkError('INVALID_PARAMS');
    const session = this.liveSession(sessionId);
    const { root, path, repoPath } = await this.gitFilePath(session, file);
    const reply = await this.readSessionDetails(session, GROK_GIT_FILE, { gitRoot: root, paths: [repoPath], version });
    return grokGitFile(reply, { path, version }, root, session.cwd);
  }

  async readGitDiff(sessionId: string, file: string, target: GrokGitDiffTarget = 'working'): Promise<GrokGitDiff | null> {
    if (target !== 'working' && target !== 'staged') throw new HarnessSdkError('INVALID_PARAMS');
    const session = this.liveSession(sessionId);
    const { root, path, repoPath } = await this.gitFilePath(session, file);
    const reply = await this.readSessionDetails(session, GROK_GIT_DIFF, {
      gitRoot: root, paths: [repoPath], from: 'HEAD', to: target, includePatch: true, includeContent: true, stashIfDirty: false,
    });
    return grokGitDiff(reply, path, root, session.cwd);
  }


  async applyGitFileCommand(sessionId: string, command: GrokGitFileCommand): Promise<GrokGitFileCommandResult> {
    const session = this.liveSession(sessionId);
    const extension = GROK_GIT_WRITES[command.type];
    if (!extension) throw new HarnessSdkError('INVALID_PARAMS');
    this.assertGitWriteReady(session);
    const { root, path, repoPath } = await this.gitFilePath(session, command.file);
    return withGrokGitIndex(root, async () => {
      this.assertGitWriteReady(session);
      const initial = await this.readGitStatus(sessionId);
      const staged = initial.staged.find(entry => entry.path === path);
      const unstaged = initial.unstaged.find(entry => entry.path === path);
      if (!staged && !unstaged) {
        if (command.type === 'stage') await this.readGitFile(sessionId, path, 'working');
        else if (command.type !== 'stageContent') throw new HarnessSdkError('RESOURCE_NOT_FOUND');
      }
      if (command.type === 'discard' && (unstaged?.type === 'untracked'
          || [staged, unstaged].some(entry => entry && /^renam/i.test(entry.type) && !entry.previousPath))) {
        throw new HarnessSdkError('GROK_GIT_DISCARD_UNAVAILABLE');
      }
      const confirmedPath = await this.gitFilePath(session, path);
      if (confirmedPath.root !== root || confirmedPath.repoPath !== repoPath) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
      this.assertGitWriteReady(session);
      const literal = ':(literal)' + repoPath;
      const params: JsonObject = command.type === 'stageContent' ? { path: repoPath, content: command.content }
        : command.type === 'discard' ? { paths: [repoPath], scope: command.scope, includeUntracked: false }
          : { paths: [literal] };
      try {
        const result = await this.readSessionDetails(session, extension, { gitRoot: root, ...params });
        grokGitMutationReceipt(result, command.type === 'stage' ? literal : undefined);
      } catch (error) {
        if (error instanceof HarnessSdkError && error.code === 'SESSION_CLOSED') throw this.gitWriteUnconfirmed();
        throw error;
      }
      try {
        const status = await this.readGitStatus(sessionId);
        const gitStaged = status.staged.some(change => change.path === path);
        const gitUnstaged = status.unstaged.some(change => change.path === path);
        if (command.type === 'stageContent') {
          const snapshot = await this.readGitFile(sessionId, path, 'staged');
          if (snapshot.binary || snapshot.content !== command.content) throw this.gitWriteUnconfirmed();
        } else if (command.type === 'stage') {
          if (gitUnstaged) throw this.gitWriteUnconfirmed();
        } else if (command.type === 'unstage') {
          if (gitStaged) throw this.gitWriteUnconfirmed();
        } else {
          if ((command.scope !== 'working' && gitStaged) || (command.scope !== 'staged' && gitUnstaged)) {
            throw this.gitWriteUnconfirmed();
          }
        }
        return { file: path, action: command.type, status };
      } catch {
        throw this.gitWriteUnconfirmed();
      }
    });
  }


  async applyGitRepositoryCommand(sessionId: string, command: GrokGitRepositoryCommand): Promise<GrokGitRepositoryCommandResult> {
    const session = this.liveSession(sessionId);
    const extension = GROK_GIT_REPOSITORY_COMMANDS[command.type];
    if (!extension) throw new HarnessSdkError('INVALID_PARAMS');
    this.assertGitWriteReady(session);
    const root = await this.readGitRoot(session);
    if (relative(root, resolve(session.cwd))) throw new HarnessSdkError('GROK_GIT_REPOSITORY_SCOPE_REQUIRED');
    return withGrokGitIndex(root, async () => {
      this.assertGitWriteReady(session);
      const previous = await this.readGitStatus(sessionId);
      const reply = await this.executeGitRepositoryCommand(session, root, command, extension);
      try {
        const status = await this.readGitStatus(sessionId);
        const base = { action: command.type, status, ...(previous.commit ? { previousCommit: previous.commit } : {}) };
        switch (command.type) {
          case 'commit': {
            const { sha, remoteWarning } = grokCommitReceipt(reply);
            if (!status.commit || (!command.sync && status.commit !== sha)) throw this.gitWriteUnconfirmed();
            return { ...base, ...(remoteWarning ? { remoteWarning } : {}) };
          }
          case 'stash': {
            grokGitMutationReceipt(reply);
            if (status.staged.length || status.unstaged.some(item => command.includeUntracked || item.type !== 'untracked')) {
              throw this.gitWriteUnconfirmed();
            }
            return { ...base, stashed: true };
          }
          case 'checkout':
            grokGitMutationReceipt(reply);
            if (status.branch !== command.branch) throw this.gitWriteUnconfirmed();
            return base;
          case 'checkoutCommit': {
            const { stashed } = grokCheckoutReceipt(reply);
            if (!status.commit || /^(?:[\da-f]{40}|[\da-f]{64})$/i.test(command.commit)
                && status.commit.toLowerCase() !== command.commit.toLowerCase()) throw this.gitWriteUnconfirmed();
            return { ...base, stashed };
          }
          case 'checkoutSessionHead': {
            const { stashed } = grokCheckoutReceipt(reply);
            if (!status.commit) throw this.gitWriteUnconfirmed();
            return { ...base, stashed };
          }
        }
      } catch {
        throw this.gitWriteUnconfirmed();
      }
    });
  }

  private async executeGitRepositoryCommand(
    session: AcpBackendSession, root: string, command: GrokGitRepositoryCommand,
    extension: typeof GROK_GIT_REPOSITORY_COMMANDS[keyof typeof GROK_GIT_REPOSITORY_COMMANDS],
  ): Promise<unknown> {
    switch (command.type) {
      case 'commit':
        if (!command.message.trim() || command.message.includes('\0')) throw new HarnessSdkError('INVALID_PARAMS');
        break;
      case 'checkout':
      case 'checkoutCommit': {
        const ref = command.type === 'checkout' ? command.branch : command.commit;
        if (!ref || ref.startsWith('-') || /[\s\x00-\x1f]/.test(ref)) throw new HarnessSdkError('INVALID_PARAMS');
        break;
      }
    }
    const { type, ...params } = command;
    this.assertGitWriteReady(session);
    try {
      return await this.readSessionDetails(session, extension, { ...params, gitRoot: root });
    } catch (error) {
      if (error instanceof HarnessSdkError && type === 'checkoutSessionHead' && error.code === 'INVALID_PARAMS') {
        throw new HarnessSdkError('GROK_GIT_SESSION_HEAD_UNAVAILABLE');
      }
      if (error instanceof HarnessSdkError && error.code === 'SESSION_CLOSED') throw this.gitWriteUnconfirmed();
      throw error;
    }
  }

  private assertGitWriteReady(session: AcpBackendSession): void {
    if (!session.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED');
    if (session.activeTurn || session.state.activeTurnIds.length) throw new HarnessSdkError('SESSION_BUSY');
  }

  private gitWriteUnconfirmed(): HarnessSdkError {
    return new HarnessSdkError('GROK_GIT_RESULT_UNCONFIRMED', 'Grok could not confirm the updated Git state', false, true);
  }

  private async readGitRoot(session: AcpBackendSession): Promise<string> {
    const result = await this.readSessionDetails(session, GROK_GIT_ROOT, { currentWorkingDirectory: session.cwd });
    return grokGitRoot(result, session.cwd);
  }

  private async gitFilePath(session: AcpBackendSession, file: string): Promise<{ root: string; path: string; repoPath: string }> {
    const path = grokTrackedPath(session.cwd, file);
    if (!path || !isGrokGitWorkspaceFile(path)
        || (!this.options.connect && !(await isLocalGrokTrackedPath(resolve(session.cwd), path, isGrokGitWorkspaceFile)))) {
      throw new HarnessSdkError('RESOURCE_NOT_FOUND');
    }
    const root = await this.readGitRoot(session);
    const repoPath = grokTrackedPath(root, resolve(session.cwd, path));
    if (!repoPath) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
    return { root, path, repoPath };
  }

  async listTrackedFiles(sessionId: string): Promise<GrokTrackedFile[]> {
    if (!this.hunkTracking) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    const session = this.liveSession(sessionId);
    return grokTrackedFiles(await this.readSessionDetails(session, GROK_HUNK_FILES), session.cwd);
  }

  async listTrackedHunks(sessionId: string, file: string): Promise<GrokTrackedHunk[]> {
    const session = this.liveSession(sessionId);
    const path = grokTrackedPath(session.cwd, file);
    if (!path || !(await this.listTrackedFiles(sessionId)).some(item => item.path === path)
        || (!this.options.connect && !(await isLocalGrokTrackedPath(resolve(session.cwd), path)))) {
      throw new HarnessSdkError('RESOURCE_NOT_FOUND');
    }
    const reply = await this.readSessionDetails(session, GROK_HUNKS, { path: resolve(session.cwd, path) });
    return grokTrackedHunks(reply, session.cwd, path);
  }

  async reviewTrackedHunk(sessionId: string, file: string, hunkId: string, action: 'accept' | 'reject'): Promise<{ hunkId: string; action: 'accept' | 'reject' }> {
    if (action !== 'accept' && action !== 'reject') throw new HarnessSdkError('INVALID_PARAMS');
    const session = this.liveSession(sessionId);
    this.assertHunkReviewReady(session);
    if (!(await this.listTrackedHunks(sessionId, file)).some(hunk => hunk.id === hunkId)) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
    await this.applyTrackedReview(session, GROK_HUNK_ACTION, { hunkId, action }, 1);
    return { hunkId, action };
  }

  async readTrackedSummary(sessionId: string): Promise<GrokTrackedSummary> {
    if (!this.hunkTracking) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    const session = this.liveSession(sessionId);
    const summary = grokTrackedSummary(await this.readSessionDetails(session, GROK_HUNK_SUMMARY), session.cwd);
    const all = grokHunkSelection(await this.readSessionDetails(session, GROK_HUNKS), session.cwd, { type: 'all' });
    if (all.length === summary.pendingHunks && await this.pathsBelongToGrokWorkspace(session, all.map(hunk => hunk.path))) {
      summary.allHunkIds = all.map(hunk => hunk.id);
    }
    const turns = await Promise.all(summary.turns.map(async turn => await this.pathsBelongToGrokWorkspace(session, turn.files) ? turn : undefined));
    return { ...summary, turns: turns.filter(turn => turn !== undefined) };
  }

  async readTrackedFileContents(sessionId: string, file: string): Promise<GrokTrackedFileContents> {
    if (!this.hunkTracking) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    const session = this.liveSession(sessionId);
    const path = grokTrackedPath(session.cwd, file);
    if (!path || !(await this.listTrackedFiles(sessionId)).some(item => item.path === path)
        || !(await this.pathsBelongToGrokWorkspace(session, [path]))) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
    const contents = grokTrackedContents(
      await this.readSessionDetails(session, GROK_HUNK_CONTENTS), session.cwd, new Set([path]),
    );
    if (contents.length !== 1) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
    return contents[0]!;
  }

  async reviewTrackedSelection(
    sessionId: string, selection: GrokHunkSelection, expectedHunkIds: string[], action: 'accept' | 'reject',
  ): Promise<{ action: 'accept' | 'reject'; affectedCount: number }> {
    if (!this.hunkTracking) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    if (action !== 'accept' && action !== 'reject') throw new HarnessSdkError('INVALID_PARAMS');
    const session = this.liveSession(sessionId);
    this.assertHunkReviewReady(session);
    const target = selection.type === 'file' ? grokTrackedPath(session.cwd, selection.file) : undefined;
    if (selection.type === 'file' && target !== selection.file) throw new HarnessSdkError('INVALID_PARAMS');
    if (selection.type === 'turn' && (!Number.isSafeInteger(selection.promptIndex) || selection.promptIndex < 0)) {
      throw new HarnessSdkError('INVALID_PARAMS');
    }
    const expected = new Set(expectedHunkIds);
    const extension = GROK_HUNK_BULK_ACTIONS[selection.type];
    if (!extension || !expected.size || expected.size !== expectedHunkIds.length) throw new HarnessSdkError('INVALID_PARAMS');
    const selected = grokHunkSelection(await this.readSessionDetails(session, GROK_HUNKS), session.cwd, selection);
    if (selected.length !== expected.size || selected.some(hunk => !expected.delete(hunk.id))) {
      throw new HarnessSdkError('GROK_HUNK_SELECTION_CHANGED');
    }
    if (!(await this.pathsBelongToGrokWorkspace(session, selected.map(hunk => hunk.path)))) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
    const params: JsonObject = selection.type === 'file' ? { path: resolve(session.cwd, selection.file) }
      : selection.type === 'turn' ? { promptIndex: selection.promptIndex } : {};
    await this.applyTrackedReview(session, extension, { ...params, action }, selected.length);
    return { action, affectedCount: selected.length };
  }

  private async pathsBelongToGrokWorkspace(session: AcpBackendSession, paths: (string | undefined)[]): Promise<boolean> {
    const cwd = resolve(session.cwd);
    for (const path of new Set(paths)) {
      if (!path || (!this.options.connect && !(await isLocalGrokTrackedPath(cwd, path)))) return false;
    }
    return true;
  }

  private assertHunkReviewReady(session: AcpBackendSession): void {
    if (!session.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED');
    if (session.activeTurn || session.state.activeTurnIds.length) throw new HarnessSdkError('SESSION_BUSY');
  }

  private async applyTrackedReview(
    session: AcpBackendSession, extension: typeof GROK_HUNK_EXTENSIONS[number], params: JsonObject, expectedCount: number,
  ): Promise<void> {
    this.assertHunkReviewReady(session);
    try { grokHunkActionReceipt(await this.readSessionDetails(session, extension, params), expectedCount); }
    catch (error) {
      if (error instanceof HarnessSdkError && error.code === 'SESSION_CLOSED') {
        throw new HarnessSdkError('GROK_HUNK_ACTION_UNCONFIRMED', 'Grok closed before the change review was confirmed', false, true);
      }
      throw error;
    }
  }

  async listWorkspaceSessions(sessionId: string, { limit = 30, cursor }: { limit?: number; cursor?: string } = {}): Promise<GrokWorkspaceSessionPage> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new HarnessSdkError('INVALID_PARAMS');
    const session = this.liveSession(sessionId);
    const reply = await this.readSessionDetails(session, GROK_WORKSPACE_SESSIONS, {
      cwd: session.cwd, limit, ...(cursor !== undefined ? { cursor } : {}),
    });
    return grokWorkspaceSessionPage(reply, session.cwd);
  }

  async searchWorkspaceSessions(sessionId: string, query: string, { limit = 20, offset = 0 }: { limit?: number; offset?: number } = {}): Promise<GrokWorkspaceSessionSearchPage> {
    if (!query.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
        || !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000) throw new HarnessSdkError('INVALID_PARAMS');
    const session = this.liveSession(sessionId);
    const reply = await this.readSessionDetails(session, GROK_WORKSPACE_SESSION_SEARCH, {
      cwd: session.cwd, query, limit, offset, includeContent: false,
    });
    return grokWorkspaceSessionSearchPage(reply, session.cwd, offset);
  }

  async findWorkspaceSession(sessionId: string, nativeSessionId: string): Promise<GrokWorkspaceSession> {
    if (!nativeSessionId.trim()) throw new HarnessSdkError('INVALID_PARAMS');
    const session = this.liveSession(sessionId);
    const extension = GROK_WORKSPACE_SESSION_FIND;
    if (this.unavailableLiveExtensions.has(extension.name)) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    try {
      const reply = await this.call(extension.method, { sessionId: nativeSessionId, cwd: session.cwd });
      if (!session.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED');
      return grokWorkspaceSessionMatch(reply, session.cwd, nativeSessionId);
    } catch (error) {
      await this.withdrawLiveExtension(extension.name, error);
      throw error;
    }
  }

  async listHooks(sessionId: string): Promise<GrokHooksCatalog> {
    return grokHookCatalog(await this.readSessionDetails(this.liveSession(sessionId), GROK_HOOKS_EXTENSION));
  }

  async listPlugins(sessionId: string): Promise<GrokPluginDescriptor[]> {
    return grokPluginCatalog(await this.readSessionDetails(this.liveSession(sessionId), GROK_PLUGIN_CATALOG_EXTENSION));
  }

  async setHookEnabled(sessionId: string, name: string, enabled: boolean): Promise<GrokHooksCatalog & GrokExtensionActionReceipt> {
    const session = this.liveSession(sessionId);
    const catalog = await this.listHooks(sessionId);
    const current = catalog.hooks.find(hook => hook.name === name);
    if (!current) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
    if (current.enabled === enabled) return { ...catalog, requiresReload: false, requiresRestart: false };
    if (current.pinned) throw new HarnessSdkError('GROK_HOOK_MANAGED');
    const receipt = await this.changeExtensionSettings(session, GROK_HOOKS_CONTROL_EXTENSION, {
      type: enabled ? 'enable' : 'disable', hook_name: name,
    });
    const after = await this.listHooks(sessionId).catch(() => this.extensionSettingsUnconfirmed());
    if (!receipt.requiresReload && !receipt.requiresRestart && after.hooks.find(hook => hook.name === name)?.enabled !== enabled) {
      this.extensionSettingsUnconfirmed();
    }
    return { ...after, ...receipt };
  }

  async setPluginEnabled(sessionId: string, id: string, enabled: boolean): Promise<{ plugins: GrokPluginDescriptor[] } & GrokExtensionActionReceipt> {
    const session = this.liveSession(sessionId);
    const plugins = await this.listPlugins(sessionId);
    const current = plugins.find(plugin => plugin.id === id);
    if (!current) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
    if (current.enabled === enabled) return { plugins, requiresReload: false, requiresRestart: false };
    const receipt = await this.changeExtensionSettings(session, GROK_PLUGIN_CONTROL_EXTENSION, {
      type: enabled ? 'enable' : 'disable', plugin_id: id,
    });
    const after = await this.listPlugins(sessionId).catch(() => this.extensionSettingsUnconfirmed());
    if (!receipt.requiresReload && !receipt.requiresRestart && after.find(plugin => plugin.id === id)?.enabled !== enabled) {
      this.extensionSettingsUnconfirmed();
    }
    return { plugins: after, ...receipt };
  }

  async reloadHooks(sessionId: string): Promise<GrokHooksCatalog & GrokExtensionActionReceipt> {
    const session = this.liveSession(sessionId);
    const receipt = await this.changeExtensionSettings(session, GROK_HOOKS_CONTROL_EXTENSION, { type: 'reload' });
    const catalog = await this.listHooks(sessionId).catch(() => this.extensionSettingsUnconfirmed());
    return { ...catalog, ...receipt };
  }

  async reloadPlugins(sessionId: string): Promise<{ plugins: GrokPluginDescriptor[] } & GrokExtensionActionReceipt> {
    const session = this.liveSession(sessionId);
    const receipt = await this.changeExtensionSettings(session, GROK_PLUGIN_CONTROL_EXTENSION, { type: 'reload' });
    const plugins = await this.listPlugins(sessionId).catch(() => this.extensionSettingsUnconfirmed());
    return { plugins, ...receipt };
  }

  private async changeExtensionSettings(
    session: AcpBackendSession,
    extension: typeof GROK_HOOKS_CONTROL_EXTENSION | typeof GROK_PLUGIN_CONTROL_EXTENSION,
    action: JsonObject,
  ): Promise<GrokExtensionActionReceipt> {
    if (!session.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED');
    try { return grokExtensionActionReceipt(await this.readSessionDetails(session, extension, { action })); }
    catch (error) {
      if (error instanceof HarnessSdkError && error.code === 'SESSION_CLOSED') this.extensionSettingsUnconfirmed();
      throw error;
    }
  }

  private extensionSettingsUnconfirmed(): never {
    throw new HarnessSdkError('GROK_EXTENSION_ACTION_UNCONFIRMED', 'Grok did not confirm the requested configuration state', false, true);
  }

  /** Change skill visibility by name in this Grok runtime's configuration. */
  async setSkillEnabled(sessionId: string, name: string, enabled: boolean): Promise<GrokSkillDescriptor[]> {
    const session = this.liveSession(sessionId);
    const before = await this.listSkills(sessionId, true);
    const current = before.filter(skill => skill.name === name);
    if (!current.length) throw new HarnessSdkError('RESOURCE_NOT_FOUND');
    if (current.every(skill => skill.enabled === enabled)) return before;
    if (!session.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED');
    const reply = await this.call('_x.ai/skills/toggle', { sessionId: session.nativeId, cwd: session.cwd, name, enabled });
    if (!session.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED', 'The Grok session closed during skill configuration', false, true);
    let after: GrokSkillDescriptor[];
    try { after = grokSkills(reply); }
    catch {
      throw new HarnessSdkError('GROK_SKILL_STATE_UNCONFIRMED', 'Grok returned an invalid skill catalog after configuration', false, true);
    }
    const updated = after.filter(skill => skill.name === name);
    if (!updated.length || updated.some(skill => skill.enabled !== enabled)) {
      throw new HarnessSdkError('GROK_SKILL_STATE_UNCONFIRMED', 'Grok did not confirm the requested skill state', false, true);
    }
    await session.sink.emit({ type: 'extension', payload: {
      name: GROK_COMMANDS_EXTENSION.name, version: GROK_COMMANDS_EXTENSION.version, method: 'catalog/changed', data: {},
    } }, {});
    return after;
  }

  private async readSessionDetails(session: AcpBackendSession, extension: typeof GROK_LIVE_EXTENSIONS[number] | typeof GROK_HUNK_EXTENSIONS[number] | typeof GROK_GIT_EXTENSIONS[number] | typeof GROK_WORKTREE_READERS[number] | typeof GROK_WORKTREE_WRITES[keyof typeof GROK_WORKTREE_WRITES], options?: JsonObject, scope: 'session' | 'runtime' = 'session'): Promise<unknown> {
    if (this.unavailableLiveExtensions.has(extension.name)) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    try {
      const reply = await this.call(extension.method, scope === 'session' ? { ...options, sessionId: session.nativeId } : options ?? {});
      if (!session.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED');
      return reply;
    } catch (error) {
      await this.withdrawLiveExtension(extension.name, error);
      throw error;
    }
  }

  private async withdrawLiveExtension(name: string, error: unknown): Promise<void> {
    if (!(error instanceof HarnessSdkError) || error.details?.nativeCode !== -32601) return;
    await this.removeLiveExtension(name);
  }

  private async removeLiveExtension(name: string): Promise<void> {
    this.unavailableLiveExtensions.add(name);
    this.capabilities.extensions = this.capabilities.extensions?.filter(value => value.name !== name);
    await Promise.allSettled([...this.sessions.values()].map(value => value.withdrawCapabilityExtension(name)));
  }

  protected override ignoreUnattachedNotification(nativeId: string, method: string): boolean {
    // Initial MCP discovery can run before the client's native session binding is established.
    if (isGrokMcpNotification(method)) return true;
    // A background worktree fork reports status under a new native ID before any conversation is attached.
    if (method === '_x.ai/git/worktree/status') return true;
    // ACP also streams the child itself. Its transcript is read separately from the parent's events.
    return [...this.sessions.values()].some(session=>this.subagents.get(session)?.has(nativeId));
  }

  override async releaseVendorSession(session: AcpBackendSession): Promise<void> {
    await this.nativeTerminals.close(session);
  }

  private async createNativeTerminal(params: unknown, onLateReply: (reply: unknown) => Promise<void>): Promise<unknown> {
    let reply: Promise<unknown> | undefined;
    try {
      return await waitForRequest(() => reply = this.agent.request('_x.ai/terminal/create', params), {}, this.options.requestTimeoutMs ?? 30_000);
    } catch (cause) {
      const error = errorFromNative(cause);
      if (reply && error.code === 'REQUEST_TIMEOUT') void reply.then(onLateReply).catch(() => {});
      throw error;
    }
  }

  protected override async vendorNotification(session: AcpBackendSession, method: string, params: Record<string, unknown>): Promise<boolean> {
    if (await this.vendorGlobalNotification(session, method)) return true;
    const update = record(params.update);
    if (method === '_x.ai/session_notification' && update.sessionUpdate === 'session_recap') {
      if (!session.hydrating && typeof update.summary === 'string' && update.summary.trim()) {
        await session.sink.emit({ type: 'extension', payload: {
          name: GROK_RECAP_EXTENSION.name, version: GROK_RECAP_EXTENSION.version, method: 'recap/completed',
          data: { summary: update.summary, auto: update.auto === true },
        } }, {});
      }
      return true;
    }
    if (method === '_x.ai/session_notification' && (update.sessionUpdate === 'subagent_spawned' || update.sessionUpdate === 'subagent_finished')) {
      const children = this.childrenOf(session);
      const child = grokChildUpdate(update, session.nativeId, children.get(String(update.child_session_id)));
      if (child) {
        children.set(child.childSessionId, child);
        if (!session.hydrating) await this.publishChild(session, child);
      }
      return true;
    }
    const taskNotification = method === '_x.ai/task_backgrounded' || method === '_x.ai/task_completed';
    if (method === '_x.ai/session_notification' || taskNotification) {
      const tasks = this.tasksFor(session);
      if (tasks.notification(params, session.nativeId)) {
        this.nativeTerminals.observeBackgroundedShell(session, update);
        if (this.backgroundTasksAvailable && !session.hydrating) await this.publishTasks(session, tasks);
        return true;
      }
      if (taskNotification) return true;
    }
    return this.eventsFor(session).notification(session, method, params);
  }

  protected override async vendorGlobalNotification(session: AcpBackendSession, method: string): Promise<boolean> {
    if (!isGrokMcpNotification(method)) return false;
    if (this.mcpAvailable && !session.hydrating) {
      await session.sink.emit({ type: 'extension', payload: { ...GROK_MCP_EXTENSION, method: 'catalog/changed', data: {} } });
    }
    return true;
  }

  override backgroundTaskCount(session: AcpBackendSession): number | undefined {
    return this.backgroundTasksAvailable ? this.backgroundTasks.get(session)?.running : undefined;
  }

  private childrenOf(session: AcpBackendSession): Map<string, GrokChild> {
    let children = this.subagents.get(session);
    if (!children) { children = new Map(); this.subagents.set(session, children); }
    return children;
  }

  private async publishChild(session: AcpBackendSession, child: GrokChild): Promise<void> {
    if (!session.acceptsPeerTraffic) return;
    const data = publicGrokChild(child, this.subagentMessagingAvailable);
    await session.sink.emit({ type: 'extension', payload: {
      ...GROK_SUBAGENTS_EXTENSION, method: 'subagent/changed',
      data: { ...data, ...(child.parentPromptId ? { parentPromptId: child.parentPromptId } : {}) },
    } });
  }

  async listSubagents(sessionId: string): Promise<GrokSubagent[]> {
    const session = this.liveSession(sessionId);
    const children = this.childrenOf(session);
    if (!this.subagentsAvailable) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    const before = new Map(children);
    let running: GrokChild[];
    try {
      running = grokRunningChildren(await this.call('_x.ai/subagent/list_running', { sessionId: session.nativeId }), session.nativeId);
    } catch (error) {
      if (error instanceof HarnessSdkError && error.details?.nativeCode === -32601) {
        this.subagentsAvailable = false;
        this.capabilities.extensions = this.capabilities.extensions?.filter(extension => extension.name !== GROK_SUBAGENTS_EXTENSION.name);
        await Promise.allSettled([...this.sessions.values()].map(value => value.withdrawCapabilityExtension(GROK_SUBAGENTS_EXTENSION.name)));
        throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
      }
      throw error;
    }
    for (const child of running) {
      const existing = children.get(child.childSessionId);
      if (existing !== before.get(child.childSessionId) || (existing && existing.subagentId !== child.subagentId)) continue;
      if (existing && existing.status !== 'running' && existing.status !== 'disconnected') {
        if (child.startedAt === undefined || existing.startedAt === undefined || child.startedAt <= existing.startedAt) continue;
      }
      children.set(child.childSessionId, { ...existing, ...child });
    }
    return [...children.values()].map(child => publicGrokChild(child, this.subagentMessagingAvailable));
  }

  private async ownedChild(session: AcpBackendSession, childSessionId: string): Promise<GrokChild> {
    const children = this.childrenOf(session);
    if (!children.has(childSessionId)) await this.listSubagents(session.binding.sessionId);
    const child = children.get(childSessionId);
    if (!child) throw new HarnessSdkError('SUBAGENT_UNAVAILABLE');
    return child;
  }

  private async inspectChild(session: AcpBackendSession, childSessionId: string): Promise<GrokChild> {
    const child = await this.ownedChild(session, childSessionId);
    const snapshot = grokChildSnapshot(await this.call('_x.ai/subagent/get', { subagentId: child.subagentId, block: false }), session.nativeId, child);
    const children = this.childrenOf(session);
    const current = children.get(childSessionId)!;
    if (current !== child) return current;
    const result: GrokChild = snapshot ? { ...child, ...snapshot } : { ...child, status: child.status === 'running' ? 'disconnected' : child.status };
    children.set(childSessionId, result);
    if (result.status !== child.status) await this.publishChild(session, result);
    return result;
  }

  async getSubagent(sessionId: string, childSessionId: string): Promise<GrokSubagent> {
    return publicGrokChild(await this.inspectChild(this.liveSession(sessionId), childSessionId), this.subagentMessagingAvailable);
  }

  async cancelSubagent(sessionId: string, childSessionId: string): Promise<GrokSubagentCancelReceipt> {
    const session = this.liveSession(sessionId);
    const child = await this.inspectChild(session, childSessionId);
    if (!session.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED');
    if (child.status === 'disconnected') throw new HarnessSdkError('SUBAGENT_UNAVAILABLE');
    if (child.status !== 'running') return { status: 'already-finished' };
    return grokCancelReceipt(await this.call('_x.ai/subagent/cancel', { subagentId: child.subagentId }), child.subagentId);
  }

  async messageSubagent(sessionId: string, childSessionId: string, text: string, queue: boolean): Promise<GrokSubagentMessageReceipt> {
    if (!text.length || Buffer.byteLength(text) > 32 * 1024) throw new HarnessSdkError('INVALID_PARAMS');
    const session = this.liveSession(sessionId);
    const child = await this.inspectChild(session, childSessionId);
    if (!session.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED');
    if (child.status !== 'running') throw new HarnessSdkError('SUBAGENT_UNAVAILABLE');
    if (!child.address || !this.subagentMessagingAvailable) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    try {
      return grokMessageReceipt(await this.call('_x.ai/subagent/message', {
        sessionId: session.nativeId, agentAddress: child.address, queue, content: [{ type: 'text', text }],
      }));
    } catch (error) {
      if (error instanceof HarnessSdkError && error.details?.nativeCode === -32601) {
        this.subagentMessagingAvailable = false;
        await this.publishChild(session, child);
        throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
      }
      throw error;
    }
  }

  async readLiveSubagentHistory(sessionId: string, childSessionId: string, params: Pick<HistoryReadParams, 'cursor' | 'limit'>): Promise<HistoryPage> {
    const session = this.liveSession(sessionId);
    const child = await this.ownedChild(session, childSessionId);
    return readGrokHistory(this.call.bind(this), { sessionId: child.childSessionId, cwd: session.cwd }, session.state, { ...params, sessionId }, true);
  }

  /** Verify the spawn edge in the parent's native transcript before reading a detached child's history. */
  async readPersistedSubagentHistory(parentSessionId: string, childSessionId: string, cwd: string, params: Pick<HistoryReadParams, 'cursor' | 'limit'>): Promise<HistoryPage> {
    const call = this.call.bind(this);
    for await (const update of grokReplay(call, { sessionId: parentSessionId, cwd }, undefined, '_x.ai/session/update')) {
      if (update.sessionUpdate !== 'subagent_spawned' || update.child_session_id !== childSessionId || !grokChildUpdate(update, parentSessionId)) continue;
      return readGrokHistory(call, { sessionId: childSessionId, cwd }, undefined, { ...params, sessionId: childSessionId }, true);
    }
    throw new HarnessSdkError('SUBAGENT_RELATION_MISMATCH');
  }

  private tasksFor(session: AcpBackendSession): GrokTaskState {
    let tasks = this.backgroundTasks.get(session);
    if (!tasks) { tasks = new GrokTaskState(); this.backgroundTasks.set(session, tasks); }
    return tasks;
  }

  private async publishTasks(session: AcpBackendSession, state: GrokTaskState): Promise<void> {
    if (!session.acceptsPeerTraffic) return;
    const tasks = state.changedSnapshot();
    if (tasks) await session.sink.emit({ type: 'extension', payload: { ...GROK_TASKS_EXTENSION, method: 'tasks/changed', data: { tasks } } });
  }

  /** Read this native session's background-task registry, with display metadata. */
  async listBackgroundTasks(sessionId: string): Promise<GrokBackgroundTask[]> {
    const session = this.liveSession(sessionId);
    if (!this.backgroundTasksAvailable) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    const tasks = this.tasksFor(session);
    const before = tasks.beginRead();
    try {
      const response = await this.call('_x.ai/task/list', { sessionId: session.nativeId });
      tasks.replace(grokTaskList(response, session.nativeId), before);
    } catch (error) {
      if (error instanceof HarnessSdkError && error.details?.nativeCode === -32601) {
        this.backgroundTasksAvailable = false;
        this.capabilities.extensions = this.capabilities.extensions?.filter(extension => extension.name !== GROK_TASKS_EXTENSION.name);
        await Promise.allSettled([...this.sessions.values()].map(value => value.withdrawCapabilityExtension(GROK_TASKS_EXTENSION.name)));
        throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
      }
      throw error;
    }
    await this.publishTasks(session, tasks);
    return tasks.tasks;
  }

  /** Stop a running background task listed under this SDK session's native identity. */
  async stopBackgroundTask(sessionId: string, taskId: string): Promise<GrokBackgroundTaskStopReceipt> {
    const session = this.liveSession(sessionId);
    const tasks = await this.listBackgroundTasks(sessionId);
    if (!session.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_CLOSED');
    const task = tasks.find(row => row.id === taskId);
    if (!task) throw new HarnessSdkError('GROK_TASK_NOT_FOUND');
    if (task.status !== 'running') return { taskId, status: 'already-finished' };
    const response = await this.call('_x.ai/task/kill', { sessionId: session.nativeId, taskId, source: 'clientUi' });
    return grokTaskStopReceipt(response, taskId);
  }

  /** Read the latest native queue snapshot observed on this open SDK session. */
  queueSnapshot(sessionId: string): GrokQueueSnapshot | undefined {
    return this.eventsFor(this.liveSession(sessionId)).queueSnapshot;
  }

  /** Send a control notification and wait for its effect when Grok publishes confirming evidence. */
  async updateQueue(sessionId: string, command: GrokQueueCommand): Promise<GrokQueueCommandResult> {
    const session = this.liveSession(sessionId);
    return this.eventsFor(session).command(command, (method, params) =>
      this.agent.notify(method, { ...params, sessionId: session.nativeId }), Math.min(this.options.requestTimeoutMs ?? 8000, 8000));
  }

  private liveSession(sessionId: string): AcpBackendSession {
    const session = this.sessions.get(sessionId);
    if (!session?.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_NOT_FOUND');
    return session;
  }

  override promptMetadata(turnId: string): JsonObject { return { promptId: turnId }; }

  override promptEchoId(update: Record<string, unknown>, metadata: Record<string, unknown>, turnId: string): string | undefined {
    if (metadata.promptId !== turnId) return undefined;
    return grokPromptIdentity(update)?.messageId;
  }

  override async openSession(params: SessionOpenParams, sink: SessionEventSink): Promise<BackendSession> {
    if (params.mode !== 'fork') return super.openSession(params, sink);
    if (!this.forkAvailable || !this.capabilities.session?.resume) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    const { fork, cwd, ...rest } = params;
    const localSource = this.sessions.get(fork.sourceSessionId);
    const source = fork.nativeRef ?? localSource?.binding.nativeRef;
    if (!source || source.provider !== 'acp') throw new HarnessSdkError('SESSION_BINDING_MISMATCH');
    if (localSource?.activeTurn) throw new HarnessSdkError('SESSION_BUSY');
    const sourceCwd = fork.sourceCwd ?? localSource?.cwd ?? cwd;
    const call = this.call.bind(this);
    const prompts = await grokPrompts(call, { sessionId: source.value, cwd: sourceCwd });
    const boundary = prompts.find(prompt => prompt.messageId === (fork.boundary.nativeTurnId ?? fork.boundary.turnId));
    if (!boundary) throw new HarnessSdkError('TURN_NOT_FOUND', 'The Grok prompt is absent from the current replay');
    const target = boundary.promptIndex - (fork.boundary.relation === 'before' ? 1 : 0);
    if (target < 0) {
      // Grok's inclusive index cannot express an empty prefix. Open a fresh native session for it.
      return super.openSession({ ...rest, cwd, mode: 'new', binding: { ...params.binding, nativeRef: undefined } }, sink);
    }

    let result: Record<string, unknown>;
    try {
      result = record(await this.call('_x.ai/session/fork', {
        sourceSessionId: source.value, sourceCwd, newCwd: cwd, targetPromptIndex: target,
      }));
    } catch (error) {
      if (error instanceof HarnessSdkError && error.details?.nativeCode === -32601) {
        this.forkAvailable = false;
        this.capabilities.session = { ...this.capabilities.session, fork: [] };
        await Promise.allSettled([...this.sessions.values()].map(session => session.withdrawExtension('fork')));
      }
      throw error;
    }
    const receipt = record(result.result ?? result);
    const { newSessionId, parentSessionId, newCwd } = receipt;
    if (typeof newSessionId !== 'string' || !/^[a-z0-9_-]+$/i.test(newSessionId) || newSessionId === source.value ||
        parentSessionId !== source.value || typeof newCwd !== 'string' || relative(cwd, newCwd)) {
      throw new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Grok fork receipt', false, true);
    }
    // Fork copies are persisted. A subsequent read/load failure does not prove the fork did not happen.
    try {
      await verifyGrokPrefix(call, { sessionId: newSessionId, cwd }, prompts.filter(prompt => prompt.promptIndex <= target));
      return await super.openSession({ ...rest, cwd, mode: 'resume', binding: {
        ...params.binding, nativeRef: { provider: 'acp', value: newSessionId },
      } }, sink);
    } catch (error) {
      throw new HarnessSdkError('GROK_FORK_ATTACHMENT_FAILED', 'Could not verify and load the native fork', false, true, {
        nativeRef: { provider: 'acp', value: newSessionId },
        ...(error instanceof HarnessSdkError ? { causeCode: error.code } : {}),
      });
    }
  }

  override async historyNative(params: HistoryReadParams): Promise<HistoryPage> {
    if (!this.replayAvailable) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    const session = this.sessions.get(params.sessionId);
    if (!session?.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_NOT_FOUND');
    if (session.activeTurn || session.state.activeTurnIds.length) throw new HarnessSdkError('SESSION_BUSY');
    try {
      return await readGrokHistory(this.call.bind(this), { sessionId: session.nativeId, cwd: session.cwd }, session.state, params);
    } catch (error) {
      if (error instanceof HarnessSdkError && error.details?.nativeCode === -32601) {
        this.replayAvailable = false;
        this.forkAvailable = false;
        this.rewindAvailable = false;
        this.capabilities.session = { ...this.capabilities.session, history: false, fork: [], revert: [] };
        await Promise.allSettled([...this.sessions.values()].map(async session => {
          await session.withdrawExtension('history');
          await session.withdrawExtension('fork');
          await session.withdrawExtension('revert');
        }));
      }
      throw error;
    }
  }

  override async revertNative(params: SessionRevertParams): Promise<RevertResult> {
    if (!this.rewindAvailable || params.scope !== 'conversation') throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    const session = this.sessions.get(params.sessionId);
    if (!session?.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_NOT_FOUND');
    if (session.activeTurn || session.state.activeTurnIds.length) throw new HarnessSdkError('SESSION_BUSY');
    const scope = { sessionId: session.nativeId, cwd: session.cwd };
    const call = this.call.bind(this);
    const prompts = await grokPrompts(call, scope);
    const boundary = prompts.find(prompt => prompt.messageId === (params.boundary.nativeTurnId ?? params.boundary.turnId));
    if (!boundary) throw new HarnessSdkError('TURN_NOT_FOUND', 'The Grok prompt is absent from the current replay');
    const target = boundary.promptIndex + (params.boundary.relation === 'through' ? 1 : 0);
    const removed = prompts.filter(prompt => prompt.promptIndex >= target);
    if (!removed.length) return { appliedScope: 'conversation', boundary: params.boundary, removedNativeTurnIds: [] };
    if (!removed.some(prompt => prompt.promptIndex === target)) throw new HarnessSdkError('HISTORY_IDENTITY_MISMATCH');
    let result: Record<string, unknown>;
    try {
      // Grok's own client commits conversation-only rewind with force=true. The mode leaves files intact.
      result = record(await this.call('_x.ai/rewind/execute', {
        sessionId: session.nativeId, targetPromptIndex: target, mode: 'conversation_only', force: true,
      }));
    } catch (error) {
      if (error instanceof HarnessSdkError && error.details?.nativeCode === -32601) {
        this.rewindAvailable = false;
        this.capabilities.session = { ...this.capabilities.session, revert: [] };
        await Promise.allSettled([...this.sessions.values()].map(session => session.withdrawExtension('revert')));
      }
      throw error;
    }
    const receipt = record(result.result ?? result);
    if (receipt.success === false) throw new HarnessSdkError('GROK_REWIND_REFUSED');
    if (receipt.success !== true || receipt.mode !== 'conversation_only' || receipt.target_prompt_index !== target) {
      throw new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Grok rewind receipt', false, true);
    }
    await verifyGrokPrefix(call, scope, prompts.filter(prompt => prompt.promptIndex < target));
    return { appliedScope: 'conversation', boundary: params.boundary, removedNativeTurnIds: removed.map(prompt => prompt.messageId) };
  }

  protected override registerVendorRequests(app: ClientApp): void {
    app.onRequest('_x.ai/folder_trust/request', grokFolderTrust, ({ params, requestId }) => {
      if (!this.folderTrustAvailable) return params.respond(null);
      return this.requestVendorInteraction(params.sessionId, requestId, {
        ...params.request, interactionId: `grok-folder-trust:${requestId}`,
      }, params.respond, session => isAbsolute(params.cwd) && isAbsolute(params.workspace)
        && relative(session.cwd, params.cwd) === '' && relative(session.cwd, params.workspace) === '');
    });
    app.onRequest('_x.ai/ask_user_question', grokUserQuestion, ({ params, requestId }) =>
      this.requestVendorInteraction(params.sessionId, requestId, { ...params.request, interactionId: `grok-question:${requestId}` }, params.respond));
    app.onRequest('_x.ai/exit_plan_mode', grokPlanApproval, ({ params, requestId }) =>
      this.requestVendorInteraction(params.sessionId, requestId, { ...params.request, interactionId: `grok-plan:${requestId}` }, params.respond));
  }

  override async compactNative(params: CompactStartParams): Promise<MaintenanceResult> {
    if (!this.compactionAvailable) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    const session = this.sessions.get(params.sessionId);
    if (!session?.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_NOT_FOUND');
    if (session.activeTurn || session.state.activeTurnIds.length) throw new HarnessSdkError('SESSION_BUSY');
    let result: unknown;
    try {
      result = await this.call('_x.ai/compact_conversation', { sessionId: session.nativeId });
    } catch (error) {
      if (error instanceof HarnessSdkError && error.details?.nativeCode === -32601) {
        this.compactionAvailable = false;
        this.capabilities.compact = false;
        await Promise.allSettled([...this.sessions.values()].map(session => session.withdrawExtension('compact')));
      }
      throw error;
    }
    if (result === null || typeof result !== 'object' || Array.isArray(result) || Object.keys(result).length) {
      throw new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Grok compaction receipt', false, true);
    }
    return { maintenanceId: params.requestId, status: 'completed' };
  }

  /**
   * Queue text in an open SDK session with an active prompt. Grok picks up the text at
   * a safe point and may run it as a follow-up if the prompt ends before it does so.
   * The receipt confirms native queue acceptance. It carries no turn or delivery confirmation.
   */
  async interject(sessionId: string, text: string, interjectionId?: string): Promise<{ status: 'queued' }> {
    if (typeof text !== 'string' || !text.trim()) {
      throw new HarnessSdkError('INVALID_PARAMS', 'Interjection text must be non-empty');
    }
    const session = this.sessions.get(sessionId);
    if (!session?.acceptsPeerTraffic) throw new HarnessSdkError('SESSION_NOT_FOUND');
    if (!session.state.activeTurnIds.length) throw new HarnessSdkError('TURN_NOT_ACTIVE');
    if (!this.interjectionAvailable) throw new HarnessSdkError('CAPABILITY_UNSUPPORTED');
    if (interjectionId !== undefined) {
      if (typeof interjectionId !== 'string' || !interjectionId.trim()) throw new HarnessSdkError('INVALID_PARAMS');
      this.eventsFor(session).rememberInterjection(interjectionId);
    }

    let result: Record<string, unknown>;
    try {
      result = record(await this.call('_x.ai/interject', { sessionId: session.nativeId, text, ...(interjectionId ? { interjectionId } : {}) }));
    } catch (error) {
      if (error instanceof HarnessSdkError && error.details?.nativeCode === -32601) await this.withdrawInterjection();
      throw error;
    }
    // Unified Grok wraps the extension payload in an additional result field.
    const receipt = record(result.result ?? result);
    if (receipt.status !== 'queued') {
      throw new HarnessSdkError('PROTOCOL_ERROR', 'Invalid Grok interjection receipt', false, true);
    }
    return { status: 'queued' };
  }

  private async withdrawInterjection(): Promise<void> {
    if (!this.interjectionAvailable) return;
    this.interjectionAvailable = false;
    this.capabilities.extensions = this.capabilities.extensions?.filter(extension => extension.name !== INTERJECT_EXTENSION.name);
    await Promise.allSettled([...this.sessions.values()].map(session => session.withdrawCapabilityExtension(INTERJECT_EXTENSION.name)));
  }
}

/**
 * Create an ACP adapter for Grok Build, launching `grok --no-auto-update agent --no-leader stdio` by default.
 * Pass it to createClient to start the transport and negotiate ACP, then await client disposal when finished.
 * Construction only configures the adapter. A supplied connect factory takes precedence over the command.
 *
 * Grok needs credentials from `grok login` or XAI_API_KEY. After `initialize` the preset authenticates with the first
 * advertised non-interactive method, passing `_meta.headless`, and fails with AUTH_REQUIRED instead of opening a login
 * flow. `--no-leader` gives each adapter its own agent process, and `--no-auto-update` keeps the binary stable during a run.
 * RUST_LOG defaults to `error` because headless Grok otherwise logs nothing, which leaves the retained stderr tail empty.
 * The preset sets a 120,000 ms native request wait (excluding session/prompt) when requestTimeoutMs is omitted.
 * Native structured output uses Grok's prompt metadata when explicitly enabled on a compatible build.
 */
export function createGrokBuildAcpAdapter(options: GrokBuildAcpOptions = {}): GrokBuildAcpAdapter {
  const {
    grokHome, authMethodId, nativeStructuredOutput = false, interactiveFolderTrust = false, hunkTracking, autoApprove = false, alwaysApprove = false, agentArgs = [],
    rules, systemPromptOverride, agentProfile, pluginDirs, ...rest
  } = options;
  if (hunkTracking !== undefined && hunkTracking !== 'agent_only' && hunkTracking !== 'all_dirty') throw new HarnessSdkError('INVALID_PARAMS');
  const meta: JsonObject = {
    clientUserMessageEcho: true,
    ...(rules !== undefined ? { rules } : {}),
    ...(systemPromptOverride !== undefined ? { systemPromptOverride } : {}),
    ...(agentProfile !== undefined ? { agentProfile } : {}),
    ...(pluginDirs ? { pluginDirs: [...pluginDirs] } : {}),
  };
  return new GrokBuildAcpAdapter({
    stderrTailLines: DEFAULT_STDERR_TAIL_LINES,
    requestTimeoutMs: 120_000,
    ...rest,
    command: rest.command ?? 'grok',
    args: ['--no-auto-update', 'agent', ...(alwaysApprove ? ['--always-approve'] : []), '--no-leader', ...agentArgs, 'stdio'],
    env: {
      ...process.env,
      RUST_LOG: process.env.RUST_LOG ?? 'error',
      ...(grokHome !== undefined || process.env.GROK_HOME ? { GROK_HOME: grokHome ?? process.env.GROK_HOME ?? join(homedir(), '.grok') } : {}),
      ...rest.env,
    },
    authenticate: {
      ...(authMethodId !== undefined ? { methodId: authMethodId } : { methods: GROK_NON_INTERACTIVE_AUTH }),
      meta: { headless: true },
      hint: GROK_AUTH_HINT,
    },
    ...(Object.keys(meta).length ? { sessionMeta: meta } : {}),
    ...(autoApprove ? { autoRespondPermission: 'allow-once' as const } : {}),
  }, nativeStructuredOutput ? info => supportsStructuredOutputVersion(record(info._meta).agentVersion) : undefined, interactiveFolderTrust, hunkTracking);
}

/** Use the ACP handshake's agent version, which differs from the public CLI build number. */
function supportsStructuredOutputVersion(version: unknown): boolean {
  const match = typeof version === 'string' ? /^2\.(\d+)\.(\d+)$/.exec(version) : null;
  return !!match && (Number(match[1]) > 0 || Number(match[2]) >= 15);
}
