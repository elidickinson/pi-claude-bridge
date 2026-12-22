// Carrying Claude Code's own attachments across a session rebuild.
//
// CC expands an `@file` mention itself — pi passes `@` through untouched — and
// writes the expansion as a `type: "attachment"` record in its session file. pi
// never sees it, so rebuilding a session from pi's history drops the file while
// keeping the prompt text that referred to it: the model silently loses
// something it was reasoning about, with nothing logged.
//
// On CC 2.1.263+ it also stores its per-session context as attachment records
// (`environment`, `model`, `session_context`, `date`, `credential_org`,
// `total_tokens_reminder`). CC sends each record's stored `rendered` text with
// its `renderedRole`, and does not re-inject context that is already present,
// so carrying those records across a rebuild is what keeps the cached prefix
// intact. They describe the old prompt (model name, cwd, account context), so
// they are carried only when the imported messages still match the old
// transcript: same model, system prompt and cwd.
//
// Extracted from index.ts so tests can import it without activating the extension.

import type { JsonlRecord, ImportAttachment } from "cc-session-io";
import { messageContentToText, visibleReply } from "./convert.js";

// `@file` expansions are the one thing pi genuinely never sees, so a rebuild is
// the only chance to keep them.
//
// `edited_text_file` is deliberately excluded even though it also carries file
// content. CC writes one after editing a file, and the edit itself is already in
// pi's history as a tool call and its result, so the attachment duplicates context
// the rebuild reproduces anyway. It also usually hangs off a *tool result* record
// rather than a prompt, which has no position in the ordinal scheme below — on
// real sessions that left 81 of them unresolvable (see
// diag/attachment-coverage.mjs). Half-carrying a kind is worse than not claiming
// it: the ones that slipped through would be an arbitrary subset.
//
// Everything else CC rewrites every turn (`skill_listing`, `task_reminder`,
// `agent_listing_delta`, `mcp_instructions_delta`, …) and loses nothing.
const CONTENT_BEARING = new Set(["file"]);

const CONTEXT_BEARING = new Set([
	"environment",
	"model",
	"session_context",
	"date",
	// A stale one after an account switch is harmless: CC appends a new one when the org changes.
	"credential_org",
	"total_tokens_reminder",
]);

// Top-level fields CC sends instead of re-rendering the attachment payload.
// `rendered` is the text on the wire and `renderedRole` its role.
const CARRIED_RECORD_FIELDS = [
	"rendered",
	"renderedRole",
	"renderedInHumanTurn",
	"renderedBesideToolResult",
] as const;

export type CarriedAttachment = {
	attachment: { type: string; [key: string]: unknown };
	/** `file`: position of the parent among the session's text-bearing user records. */
	userOrdinal?: number;
	/** `file`: that record's text, to verify the ordinal still points at the same turn. */
	parentText?: string;
	/** Context kinds: uuid of the CC message record the attachment chains to. */
	anchorUuid?: string;
	/** Top-level record fields CC renders from (`rendered`, `renderedRole`, ...). */
	fields?: Record<string, unknown>;
};

export type PlacedAttachment = ImportAttachment & { fields?: Record<string, unknown> };

type Rec = Record<string, unknown>;

/** A user record holding a prompt, as opposed to one holding tool results. */
function userPromptText(record: Rec): string | undefined {
	if (record.type !== "user") return undefined;
	const content = (record.message as Rec | undefined)?.content;
	if (Array.isArray(content) && content.some((b) => (b as Rec)?.type === "tool_result")) return undefined;
	const text = messageContentToText(content as never);
	return text ? text : undefined;
}

function renderedFields(record: Rec): Record<string, unknown> | undefined {
	const fields: Record<string, unknown> = {};
	for (const key of CARRIED_RECORD_FIELDS) if (record[key] !== undefined) fields[key] = record[key];
	return Object.keys(fields).length ? fields : undefined;
}

