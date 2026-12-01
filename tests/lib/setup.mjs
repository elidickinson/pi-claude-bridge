/**
 * Unit-suite preload: isolate tests from the developer's real HOME/pi/claude state.
 *
 * Must run before test files import src modules — src/log-paths.ts resolves
 * paths lazily now, but keep the preload so tests never touch real HOME state
 * even when they forget to swap env themselves.
 *
 * Wiring this as `node --import ./tests/lib/setup.mjs` guarantees it runs first
 * in every test child process. tests/unit-debug-path.mjs asserts it took effect.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "claude-bridge-test-log-"));
process.env.HOME = root;
process.env.USERPROFILE = root;
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
process.env.PI_CODING_AGENT_SESSION_DIR = join(root, "sessions");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CLAUDE_BRIDGE_DEBUG_PATH = join(root, "claude-bridge.log");
delete process.env.CLAUDE_BRIDGE_RECORD_STREAM;
// Tests that run real Claude Code against a local stub set their own key and base URL;
// the developer's backend and auth overrides would take precedence over those.
for (const key of ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) delete process.env[key];
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
