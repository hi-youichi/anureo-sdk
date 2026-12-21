import { homedir } from 'node:os';
import { join } from 'node:path';
import type { JsonObject } from '@anureo/protocol';
import { AcpAdapter } from './adapter';
import { DEFAULT_STDERR_TAIL_LINES } from './diagnostics';
import { record } from './mapping';
import type { AcpAdapterOptions } from './options';

/** Authentication methods Grok Build advertises that work without a human: an API key or an already cached token. */
const GROK_NON_INTERACTIVE_AUTH = ['xai.api_key', 'cached_token'] as const;
const GROK_AUTH_HINT = 'Run `grok login` once, or set XAI_API_KEY (Cursor-based builds: CURSOR_API_KEY). Interactive sign-in methods such as grok.com are never used.';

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
export function createGrokBuildAcpAdapter(options: GrokBuildAcpOptions = {}): AcpAdapter {
  const {
    grokHome, authMethodId, nativeStructuredOutput = false, autoApprove = false, alwaysApprove = false, agentArgs = [],
    rules, systemPromptOverride, agentProfile, pluginDirs, ...rest
  } = options;
  const meta: JsonObject = {
    ...(rules !== undefined ? { rules } : {}),
    ...(systemPromptOverride !== undefined ? { systemPromptOverride } : {}),
    ...(agentProfile !== undefined ? { agentProfile } : {}),
    ...(pluginDirs ? { pluginDirs: [...pluginDirs] } : {}),
  };
  return new AcpAdapter({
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
  }, nativeStructuredOutput ? info => supportsStructuredOutputVersion(record(info._meta).agentVersion) : undefined);
}

/** Use the ACP handshake's agent version, which differs from the public CLI build number. */
function supportsStructuredOutputVersion(version: unknown): boolean {
  const match = typeof version === 'string' ? /^2\.(\d+)\.(\d+)$/.exec(version) : null;
  return !!match && (Number(match[1]) > 0 || Number(match[2]) >= 15);
}
