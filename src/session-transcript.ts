// CC's loader recovers parallel siblings by API message id and tool-use id,
// not just parentUuid (2.1.308: bDt -> Zuo). Keep the physical prefix, including
// siblings, snapshots and attachments; bridge changes always mint a fresh file.
import { getSessionPath, parseJsonl, type JsonlRecord, type Session, type ToolResultBlock } from "cc-session-io";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Message as PiMessage } from "@earendil-works/pi-ai";
import { sanitizeToolId } from "./convert.js";
import { digestMessage } from "./message-digests.js";
import { validateRecording, type Recording, type SessionState } from "./session-sync.js";

const AUDIT = new Set(["api-request", "api-request-shape", "api-request-blob"]);
type RecordEntry = JsonlRecord & { uuid?: string; parentUuid?: string | null; attachment?: { type: string; source_uuid?: string } };
const chainEntry = (record: RecordEntry): boolean => ["user", "assistant", "attachment", "system"].includes(record.type) && typeof record.uuid === "string" && (typeof record.parentUuid === "string" || record.parentUuid === null);

/** A record is committed by its terminating newline. Every terminated line
 * parses strictly; only an unterminated final line that fails to parse is an
 * append a crash cut short, and is not part of the transcript. */
export function readTranscript(state: Pick<SessionState, "ccSessionId" | "cwd">): RecordEntry[] {
	const text = readFileSync(getSessionPath(state.ccSessionId, state.cwd, process.env.CLAUDE_CONFIG_DIR), "utf8");
	const end = text.lastIndexOf("\n") + 1;
	const records = parseJsonl(text.slice(0, end));
	if (text.slice(end).trim()) {
		try { records.push(JSON.parse(text.slice(end))); }
		catch (error) { if (!(error instanceof SyntaxError)) throw error; }
	}
	return records.filter((r) => !AUDIT.has(r.type)) as RecordEntry[];
}

/** -1 when absent: a record by its own uuid or a steer's queued_command source_uuid.
 * CC sends each block of a multi-block record (a non-streaming retry's reply) to
 * the SDK as its own message, under the record's uuid with the last 12 hex digits
 * replaced by the block index. */
function findBoundary(records: readonly RecordEntry[], uuid: string): number {
	const exact = records.findIndex((r) => r.uuid === uuid || (r.type === "attachment" && r.attachment?.type === "queued_command" && r.attachment.source_uuid === uuid));
	if (exact >= 0) return exact;
	const block = Number.parseInt(uuid.slice(24), 16);
	return records.findIndex((r) => {
		const content = (r as { message?: { content?: unknown } }).message?.content;
		return r.uuid?.startsWith(uuid.slice(0, 24)) && Array.isArray(content) && content.length > block;
	});
}

function boundaryIndex(records: readonly RecordEntry[], uuid: string | null): number {
	if (!uuid) throw new Error("Cannot resolve a null or empty session boundary");
	const index = findBoundary(records, uuid);
	if (index < 0) throw new Error(`Session boundary ${uuid} is absent from the transcript`);
	return index;
}

export function resolveCut(records: readonly RecordEntry[], uuid: string | null): { uuid: string; index: number } {
	const index = boundaryIndex(records, uuid);
	const byUuid = new Map(records.filter(chainEntry).map((r) => [r.uuid!, r]));
	const path = new Set<string>();
	let leaf = [...records].reverse().find(chainEntry);
	while (leaf?.uuid) {
		if (path.has(leaf.uuid)) throw new Error(`Cycle in session parent chain at ${leaf.uuid}`);
		path.add(leaf.uuid);
		leaf = leaf.parentUuid ? byUuid.get(leaf.parentUuid) : undefined;
	}
	let resolved = records[index].uuid!;
	if (!path.has(resolved)) throw new Error(`Cut boundary ${resolved} is not on the primary parent chain`);
	// Guards a possible latent bug (#327, shape not seen in real transcripts): a second
	// attachment on the same prompt is a sibling, not a child, so keep it in the cut. Only
	// a record on the primary chain moves the uuid the suffix links to. Attachments only;
	// an off-path `system` record there is metadata, not cut content.
	const kept = new Set([resolved]);
	let end = index;
	for (let i = index + 1; i < records.length; i++) {
		const record = records[i];
		if (record.type === "user" || record.type === "assistant" || record.attachment?.type === "queued_command") break;
		if (chainEntry(record) && record.type === "attachment" && record.parentUuid !== null && kept.has(record.parentUuid)) {
			kept.add(record.uuid!);
			end = i;
			if (path.has(record.uuid!)) resolved = record.uuid!;
		}
	}
	return { uuid: resolved, index: end };
}

/** Live result/replay order can differ from disk order. Retain all anchors
 * of the logical prefix, not just the last slot's own UUID. */
