import { createAcpAdapter, type AcpAdapter } from './adapter';
import type { AcpAdapterOptions } from './options';

export type AntigravityAcpOptions = Pick<AcpAdapterOptions,
  'command' | 'cwd' | 'env' | 'requestTimeoutMs' | 'onLoadSnapshot' | 'maxFrameBytes' |
  'stderrTailLines' | 'onStderr' | 'connect' | 'fs' | 'terminal'
> & { processPerSession?: boolean; sandbox?: boolean };

/** Launch Google's ACP server using its existing sign-in. Never initiate interactive OAuth. */
export function createAntigravityAcpAdapter(options: AntigravityAcpOptions = {}): AcpAdapter {
  const { processPerSession, sandbox, ...transport } = options;
  return createAcpAdapter({
    requestTimeoutMs: 60_000,
    stderrTailLines: 0,
    ...transport,
    command: options.command ?? 'agy',
    args: ['acp', ...(processPerSession ? ['--process-per-session'] : []), ...(sandbox ? ['--sandbox'] : [])],
  });
}
