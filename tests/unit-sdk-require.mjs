import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sdkRequire } from "../src/cc-child.js";

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "bridge-sdk-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const bridge = join(root, "node_modules", "pi-claude-bridge");
	const url = pathToFileURL(join(bridge, "src", "cc-child.ts")).href;
	return { root, bridge, url };
}

// A manifest without an entry point reproduces the compiled host's resolution
// failure. Only a require rooted at this SDK can find its private binary.
function installSdk(parent) {
	const sdk = join(parent, "node_modules", "@anthropic-ai", "claude-agent-sdk");
	const platform = join(sdk, "node_modules", "platform-package");
	mkdirSync(platform, { recursive: true });
	writeFileSync(join(sdk, "package.json"), "{}");
	const binary = join(platform, "claude");
	writeFileSync(binary, "");
	return realpathSync(binary);
}

it("finds the platform binary beside a hoisted SDK when entry lookup fails", (t) => {
	const { root, url } = fixture(t);
	const binary = installSdk(root);
	assert.equal(realpathSync(sdkRequire(url).resolve("platform-package/claude")), binary);
});

it("prefers the bridge's nested SDK over a hoisted copy", (t) => {
	const { root, bridge, url } = fixture(t);
	installSdk(root);
	const binary = installSdk(bridge);
	assert.equal(realpathSync(sdkRequire(url).resolve("platform-package/claude")), binary);
});

it("keeps the original resolution error when the SDK is absent", (t) => {
	const { url } = fixture(t);
	assert.throws(() => sdkRequire(url), { code: "MODULE_NOT_FOUND", message: /@anthropic-ai\/claude-agent-sdk/ });
});
