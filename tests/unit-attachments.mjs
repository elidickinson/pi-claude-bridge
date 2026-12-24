#!/usr/bin/env node
// Unit tests for carrying CC attachments across a rebuild (attachments.ts).

import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession, openSession } from "cc-session-io";
import { collectCarriedAttachments, normalizeAnchors, placeCarriedAttachments } from "../src/attachments.js";

const user = (uuid, text) => ({ type: "user", uuid, message: { role: "user", content: [{ type: "text", text }] } });
const toolResultUser = (uuid) => ({
	type: "user", uuid,
	message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
});
const attach = (uuid, parentUuid, type, filename) => ({
	type: "attachment", uuid, parentUuid, attachment: { type, filename },
});

describe("collectCarriedAttachments", () => {
	it("keeps content-bearing kinds and drops the ones CC regenerates", () => {
		const carried = collectCarriedAttachments([
			user("u1", "review @a.js"),
			attach("a1", "u1", "file", "/a.js"),
			attach("a2", "u1", "skill_listing"),
			attach("a3", "u1", "task_reminder"),
			attach("a4", "u1", "edited_text_file", "/b.js"),
		]);
		// edited_text_file is deliberately not carried: the edit is already in pi's
		// history as a tool call, and it usually hangs off a tool-result record that
		// has no prompt ordinal. See diag/attachment-coverage.mjs.
		assert.deepEqual(carried.map((c) => c.attachment.filename), ["/a.js"]);
	});

	it("counts ordinals over prompts only, skipping tool-result user records", () => {
		const carried = collectCarriedAttachments([
			user("u1", "first"),
			toolResultUser("u2"),
			user("u3", "review @a.js"),
			attach("a1", "u3", "file", "/a.js"),
		]);
		assert.equal(carried[0].userOrdinal, 1);
		assert.equal(carried[0].parentText, "review @a.js");
	});

	it("ignores an attachment whose parent is not a prompt", () => {
		const carried = collectCarriedAttachments([
			user("u1", "first"),
			attach("a1", "missing-uuid", "file", "/a.js"),
		]);
		assert.equal(carried.length, 0);
	});
});

describe("placeCarriedAttachments", () => {
	const carried = [{ attachment: { type: "file", filename: "/a.js" }, userOrdinal: 1, parentText: "review @a.js" }];

	it("resolves the ordinal to an index in the array being imported", () => {
		const attachments = placeCarriedAttachments(carried, [
			{ role: "user", content: "first" },
			{ role: "assistant", content: [{ type: "text", text: "ok" }] },
			{ role: "user", content: [{ type: "text", text: "review @a.js" }] },
		]);
		assert.deepEqual(attachments, [{ afterIndex: 2, attachment: carried[0].attachment }]);
	});

	it("drops it when that prompt changed rather than guessing", () => {
		const attachments = placeCarriedAttachments(carried, [
			{ role: "user", content: "first" },
			{ role: "user", content: "something else entirely" },
		]);
		assert.deepEqual(attachments, []);
	});

	it("drops it when history no longer reaches that prompt", () => {
		const attachments = placeCarriedAttachments(carried, [{ role: "user", content: "first" }]);
		assert.deepEqual(attachments, []);
	});
});

describe("session request-audit records", () => {
	it("keeps attachments across uuid-less audit records", (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "attachment-audit-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const sessionId = randomUUID();
		const session = createSession({ sessionId, projectPath: cwd, claudeDir: cwd });
		const promptUuid = session.addUserMessage([{ type: "text", text: "review @a.js" }]);
		session.dangerousAppendRecord({ type: "api-request" });
		session.addAttachment({ type: "file", filename: "/a.js" }, { parentUuid: promptUuid });
		session.dangerousAppendRecord({ type: "api-request-shape" });
		session.addAssistantMessage([{ type: "text", text: "done" }]);
		session.dangerousAppendRecord({ type: "api-request-blob" });
		session.save();

		const reopened = openSession({ sessionId, projectPath: cwd, claudeDir: cwd });
		assert.deepEqual(collectCarriedAttachments(reopened.records), [
			{ attachment: { type: "file", filename: "/a.js" }, userOrdinal: 0, parentText: "review @a.js" },
		]);
	});
});

describe("attachments chained to other attachments", () => {
	it("inherits the ordinal up a run so the whole run keys to one prompt", () => {
		const carried = collectCarriedAttachments([
			user("u1", "first"),
			user("u2", "edit the files"),
			attach("a1", "u2", "file", "/a.js"),
			attach("a2", "a1", "edited_text_file", "/b.js"),
			attach("a3", "a2", "file", "/c.js"),
		]);
		// The uncarried kind still has to resolve, or the run breaks after it.
		assert.deepEqual(carried.map((c) => c.attachment.filename), ["/a.js", "/c.js"]);
		assert.deepEqual(carried.map((c) => c.userOrdinal), [1, 1]);
	});
});

