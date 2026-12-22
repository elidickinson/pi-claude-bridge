/**
 * Translate pi's transcript-shaped provider input into the prompt/tools fields used by
 * the bridge's downstream consumers.
 *
 * System messages carry the base prompt and tool set plus later section patches and tool
 * deltas. pi-ai replays that state; the bridge forwards pi's own join of it
 * (getSystemMessageText) as the system prompt, in pi-ai's replay order, with no reordering
 * or text handling of its own.
 */
import {
	getCurrentSystemMessage,
	getCurrentTools,
	getSystemMessageText,
	type Context,
	type UserMessage,
} from "@earendil-works/pi-ai";

// OMP passes reminders alongside user turns, with the same content shape.
type DeveloperMessage = Omit<UserMessage, "role"> & { role: "developer" };

/** Normalize host input before splitting the current prompt from replayed history. */
export function toBridgeContext(context: Context): Context {
	const input: readonly (Context["messages"][number] | DeveloperMessage)[] = context.messages;
	let messages = context.messages;
	let hasSystem = false;
	for (let i = 0; i < input.length; i++) {
		const message = input[i];
		if (message.role === "system") hasSystem = true;
		if (message.role !== "developer") continue;
		// Keep reminders in turn order, without changing the host's transcript.
		if (messages === context.messages) messages = messages.slice();
		messages[i] = { ...message, role: "user" };
	}
	if (!hasSystem) {
		// OMP supplies prompt sections separately. The SDK expects one string.
		if (Array.isArray(context.systemPrompt)) {
			return { ...context, messages, systemPrompt: context.systemPrompt.join("\n\n") };
		}
		return messages === context.messages ? context : { ...context, messages };
	}
	const head = getCurrentSystemMessage(messages);
	const tools = getCurrentTools(messages);
	return {
		...context,
		systemPrompt: head ? getSystemMessageText(head) || undefined : undefined,
		tools: tools.length > 0 ? tools : undefined,
		messages: nonSystemMessages(messages),
	};
}

/** `messages` with every prompt-state system message removed from conversation history. */
export function nonSystemMessages<T extends { role: string }>(messages: readonly T[]): T[] {
	return messages.filter((message) => message.role !== "system");
}