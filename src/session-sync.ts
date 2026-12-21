// Content coverage shared by imports and live queries. A null boundary is only
// an intentional import omission, never an unacknowledged live message.
import type { Message as PiMessage } from "@earendil-works/pi-ai";
import { repairWithOrigin, type Session, type ContentBlock, type ToolResultBlock, type UserContentBlock } from "cc-session-io";
import { convertPiMessages, visibleReply } from "./convert.js";
import { digestMessage, digestMessages } from "./message-digests.js";
import { placeCarriedAttachments, type CarriedAttachment, type PlacedAttachment } from "./attachments.js";

export { visibleReply } from "./convert.js";

export interface Recording {
	digests: string[];
	uuids: (string | null)[];
	cuttable: boolean[];
}

export interface SessionState extends Recording {
	ccSessionId: string;
	cwd: string;
	model: string;
	/** Digest of the system prompt append CC recorded for this session, which it
	 *  replays on every resume until a full import. */
	promptDigest: string;
	dirtyTail: boolean;
}

/** A recording that breaks the slot invariants; persisted state rejects only this. */
export class InvalidRecordingError extends Error {}

export function validateRecording(recorded: Recording): void {
	if (!Array.isArray(recorded.digests) || !Array.isArray(recorded.uuids) || !Array.isArray(recorded.cuttable)
		|| recorded.digests.length !== recorded.uuids.length || recorded.digests.length !== recorded.cuttable.length) {
		throw new InvalidRecordingError("Session recording arrays must be present and aligned");
	}
	for (let i = 0; i < recorded.digests.length; i++) {
		const uuid = recorded.uuids[i];
		if (typeof recorded.digests[i] !== "string" || typeof recorded.cuttable[i] !== "boolean"
			|| (uuid !== null && (typeof uuid !== "string" || !uuid.length)) || (uuid === null && recorded.cuttable[i])) {
			throw new InvalidRecordingError(`Invalid session recording slot ${i}`);
		}
	}
}

export function copyRecording(recorded: Recording = { digests: [], uuids: [], cuttable: [] }): Recording {
	validateRecording(recorded);
	return { digests: [...recorded.digests], uuids: [...recorded.uuids], cuttable: [...recorded.cuttable] };
}

export function compareHistory(priors: readonly PiMessage[], recorded: Recording): { commonPrefix: number; cutCount: number; equal: boolean } {
	validateRecording(recorded);
	const digests = digestMessages(priors);
	let commonPrefix = 0;
	while (commonPrefix < digests.length && digests[commonPrefix] === recorded.digests[commonPrefix]) commonPrefix++;
	// A saved recording can mark a thinking-only reply cuttable even though CC drops it on load.
	let cutCount = commonPrefix;
	while (cutCount) {
		const prior = priors[cutCount - 1];
		if (recorded.cuttable[cutCount - 1] && (prior.role !== "assistant" || visibleReply(prior.content))) break;
		cutCount--;
	}
	return { commonPrefix, cutCount, equal: commonPrefix === priors.length && commonPrefix === recorded.digests.length };
}

/** Text Claude Code treats as empty: its own placeholders (2.1.321: qf, oRt). */

function updatePendingTools(pending: Set<string>, message: PiMessage): void {
	if (message.role === "assistant" && message.content.length) {
		pending.clear();
		for (const block of message.content) if (block.type === "toolCall") pending.add(block.id);
	} else if (message.role === "toolResult") pending.delete(message.toolCallId);
}

/** `addAttachment` drops CC's `rendered`/`renderedRole` record fields, which are
 * the text CC actually sends; copy them onto the record it just appended. */
function addCarriedAttachment(session: Session, attachment: PlacedAttachment): string {
	const uuid = session.addAttachment(attachment.attachment);
	if (!attachment.fields) return uuid;
	const records = session.records;
	let record: Record<string, unknown> | undefined;
	for (let i = records.length - 1; i >= 0; i--) {
		if (records[i].uuid === uuid) {
			record = records[i] as Record<string, unknown>;
			break;
		}
	}
	if (!record || record.type !== "attachment") throw new Error(`addAttachment did not expose record ${uuid}`);
	Object.assign(record, attachment.fields);
	return uuid;
}

/** Emit the repaired messages ourselves: importMessages hides the write mapping
 * and can emit two records for a mixed user message. Track the actual writes.
 *
 * `anchors` maps each pi message index to the old CC message uuid whose context
 * attachments belong after it (see normalizeAnchors); null or absent drops them. */
