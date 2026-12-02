import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	PROGRESS_REMINDER_CUSTOM_TYPE,
	PROGRESS_SYSTEM_RULE,
	ProgressReminderTracker,
	normalizeScope,
	resolveProgressConfig,
	saveGlobalProgressConfig,
} from "./helpers.ts";

/**
 * pigy-progress-reminder
 *
 * Configurable two-layer progress update reminder (default: Gemini-only):
 * - Scopes: `gemini` (default) | `all` (global) | `custom` (pattern allowlist) | `off`
 * - Config precedence: env vars > `<cwd>/.pi/pigy.json` > `~/.pi/agent/settings.json` (`pigy.progressReminder`) > defaults
 * - Live control: `/progress [status|gemini|all|off|custom <patterns>]`
 * - Automatically skipped inside headless pigy-swarm worker subprocesses (`PIGY_SWARM_ROLE=worker`).
 */
export default function pigyProgressReminderExtension(pi: ExtensionAPI): void {
	const isSwarmWorker = process.env.PIGY_SWARM_ROLE === "worker";
	let resolved = resolveProgressConfig({ cwd: process.cwd() });
	const tracker = new ProgressReminderTracker(resolved.config);

	const reloadForCwd = (cwd?: string) => {
		resolved = resolveProgressConfig({ cwd });
		tracker.updateConfig(resolved.config);
	};

	pi.on("session_start", (_event, ctx) => {
		reloadForCwd(ctx.cwd);
	});

	pi.on("model_select", (event) => {
		tracker.onModelSelect(event.model);
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (isSwarmWorker) return;
		if (!tracker.shouldInjectSystemRule(ctx.model)) return;
		const rule = tracker.getConfig().systemRule || PROGRESS_SYSTEM_RULE;
		if (event.systemPrompt.includes(rule)) return;
		return {
			systemPrompt: `${event.systemPrompt}\n\n${rule}`,
		};
	});

	pi.on("turn_end", (event, ctx) => {
		if (isSwarmWorker) return;
		const reminder = tracker.onTurnEnd(event.message, Date.now(), ctx.model);
		if (!reminder) return;
		return {
			entries: [
				{
					type: "custom_message",
					customType: PROGRESS_REMINDER_CUSTOM_TYPE,
					content: reminder,
					display: false,
				},
			],
		};
	});

	pi.on("context", (event) => {
		const filtered = tracker.filterStaleReminders(
			event.messages as Array<{ role?: string; customType?: string }>,
		);
		if (filtered.length === event.messages.length) return;
		return { messages: filtered as typeof event.messages };
	});

	pi.registerCommand("progress", {
		description: "Configure pigy progress-reminder scope: /progress [status|gemini|all|off|custom <p1,p2>]",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const parts = trimmed ? trimmed.split(/\s+/) : [];
			const sub = (parts[0] ?? "status").toLowerCase();

			if (sub === "status") {
				const cfg = tracker.getConfig();
				const activeNow = tracker.shouldInjectSystemRule(ctx.model);
				const modelStr = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none";
				const patterns = cfg.scope === "custom" ? ` · models=[${(cfg.modelPatterns ?? []).join(",")}]` : "";
				const thinking = cfg.thinkingLevels?.length ? ` · thinking=[${cfg.thinkingLevels.join(",")}]` : "";
				const envHint = resolved.envOverrides.length > 0 ? ` · env overrides: ${resolved.envOverrides.join(" ")}` : "";
				ctx.ui.notify(
					`progress-reminder: scope=${cfg.scope}${patterns}${thinking} · turns>=${cfg.minSilentTurns} or >=${cfg.minSilentSeconds}s · source=${resolved.source} · current(${modelStr})=${activeNow ? "ON" : "OFF"}${envHint}`,
					"info",
				);
				return;
			}

			if (sub === "custom") {
				const rawPatterns = parts.slice(1).join(" ").trim();
				const models = rawPatterns
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean);
				if (models.length === 0) {
					ctx.ui.notify("Usage: /progress custom <pattern1,pattern2> (e.g. /progress custom gemini,deepseek)", "warning");
					return;
				}
				saveGlobalProgressConfig({ scope: "custom", models });
				tracker.updateConfig({ scope: "custom", modelPatterns: models });
				resolved = { ...resolved, config: tracker.getConfig(), source: "settings.json (live)" };
				ctx.ui.notify(`progress-reminder set to scope=custom [${models.join(", ")}] (saved to ~/.pi/agent/settings.json).`, "info");
				return;
			}

			const scope = normalizeScope(sub);
			if (scope === "gemini" || scope === "all" || scope === "off") {
				saveGlobalProgressConfig({ scope });
				tracker.updateConfig({ scope });
				resolved = { ...resolved, config: tracker.getConfig(), source: "settings.json (live)" };
				const envWarn =
					resolved.envOverrides.length > 0
						? ` (Note: active immediately, but shell env ${resolved.envOverrides.join(", ")} will take precedence on next start)`
						: "";
				ctx.ui.notify(
					`progress-reminder set to scope=${scope} (saved to ~/.pi/agent/settings.json).${envWarn}`,
					"info",
				);
				return;
			}

			ctx.ui.notify("Usage: /progress [status | gemini | all | off | custom <p1,p2>]", "warning");
		},
	});
}