/**
 * Content-bearing attachments in a session.
 *
 * `file` attachments are tagged with where their parent sits among the
 * text-bearing user records. The ordinal is the mapping key rather than the
 * record index: a rebuild does not reproduce the old record list one-for-one —
 * `importMessages` splits a message carrying tool results into two records, and
 * CC appends records of its own — but the sequence of user prompts is the same
 * conversation either way.
 *
 * Context attachments (`context: true`) are tagged with the uuid of the CC
 * message record their parent chain lands on, so importHistory can map them
 * through the recorded slot anchors.
 */
export function collectCarriedAttachments(records: readonly JsonlRecord[], opts: { context?: boolean } = {}): CarriedAttachment[] {
	const byUuid = new Map<string, Rec>();
	const ordinalOf = new Map<string, number>();
	const textOf = new Map<string, string>();
	let ordinal = 0;
	for (const raw of records) {
		const record = raw as Rec;
		if (typeof record.uuid === "string") byUuid.set(record.uuid, record);
		const prompt = userPromptText(record);
		if (prompt !== undefined) {
			ordinalOf.set(record.uuid as string, ordinal++);
			textOf.set(record.uuid as string, prompt);
		}
	}

	const carried: CarriedAttachment[] = [];
	for (const raw of records) {
		const record = raw as Rec;
		if (record.type !== "attachment") continue;
		const attachment = record.attachment as { type: string; [key: string]: unknown } | undefined;
		if (!attachment) continue;
		const isFile = CONTENT_BEARING.has(attachment.type);
		const isContext = opts.context === true && CONTEXT_BEARING.has(attachment.type);
		if (!isFile && !isContext) continue;
		const fields = renderedFields(record);
		// Attachments chain to each other — a run of them hangs off one message.
		// Walk the chain to the message it belongs to.
		let parent = record.parentUuid as string | null | undefined;
		const seen = new Set<string>();
		while (parent != null) {
			const parentRecord = byUuid.get(parent);
			if (!parentRecord) break;
			if (parentRecord.type === "attachment") {
				if (seen.has(parent)) break;
				seen.add(parent);
				parent = parentRecord.parentUuid as string | null | undefined;
				continue;
			}
			if (isFile) {
				const inherited = ordinalOf.get(parent);
				if (inherited === undefined) break;
				carried.push({ attachment, userOrdinal: inherited, parentText: textOf.get(parent)!, ...(fields ? { fields } : {}) });
			} else if (parentRecord.type === "user" || parentRecord.type === "assistant") {
				// CC drops an assistant record with no visible block on load; anchoring
				// context after one would leave it dangling.
				if (parentRecord.type === "assistant") {
					const content = (parentRecord.message as Rec | undefined)?.content;
					if (!(Array.isArray(content) && visibleReply(content as { type: string; text?: string }[]))) break;
				}
				carried.push({ attachment, anchorUuid: parent, ...(fields ? { fields } : {}) });
			}
			break;
		}
	}
	return carried;
}

/**
 * Resolve each recorded slot anchor to the CC message record it stands for.
 * importHistory records the last record emitted for a pi message, which can be
 * an attachment placed after it; live recordings name the message itself.
 * Null for anchors that do not resolve to a plain message (missing records,
 * steers' queued_command records), so their attachments are dropped.
 */