export function resolveRecordingCut(records: readonly RecordEntry[], recorded: Recording, count: number): { uuid: string; index: number } {
	validateRecording(recorded);
	if (!count || count > recorded.digests.length || !recorded.cuttable[count - 1]) throw new Error(`Invalid session cut count ${count}`);
	const retained = recorded.uuids.slice(0, count).filter((uuid): uuid is string => uuid !== null);
	const index = Math.max(...retained.map((uuid) => boundaryIndex(records, uuid)));
	const cut = resolveCut(records, records[index].uuid!);
	// A later anchor absent from the file (a torn final append) cannot be inside the cut.
	for (const uuid of recorded.uuids.slice(count)) {
		const index = uuid === null ? -1 : findBoundary(records, uuid);
		if (index >= 0 && index <= cut.index) throw new Error(`Session cut includes later pi content at ${uuid}`);
	}
	return cut;
}

/** The block CC recorded for each tool result pi still holds unchanged (its
 * digest matches an unconsumed recorded slot), keyed by pi message index.
 * Keying by message index (and matching each recorded slot's transcript record
 * UUID when available) prevents non-Anthropic per-turn tool IDs (e.g.
 * `functions.read:0` repeated across turns) or sanitized ID collisions from
 * overwriting earlier turns or resurrecting redacted tool outputs. */
export function recordedToolResults(
	records: readonly RecordEntry[],
	recordedDigests: readonly string[],
	messages: readonly PiMessage[],
	recordedUuids?: readonly (string | null)[],
): Map<number, ToolResultBlock> {
	const byRecordUuid = new Map<string, Map<string, ToolResultBlock>>();
	const occurrencesById = new Map<string, ToolResultBlock[]>();
	for (const record of records) {
		const content = record.type === "user" ? (record.message as { content?: unknown } | undefined)?.content : undefined;
		if (!Array.isArray(content)) continue;
		let perRecord: Map<string, ToolResultBlock> | undefined;
		if (typeof record.uuid === "string") {
			perRecord = byRecordUuid.get(record.uuid);
			if (!perRecord) byRecordUuid.set(record.uuid, perRecord = new Map());
		}
		for (const block of content) {
			if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
			perRecord?.set(block.tool_use_id, block);
			let list = occurrencesById.get(block.tool_use_id);
			if (!list) occurrencesById.set(block.tool_use_id, list = []);
			list.push(block);
		}
	}

	const hasAlignedUuids = Array.isArray(recordedUuids) && recordedUuids.length === recordedDigests.length;
	const consumedSlots = new Set<number>();
	const remainingDigestCounts = new Map<string, number>();
	for (const d of recordedDigests) remainingDigestCounts.set(d, (remainingDigestCounts.get(d) ?? 0) + 1);

	const ids = new Map<string, string>();
	const results = new Map<number, ToolResultBlock>();
	for (const [piIndex, message] of messages.entries()) {
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (block.type === "toolCall") sanitizeToolId(block.id, ids);
			}
			continue;
		}
		if (message.role !== "toolResult") continue;
		const id = sanitizeToolId(message.toolCallId, ids);
		const digest = digestMessage(message);
		const count = remainingDigestCounts.get(digest) ?? 0;
		if (count <= 0) continue;

		if (hasAlignedUuids) {
			let matchedBlock: ToolResultBlock | undefined;
			for (let slot = 0; slot < recordedDigests.length; slot++) {
				if (consumedSlots.has(slot) || recordedDigests[slot] !== digest) continue;
				const uuid = recordedUuids![slot];
				const candidate = uuid ? byRecordUuid.get(uuid)?.get(id) : undefined;
				if (candidate) {
					consumedSlots.add(slot);
					matchedBlock = candidate;
					break;
				}
			}
			if (matchedBlock) {
				remainingDigestCounts.set(digest, count - 1);
				results.set(piIndex, matchedBlock);
				continue;
			}
		}

		// Fallback when no UUID map was supplied (or anchor was null): only reuse
		// when `tool_use_id` occurred uniquely in `records`, preventing cross-turn bleed.
		const list = occurrencesById.get(id);
		if (list?.length === 1) {
			remainingDigestCounts.set(digest, count - 1);
			results.set(piIndex, list[0]);
		}
	}
	return results;
}

/** The suffix was emitted independently, so link its first root to the kept
 * boundary without changing sibling parents. */
export function savePrefixSession(session: Session, prefix: readonly JsonlRecord[], parentUuid: string): number {
	// A copied checkpoint can make Claude Code resume another branch and skip the suffix (#297).
	const kept = prefix.filter((record) => record.type !== "last-prompt").map((record) => ({ ...record, sessionId: session.sessionId }));
	const suffix = session.records.map((record, index) => index === 0 ? { ...record, parentUuid } : record);
	mkdirSync(dirname(session.jsonlPath), { recursive: true });
	writeFileSync(session.jsonlPath, [...kept, ...suffix].map((record) => JSON.stringify(record) + "\n").join(""), { flag: "wx" });
	return kept.length + suffix.length;
}
