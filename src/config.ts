// User-facing extension config. Loaded once at extension registration from
// the global agent dir (getAgentDir(), e.g. ~/.pi/agent/claude-bridge.json).
// There is no project config: a cloned repo could otherwise point the bridge at
// its own Claude Code executable or turn on metered billing. A missing or
// unparseable file is ignored (error to console.error, empty object returned)
// so the extension always starts.

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";

export interface Config {
	/** Removed: AskClaude is its own package. Read only to warn whoever still has it enabled. */
	askClaude?: { enabled?: boolean };
	/** Named Claude accounts for /claude-account: the OAuth token inline, or where it lives.
	 *  Read from the file when needed (accounts.ts), so loadConfig never carries a token. */
	accounts?: Record<string, { token?: string; tokenEnv?: string; tokenFile?: string }>;
	/** Account picked with /claude-account. Written by the extension. */
	activeAccount?: string;
	/** Low-level Claude Agent SDK plumbing. Most users won't need these. */
	provider?: {
		strictMcpConfig?: boolean;
		autoMemoryEnabled?: boolean;
		// Set to false to keep Claude Code from reading ~/.claude/settings.json on provider
		// turns: no hooks, plugins, env or apiKeyHelper from it. Default true. Subscription
		// (OAuth) logins are unaffected; Bedrock/Vertex users need the file's env/apiKeyHelper.
		userSettings?: boolean;
		// Stops Claude Code from running the hooks in ~/.claude/settings.json and its plugins
		// inside bridge turns, for setups where a pi extension runs those hooks instead.
		disableAllHooks?: boolean;
		pathToClaudeCodeExecutable?: string;
		// Subscription plan tier. Setting to "max" enables Opus 4.6 at 1M context;
		// newer models get 1M on every plan.
		plan?: "pro" | "max";
		// Set to true to opt into metered 1M context usage ("extra usage" in
		// Anthropic billing). Enables Sonnet 4.6 [1m] on every plan and Opus 4.6
		// [1m] on Pro.
		longContextExtraUsage?: boolean;
		// Model ids (e.g. "claude-future-9") whose declared 1M context Claude Code
		// does not actually serve; pins them to the bare id at 200K.
		forceTwoHundredK?: string[];
		// Claude Code's own preset goes in front of pi's prompt, with pi's whole prompt
		// as its append. On by default (unset or "claude_code"); false or null turns it
		// off, making pi's prompt the whole system prompt. Any other value is a startup
		// error. Loaded config holds "claude_code" when on and omits the key when off.
		systemPromptPreset?: "claude_code" | false | null;
	};
}

export function tryParseJson(path: string): Partial<Config> {
	if (!existsSync(path)) return {};
	try {
		return JSON.parse(readFileSync(path, "utf-8"));
	} catch (e) {
		console.error(`claude-bridge: failed to parse ${path}: ${e}`);
		return {};
	}
}

export function claudeCodeSettings(provider: Config["provider"] = {}): { autoMemoryEnabled: boolean; disableAllHooks?: true } {
	return { autoMemoryEnabled: provider.autoMemoryEnabled ?? false, ...(provider.disableAllHooks === true ? { disableAllHooks: true as const } : {}) };
}

/** Claude Code setting sources the provider query loads. Only the user's own settings, and
 *  only unless `provider.userSettings` is false. Project settings are never loaded. */
export function settingSources(provider: Config["provider"] = {}): "user"[] {
	return provider.userSettings === false ? [] : ["user"];
}

export function globalConfigPath(): string {
	return join(getAgentDir(), "claude-bridge.json");
}

/** Persist the /claude-account choice, preserving every other field. A file that
 *  doesn't parse is left alone rather than clobbered. */
export function saveActiveAccount(name: string): boolean {
	const path = globalConfigPath();
	let existing: Partial<Config> = {};
	if (existsSync(path)) {
		try {
			existing = JSON.parse(readFileSync(path, "utf-8"));
		} catch (e) {
			console.error(`claude-bridge: leaving ${path} alone, it does not parse: ${e}`);
			return false;
		}
	}
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ ...existing, activeAccount: name }, null, 2)}\n`);
	return true;
}

export function loadConfig(): Config {
	const global = tryParseJson(globalConfigPath());
	const preset = global.provider?.systemPromptPreset as unknown;
	if (preset !== undefined && preset !== null && preset !== false && preset !== "claude_code") {
		throw new Error(`claude-bridge: provider.systemPromptPreset must be "claude_code" or unset (on), or false/null (off), got ${JSON.stringify(preset)}`);
	}
	// Normalize unset to "claude_code" and false/null to absent so each state hashes one way.
	const provider = { ...global.provider };
	if (preset === undefined || preset === "claude_code") provider.systemPromptPreset = "claude_code";
	else delete provider.systemPromptPreset;
	return { askClaude: global.askClaude, provider };
}
