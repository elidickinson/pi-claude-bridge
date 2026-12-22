// A named import of ToolCallArgumentsStream prevents OMP from loading the bridge.
import * as piAi from "@earendil-works/pi-ai";

export interface ToolCallArgumentsStreamLike {
	readonly text: string;
	append(delta: string): Record<string, unknown>;
	finish(): { arguments: Record<string, unknown>; argumentsError?: string };
}

/** Fallback for shims without `ToolCallArgumentsStream`: `parseStreamingJson`
 *  for partial arguments, strict `JSON.parse` (plain objects only) at the end. */
export class ShimToolCallArgumentsStream implements ToolCallArgumentsStreamLike {
	#text = "";

	get text(): string {
		return this.#text;
	}

	append(delta: string): Record<string, unknown> {
		this.#text += delta;
		const parsed = piAi.parseStreamingJson(this.#text);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	}

	finish(): { arguments: Record<string, unknown>; argumentsError?: string } {
		if (!this.#text) return { arguments: {} };
		try {
			const parsed: unknown = JSON.parse(this.#text);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return { arguments: parsed as Record<string, unknown> };
			}
			return { arguments: {}, argumentsError: `Tool call arguments must be a JSON object, got: ${this.#text}` };
		} catch (error) {
			return { arguments: {}, argumentsError: String(error) };
		}
	}
}

export function createToolCallArgumentsStream(): ToolCallArgumentsStreamLike {
	return typeof piAi.ToolCallArgumentsStream === "function"
		? new piAi.ToolCallArgumentsStream()
		: new ShimToolCallArgumentsStream();
}
