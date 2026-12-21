// Publishes the ACP adapter, host integration contracts and the Antigravity, DeepSeek Harness and Grok Build presets.
export { AcpAdapter, AcpBackendSession, createAcpAdapter } from './adapter';
export { createAntigravityAcpAdapter, type AntigravityAcpOptions } from './antigravity';
export { createDshAcpAdapter, type DshAcpOptions } from './dsh';
export { createGrokBuildAcpAdapter, type GrokBuildAcpOptions } from './grok-build';
export type {
  AcpAdapterOptions, AcpAuthenticateOptions, AcpChannel, AcpFileSystemPort, AcpPermissionContext,
  AcpPermissionDecision, AcpPermissionPolicy, AcpTerminalPort,
} from './options';
