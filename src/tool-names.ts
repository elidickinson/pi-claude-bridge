import { MCP_TOOL_PREFIX } from "./skills.js";

/**
 * pi's prompt names tools by their pi names (`- bash: ...`, "Use read to examine files"), but Claude Code
 * only accepts the `mcp__custom-tools__` names the bridge registers them under. A model that follows the
 * prompt calls `bash`, Claude Code rejects it ("No such tool available") and the model retries with the
 * prefix: one wasted round trip, usually on the first tool call of a session (#293).
 *
 * The note is one fixed sentence, so it costs no prompt-cache churn: every request of every session gets
 * the same text.
 */
export const TOOL_NAME_NOTE =
	`Tool names: every tool named in these instructions is available as \`${MCP_TOOL_PREFIX}<name>\` ` +
	`(for example \`${MCP_TOOL_PREFIX}bash\`, \`${MCP_TOOL_PREFIX}read\`); call it by that full name, because the bare name is rejected. ` +
	"Inside a script that calls tools by their pi name (such as codemode's `tools.<name>(...)`), keep the bare name.";

/** pi's prompt with the tool-name note appended, or the prompt unchanged when the note is off. */
export function withToolNameNote(prompt: string | null | undefined, enabled: boolean): string | undefined {
	if (!enabled) return prompt ?? undefined;
	return prompt ? `${prompt}\n\n${TOOL_NAME_NOTE}` : TOOL_NAME_NOTE;
}

/**
 * The digest input for pi's prompt. Unchanged when the note is off, so existing sessions keep their digest;
 * with the note on, the digest changes once, and turning the note on or off rebuilds the session instead of
 * reusing one whose prompt differs.
 */
export function promptDigestInput(preset: unknown, prompt: string | null | undefined, toolNameNote: boolean): string {
	return JSON.stringify(toolNameNote ? [preset ?? null, prompt ?? "", "tool-name-note"] : [preset ?? null, prompt ?? ""]);
}
