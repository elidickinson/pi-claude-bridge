// CC's loader recovers parallel siblings by API message id and tool-use id,
// not just parentUuid (2.1.308: bDt -> Zuo). Keep the physical prefix, including
// siblings, snapshots and attachments; bridge changes always mint a fresh file.
import { getSessionPath, parseJsonl, type JsonlRecord, type Session, type ToolResultBlock } from "cc-session-io";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Message as PiMessage } from "@earendil-works/pi-ai";
import { sanitizeToolId, visibleReply } from "./convert.js";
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

/** An assistant record CC drops on load. */
function hidden(record: RecordEntry): boolean {
	const content = (record as { message?: { content?: unknown } }).message?.content;
	return record.type === "assistant" && !(Array.isArray(content) && visibleReply(content));
}

/** Whether the record an anchor names is gone from the file, one CC drops on
 *  load, or kept. Reuse and resume judge the record itself, so the caller
 *  rebuilds unless it is visible. */
function anchorState(records: readonly RecordEntry[], uuid: string | null): "absent" | "hidden" | "visible" {
	const index = uuid ? findBoundary(records, uuid) : -1;
	return index < 0 ? "absent" : hidden(records[index]) ? "hidden" : "visible";
}

/** anchorState without parsing the whole transcript: read only the anchor's
 *  line when it is a record uuid, else fall back to block-index lookup. */
export function anchorStateAt(state: Pick<SessionState, "ccSessionId" | "cwd">, uuid: string | null): "absent" | "hidden" | "visible" {
	if (!uuid) return "absent";
	const text = readFileSync(getSessionPath(state.ccSessionId, state.cwd, process.env.CLAUDE_CONFIG_DIR), "utf8");
	const needle = `"uuid":"${uuid}"`;
	for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
		const start = text.lastIndexOf("\n", at) + 1;
		const end = text.indexOf("\n", at);
		try {
			const record = JSON.parse(text.slice(start, end < 0 ? undefined : end)) as RecordEntry;
			if (record.uuid === uuid && !AUDIT.has(record.type)) return hidden(record) ? "hidden" : "visible";
		} catch (error) { if (!(error instanceof SyntaxError)) throw error; } // a torn final line
	}
	return anchorState(readTranscript(state), uuid);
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
 * of the logical prefix, not just the last slot's own UUID. Undefined when the
 * cut would name a record CC drops on load: the caller must rebuild. */
export function resolveRecordingCut(records: readonly RecordEntry[], recorded: Recording, count: number): { uuid: string; index: number } | undefined {
	validateRecording(recorded);
	if (!count || count > recorded.digests.length || !recorded.cuttable[count - 1]) throw new Error(`Invalid session cut count ${count}`);
	// An anchor can name a record CC dropped when it wrote this file (#311). An
	// earlier one cannot be inside the cut, and a missing cut record means the
	// file CC would load no longer holds the prefix: rebuild.
	const retained = recorded.uuids.slice(0, count - 1).filter((uuid): uuid is string => uuid !== null);
	const cutIndex = findBoundary(records, recorded.uuids[count - 1]);
	if (cutIndex < 0) return undefined;
	const index = Math.max(cutIndex, ...retained.map((uuid) => findBoundary(records, uuid)));
	if (hidden(records[index])) return undefined;
	const cut = resolveCut(records, records[index].uuid!);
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

/** cc-session-io stamps its records `cli`, the label of a session typed in the
 * terminal, so Claude Code's /resume lists every file the bridge writes. Use the
 * SDK's own label: these records come from a program. */
export function labelAsSdk(records: readonly JsonlRecord[]): void {
	for (const record of records as readonly { entrypoint?: string }[]) if (record.entrypoint === "cli") record.entrypoint = "sdk-ts";
}

/** The suffix was emitted independently, so link its first root to the kept
 * boundary without changing sibling parents. */
export function savePrefixSession(session: Session, prefix: readonly JsonlRecord[], parentUuid: string): number {
	// A copied checkpoint can make Claude Code resume another branch and skip the suffix (#297).
	const kept = prefix.filter((record) => record.type !== "last-prompt").map((record) => ({ ...record, sessionId: session.sessionId }));
	const suffix = session.records.map((record, index) => index === 0 ? { ...record, parentUuid } : record);
	labelAsSdk(kept); // a file from an older bridge still says `cli`
	labelAsSdk(suffix);
	mkdirSync(dirname(session.jsonlPath), { recursive: true });
	writeFileSync(session.jsonlPath, [...kept, ...suffix].map((record) => JSON.stringify(record) + "\n").join(""), { flag: "wx" });
	return kept.length + suffix.length;
}
