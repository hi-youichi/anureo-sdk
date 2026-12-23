// Publishes the ACP adapter, host integration contracts and the Antigravity, DeepSeek Harness and Grok Build presets.
export { AcpAdapter, AcpBackendSession, createAcpAdapter } from './adapter';
export { createAntigravityAcpAdapter, type AntigravityAcpOptions } from './antigravity';
export { createDshAcpAdapter, type DshAcpOptions } from './dsh';
export { createGrokBuildAcpAdapter, type GrokBuildAcpAdapter, type GrokBuildAcpOptions, type GrokSideAnswer } from './grok-build';
export type { GrokQueueCommand, GrokQueueCommandResult, GrokQueueEntry, GrokQueueSnapshot } from './grok-events';
export type { GrokBackgroundTask, GrokBackgroundTaskStopReceipt } from './grok-tasks';
export type { GrokSubagent, GrokSubagentCancelReceipt, GrokSubagentMessageReceipt } from './grok-subagents';
export type { GrokMcpAuthStatus, GrokMcpCatalog, GrokMcpCommand, GrokMcpReceipt, GrokMcpResource, GrokMcpServer, GrokMcpSetupField, GrokMcpToolResult } from './grok-mcp';
export type { GrokTerminal, GrokTerminalStart, GrokTerminalOutput, GrokTerminalExit, GrokTerminalAction, GrokTerminalActionResult } from './grok-terminals';
export type { GrokForegroundShell, GrokShellBackgroundResult } from './grok-terminals';
export type { GrokSessionUsage, GrokUsageTotals } from './grok-usage';
export type { GrokHunkTrackingMode, GrokTrackedFile, GrokTrackedHunk, GrokTrackedSummary, GrokTrackedFileContents, GrokTrackedContent, GrokHunkSelection } from './grok-hunks';
export type { GrokGitStatus, GrokGitInfo, GrokGitBranch, GrokGitChange, GrokGitFile, GrokGitFileVersion, GrokGitDiffTarget, GrokGitDiff, GrokGitFileCommand, GrokGitFileCommandResult, GrokGitRepositoryCommand, GrokGitRepositoryCommandResult } from './grok-git';
export type { GrokNativeWorktree, GrokWorktreeStoreInfo, GrokNativeWorktreeCommand, GrokNativeWorktreeCommandResult } from './grok-worktrees';
export type { GrokCommand, GrokCommandCatalog, GrokSessionInfo, GrokSessionContext, GrokWorkspaceSession, GrokWorkspaceSessionPage, GrokWorkspaceSessionSearchPage } from './grok-session-details';
export type { GrokSkillDescriptor, GrokWorkflowDescriptor, GrokHookDescriptor, GrokHooksCatalog, GrokPluginDescriptor, GrokExtensionActionReceipt } from './grok-extensions-catalog';
export type {
  AcpAdapterOptions, AcpAuthenticateOptions, AcpChannel, AcpFileSystemPort, AcpPermissionContext,
  AcpPermissionDecision, AcpPermissionPolicy, AcpTerminalPort,
} from './options';