export function importHistory(session: Session, messages: PiMessage[], names?: Map<string, string>, carried: readonly CarriedAttachment[] = [], results?: ReadonlyMap<string, ToolResultBlock>, anchors?: readonly (string | null)[]): Recording {
	const converted = convertPiMessages(messages, names, results);
	const repaired = repairWithOrigin(converted.anthropicMessages);
	// The repaired message index holding each pi message (repair can drop or hoist).
	const direct = new Set<number>();
	const piToMessage = new Map<number, number>();
	const messageSources: number[][] = [];
	let previousSources: number[] = [];
	for (const [i, message] of repaired.messages.entries()) {
		const origin = repaired.origin[i];
		const sources = origin === null ? previousSources : converted.origins[origin].filter((index) => {
			const pi = messages[index];
			return pi.role !== "toolResult" || (Array.isArray(message.content) && message.content.some((b) => b.type === "tool_result" && b.tool_use_id === converted.sanitizedIds.get(pi.toolCallId)));
		});
		if (origin !== null) sources.forEach((index) => direct.add(index));
		for (const piIndex of sources) if (!piToMessage.has(piIndex)) piToMessage.set(piIndex, i);
		messageSources.push(sources);
		previousSources = sources;
	}
	const placed = placeCarriedAttachments(carried, repaired.messages, {
		anchors: anchors
			? Array.from({ length: messages.length }, (_, piIndex) => direct.has(piIndex) ? anchors![piIndex] ?? null : null)
			: undefined,
		piToMessage,
	});
	const writes: { uuid: string; sources: number[]; pending: number; invisible: boolean }[] = [];
	const pending = new Set<string>();
	const emit = (uuid: string, sources: number[], invisible = false) => writes.push({ uuid, sources, pending: pending.size, invisible });
	for (const [i, message] of repaired.messages.entries()) {
		const sources = messageSources[i];
		if (message.role === "assistant") {
			const blocks: ContentBlock[] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
			for (const block of blocks) if (block.type === "tool_use") pending.add(block.id);
			emit(session.addAssistantMessage(blocks), sources, !visibleReply(blocks));
		} else if (typeof message.content === "string") {
			emit(session.addUserMessage(message.content), sources);
		} else {
			const results = message.content.filter((b): b is ToolResultBlock => b.type === "tool_result");
			const rest = message.content.filter((b) => b.type !== "tool_result") as UserContentBlock[];
			if (results.length) {
				for (const block of results) pending.delete(block.tool_use_id);
				// Verbatim, so a block copied from CC keeps CC's key order.
				emit(session.addToolResultBlocks(results), sources);
			}
			if (rest.length) emit(session.addUserMessage(rest), sources);
		}
		for (const attachment of placed.filter((a) => a.afterIndex === i)) emit(addCarriedAttachment(session, attachment), sources);
	}
	const recorded: Recording = { digests: digestMessages(messages), uuids: [], cuttable: [] };
	let boundary = -1;
	// Repair closes CC's batches with synthetic results, but only a real pi
	// result closes the logical prefix: a later suffix must retain its call.
	const piPending = new Set<string>();
	for (let i = 0; i < messages.length; i++) {
		updatePendingTools(piPending, messages[i]);
		for (let j = 0; j < writes.length; j++) if (writes[j].sources.includes(i)) boundary = Math.max(boundary, j);
		const real = direct.has(i) && boundary >= 0;
		recorded.uuids.push(real ? writes[boundary].uuid : null);
		recorded.cuttable.push(real && !writes[boundary].invisible && piPending.size === 0 && writes[boundary].pending === 0 && !writes.slice(0, boundary + 1).some((w) => w.sources.some((index) => index > i)));
	}
	validateRecording(recorded);
	return recorded;
}

interface LiveSlot { digest: string; uuid?: string; toolCalls: string[]; resultId?: string; assistant?: boolean; nonCuttable?: boolean; resetTools?: boolean }

/** Pending slots keep their pi positions even when acknowledgements arrive out
 * of order. Only the contiguous acknowledged prefix is exposed as recorded. */