export function normalizeAnchors(records: readonly JsonlRecord[], uuids: readonly (string | null)[]): (string | null)[] {
	const byUuid = new Map<string, Rec>();
	for (const raw of records) {
		const record = raw as Rec;
		if (typeof record.uuid === "string") byUuid.set(record.uuid, record);
	}
	// A retry's multi-block record is addressed under its uuid with the last 12
	// hex digits replaced by the block index. Same lookup as findBoundary in
	// session-transcript, except it does not match a steer's queued_command by
	// source_uuid: a record with the uuid itself is preferred here.
	const byBlock = (uuid: string): Rec | undefined => {
		const block = Number.parseInt(uuid.slice(24), 16);
		if (Number.isNaN(block)) return undefined;
		return records.find((raw) => {
			const record = raw as Rec;
			const content = (record.message as Rec | undefined)?.content;
			return typeof record.uuid === "string" && record.uuid.startsWith(uuid.slice(0, 24)) && Array.isArray(content) && content.length > block;
		}) as Rec | undefined;
	};
	return uuids.map((uuid) => {
		if (!uuid) return null;
		const seen = new Set<string>();
		let record = byUuid.get(uuid) ?? byBlock(uuid);
		while (record?.type === "attachment") {
			if ((record.attachment as Rec | undefined)?.type === "queued_command") return null;
			if (seen.has(record.uuid as string)) return null;
			seen.add(record.uuid as string);
			record = record.parentUuid ? byUuid.get(record.parentUuid as string) : undefined;
		}
		if (record?.type === "assistant") {
			const content = (record.message as Rec | undefined)?.content;
			if (!(Array.isArray(content) && visibleReply(content as { type: string; text?: string }[]))) return null;
		}
		return record && (record.type === "user" || record.type === "assistant") ? (record.uuid as string) : null;
	});
}

export type PlacementOptions = {
	/** Pi message index -> normalized old CC message uuid (null when not carried). */
	anchors?: readonly (string | null)[];
	/** Pi message index -> index in `messages` (the array about to be imported). */
	piToMessage?: ReadonlyMap<number, number>;
};

/**
 * Resolve each carried attachment to a position in the array about to be
 * imported — the messages *after* conversion and repair, since that is the index
 * space importHistory writes from.
 *
 * Deliberately conservative: attaching content to the wrong turn tells the model
 * it saw something at a point it did not, which is worse than the loss this
 * exists to prevent. So an `@file` ordinal has to land on a prompt whose text
 * still matches, and a context attachment has to resolve to exactly one imported
 * message through the recorded anchors; any disagreement is dropped rather than
 * approximated.
 */
export function placeCarriedAttachments(
	carried: readonly CarriedAttachment[],
	messages: readonly { role: string; content: unknown }[],
	options: PlacementOptions = {},
): PlacedAttachment[] {
	const prompts: { index: number; text: string }[] = [];
	messages.forEach((msg, index) => {
		if (msg.role !== "user") return;
		if (Array.isArray(msg.content) && msg.content.some((b) => (b as Rec)?.type === "tool_result")) return;
		const text = messageContentToText(msg.content as never);
		if (text) prompts.push({ index, text });
	});

	const byAnchor = new Map<string, number[]>();
	(options.anchors ?? []).forEach((anchor, piIndex) => {
		if (!anchor) return;
		byAnchor.set(anchor, [...(byAnchor.get(anchor) ?? []), piIndex]);
	});
	const piToMessage = options.piToMessage ?? new Map((options.anchors ?? []).map((_, index) => [index, index]));

	const attachments: PlacedAttachment[] = [];
	for (const item of carried) {
		const fields = item.fields ? { fields: item.fields } : {};
		if (item.anchorUuid) {
			const indexes = byAnchor.get(item.anchorUuid);
			if (!indexes?.length) continue;
			const targets = new Set<number>();
			let ok = true;
			for (const piIndex of indexes) {
				const messageIndex = piToMessage.get(piIndex);
				if (messageIndex === undefined) {
					ok = false;
					break;
				}
				targets.add(messageIndex);
			}
			if (!ok || targets.size !== 1) continue;
			attachments.push({ afterIndex: [...targets][0], attachment: item.attachment, ...fields });
			continue;
		}
		const candidate = item.userOrdinal === undefined ? undefined : prompts[item.userOrdinal];
		if (!candidate || candidate.text !== item.parentText) continue;
		attachments.push({ afterIndex: candidate.index, attachment: item.attachment, ...fields });
	}
	return attachments;
}
