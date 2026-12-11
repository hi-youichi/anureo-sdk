// Publishes the ACP adapter, host integration contracts and the DeepSeek Harness and Grok Build presets.
export { AcpAdapter, AcpBackendSession, createAcpAdapter } from './adapter';
export { createDshAcpAdapter, type DshAcpOptions } from './dsh';
export { createGrokBuildAcpAdapter, type GrokBuildAcpOptions } from './grok-build';
export type {
  AcpAdapterOptions, AcpAuthenticateOptions, AcpChannel, AcpFileSystemPort, AcpPermissionContext,
  AcpPermissionDecision, AcpPermissionPolicy, AcpTerminalPort,
} from './options';