export class LiveRecording {
	readonly recorded: Recording;
	private slots = new Map<number, LiveSlot>();
	private steers = new Map<string, { first: number; bound: { index: number; slot: LiveSlot }[]; overlaps: boolean; unsafe: boolean; steering: boolean }>();
	private progress = 0;
	/** CC consumed a second copy of pi content, so its file holds a record no pi
	 * slot represents. Receipt order is not disk order, so every cut from the
	 * copied run on may retain it; only earlier cuts stay valid. */
	private duplicated = false;
	private duplicate(first: number): void {
		this.duplicated = true;
		for (let i = first; i < this.recorded.cuttable.length; i++) this.recorded.cuttable[i] = false;
	}
	get hasProgress(): boolean { return this.progress > 0; }
	get hasGaps(): boolean { return this.duplicated || this.nextIndex > this.recorded.digests.length; }
	gap(): void { this.nextIndex++; }
	/** A later-turn steer follows output pi merges into its next assistant.
	 * Cutting at that steer would keep the unrepresented earlier output twice. */
	assistantObserved(): void {
		for (const steer of this.steers.values()) if (steer.steering) steer.unsafe = true;
	}
	private resultUuids = new Map<string, string>();
	private outstanding = new Set<string>();
	private nextIndex: number;
	private previousUuid: string | undefined;
	constructor(recorded?: Recording, messages: PiMessage[] = []) {
		this.recorded = copyRecording(recorded);
		this.nextIndex = this.recorded.digests.length;
		for (const message of messages.slice(0, this.nextIndex)) updatePendingTools(this.outstanding, message);
	}
	/** Where pi's live history first leaves this recording: a message index,
	 * "duplicate" when CC holds a record no pi slot represents, or undefined while
	 * the history still continues it. Live equality includes pending slots: a
	 * missing acknowledgement neither conceals a rewrite nor invalidates an
	 * unchanged tool continuation. */
	divergence(messages: PiMessage[]): number | "duplicate" | undefined {
		if (this.duplicated) return "duplicate";
		for (let i = 0; i < this.nextIndex; i++) {
			const digest = this.recorded.digests[i] ?? this.slots.get(i)?.digest;
			if (digest === undefined || i >= messages.length || digestMessage(messages[i]) !== digest) return i;
		}
		return undefined;
	}
	/** A receipt binds to the exact slots it delivered. An index already covered,
	 * or pending with other content, keeps its first snapshot; an identical
	 * pending slot is shared, and whichever receipt is acknowledged first owns it. */
	users(messages: PiMessage[], start: number, uuid: string, acknowledged: boolean, steering = !acknowledged): void {
		const bound: { index: number; slot: LiveSlot }[] = [];
		let overlaps = false, first = messages.length;
		for (let i = start; i < messages.length; i++) {
			if (messages[i].role !== "user") continue;
			first = Math.min(first, i);
			const digest = digestMessage(messages[i]);
			const existing = this.slots.get(i);
			if (i < this.recorded.digests.length || (existing && (existing.digest !== digest || existing.uuid))) overlaps = true;
			else if (existing) bound.push({ index: i, slot: existing });
			else {
				const slot: LiveSlot = { digest, toolCalls: [] };
				this.slots.set(i, slot);
				bound.push({ index: i, slot });
			}
		}
		this.nextIndex = Math.max(this.nextIndex, messages.length);
		this.steers.set(uuid, { first, bound, overlaps, unsafe: false, steering });
		if (acknowledged) this.acknowledge(uuid);
		else this.flush();
	}
	/** Repeated or unknown receipts are no-ops; returns whether this one was pending. */
	acknowledge(uuid: string): boolean {
		const steer = this.steers.get(uuid);
		if (!steer) return false;
		this.steers.delete(uuid);
		if (steer.overlaps) this.duplicate(steer.first);
		for (const { index, slot } of steer.bound) {
			if (this.slots.get(index) !== slot || slot.uuid) {
				this.duplicate(steer.first);
				continue;
			}
			slot.uuid = uuid;
			slot.nonCuttable = steer.unsafe;
		}
		this.flush();
		return true;
	}
	assistant(digest: string, toolCalls: string[], uuid?: string, resetTools = true, nonCuttable = false): number {
		const index = this.nextIndex++;
		this.slots.set(index, { digest, uuid, toolCalls, assistant: true, resetTools, nonCuttable });
		this.flush();
		return index;
	}
	completeAssistant(index: number, uuid: string): void {
		const slot = this.slots.get(index);
		if (slot) slot.uuid = uuid;
		this.flush();
	}
	results(messages: PiMessage[]): void {
		for (let i = this.recorded.digests.length; i < messages.length; i++) {
			const message = messages[i];
			if (message.role !== "toolResult" || this.slots.has(i)) continue;
			this.slots.set(i, { digest: digestMessage(message), uuid: this.resultUuids.get(message.toolCallId), toolCalls: [], resultId: message.toolCallId });
		}
		this.nextIndex = Math.max(this.nextIndex, messages.length);
		this.flush();
	}
	result(id: string, uuid: string): void {
		this.resultUuids.set(id, uuid);
		for (const slot of this.slots.values()) if (slot.resultId === id) slot.uuid = uuid;
		this.flush();
	}
	private flush(): void {
		while (!this.duplicated) {
			const i = this.recorded.digests.length;
			const slot = this.slots.get(i);
			if (!slot?.uuid) break;
			if (slot.resetTools) this.outstanding.clear();
			for (const id of slot.toolCalls) this.outstanding.add(id);
			if (slot.resultId) this.outstanding.delete(slot.resultId);
			// Store each live slot's own anchor. Stream acknowledgement order is
			// not physical file order; cut resolution derives the group boundary
			// from all retained anchors, including steer source_uuid aliases.
			if (i && this.previousUuid === slot.uuid) this.recorded.cuttable[i - 1] = false;
			const cuttable = this.outstanding.size === 0 && !slot.nonCuttable;
			this.recorded.digests.push(slot.digest);
			this.recorded.uuids.push(slot.uuid);
			this.recorded.cuttable.push(cuttable);
			this.previousUuid = slot.uuid;
			if (slot.assistant) this.progress++;
			this.slots.delete(i);
		}
	}
}
