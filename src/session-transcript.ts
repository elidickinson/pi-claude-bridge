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

function primaryParentChain(records: readonly RecordEntry[]): { byUuid: Map<string, RecordEntry>; path: Set<string> } {
	const byUuid = new Map(records.filter(chainEntry).map((r) => [r.uuid!, r]));
	const path = new Set<string>();
	// Detached `parentUuid: null` system records (such as api_error notices appended
	// at EOF) do not extend the conversation graph; skip them when picking the chain leaf.
	let leaf = [...records].reverse().find((r) => chainEntry(r) && !(r.type === "system" && r.parentUuid === null))
		?? [...records].reverse().find(chainEntry);
	while (leaf?.uuid) {
		if (path.has(leaf.uuid)) throw new Error(`Cycle in session parent chain at ${leaf.uuid}`);
		path.add(leaf.uuid);
		leaf = leaf.parentUuid ? byUuid.get(leaf.parentUuid) : undefined;
	}
	return { byUuid, path };
}

function advanceThroughAttachments(
	records: readonly RecordEntry[],
	startAfter: number,
	initialResolved: string,
	path: ReadonlySet<string>,
	retainedUuids: Set<string>,
): { uuid: string; index: number } {
	let resolved = initialResolved;
	let end = startAfter;
	for (let i = startAfter + 1; i < records.length; i++) {
		const record = records[i];
		if (record.type === "user" || record.type === "assistant" || record.attachment?.type === "queued_command") break;
		if (chainEntry(record) && path.has(record.uuid!) && (record.parentUuid === resolved || (typeof record.parentUuid === "string" && retainedUuids.has(record.parentUuid)))) {
			resolved = record.uuid!;
			retainedUuids.add(resolved);
			end = i;
		} else if (record.type === "attachment" && typeof record.parentUuid === "string" && retainedUuids.has(record.parentUuid)) {
			// Retain sibling attachments (e.g. an @file attachment sharing its prompt's
			// parentUuid with an earlier skill_listing) while keeping `resolved` on `path`.
			if (typeof record.uuid === "string") retainedUuids.add(record.uuid);
			end = i;
		}
	}
	return { uuid: resolved, index: end };
}

function connectsToPrimaryChain(
	record: RecordEntry,
	path: ReadonlySet<string>,
	prefixByUuid: ReadonlyMap<string, RecordEntry>,
): boolean {
	const seen = new Set<string>();
	let cur: RecordEntry | undefined = record;
	while (cur?.uuid) {
		if (path.has(cur.uuid)) return true;
		if (seen.has(cur.uuid)) return false;
		seen.add(cur.uuid);
		cur = cur.parentUuid ? prefixByUuid.get(cur.parentUuid) : undefined;
	}
	return false;
}

export function resolveCut(records: readonly RecordEntry[], uuid: string | null): { uuid: string; index: number } {
	const index = boundaryIndex(records, uuid);
	const { path } = primaryParentChain(records);
	const resolved = records[index].uuid!;
	if (!path.has(resolved)) throw new Error(`Cut boundary ${resolved} is not on the primary parent chain`);
	return advanceThroughAttachments(records, index, resolved, path, new Set([resolved]));
}

/** Live result/replay order can differ from disk order, and parallel tool-result
 * records can fan out from the same assistant `parentUuid` while a subsequent
 * attachment or turn chains off an earlier sibling rather than the physically last one.
 * Retain all anchors of the logical prefix and link the cut to the furthest primary-chain
 * record covering that prefix. */
export function resolveRecordingCut(records: readonly RecordEntry[], recorded: Recording, count: number): { uuid: string; index: number } {
	validateRecording(recorded);
	if (!count || count > recorded.digests.length || !recorded.cuttable[count - 1]) throw new Error(`Invalid session cut count ${count}`);
	const retained = recorded.uuids.slice(0, count).filter((uuid): uuid is string => uuid !== null);
	const indices = retained.map((uuid) => boundaryIndex(records, uuid));
	const maxIndex = Math.max(...indices);
	const { path } = primaryParentChain(records);
	const maxUuid = records[maxIndex].uuid!;
	let cut: { uuid: string; index: number };
	if (path.has(maxUuid)) {
		cut = resolveCut(records, maxUuid);
	} else {
		const prefixEntries = records.slice(0, maxIndex + 1).filter(chainEntry);
		const prefixByUuid = new Map(prefixEntries.map((r) => [r.uuid!, r]));
		for (const idx of indices) {
			const entry = records[idx];
			if (!chainEntry(entry) || !connectsToPrimaryChain(entry, path, prefixByUuid)) {
				throw new Error(`Cut boundary ${entry.uuid ?? "unknown"} is not on the primary parent chain`);
			}
		}
		let primaryUuid: string | undefined;
		for (let k = maxIndex; k >= 0; k--) {
			if (chainEntry(records[k]) && path.has(records[k].uuid!)) {
				primaryUuid = records[k].uuid!;
				break;
			}
		}
		if (!primaryUuid) throw new Error(`Cut boundary ${maxUuid} is not on the primary parent chain`);
		const retainedUuids = new Set(prefixEntries.map((r) => r.uuid!));
		cut = advanceThroughAttachments(records, maxIndex, primaryUuid, path, retainedUuids);
	}
	// A later anchor absent from the file (a torn final append) cannot be inside the cut.
	for (const uuid of recorded.uuids.slice(count)) {
		const index = uuid === null ? -1 : findBoundary(records, uuid);
		if (index >= 0 && index <= cut.index) throw new Error(`Session cut includes later pi content at ${uuid}`);
	}
	return cut;
}

/** The block CC recorded for each tool result pi still holds unchanged (its
 * digest is in the old recording), by pi tool call id. CC sends oversized
 * output as a notice naming a saved file and an image with a block naming its
 * saved path, while pi holds the full output: a rewrite from pi's form would
 * send the model content it never saw. CC's key order also differs from ours. */
export function recordedToolResults(records: readonly RecordEntry[], recordedDigests: readonly string[], messages: readonly PiMessage[]): Map<string, ToolResultBlock> {
	const byId = new Map<string, ToolResultBlock>();
	for (const record of records) {
		const content = record.type === "user" ? (record.message as { content?: unknown } | undefined)?.content : undefined;
		if (!Array.isArray(content)) continue;
		for (const block of content) if (block?.type === "tool_result") byId.set(block.tool_use_id, block);
	}
	const unchanged = new Set(recordedDigests);
	const ids = new Map<string, string>();
	const results = new Map<string, ToolResultBlock>();
	for (const message of messages) {
		if (message.role !== "toolResult" || !unchanged.has(digestMessage(message))) continue;
		const id = sanitizeToolId(message.toolCallId, ids);
		if (byId.has(id)) results.set(message.toolCallId, byId.get(id)!);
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
