/**
 * Carrying changed instructions into a kept Claude Code session (#310).
 *
 * Claude Code keeps the system prompt it recorded for a session, so any change to pi's prompt
 * used to take a full import: the whole conversation re-written to the prompt cache. pi itself
 * appends only the changed sections as a system message. With `provider.appendChangedInstructions`
 * the bridge does the same: it keeps the session and its recorded prompt, and puts the sections
 * that changed since then in front of the next prompt as a `<system-reminder>`.
 *
 * Only prompt sections are carried. A changed tool set or preset still takes a full import: the
 * tool declarations sit ahead of the prompt in the cache, so keeping the session saves nothing.
 */
import { createHash } from "node:crypto";
import { getCurrentSystemMessage, getCurrentTools, toToolDeclaration, type Context } from "@earendil-works/pi-ai";

/** The instructions a Claude Code session holds: the prompt it recorded and the sections delivered since. */
export interface StoredInstructions {
	/** System prompt text Claude Code recorded for the session at its last full import. */
	text: string;
	/** pi's prompt sections as last delivered: at the import, then with every carried change applied. */
	sections: Record<string, string>;
	/** Digest of pi's tool declarations at the last full import. */
	toolsDigest: string;
	/** The prompt preset in effect at the last full import (null when off). */
	preset: string | null;
}

/** Key for the system message's free-text content, which pi keeps outside the named sections. */
export const CONTENT_KEY = "\u0000content";

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** pi's current instructions, read from its transcript (before toBridgeContext folds them). */
export function currentInstructions(messages: Context["messages"], text: string, preset: string | null): StoredInstructions {
	const head = getCurrentSystemMessage(messages);
	const sections: Record<string, string> = {};
	const content = typeof head?.content === "string" ? head.content
		: (head?.content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");
	if (content) sections[CONTENT_KEY] = content;
	for (const [name, value] of Object.entries(head?.sections ?? {})) if (typeof value === "string") sections[name] = value;
	return { text, sections, toolsDigest: digest(getCurrentTools(messages).map(toToolDeclaration)), preset };
}

/** Whether a prompt change can be carried into the recorded session instead of a full import. */
export function canCarryInstructions(stored: StoredInstructions | undefined, current: StoredInstructions, enabled: boolean): stored is StoredInstructions {
	return enabled && stored !== undefined && stored.toolsDigest === current.toolsDigest && stored.preset === current.preset;
}

/** Renders a section so the model can tell which one it replaces. */
function renderSection(name: string, value: string): string {
	if (name === CONTENT_KEY) return value;
	return value.trimStart().startsWith(`<${name}>`) ? value : `<${name}>\n${value}\n</${name}>`;
}

/** The reminder for sections that changed between `previous` and `current`, or undefined when none did. */
export function instructionsReminder(previous: Record<string, string>, current: Record<string, string>): string | undefined {
	const changed = Object.keys(current).filter((name) => previous[name] !== current[name]);
	const removed = Object.keys(previous).filter((name) => !(name in current) && name !== CONTENT_KEY);
	if (changed.length === 0 && removed.length === 0) return undefined;
	const parts = ["Your instructions changed since this conversation started. The sections below replace the sections of the same name in your system prompt; where they differ, follow these."];
	for (const name of changed) parts.push(renderSection(name, current[name]));
	if (removed.length) parts.push(`These sections no longer apply: ${removed.join(", ")}.`);
	return `<system-reminder>\n${parts.join("\n\n")}\n</system-reminder>`;
}

type TextBlock = { type: "text"; text: string };

/** `prompt` with `reminder` as its first block. */
export function withReminder<B extends { type: string }>(prompt: string | B[], reminder: string): (B | TextBlock)[] {
	const blocks: (B | TextBlock)[] = typeof prompt === "string" ? [{ type: "text", text: prompt }] : [...prompt];
	return [{ type: "text", text: reminder }, ...blocks];
}
