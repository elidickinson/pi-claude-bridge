// Claude Code reports plan usage as SDK rate_limit_event messages, not HTTP
// headers. Rebuilding the unified headers it can supply lets pi's
// after_provider_response consumers read the bridge like the built-in provider.

import type { ProviderResponse } from "@earendil-works/pi-ai";

const HEADER_PREFIX = "anthropic-ratelimit-unified";
const HTTP_OK = 200;

/** Claude Code's own window-name → header-abbreviation table. */
const WINDOW_ABBREVIATIONS: Readonly<Record<string, string>> = {
	five_hour: "5h",
	seven_day: "7d",
	seven_day_overage_included: "7d_oi",
	overage: "overage",
};

type UsageWindow = { utilization?: number; resetsAt?: number };

export type RateLimitInfo = {
	status?: string;
	resetsAt?: number;
	rateLimitType?: string;
	utilization?: number;
	overageStatus?: string;
	overageResetsAt?: number;
	unifiedWindows?: Record<string, UsageWindow | undefined>;
};

export type RateLimitRejection = Pick<RateLimitInfo, "rateLimitType" | "resetsAt">;

// Claude Code's own auto-continue skips resets further out and resumes 30-90 s after one.
export const USAGE_RESET_MAX_WAIT_MS = 24 * 60 * 60 * 1000;
export const USAGE_RESET_WAITS = 3;
const USAGE_RESET_MIN_DELAY_MS = 30_000;
const USAGE_RESET_JITTER_MS = 60_000;
// Re-check wall clock in slices so laptop sleep does not stall a wait past the reset.
const SLEEP_SLICE_MS = 60_000;

export function usageResetResumeAt(
	rejection: RateLimitRejection | undefined,
	now = Date.now(),
	random = Math.random,
): number | undefined {
	const resetsAt = rejection?.resetsAt;
	if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) return undefined;
	const resetMs = resetsAt * 1000;
	if (resetMs - now > USAGE_RESET_MAX_WAIT_MS) return undefined;
	return Math.max(resetMs, now) + USAGE_RESET_MIN_DELAY_MS + Math.floor(random() * USAGE_RESET_JITTER_MS);
}

export function sleepUntil(targetMs: number, signal: AbortSignal | undefined): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	if (targetMs <= Date.now()) return Promise.resolve(true);
	return new Promise((resolve) => {
		let timer: ReturnType<typeof setTimeout>;
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		const schedule = () => {
			const remaining = targetMs - Date.now();
			if (remaining <= 0) {
				signal?.removeEventListener("abort", onAbort);
				resolve(true);
				return;
			}
			timer = setTimeout(schedule, Math.min(remaining, SLEEP_SLICE_MS));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		schedule();
	});
}

/** Always 200: a "rejected" status can still be served from overage, so only the status header says so. */
export function rateLimitResponse(info: RateLimitInfo): ProviderResponse {
	const headers: Record<string, string> = {};
	const set = (name: string, value: string | number | undefined) => {
		if (value !== undefined) headers[`${HEADER_PREFIX}-${name}`] = String(value);
	};

	set("status", info.status);
	set("reset", info.resetsAt);
	set("representative-claim", info.rateLimitType);
	set("overage-status", info.overageStatus);

	// unifiedWindows never includes overage, and a warning Claude Code keeps after
	// losing the window readings arrives without it; the event's own window fills in.
	const windows = { ...info.unifiedWindows };
	const { rateLimitType, utilization } = info;
	if (rateLimitType && Object.hasOwn(WINDOW_ABBREVIATIONS, rateLimitType) && utilization !== undefined) {
		windows[rateLimitType] ??= { utilization, resetsAt: info.resetsAt };
	}
	for (const [name, window] of Object.entries(windows)) {
		const abbreviation = WINDOW_ABBREVIATIONS[name] ?? name;
		set(`${abbreviation}-utilization`, window?.utilization);
		set(`${abbreviation}-reset`, window?.resetsAt);
	}
	// After the windows, so an explicit overage reset wins over the event's generic one.
	set("overage-reset", info.overageResetsAt);

	return { status: HTTP_OK, headers };
}