describe("context attachments", () => {
	const contextRecord = (uuid, parentUuid, type, renderedRole, extra = {}) => ({
		type: "attachment", uuid, parentUuid, renderedRole,
		rendered: [{ content: `<system-reminder>${type}</system-reminder>` }],
		attachment: { type, ...extra },
	});

	it("are collected only with context enabled, chains resolved to the message", () => {
		const records = [
			user("u1", "hello"),
			contextRecord("a1", "u1", "environment", "system"),
			contextRecord("a2", "a1", "model", "system"),
			contextRecord("a3", "u1", "session_context", "user"),
			contextRecord("a4", "u1", "date", "system"),
			{ type: "attachment", uuid: "a5", parentUuid: "u1", attachment: { type: "credential_org" } },
			contextRecord("a6", "u1", "total_tokens_reminder", "system"),
			contextRecord("p1", "u1", "prompt_snapshot", undefined),
		];
		assert.deepEqual(collectCarriedAttachments(records), []);
		const carried = collectCarriedAttachments(records, { context: true });
		assert.deepEqual(carried.map((c) => c.attachment.type), [
			"environment", "model", "session_context", "date", "credential_org", "total_tokens_reminder",
		]);
		for (const item of carried) assert.equal(item.anchorUuid, "u1");
		assert.deepEqual(carried[0].fields, {
			rendered: [{ content: "<system-reminder>environment</system-reminder>" }],
			renderedRole: "system",
		});
		assert.equal(carried[4].fields, undefined, "no rendered fields on credential_org in the real layout");
		// An invisible assistant (thinking only) is dropped by CC on load; its
		// attachments must not anchor to it.
		const hidden = collectCarriedAttachments([
			{ type: "assistant", uuid: "a1", parentUuid: null, message: { role: "assistant", content: [{ type: "thinking", thinking: "x", signature: "s" }] } },
			contextRecord("c1", "a1", "date", "system"),
		], { context: true });
		assert.deepEqual(hidden, []);
	});

	it("normalizeAnchors walks attachment runs to the message and rejects non-anchors", () => {
		const records = [
			user("u1", "hello"),
			contextRecord("a1", "u1", "environment", "system"),
			contextRecord("a2", "a1", "model", "system"),
			{ type: "attachment", uuid: "q1", parentUuid: "u1", attachment: { type: "queued_command", source_uuid: "u1" } },
			{ type: "attachment", uuid: "orphan", parentUuid: null, attachment: { type: "file", filename: "x" } },
		];
		assert.deepEqual(normalizeAnchors(records, ["u1", "a2", "q1", "missing", null]), ["u1", "u1", null, null, null]);
	});

	it("normalizeAnchors resolves block-variant anchors and rejects invisible assistants", () => {
		const base = "aaaaaaaa-aaaa-aaaa-aaaa";
		const blockUuid = `${base}000000000001`;
		const records = [
			{ type: "assistant", uuid: "a1", parentUuid: null, message: { role: "assistant", content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] } },
			{ type: "assistant", uuid: "hidden", parentUuid: "a1", message: { role: "assistant", content: [{ type: "thinking", thinking: "x", signature: "s" }] } },
			user("u1", "hello"),
			contextRecord("c1", "u1", "date", "system"),
		];
		// `a1` is stored under its own uuid; `blockUuid` addresses its second block
		// only if the record's uuid prefix matches. Use a record whose uuid is `base000000000000`.
		records[0].uuid = `${base}000000000000`;
		assert.deepEqual(normalizeAnchors(records, [`${base}000000000000`, blockUuid, "hidden"]), [`${base}000000000000`, `${base}000000000000`, null]);
	});

	it("place by anchor through the repaired message index, one unambiguous target", () => {
		const carried = [
			{ attachment: { type: "environment" }, anchorUuid: "u1", fields: { rendered: [], renderedRole: "system" } },
			{ attachment: { type: "total_tokens_reminder" }, anchorUuid: "a1" },
			{ attachment: { type: "date" }, anchorUuid: "gone" },
		];
		const messages = [
			{ role: "user", content: "hello" },
			{ role: "assistant", content: [{ type: "text", text: "hi" }] },
		];
		const anchors = ["u1", "a1"];
		const placed = placeCarriedAttachments(carried, messages, { anchors, piToMessage: new Map([[0, 0], [1, 1]]) });
		assert.deepEqual(placed, [
			{ afterIndex: 0, attachment: carried[0].attachment, fields: carried[0].fields },
			{ afterIndex: 1, attachment: carried[1].attachment },
		]);
		// Two pi slots sharing one old message are ambiguous -> dropped.
		assert.deepEqual(placeCarriedAttachments(carried.slice(0, 1), messages, { anchors: ["u1", "u1"], piToMessage: new Map([[0, 0], [1, 1]]) }), []);
		// No anchors passed -> context attachments drop, @file behavior stays.
		assert.deepEqual(placeCarriedAttachments(carried, messages), []);
	});
});
