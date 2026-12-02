import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const PROGRESS_REMINDER_CUSTOM_TYPE = "pigy-progress-reminder";

export type ProgressScope = "gemini" | "all" | "custom" | "off";

export const PROGRESS_SYSTEM_RULE = [
	"# Progress Updates",
	"- The user cannot see internal reasoning or raw tool outputs. Keep simple 1-2 step lookups silent.",
	"- For multi-step debugging, edits, or long-running commands, include a brief 1-sentence progress note alongside your first tool call and at key milestones; never reply with text only when a tool call is still needed.",
].join("\n");

export interface ModelIdentity {
	api?: string;
	provider?: string;
	id?: string;
	model?: string;
	thinkingLevel?: string;
}

export interface ProgressReminderConfig {
	scope: ProgressScope;
	minSilentTurns: number;
	minSilentSeconds: number;
	maxRemindersPerStreak: number;
	/** Substring patterns matched when scope === "custom" (config `models` or env `PIGY_PROGRESS_MODELS`). */
	modelPatterns?: string[];
	/** Optional thinking levels to restrict to (config `thinkingLevels` or env `PIGY_PROGRESS_THINKING_LEVELS`). */
	thinkingLevels?: string[];
	/** System prompt rule appended on matching models (customizable via config `systemRule`). */
	systemRule: string;
	reminderText: string;
}

export interface StoredProgressConfig {
	scope?: ProgressScope;
	models?: string[];
	thinkingLevels?: string[];
	minSilentTurns?: number;
	minSilentSeconds?: number;
	maxRemindersPerStreak?: number;
	systemRule?: string;
	reminderText?: string;
}

export const DEFAULT_PROGRESS_CONFIG: ProgressReminderConfig = {
	scope: "gemini",
	minSilentTurns: 5,
	minSilentSeconds: 60,
	maxRemindersPerStreak: 1,
	systemRule: PROGRESS_SYSTEM_RULE,
	reminderText:
		"[progress reminder] You have run multiple silent tool turns in a row. On your next turn, include a brief 1-sentence progress update alongside your tool call (what is done and what is next), without stopping tool execution.",
};

export function normalizeScope(raw: unknown): ProgressScope | undefined {
	if (typeof raw !== "string") return undefined;
	const v = raw.trim().toLowerCase();
	if (v === "gemini" || v === "all" || v === "custom" || v === "off") return v;
	if (v === "*" || v === "global") return "all";
	if (v === "none" || v === "disabled" || v === "false") return "off";
	return undefined;
}

function parseList(raw: unknown): string[] | undefined {
	if (Array.isArray(raw)) {
		const out = raw.map((x) => String(x).trim()).filter(Boolean);
		return out.length > 0 ? out : undefined;
	}
	if (typeof raw === "string") {
		const out = raw
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		return out.length > 0 ? out : undefined;
	}
	return undefined;
}

