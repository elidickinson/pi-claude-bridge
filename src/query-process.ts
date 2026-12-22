// The SDK iterator can settle before Claude Code finishes flushing its file.
// Use the documented custom-spawn hook to observe the real child's exit without
// wedging if a user hook spawns a background grandchild inheriting stdout/stderr,
// if spawn fails asynchronously (ENOENT), or if the child ignores SIGTERM.
import { spawn } from "node:child_process";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";

const DEFAULT_PIPE_DRAIN_MS = 200;
const DEFAULT_SIGKILL_DELAY_MS = 3000;

export interface QueryProcessTimers {
	pipeDrainMs?: number;
	sigkillDelayMs?: number;
}

export class QueryProcess {
	private started = false;
	private child: SpawnedProcess | undefined;
	private closed = false;
	private settled = false;
	private drainTimer: ReturnType<typeof setTimeout> | undefined;
	private killTimer: ReturnType<typeof setTimeout> | undefined;
	private resolveExit!: () => void;
	readonly exited = new Promise<void>((resolve) => {
		this.resolveExit = () => {
			if (this.settled) return;
			this.settled = true;
			if (this.drainTimer) {
				clearTimeout(this.drainTimer);
				this.drainTimer = undefined;
			}
			if (this.killTimer) {
				clearTimeout(this.killTimer);
				this.killTimer = undefined;
			}
			resolve();
		};
	});
	constructor(private stderr?: (data: string) => void, private timers: QueryProcessTimers = {}) {}
	spawn = (options: SpawnOptions): SpawnedProcess => {
		if (this.closed || this.started) throw new Error("Query process spawned after close or more than once");
		const child = spawn(options.command, options.args, {
			cwd: options.cwd, env: options.env, signal: options.signal,
			stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
		});
		// Only a returned child can close; a synchronous spawn failure leaves none.
		this.started = true;
		this.child = child;
		child.stderr?.on("data", (data: Buffer) => this.stderr?.(data.toString()));
		child.on("error", () => this.resolveExit());
		child.once("exit", () => {
			const drainMs = this.timers.pipeDrainMs ?? DEFAULT_PIPE_DRAIN_MS;
			this.drainTimer = setTimeout(() => {
				this.drainTimer = undefined;
				(child as { stdin?: { destroy?: () => void } }).stdin?.destroy?.();
				(child as { stdout?: { destroy?: () => void } }).stdout?.destroy?.();
				(child as { stderr?: { destroy?: () => void } }).stderr?.destroy?.();
				this.resolveExit();
			}, drainMs);
			this.drainTimer.unref?.();
		});
		child.once("close", () => this.resolveExit());
		return child;
	};
	/** A query constructor can throw after spawning, before returning a handle. */
	terminate(): void {
		this.close();
		const child = this.child as (SpawnedProcess & { exitCode?: number | null; signalCode?: string | null }) | undefined;
		if (child && child.exitCode == null && child.signalCode == null && !child.killed) {
			try { child.kill("SIGTERM"); } catch {}
		}
		this.armSigkillFallback();
	}
	/** Called only after closing the SDK query, which forbids a deferred spawn. */
	close(): void {
		this.closed = true;
		if (!this.started) {
			this.resolveExit();
			return;
		}
		this.armSigkillFallback();
	}
	private armSigkillFallback(): void {
		const child = this.child as (SpawnedProcess & { exitCode?: number | null; signalCode?: string | null }) | undefined;
		if (!child || this.settled || this.killTimer || child.exitCode != null || child.signalCode != null) return;
		const delayMs = this.timers.sigkillDelayMs ?? DEFAULT_SIGKILL_DELAY_MS;
		this.killTimer = setTimeout(() => {
			this.killTimer = undefined;
			if (this.settled || child.exitCode != null || child.signalCode != null) return;
			try { child.kill("SIGKILL"); } catch {}
		}, delayMs);
		this.killTimer.unref?.();
	}
}
