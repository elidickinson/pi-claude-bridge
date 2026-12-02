// One Claude Code account per pi provider id.
//
// A bridge process used to hold one account's settings in module globals: the
// provider settings, the long-context plan, the registered model list and one
// CLAUDE_CONFIG_DIR taken from the ambient environment. With accounts declared
// in the config, that state has to be split per provider id — otherwise two
// accounts share session files (a resume reads the wrong login's store) and a
// limit reported by one arrives on the other's stream.
//
// The default provider stays "claude-bridge" and inherits provider.* from the
// config unchanged, so a single-account install builds exactly one context with
// the settings it had before, and keeps its existing persisted session state.
//
// Provider registration is one-time per process (pi.registerProvider), so the
// account list comes from the global config only; a declared account registers
// an id of its own, which is what makes it selectable in /model and usable as an
// explicit subagent model override.

import type { AccountConfig, Config } from "./config.js";
import { PROVIDER_ID } from "./convert.js";
import { applyLongContext, buildModels, type LongContextSettings } from "./models.js";

/** A declared account, as it reaches createAccountContext. */
export interface AccountDefinition {
	/** pi provider id. The default account's is PROVIDER_ID. */
	id: string;
	label: string;
	/** CLAUDE_CONFIG_DIR handed to every SDK child of this account and used to
	 *  find its session files. Undefined keeps the ambient one. */
	claudeConfigDir?: string;
	/** Per-account override of config.provider.*, merged over the shared settings. */
	provider?: NonNullable<Config["provider"]>;
	/** The default provider: it alone inherits provider.claudeConfigDir from the
	 *  shared settings. Declared accounts never inherit another account's dir. */
	isDefault?: boolean;
}

export type AccountModel = ReturnType<typeof buildModels>[number];

/** Everything one Claude account owns. Keyed by provider id in index.ts. */
export interface AccountContext {
	id: string;
	label: string;
	/** Merged provider.* settings for this account (shared settings overlaid with
	 *  the account's own, and its claudeConfigDir when it declares one). */
	providerSettings: NonNullable<Config["provider"]>;
	longContextSettings: LongContextSettings;
	/** Models registered under this provider id, with this account's context windows. */
	models: AccountModel[];
}

/** The effective CLAUDE_CONFIG_DIR for an account: what its settings say, falling
 *  back to the ambient one. Read per call, never cached: cc-session-io and every
 *  SDK child must agree on it, and the ambient value is the process's to change. */
export function accountClaudeDir(account: AccountContext): string | undefined {
	return account.providerSettings.claudeConfigDir ?? (process.env.CLAUDE_CONFIG_DIR || undefined);
}

/** `~/x` and `~` from a config file, without requiring a shell to expand them. */
export function expandHome(path: string | undefined): string | undefined {
	if (!path) return path;
	if (path === "~") return process.env.HOME ?? path;
	if (path.startsWith("~/")) return `${process.env.HOME ?? "~"}${path.slice(1)}`;
	return path;
}

export function longContextSettingsFrom(provider: Config["provider"]): LongContextSettings {
	// Validate at the boundary: a non-array here would throw inside every
	// claudeCodeModelId call and brick the extension at activation.
	const forceTwoHundredK = Array.isArray(provider?.forceTwoHundredK)
		? provider.forceTwoHundredK.filter((id): id is string => typeof id === "string")
		: undefined;
	return {
		plan: provider?.plan ?? "pro",
		longContextExtraUsage: provider?.longContextExtraUsage ?? false,
		forceTwoHundredK,
	};
}

/** Config → account list. The default account always comes first, even when it
 *  declares no CLAUDE_CONFIG_DIR, so the single-account path is the one it was
 *  before accounts existed. Malformed or duplicate entries are skipped, not fatal:
 *  a typo in one account must not take the other one's models away. */
export function resolveAccountDefinitions(config: Config): AccountDefinition[] {
	const definitions: AccountDefinition[] = [
		{
			id: PROVIDER_ID,
			label: "Claude",
			claudeConfigDir: expandHome(config.provider?.claudeConfigDir),
			isDefault: true,
		},
	];
	const declared: unknown = config.accounts;
	if (declared !== undefined && !Array.isArray(declared)) {
		console.error("claude-bridge: accounts must be an array, ignored");
		return definitions;
	}
	for (const raw of (Array.isArray(declared) ? declared : []) as AccountConfig[]) {
		if (!raw || typeof raw !== "object") continue;
		const id = typeof raw.id === "string" ? raw.id.trim() : "";
		if (!id) {
			console.error("claude-bridge: accounts[] entry without an id, skipped");
			continue;
		}
		if (id === PROVIDER_ID) {
			console.error(`claude-bridge: accounts[] declares "${PROVIDER_ID}", which is the default provider; use provider.* for it, entry skipped`);
			continue;
		}
		if (definitions.some((definition) => definition.id === id)) {
			console.error(`claude-bridge: accounts[] declares "${id}" twice, skipped`);
			continue;
		}
		const claudeConfigDir = expandHome(raw.claudeConfigDir);
		if (!claudeConfigDir) {
			console.error(`claude-bridge: accounts[] entry "${id}" has no claudeConfigDir; it runs as the ambient Claude Code login`);
		}
		definitions.push({
			id,
			label: typeof raw.label === "string" && raw.label ? raw.label : id,
			claudeConfigDir,
			provider: raw.provider,
		});
	}
	return definitions;
}

/** Build one account's context from its definition, the shared provider settings
 *  and pi-ai's anthropic catalog. */
export function createAccountContext(
	definition: AccountDefinition,
	baseProvider: Config["provider"],
	catalog: AccountModel[],
): AccountContext {
	// A declared account inherits the shared provider.* except the config dir: the
	// dir is what selects the login, and inheriting it would quietly run a second
	// account as the first.
	const inherited: Config["provider"] = { ...baseProvider };
	if (!definition.isDefault) delete inherited.claudeConfigDir;
	const providerSettings: NonNullable<Config["provider"]> = {
		...inherited,
		...definition.provider,
		...(definition.claudeConfigDir ? { claudeConfigDir: definition.claudeConfigDir } : {}),
	};
	const longContextSettings = longContextSettingsFrom(providerSettings);
	return {
		id: definition.id,
		label: definition.label,
		providerSettings,
		longContextSettings,
		models: applyLongContext(catalog, longContextSettings),
	};
}

/** The key this account's session mirror and persisted pointer live under. The
 *  default account keeps the bare pi session id, so pointers written before
 *  accounts existed still resolve. */
export function accountStateKey(account: AccountContext, piSessionId: string): string {
	return account.id === PROVIDER_ID ? piSessionId : `${account.id}:${piSessionId}`;
}