function parsePosInt(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
	if (typeof raw === "string" && raw.trim()) {
		const n = Number.parseInt(raw.trim(), 10);
		if (Number.isFinite(n) && n > 0) return n;
	}
	return undefined;
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
	try {
		if (!fs.existsSync(filePath)) return null;
		const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function extractStoredConfig(raw: Record<string, unknown> | null): StoredProgressConfig | null {
	if (!raw) return null;
	const pigy = raw.pigy;
	let section: unknown = raw.progressReminder;
	if (!section && pigy && typeof pigy === "object" && !Array.isArray(pigy)) {
		section = (pigy as Record<string, unknown>).progressReminder;
	}
	if (!section || typeof section !== "object" || Array.isArray(section)) return null;
	const s = section as Record<string, unknown>;
	const out: StoredProgressConfig = {};
	const scope = normalizeScope(s.scope);
	if (scope) out.scope = scope;
	const models = parseList(s.models);
	if (models) out.models = models;
	const thinkingLevels = parseList(s.thinkingLevels);
	if (thinkingLevels) out.thinkingLevels = thinkingLevels;
	const turns = parsePosInt(s.minSilentTurns);
	if (turns !== undefined) out.minSilentTurns = turns;
	const secs = parsePosInt(s.minSilentSeconds);
	if (secs !== undefined) out.minSilentSeconds = secs;
	const maxR = parsePosInt(s.maxRemindersPerStreak);
	if (maxR !== undefined) out.maxRemindersPerStreak = maxR;
	if (typeof s.systemRule === "string" && s.systemRule.trim()) {
		out.systemRule = s.systemRule.trim();
	}
	if (typeof s.reminderText === "string" && s.reminderText.trim()) {
		out.reminderText = s.reminderText.trim();
	}
	return Object.keys(out).length > 0 ? out : null;
}

export function defaultPiSettingsPath(): string {
	return path.join(os.homedir(), ".pi", "agent", "settings.json");
}

/**
 * Resolve effective progress-reminder config with precedence:
 *   env vars > project `<cwd>/.pi/pigy.json` > global `~/.pi/agent/settings.json` (`pigy.progressReminder`) > defaults (`scope: "gemini"`).
 */
export function resolveProgressConfig(opts: {
	cwd?: string;
	settingsPath?: string;
	env?: Record<string, string | undefined>;
} = {}): { config: ProgressReminderConfig; source: string; envOverrides: string[] } {
	const env = opts.env ?? process.env;
	const settingsPath = opts.settingsPath ?? defaultPiSettingsPath();
	const cfg: ProgressReminderConfig = { ...DEFAULT_PROGRESS_CONFIG };
	const sources: string[] = [];

	const applyStored = (stored: StoredProgressConfig | null, label: string) => {
		if (!stored) return;
		sources.push(label);
		if (stored.scope) cfg.scope = stored.scope;
		if (stored.models) cfg.modelPatterns = stored.models;
		if (stored.thinkingLevels) cfg.thinkingLevels = stored.thinkingLevels;
		if (stored.minSilentTurns !== undefined) cfg.minSilentTurns = stored.minSilentTurns;
		if (stored.minSilentSeconds !== undefined) cfg.minSilentSeconds = stored.minSilentSeconds;
		if (stored.maxRemindersPerStreak !== undefined) cfg.maxRemindersPerStreak = stored.maxRemindersPerStreak;
		if (stored.systemRule) cfg.systemRule = stored.systemRule;
		if (stored.reminderText) cfg.reminderText = stored.reminderText;
	};

	applyStored(extractStoredConfig(readJsonSafe(settingsPath)), "settings.json");

	if (opts.cwd) {
		const projectPath = path.join(opts.cwd, ".pi", "pigy.json");
		applyStored(extractStoredConfig(readJsonSafe(projectPath)), ".pi/pigy.json");
	}

	const envOverrides: string[] = [];
	const envScope = normalizeScope(env.PIGY_PROGRESS_SCOPE);
	if (envScope) {
		cfg.scope = envScope;
		envOverrides.push(`PIGY_PROGRESS_SCOPE=${envScope}`);
	}
	const envModels = parseList(env.PIGY_PROGRESS_MODELS);
	if (envModels) {
		cfg.modelPatterns = envModels;
		envOverrides.push(`PIGY_PROGRESS_MODELS=${envModels.join(",")}`);
		if (!envScope) {
			cfg.scope = envModels.includes("*") ? "all" : "custom";
		}
	}
	const envThinking = parseList(env.PIGY_PROGRESS_THINKING_LEVELS);
	if (envThinking) {
		cfg.thinkingLevels = envThinking;
		envOverrides.push(`PIGY_PROGRESS_THINKING_LEVELS=${envThinking.join(",")}`);
	}
	const envTurns = parsePosInt(env.PIGY_PROGRESS_TURNS);
	if (envTurns !== undefined) {
		cfg.minSilentTurns = envTurns;
		envOverrides.push(`PIGY_PROGRESS_TURNS=${envTurns}`);
	}
	const envSecs = parsePosInt(env.PIGY_PROGRESS_SECONDS);
	if (envSecs !== undefined) {
		cfg.minSilentSeconds = envSecs;
		envOverrides.push(`PIGY_PROGRESS_SECONDS=${envSecs}`);
	}
	const envMax = parsePosInt(env.PIGY_PROGRESS_MAX);
	if (envMax !== undefined) {
		cfg.maxRemindersPerStreak = envMax;
		envOverrides.push(`PIGY_PROGRESS_MAX=${envMax}`);
	}
	if (envOverrides.length > 0) sources.push("env");

	return {
		config: cfg,
		source: sources.length > 0 ? sources.join(" -> ") : "default",
		envOverrides,
	};
}

/**
 * Atomically persist `pigy.progressReminder` inside `~/.pi/agent/settings.json`
 * without disturbing any other settings keys.
 */
export function saveGlobalProgressConfig(
	patch: Partial<StoredProgressConfig>,
	settingsPath = defaultPiSettingsPath(),
): StoredProgressConfig {
	const existing = readJsonSafe(settingsPath) ?? {};
	const pigyObj =
		existing.pigy && typeof existing.pigy === "object" && !Array.isArray(existing.pigy)
			? { ...(existing.pigy as Record<string, unknown>) }
			: {};
	const prevSection =
		pigyObj.progressReminder &&
		typeof pigyObj.progressReminder === "object" &&
		!Array.isArray(pigyObj.progressReminder)
			? { ...(pigyObj.progressReminder as Record<string, unknown>) }
			: {};

	const nextSection: Record<string, unknown> = { ...prevSection };
	if (patch.scope !== undefined) nextSection.scope = patch.scope;
	if (patch.models !== undefined) {
		if (patch.models.length > 0) nextSection.models = patch.models;
		else delete nextSection.models;
	}
	if (patch.thinkingLevels !== undefined) {
		if (patch.thinkingLevels.length > 0) nextSection.thinkingLevels = patch.thinkingLevels;
		else delete nextSection.thinkingLevels;
	}
	if (patch.minSilentTurns !== undefined) nextSection.minSilentTurns = patch.minSilentTurns;
	if (patch.minSilentSeconds !== undefined) nextSection.minSilentSeconds = patch.minSilentSeconds;
	if (patch.maxRemindersPerStreak !== undefined) nextSection.maxRemindersPerStreak = patch.maxRemindersPerStreak;
	if (patch.systemRule !== undefined) nextSection.systemRule = patch.systemRule;
	if (patch.reminderText !== undefined) nextSection.reminderText = patch.reminderText;

	pigyObj.progressReminder = nextSection;
	const merged = { ...existing, pigy: pigyObj };

	fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
	const tmp = `${settingsPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n", "utf8");
	fs.renameSync(tmp, settingsPath);

	return nextSection as StoredProgressConfig;
}

/**
 * Check whether a model belongs to Google / Gemini.
 * Matches:
 * - api starting with "google-" (e.g. google-generative-ai, google-vertex, google-interactions)
 * - provider starting with "google" (e.g. google, google-vertex)
 * - model/id containing "gemini" (covers proxy/aggregator providers like openrouter)
 */
export function isGeminiModel(
	identity: ModelIdentity | null | undefined,
	customPatterns?: string[],
): boolean {
	if (!identity) return false;
	const api = (identity.api ?? "").toLowerCase().trim();
	const provider = (identity.provider ?? "").toLowerCase().trim();
	const modelId = (identity.id ?? identity.model ?? "").toLowerCase().trim();

	if (customPatterns && customPatterns.length > 0) {
		if (customPatterns.some((p) => p.trim() === "*")) return true;
		const haystack = `${api} ${provider} ${modelId}`;
		return customPatterns.some((p) => p.trim() && haystack.includes(p.trim().toLowerCase()));
	}

	if (api.startsWith("google-")) return true;
	if (provider === "google" || provider.startsWith("google-") || provider.startsWith("google_")) return true;
	if (modelId.includes("gemini")) return true;
	return false;
}

export function matchesProgressScope(
	identity: ModelIdentity | null | undefined,
	cfg: Pick<ProgressReminderConfig, "scope" | "modelPatterns">,
): boolean {
	if (cfg.scope === "off") return false;
	if (!identity) return false;
	if (cfg.scope === "all") return true;
	if (cfg.scope === "custom") {
		if (!cfg.modelPatterns || cfg.modelPatterns.length === 0) return false;
		if (cfg.modelPatterns.some((p) => p.trim() === "*")) return true;
		const api = (identity.api ?? "").toLowerCase().trim();
		const provider = (identity.provider ?? "").toLowerCase().trim();
		const modelId = (identity.id ?? identity.model ?? "").toLowerCase().trim();
		const haystack = `${api} ${provider} ${modelId}`;
		return cfg.modelPatterns.some((p) => p.trim() && haystack.includes(p.trim().toLowerCase()));
	}
	// Default: "gemini"
	return isGeminiModel(identity);
}

export function matchesThinkingFilter(
	thinkingLevel: string | undefined,
	allowedLevels?: string[],
): boolean {
	if (!allowedLevels || allowedLevels.length === 0) return true;
	if (!thinkingLevel) return false;
	const norm = thinkingLevel.toLowerCase().trim();
	return allowedLevels.some((l) => l.toLowerCase().trim() === norm);
}

export interface AssistantTurnSummary {
	isAssistant: boolean;
	hasVisibleText: boolean;
	hasToolCall: boolean;
	identity: ModelIdentity;
}

export function inspectAssistantTurn(message: unknown): AssistantTurnSummary {
	if (!message || typeof message !== "object") {
		return { isAssistant: false, hasVisibleText: false, hasToolCall: false, identity: {} };
	}
	const msg = message as {
		role?: string;
		content?: unknown;
		api?: string;
		provider?: string;
		model?: string;
		thinkingLevel?: string;
		providerThinkingLevel?: string;
	};
	if (msg.role !== "assistant") {
		return { isAssistant: false, hasVisibleText: false, hasToolCall: false, identity: {} };
	}
	let hasVisibleText = false;
	let hasToolCall = false;
	if (typeof msg.content === "string") {
		hasVisibleText = msg.content.trim().length > 0;
	} else if (Array.isArray(msg.content)) {
		for (const blk of msg.content) {
			if (!blk || typeof blk !== "object") continue;
			const b = blk as { type?: string; text?: string };
			if (b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0) {
				hasVisibleText = true;
			} else if (b.type === "toolCall" || b.type === "tool_use" || b.type === "tool-call") {
				hasToolCall = true;
			}
		}
	}
	return {
		isAssistant: true,
		hasVisibleText,
		hasToolCall,
		identity: {
			api: msg.api,
			provider: msg.provider,
			model: msg.model,
			thinkingLevel: msg.thinkingLevel ?? msg.providerThinkingLevel,
		},
	};
}

export class ProgressReminderTracker {
	private silentTurns = 0;
	private firstSilentAt: number | null = null;
	private remindersInStreak = 0;
	private hasPendingReminder = false;
	private cfg: ProgressReminderConfig;

	constructor(cfg: Partial<ProgressReminderConfig> = {}) {
		const merged: ProgressReminderConfig = { ...DEFAULT_PROGRESS_CONFIG, ...cfg };
		// Backwards-compatible convenience: if caller passed modelPatterns without explicit scope, switch to custom/all
		if (!cfg.scope && cfg.modelPatterns && cfg.modelPatterns.length > 0) {
			merged.scope = cfg.modelPatterns.includes("*") ? "all" : "custom";
		}
		this.cfg = merged;
	}

	getConfig(): ProgressReminderConfig {
		return { ...this.cfg };
	}

	updateConfig(next: Partial<ProgressReminderConfig>): void {
		const merged: ProgressReminderConfig = { ...this.cfg, ...next };
		if (next.scope === "gemini" || next.scope === "all" || next.scope === "off") {
			merged.scope = next.scope;
		}
		this.cfg = merged;
		this.reset();
	}

	reset(): void {
		this.silentTurns = 0;
		this.firstSilentAt = null;
		this.remindersInStreak = 0;
		this.hasPendingReminder = false;
	}

	getState(): {
		silentTurns: number;
		remindersInStreak: number;
		hasPendingReminder: boolean;
	} {
		return {
			silentTurns: this.silentTurns,
			remindersInStreak: this.remindersInStreak,
			hasPendingReminder: this.hasPendingReminder,
		};
	}

	shouldInjectSystemRule(model: ModelIdentity | null | undefined): boolean {
		return matchesProgressScope(model, this.cfg);
	}

	onModelSelect(model: ModelIdentity | null | undefined): void {
		if (!matchesProgressScope(model, this.cfg)) {
			this.reset();
		}
	}

	onTurnEnd(message: unknown, nowMs = Date.now(), fallbackModel?: ModelIdentity | null): string | null {
		const info = inspectAssistantTurn(message);
		if (!info.isAssistant) return null;

		// Any previous reminder has now been delivered to the model for one full turn;
		// clear it so subsequent context passes strip it cleanly (even if this turn stayed silent).
		this.hasPendingReminder = false;

		const identity: ModelIdentity = {
			api: info.identity.api ?? fallbackModel?.api,
			provider: info.identity.provider ?? fallbackModel?.provider,
			id: info.identity.model ?? fallbackModel?.id ?? fallbackModel?.model,
			thinkingLevel: info.identity.thinkingLevel ?? fallbackModel?.thinkingLevel,
		};

		if (!matchesProgressScope(identity, this.cfg)) {
			this.reset();
			return null;
		}

		if (info.hasVisibleText) {
			this.reset();
			return null;
		}

		if (!info.hasToolCall) {
			// Empty/non-tool assistant turn breaks the consecutive silent-tool streak
			this.reset();
			return null;
		}

		if (!matchesThinkingFilter(identity.thinkingLevel, this.cfg.thinkingLevels)) {
			return null;
		}

		this.silentTurns += 1;
		if (this.firstSilentAt === null) {
			this.firstSilentAt = nowMs;
		}
		if (this.remindersInStreak >= this.cfg.maxRemindersPerStreak) {
			return null;
		}

		const elapsedSec = (nowMs - this.firstSilentAt) / 1000;
		if (this.silentTurns >= this.cfg.minSilentTurns || elapsedSec >= this.cfg.minSilentSeconds) {
			this.remindersInStreak += 1;
			this.hasPendingReminder = true;
			return this.cfg.reminderText;
		}
		return null;
	}

	/**
	 * Keep the freshly injected reminder across all context queries until the next `turn_end`,
	 * then strip it so a single-shot reminder never lingers across a long tool-only streak or into compaction.
	 */
	filterStaleReminders<T extends { role?: string; customType?: string }>(messages: T[]): T[] {
		if (this.hasPendingReminder) return messages;
		return messages.filter((m) => m.customType !== PROGRESS_REMINDER_CUSTOM_TYPE);
	}
}
