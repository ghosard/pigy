import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	PROGRESS_REMINDER_CUSTOM_TYPE,
	ProgressReminderTracker,
	isGeminiModel,
	matchesProgressScope,
	resolveProgressConfig,
	saveGlobalProgressConfig,
} from "../extensions/progress-reminder/helpers.ts";

function silentToolTurn(identity: { api?: string; provider?: string; model?: string; thinkingLevel?: string }) {
	return {
		role: "assistant",
		...identity,
		content: [
			{ type: "thinking", thinking: "internal reasoning..." },
			{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
		],
	};
}

function spokenToolTurn(identity: { api?: string; provider?: string; model?: string }) {
	return {
		role: "assistant",
		...identity,
		content: [
			{ type: "text", text: "Checking the test directory now." },
			{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "ls" } },
		],
	};
}

describe("pigy-progress-reminder (scopes & config)", () => {
	it("matches direct Google/Gemini providers and proxy Gemini IDs only in gemini scope", () => {
		assert.equal(isGeminiModel({ api: "google-generative-ai", provider: "google", id: "gemini-2.5-pro" }), true);
		assert.equal(isGeminiModel({ api: "google-vertex", provider: "google-vertex", id: "gemini-2.5-flash" }), true);
		assert.equal(isGeminiModel({ api: "google-interactions", provider: "google-cloud", id: "gemini-2.5-pro" }), true);
		assert.equal(isGeminiModel({ api: "openai-completions", provider: "openrouter", id: "google/gemini-2.5-pro" }), true);
		assert.equal(isGeminiModel({ api: "anthropic-messages", provider: "anthropic", id: "claude-sonnet-4-5" }), false);
		assert.equal(isGeminiModel({ api: "openai-responses", provider: "openai", id: "gpt-5-mini" }), false);
		assert.equal(isGeminiModel({ api: "openai-completions", provider: "openrouter", id: "deepseek/deepseek-r1" }), false);
	});

	it("supports all 4 scopes: gemini, all, custom, and off", () => {
		const gemini = { provider: "google", id: "gemini-2.5-pro" };
		const gpt = { provider: "openai", id: "gpt-5" };
		const ds = { provider: "openrouter", id: "deepseek/deepseek-r1" };

		assert.equal(matchesProgressScope(gemini, { scope: "gemini" }), true);
		assert.equal(matchesProgressScope(gpt, { scope: "gemini" }), false);

		assert.equal(matchesProgressScope(gemini, { scope: "all" }), true);
		assert.equal(matchesProgressScope(gpt, { scope: "all" }), true);
		assert.equal(matchesProgressScope(ds, { scope: "all" }), true);

		assert.equal(matchesProgressScope(ds, { scope: "custom", modelPatterns: ["deepseek", "qwen"] }), true);
		assert.equal(matchesProgressScope(gpt, { scope: "custom", modelPatterns: ["deepseek", "qwen"] }), false);
		assert.equal(matchesProgressScope(gpt, { scope: "custom", modelPatterns: ["*"] }), true);

		assert.equal(matchesProgressScope(gemini, { scope: "off" }), false);
		assert.equal(matchesProgressScope(gpt, { scope: "off" }), false);
	});

	it("resolves config with precedence env > .pi/pigy.json > settings.json > default and preserves unrelated settings on save", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pigy-pr-cfg-"));
		try {
			const settingsPath = path.join(dir, "settings.json");
			const projDir = path.join(dir, "repo");
			fs.mkdirSync(path.join(projDir, ".pi"), { recursive: true });

			// Default when no files exist
			const d = resolveProgressConfig({ cwd: projDir, settingsPath, env: {} });
			assert.equal(d.config.scope, "gemini");
			assert.equal(d.source, "default");

			// Save into settings.json preserving existing keys
			fs.writeFileSync(settingsPath, JSON.stringify({ theme: "dark", customKey: { enabled: true } }), "utf8");
			saveGlobalProgressConfig({ scope: "all", minSilentTurns: 4, systemRule: "Custom rule" }, settingsPath);
			const rawSaved = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
			assert.equal(rawSaved.theme, "dark");
			assert.equal(rawSaved.customKey.enabled, true);
			assert.equal(rawSaved.pigy.progressReminder.scope, "all");

			const fromSettings = resolveProgressConfig({ cwd: projDir, settingsPath, env: {} });
			assert.equal(fromSettings.config.scope, "all");
			assert.equal(fromSettings.config.minSilentTurns, 4);
			assert.equal(fromSettings.config.systemRule, "Custom rule");

			// Project .pi/pigy.json overrides global settings.json
			fs.writeFileSync(
				path.join(projDir, ".pi", "pigy.json"),
				JSON.stringify({ progressReminder: { scope: "custom", models: ["deepseek"] } }),
				"utf8",
			);
			const fromProj = resolveProgressConfig({ cwd: projDir, settingsPath, env: {} });
			assert.equal(fromProj.config.scope, "custom");
			assert.deepEqual(fromProj.config.modelPatterns, ["deepseek"]);
			assert.equal(fromProj.config.minSilentTurns, 4);

			// Env var overrides project config
			const fromEnv = resolveProgressConfig({
				cwd: projDir,
				settingsPath,
				env: { PIGY_PROGRESS_SCOPE: "off", PIGY_PROGRESS_TURNS: "7" },
			});
			assert.equal(fromEnv.config.scope, "off");
			assert.equal(fromEnv.config.minSilentTurns, 7);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fires reminder on Gemini silent streak, resets on text, and cleans stale reminders on next turn_end", () => {
		const tracker = new ProgressReminderTracker({
			minSilentTurns: 3,
			minSilentSeconds: 60,
			maxRemindersPerStreak: 1,
		});
		const gemini = { provider: "openrouter", model: "google/gemini-2.5-pro", api: "openai-completions" };
		const t0 = 1_000_000;

		assert.equal(tracker.onTurnEnd(silentToolTurn(gemini), t0), null);
		assert.equal(tracker.onTurnEnd(silentToolTurn(gemini), t0 + 5_000), null);
		const r1 = tracker.onTurnEnd(silentToolTurn(gemini), t0 + 10_000);
		assert.ok(r1?.includes("[progress reminder]"));
		// Before the next turn_end, repeated context queries preserve the freshly injected reminder
		const msgs = [
			{ role: "user", content: "hi" },
			{ role: "custom", customType: PROGRESS_REMINDER_CUSTOM_TYPE, content: r1 },
		];
		assert.equal(tracker.filterStaleReminders(msgs).length, 2);
		assert.equal(tracker.filterStaleReminders(msgs).length, 2);

		// Max 1 reminder per streak; even if next turn stays silent, previous reminder is now stripped on context
		assert.equal(tracker.onTurnEnd(silentToolTurn(gemini), t0 + 15_000), null);
		assert.equal(tracker.filterStaleReminders(msgs).length, 1);

		// Once model speaks, state resets completely
		assert.equal(tracker.onTurnEnd(spokenToolTurn(gemini), t0 + 20_000), null);
		assert.equal(tracker.getState().silentTurns, 0);
	});

	it("supports live scope switching via updateConfig (gemini -> all -> off)", () => {
		const tracker = new ProgressReminderTracker({ minSilentTurns: 2 });
		const gpt = { provider: "openai", model: "gpt-5", id: "gpt-5" };

		// Default gemini scope ignores GPT
		assert.equal(tracker.shouldInjectSystemRule(gpt), false);
		assert.equal(tracker.onTurnEnd(silentToolTurn(gpt), 1000), null);
		assert.equal(tracker.onTurnEnd(silentToolTurn(gpt), 2000), null);

		// Switch live to "all" -> now GPT triggers
		tracker.updateConfig({ scope: "all" });
		assert.equal(tracker.shouldInjectSystemRule(gpt), true);
		assert.equal(tracker.onTurnEnd(silentToolTurn(gpt), 3000), null);
		assert.ok(tracker.onTurnEnd(silentToolTurn(gpt), 4000)?.includes("[progress reminder]"));

		// Switch live to "off" -> disables everything and resets state
		tracker.updateConfig({ scope: "off" });
		assert.equal(tracker.shouldInjectSystemRule(gpt), false);
		assert.equal(tracker.getState().silentTurns, 0);
	});

	it("recognizes tool_use blocks and resets streak on empty non-tool turns", () => {
		const tracker = new ProgressReminderTracker({ minSilentTurns: 2, minSilentSeconds: 60 });
		const gemini = { provider: "google", model: "gemini-2.5-flash" };
		const toolUseTurn = {
			role: "assistant",
			...gemini,
			content: [{ type: "tool_use", id: "u1", name: "bash" }],
		};
		const emptyTurn = { role: "assistant", ...gemini, content: [] };

		assert.equal(tracker.onTurnEnd(toolUseTurn, 1000), null);
		assert.equal(tracker.getState().silentTurns, 1);
		assert.equal(tracker.onTurnEnd(emptyTurn, 2000), null);
		assert.equal(tracker.getState().silentTurns, 0);
		assert.equal(tracker.onTurnEnd(toolUseTurn, 3000), null);
		assert.ok(tracker.onTurnEnd(toolUseTurn, 4000)?.includes("[progress reminder]"));
	});

	it("never fires for non-Gemini models in gemini scope and resets when switching away", () => {
		const tracker = new ProgressReminderTracker({ minSilentTurns: 2, minSilentSeconds: 10 });
		const gpt = { provider: "openai", model: "gpt-5-mini", api: "openai-responses" };
		const gemini = { provider: "google", model: "gemini-2.5-pro", api: "google-generative-ai" };
		const t0 = 2_000_000;

		for (let i = 0; i < 5; i++) {
			assert.equal(tracker.onTurnEnd(silentToolTurn(gpt), t0 + i * 30_000), null);
		}
		assert.equal(tracker.getState().silentTurns, 0);

		assert.equal(tracker.onTurnEnd(silentToolTurn(gemini), t0 + 200_000), null);
		assert.equal(tracker.getState().silentTurns, 1);
		tracker.onModelSelect({ provider: "openai", id: "gpt-5-mini" });
		assert.equal(tracker.getState().silentTurns, 0);
	});

	it("supports optional thinking-level filtering", () => {
		const tracker = new ProgressReminderTracker({
			minSilentTurns: 2,
			thinkingLevels: ["high", "xhigh"],
		});
		const lowGemini = { provider: "google", model: "gemini-2.5-pro", thinkingLevel: "low" };
		const xhighGemini = { provider: "google", model: "gemini-2.5-pro", thinkingLevel: "xhigh" };

		assert.equal(tracker.onTurnEnd(silentToolTurn(lowGemini), 1000), null);
		assert.equal(tracker.onTurnEnd(silentToolTurn(lowGemini), 2000), null);
		assert.equal(tracker.onTurnEnd(silentToolTurn(xhighGemini), 3000), null);
		assert.ok(tracker.onTurnEnd(silentToolTurn(xhighGemini), 4000)?.includes("[progress reminder]"));
	});
});
