import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type BoardMessage,
	SwarmBoard,
	type SwarmPlan,
	type WorkspaceMode,
	isPidAlive,
	normalizeChannel,
	resolveModelFromList,
	shouldWakeMember,
	validateMemberName,
} from "./board.ts";
import { poseFor, renderBeeChip, renderBeeSprite } from "./bee.ts";
import { renderLiveWidgetLines } from "./live-widget.ts";
import { buildCoordinatorPromptSnippet, buildWorkerSystemPrompt } from "./prompts.ts";
import { SwarmBoardOverlay } from "./ui.ts";
import { RpcWorkerHandle } from "./worker-runner.ts";
import { cleanupWorkerWorkspace, prepareWorkerWorkspace } from "./workspace.ts";

const EXTENSION_ENTRY_PATH = fileURLToPath(import.meta.url);
const STALL_CHECK_INTERVAL_MS = 90_000;
const BOARD_POLL_INTERVAL_MS = 1500;
const BOARD_WATCH_DEBOUNCE_MS = 35;
const LIVE_WIDGET_ANIM_MS = 600;
const MAX_STALL_ALERTS_PER_HEAD = 3;
const MAX_AUTO_REVIVE_FAILURES = 3;
const REVIVE_COOLDOWN_MS = 15_000;

interface RuntimeState {
	isWorker: boolean;
	memberName: string;
	addedBy: string;
	workspaceNote?: string;
	board: SwarmBoard | null;
	workers: Map<string, RpcWorkerHandle>;
	reviveFailures: Map<string, { count: number; lastAttemptMs: number }>;
	lastDispatchedSeq: number;
	boardWatcher: fs.FSWatcher | null;
	watchDebounce: NodeJS.Timeout | null;
	pollTimer: NodeJS.Timeout | null;
	stallTimer: NodeJS.Timeout | null;
	lastStallAlertHead: number;
	stallAlertCount: number;
	lastCtx: ExtensionContext | null;
	emptyReadStreak: number;
	liveWidgetEnabled: boolean;
	liveWidgetMounted: boolean;
	liveWidgetFrame: number;
	liveWidgetTimer: NodeJS.Timeout | null;
	liveWidgetRequestRender: (() => void) | null;
}

function resolveModelSpec(
	ctx: ExtensionContext,
	spec?: string,
): { provider: string; modelId: string; full: string } | null {
	return resolveModelFromList(ctx.modelRegistry.getAvailable(), ctx.model, spec);
}

function defaultSwarmDirForSession(ctx: ExtensionContext): string {
	const sf = ctx.sessionManager.getSessionFile();
	if (sf) {
		const dir = path.dirname(sf);
		const sid = ctx.sessionManager.getSessionId() || path.basename(sf, path.extname(sf));
		return path.join(dir, `${sid}.pigy-swarm`);
	}
	return path.join(ctx.cwd, ".swarm", ctx.sessionManager.getSessionId() || `swarm-${Date.now()}`);
}

export default function pigySwarmExtension(pi: ExtensionAPI): void {
	const envMember = process.env.PIGY_SWARM_MEMBER?.trim();
	const envDir = process.env.PIGY_SWARM_DIR?.trim();

	const rt: RuntimeState = {
		isWorker: Boolean(envMember && envDir),
		memberName: envMember || "coordinator",
		addedBy: process.env.PIGY_SWARM_ADDED_BY?.trim() || "coordinator",
		workspaceNote: process.env.PIGY_SWARM_WORKSPACE_NOTE?.trim() || undefined,
		board: envDir ? new SwarmBoard(envDir) : null,
		workers: new Map(),
		reviveFailures: new Map(),
		lastDispatchedSeq: 0,
		boardWatcher: null,
		watchDebounce: null,
		pollTimer: null,
		stallTimer: null,
		lastStallAlertHead: 0,
		stallAlertCount: 0,
		lastCtx: null,
		emptyReadStreak: 0,
		liveWidgetEnabled: true,
		liveWidgetMounted: false,
		liveWidgetFrame: 0,
		liveWidgetTimer: null,
		liveWidgetRequestRender: null,
	};

	const stopLiveWidgetAnim = () => {
		if (rt.liveWidgetTimer) {
			clearInterval(rt.liveWidgetTimer);
			rt.liveWidgetTimer = null;
		}
	};

	const syncLiveWidget = (ctx?: ExtensionContext | null) => {
		const c = ctx ?? rt.lastCtx;
		if (!c?.hasUI || rt.isWorker) return;
		if (!rt.board?.exists() || !rt.liveWidgetEnabled) {
			stopLiveWidgetAnim();
			if (rt.liveWidgetMounted) {
				rt.liveWidgetMounted = false;
				rt.liveWidgetRequestRender = null;
				c.ui.setWidget("pigy-swarm-live", undefined);
			}
			return;
		}
		if (!rt.liveWidgetMounted) {
			rt.liveWidgetMounted = true;
			c.ui.setWidget(
				"pigy-swarm-live",
				(tui) => {
					rt.liveWidgetRequestRender = () => tui.requestRender();
					return {
						render: (width: number) => {
							if (!rt.board?.exists()) return [];
							return renderLiveWidgetLines({
								roster: rt.board.readRoster(),
								plan: rt.board.readPlan(),
								messages: rt.board.readAllMessages(),
								width,
								frame: rt.liveWidgetFrame,
								beeChip: (name, m, frame) =>
									renderBeeChip({
										name,
										role: m.role,
										pose: poseFor(m.state, Boolean(m.last_error), m.killed),
										frame,
									}),
							});
						},
						invalidate() {},
					};
				},
				{ placement: "aboveEditor" },
			);
		}
		const roster = rt.board.readRoster();
		const anyWorking = Object.values(roster.members).some((m) => !m.killed && m.state === "working");
		if (anyWorking && !rt.liveWidgetTimer) {
			rt.liveWidgetTimer = setInterval(() => {
				rt.liveWidgetFrame = (rt.liveWidgetFrame + 1) % 1024;
				rt.liveWidgetRequestRender?.();
			}, LIVE_WIDGET_ANIM_MS);
			rt.liveWidgetTimer.unref?.();
		} else if (!anyWorking && rt.liveWidgetTimer) {
			stopLiveWidgetAnim();
		}
		rt.liveWidgetRequestRender?.();
	};

	const updateFooterStatus = (ctx?: ExtensionContext | null) => {
		const c = ctx ?? rt.lastCtx;
		if (!c?.hasUI || !rt.board?.exists()) return;
		const roster = rt.board.readRoster();
		const liveWorkers = Object.entries(roster.members).filter(([n, m]) => n !== "coordinator" && !m.killed);
		const working = liveWorkers.filter(([, m]) => m.state === "working").length;
		const head = rt.board.getHeadSeq();
		c.ui.setStatus(
			"pigy-swarm",
			`🐝 swarm: ${working}/${liveWorkers.length} working · #${head} (Alt+S board · Alt+L live)`,
		);
		syncLiveWidget(c);
	};

	const ensureBoard = (ctx: ExtensionContext, title?: string): SwarmBoard => {
		if (!rt.board) {
			rt.board = new SwarmBoard(defaultSwarmDirForSession(ctx));
		}
		if (!rt.board.exists()) {
			const modelFull = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown";
			rt.board.init(ctx.sessionManager.getSessionId() || "local", {
				conversationId: ctx.sessionManager.getSessionId() || "coordinator",
				sessionFile: ctx.sessionManager.getSessionFile(),
				model: modelFull,
				cwd: ctx.cwd,
				title,
			});
		}
		startCoordinatorLoops(ctx);
		updateFooterStatus(ctx);
		return rt.board;
	};

	const parseModelFull = (full: string): { provider?: string; modelId?: string } => {
		const slash = full.indexOf("/");
		if (slash > 0) return { provider: full.slice(0, slash), modelId: full.slice(slash + 1) };
		return full && full !== "unknown" ? { modelId: full } : {};
	};

	const reviveWorkerIfNeeded = async (name: string, force = false): Promise<RpcWorkerHandle | null> => {
		if (!rt.board || name === "coordinator") return null;
		const existing = rt.workers.get(name);
		if (existing?.isRunning()) return existing;
		const rec = rt.board.readRoster().members[name];
		if (!rec || rec.killed) return null;
		// Workers may only revive helpers they own; coordinator may revive any orphaned/stopped worker
		if (rt.isWorker && rec.added_by !== rt.memberName) return null;
		// Never spawn a duplicate process if the recorded PID is still alive (e.g. owned by another live worker)
		if (isPidAlive(rec.pid)) return null;

		// Circuit breaker: prevent infinite zombie crash-respawn loops on fatal worker errors
		if (!force) {
			const fail = rt.reviveFailures.get(name);
			if (fail) {
				if (fail.count >= MAX_AUTO_REVIVE_FAILURES) return null;
				if (Date.now() - fail.lastAttemptMs < REVIVE_COOLDOWN_MS) return null;
			}
		} else {
			rt.reviveFailures.delete(name);
		}

		const parentCwd = rt.lastCtx?.cwd || rec.workspace_path;
		const workerCwd = fs.existsSync(rec.workspace_path) ? rec.workspace_path : parentCwd;
		const parsed =
			rec.provider || rec.model_id
				? { provider: rec.provider, modelId: rec.model_id }
				: parseModelFull(rec.model);
		const spawnOpts = {
			name,
			board: rt.board,
			extensionEntryPath: EXTENSION_ENTRY_PATH,
			parentCwd,
			workerCwd,
			workspaceMode: rec.workspace_mode,
			worktreeBranch: rec.worktree_branch,
			addedBy: rec.added_by || "coordinator",
			provider: parsed.provider,
			modelId: parsed.modelId,
			thinkingLevel: rec.thinking_level,
			existingSessionFile: rec.session_file,
			onStateChange: () => updateFooterStatus(),
		};
		const handle = new RpcWorkerHandle(spawnOpts);
		rt.workers.set(name, handle);
		try {
			await handle.start(spawnOpts);
			rt.reviveFailures.delete(name);
			return handle;
		} catch (err) {
			rt.workers.delete(name);
			const prev = rt.reviveFailures.get(name);
			rt.reviveFailures.set(name, { count: (prev?.count ?? 0) + 1, lastAttemptMs: Date.now() });
			throw err;
		}
	};

	const ringForMessage = async (msg: BoardMessage) => {
		if (!rt.board) return;
		const roster = rt.board.readRoster();
		for (const [name, member] of Object.entries(roster.members)) {
			if (name === msg.agent || member.killed) continue;
			if (!shouldWakeMember(name, member, msg)) continue;

			const wakeText = `[swarm] new board message #${msg.seq} from @${msg.agent}. Call read_board{since: ${member.last_read_seq}} to inspect and act.`;
			if (name === "coordinator") {
				if (!rt.isWorker && rt.lastCtx) {
					pi.sendMessage(
						{
							customType: "pigy-swarm-wakeup",
							content: wakeText,
							display: true,
							details: { seq: msg.seq, agent: msg.agent },
						},
						{ triggerTurn: true, deliverAs: "followUp" },
					);
				}
			} else {
				// Each process wakes workers it owns; coordinator also revives stopped/orphaned workers whose PID is dead
				const ownsWorker = rt.workers.has(name) || member.added_by === rt.memberName;
				const coordinatorCanRevive = !rt.isWorker && !isPidAlive(member.pid);
				if (!ownsWorker && !coordinatorCanRevive) continue;
				try {
					const handle = await reviveWorkerIfNeeded(name);
					if (handle?.isRunning()) {
						await handle.sendPrompt(wakeText);
					}
				} catch (err) {
					rt.board?.updateMember(name, { last_error: `wake/revive failed: ${String(err)}` });
				}
			}
		}
		updateFooterStatus();
	};

	const pollBoardForNewPosts = () => {
		if (!rt.board) return;
		// Workers only need to poll if they spawned helpers of their own
		if (rt.isWorker && rt.workers.size === 0) return;
		const all = rt.board.readAllMessages();
		const newPosts = all.filter((m) => m.seq > rt.lastDispatchedSeq);
		if (newPosts.length === 0) return;
		for (const msg of newPosts) {
			rt.lastDispatchedSeq = msg.seq;
			void ringForMessage(msg);
		}
		updateFooterStatus();
	};

	const runStallCheck = () => {
		if (!rt.board || rt.isWorker) return;
		const head = rt.board.getHeadSeq();
		if (head !== rt.lastStallAlertHead) {
			rt.lastStallAlertHead = head;
			rt.stallAlertCount = 0;
		}
		if (rt.stallAlertCount >= MAX_STALL_ALERTS_PER_HEAD) return;

		const diag = rt.board.diagnoseStall();
		if (!diag) return;

		rt.stallAlertCount += 1;
		const note = `[swarm stall monitor] @${diag.target}: ${diag.reason}.`;
		if (diag.target === "coordinator") {
			pi.sendMessage(
				{
					customType: "pigy-swarm-stall",
					content: note,
					display: true,
					details: diag,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} else {
			void reviveWorkerIfNeeded(diag.target)
				.then((h) => {
					if (h?.isRunning()) return h.sendPrompt(note);
				})
				.catch((err) => {
					rt.board?.updateMember(diag.target, { last_error: `stall wake failed: ${String(err)}` });
				});
		}
	};

	const startCoordinatorLoops = (ctx: ExtensionContext) => {
		rt.lastCtx = ctx;
		if (rt.board && rt.lastDispatchedSeq === 0) {
			// On reattach, start from the lowest live member cursor so downtime posts still trigger wakeups
			const liveCursors = Object.values(rt.board.readRoster().members)
				.filter((m) => !m.killed)
				.map((m) => m.last_read_seq);
			rt.lastDispatchedSeq = liveCursors.length > 0 ? Math.min(...liveCursors) : rt.board.getHeadSeq();
		}
		const needsWatch = !rt.isWorker || rt.workers.size > 0;
		if (needsWatch && rt.board && !rt.boardWatcher) {
			try {
				fs.mkdirSync(rt.board.dir, { recursive: true });
				rt.boardWatcher = fs.watch(rt.board.dir, { persistent: false }, (_ev, fname) => {
					if (fname && !String(fname).endsWith(".jsonl") && !String(fname).endsWith(".json")) return;
					if (rt.watchDebounce) clearTimeout(rt.watchDebounce);
					rt.watchDebounce = setTimeout(() => {
						rt.watchDebounce = null;
						pollBoardForNewPosts();
						updateFooterStatus();
					}, BOARD_WATCH_DEBOUNCE_MS);
				});
				rt.boardWatcher.on("error", () => {
					// Fallback polling timer remains active
				});
			} catch {
				// Filesystem may not support fs.watch; fallback polling covers it
			}
		}
		if (!rt.pollTimer && needsWatch) {
			rt.pollTimer = setInterval(pollBoardForNewPosts, BOARD_POLL_INTERVAL_MS);
			rt.pollTimer.unref?.();
		}
		if (!rt.isWorker && !rt.stallTimer) {
			rt.stallTimer = setInterval(runStallCheck, STALL_CHECK_INTERVAL_MS);
			rt.stallTimer.unref?.();
		}
	};

	const stopLoops = () => {
		if (rt.watchDebounce) {
			clearTimeout(rt.watchDebounce);
			rt.watchDebounce = null;
		}
		if (rt.boardWatcher) {
			try {
				rt.boardWatcher.close();
			} catch {
				// Ignore
			}
			rt.boardWatcher = null;
		}
		if (rt.pollTimer) {
			clearInterval(rt.pollTimer);
			rt.pollTimer = null;
		}
		if (rt.stallTimer) {
			clearInterval(rt.stallTimer);
			rt.stallTimer = null;
		}
		stopLiveWidgetAnim();
	};

	const switchMemberModel = async (
		ctx: ExtensionContext,
		target: string,
		modelSpec?: string,
		thinking?: string,
	): Promise<{ status: "switched"; name: string; model: string; revived?: boolean }> => {
		if (!rt.board?.exists()) throw new Error("No active swarm");
		const resolved = resolveModelSpec(ctx, modelSpec);
		if (!resolved) throw new Error(`Unknown model "${modelSpec}". Check swarm{action:"models"}.`);

		if (target === rt.memberName) {
			const mObj = ctx.modelRegistry.find(resolved.provider, resolved.modelId);
			if (!mObj) throw new Error(`Model ${resolved.full} not available in registry`);
			rt.board.updateMember(rt.memberName, { desired_model: resolved.full });
			const switched = await pi.setModel(mObj);
			if (!switched) throw new Error(`Failed to switch own model to ${resolved.full} (missing auth?)`);
			rt.board.updateMember(rt.memberName, {
				model: resolved.full,
				provider: resolved.provider,
				model_id: resolved.modelId,
				desired_model: resolved.full,
				applied_model: resolved.full,
			});
			updateFooterStatus(ctx);
			return { status: "switched", name: rt.memberName, model: resolved.full };
		}

		const rec = rt.board.readRoster().members[target];
		if (!rec || rec.killed) throw new Error(`Member "${target}" is not live`);
		if (rt.isWorker && rec.added_by !== rt.memberName) {
			throw new Error(`Worker "${rt.memberName}" may only switch models of helpers it added`);
		}
		let handle = rt.workers.get(target);
		if (!handle?.isRunning()) {
			if (isPidAlive(rec.pid)) {
				throw new Error(`Worker "${target}" is managed by another live process (@${rec.added_by ?? "unknown"})`);
			}
			rt.board.updateMember(target, {
				model: resolved.full,
				provider: resolved.provider,
				model_id: resolved.modelId,
				desired_model: resolved.full,
				...(thinking ? { thinking_level: thinking } : {}),
				last_error: undefined,
				last_error_kind: undefined,
			});
			handle = (await reviveWorkerIfNeeded(target, true)) ?? undefined;
			if (!handle?.isRunning()) throw new Error(`Failed to revive stopped worker "${target}"`);
			rt.board.updateMember(target, { applied_model: resolved.full });
			await handle.sendPrompt(
				`[swarm] Your process was revived on ${resolved.full}. Resume any unfinished work and post to the board when done.`,
			);
			updateFooterStatus(ctx);
			return { status: "switched", name: target, model: resolved.full, revived: true };
		}
		if (handle.isStreaming()) {
			throw new Error(`Worker "${target}" is currently working; wait until it is waiting before switching models`);
		}
		await handle.switchModel(resolved.provider, resolved.modelId, thinking);
		await handle.sendPrompt(
			`[swarm] Your model was switched to ${resolved.full}. Resume any unfinished work and post to the board when done.`,
		);
		updateFooterStatus(ctx);
		return { status: "switched", name: target, model: resolved.full };
	};

	const killWorkerByName = async (target: string): Promise<string> => {
		if (!rt.board) throw new Error("No active swarm");
		const roster = rt.board.readRoster();
		const rec = roster.members[target];
		if (!rec) throw new Error(`Unknown member "${target}"`);
		if (target === "coordinator") throw new Error("Cannot kill coordinator");
		if (rt.isWorker && rec.added_by !== rt.memberName) {
			throw new Error(`Worker "${rt.memberName}" may only kill helpers it added`);
		}
		const handle = rt.workers.get(target);
		if (handle) {
			await handle.kill(true);
			rt.workers.delete(target);
		} else {
			if (rec.workspace_mode !== "inherit") {
				const parentCwd =
					rt.lastCtx?.cwd || roster.members.coordinator?.workspace_path || rec.workspace_path;
				cleanupWorkerWorkspace({
					parentCwd,
					mode: rec.workspace_mode,
					workspacePath: rec.workspace_path,
					branch: rec.worktree_branch,
				});
			}
			rt.board.updateMember(target, { pid: undefined });
			rt.board.markKilled(target);
		}
		updateFooterStatus();
		return JSON.stringify({ status: "killed", name: target });
	};

	const openBoardOverlay = async (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		if (!rt.board?.exists()) {
			ctx.ui.notify("No active pigy swarm in this session. Start one with /swarm <goal>.", "info");
			return;
		}
		await ctx.ui.custom<void>(
			(tui, theme, _kb, done) =>
				new SwarmBoardOverlay({
					board: rt.board!,
					theme,
					onKillMember: rt.isWorker ? undefined : async (n) => {
						await killWorkerByName(n);
					},
					onPostMessage: async (text, channel) => {
						if (!rt.board) return;
						const { message } = rt.board.postMessage(rt.memberName, text, channel);
						if (!rt.isWorker || rt.workers.size > 0) {
							rt.lastDispatchedSeq = Math.max(rt.lastDispatchedSeq, message.seq);
							await ringForMessage(message);
						}
						updateFooterStatus(ctx);
					},
					onListModels: async () =>
						ctx.modelRegistry.getAvailable().map((m) => ({
							provider: m.provider,
							id: m.id,
							name: m.name,
						})),
					onSwitchModel: rt.isWorker
						? undefined
						: async (name, spec) => {
								await switchMemberModel(ctx, name, spec);
							},
					beeSprite: (name, m, tick) =>
						renderBeeSprite({
							name,
							role: m.role,
							pose: poseFor(m.state, Boolean(m.last_error), m.killed),
							frame: tick,
						}),
					onClose: () => done(),
					requestRender: () => tui.requestRender(),
				}),
			{ overlay: true },
		);
	};

	// --- Lifecycle Hooks & 4 Deterministic Guards ---

	pi.on("session_start", (_event, ctx) => {
		rt.lastCtx = ctx;
		if (rt.isWorker && rt.board) {
			rt.board.updateMember(rt.memberName, { state: "working" });
		} else {
			// Auto-reattach if an existing swarm dir exists for this resumed session
			const candidate = new SwarmBoard(defaultSwarmDirForSession(ctx));
			if (candidate.exists()) {
				rt.board = candidate;
				startCoordinatorLoops(ctx);
				updateFooterStatus(ctx);
			}
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		rt.lastCtx = ctx;
		if (!rt.board?.exists()) return;

		rt.board.updateMember(rt.memberName, { state: "working" });
		updateFooterStatus(ctx);

		const extraPrompt = rt.isWorker
			? buildWorkerSystemPrompt({
					name: rt.memberName,
					addedBy: rt.addedBy,
					channels: rt.board.readRoster().members[rt.memberName]?.channels ?? [],
					workspaceNote: rt.workspaceNote,
				})
			: buildCoordinatorPromptSnippet(rt.board.dir);

		// Guard 1: unread board lag reminder
		const lagNudge = rt.board.checkLagNudge(rt.memberName);
		return {
			systemPrompt: `${event.systemPrompt}\n\n${extraPrompt}`,
			...(lagNudge
				? {
						message: {
							customType: "pigy-swarm-lag",
							content: lagNudge,
							display: true,
						},
					}
				: {}),
		};
	});

	// Guard 2: park stop guard — block stopping when unread posts call on this member
	pi.on("agent_before_settle", (_event, ctx) => {
		rt.lastCtx = ctx;
		if (!rt.board?.exists()) return;
		const guardMsg = rt.board.checkParkGuard(rt.memberName);
		if (guardMsg) {
			return {
				continue: true,
				entries: [
					{
						type: "custom_message",
						customType: "pigy-swarm-park-guard",
						content: guardMsg,
						display: true,
					},
				],
			};
		}
		// Clean idle transition
		const rec = rt.board.readRoster().members[rt.memberName];
		if (rec && !rec.killed) {
			rt.board.updateMember(rt.memberName, {
				state: "waiting",
				wake_mode: rec.wake_mode === "all" ? "all" : "mentions",
			});
			updateFooterStatus(ctx);
		}
	});

	pi.on("session_shutdown", async () => {
		stopLoops();
		// Gracefully stop all child workers (coordinator and worker-owned helpers) without marking killed
		for (const [, handle] of rt.workers) {
			await handle.stop();
		}
		rt.workers.clear();
	});

	// --- Tool 1: swarm ---
	pi.registerTool({
		name: "swarm",
		label: "Swarm",
		description:
			"Manage a pigy multi-agent swarm on a shared message board. Actions: status, models, add, model, kill, title, channel, plan. Supports cross-provider model pinning, hot model switching without losing conversation history, fork from an existing member, git worktree isolation via workspace:'share', and updating plan.json via action:'plan'.",
		promptSnippet: "Manage multi-agent swarm workers, models, channels, plan, and shared board",
		parameters: Type.Object({
			action: StringEnum(["status", "models", "add", "model", "kill", "title", "channel", "plan"] as const),
			name: Type.Optional(Type.String({ description: "Worker roster name (or base name with n/tasks)." })),
			brief: Type.Optional(Type.String({ description: "Public assignment brief for add." })),
			model: Type.Optional(Type.String({ description: "Model spec: provider/modelId or modelId. Defaults to current model." })),
			thinking: Type.Optional(Type.String({ description: "Optional thinking level: off|minimal|low|medium|high|xhigh|max" })),
			workspace: Type.Optional(StringEnum(["inherit", "share", "branch"] as const)),
			fork: Type.Optional(Type.String({ description: "Member name (or 'coordinator') whose session history to fork." })),
			n: Type.Optional(Type.Integer({ minimum: 1, maximum: 16 })),
			tasks: Type.Optional(
				Type.Union([
					Type.Array(Type.String()),
					Type.Record(Type.String(), Type.String()),
				]),
			),
			channels: Type.Optional(Type.Array(Type.String())),
			title: Type.Optional(Type.String()),
			op: Type.Optional(StringEnum(["create", "list", "subscribe", "unsubscribe", "archive"] as const)),
			channel: Type.Optional(Type.String()),
			topic: Type.Optional(Type.String()),
			goal: Type.Optional(
				Type.Union([
					Type.String({ description: "Goal summary line for action:'plan'." }),
					Type.Object({
						title: Type.String(),
						line: Type.String(),
					}),
				]),
			),
			threads: Type.Optional(
				Type.Array(
					Type.Object({
						id: Type.String(),
						title: Type.String(),
						goal: Type.String(),
						tasks: Type.Array(Type.String()),
					}),
				),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			rt.lastCtx = ctx;
			const ok = (obj: unknown) => ({
				content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }],
				details: obj,
			});

			if (params.action === "models") {
				const available = ctx.modelRegistry.getAvailable();
				const list = available.map((m) => ({
					spec: `${m.provider}/${m.id}`,
					provider: m.provider,
					id: m.id,
					name: m.name,
					reasoning: m.reasoning,
					contextWindow: m.contextWindow,
				}));
				return ok({
					current: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
					count: list.length,
					models: list,
				});
			}

			if (params.action === "status") {
				if (!rt.board?.exists()) {
					return ok({ active: false, message: "No active swarm in this session." });
				}
				const roster = rt.board.readRoster();
				const head = rt.board.getHeadSeq();
				return ok({
					active: true,
					title: roster.title,
					swarm_dir: rt.board.dir,
					head,
					open_board: "Run /swarm board (or press Alt+S) to open the live board.",
					channels: roster.channels,
					members: Object.entries(roster.members).map(([name, m]) => ({
						name,
						role: m.role,
						model: m.model,
						state: m.state,
						killed: m.killed,
						workspace_mode: m.workspace_mode,
						workspace_path: m.workspace_path,
						channels: m.channels,
						wake_mode: m.wake_mode,
						wait_since: m.wait_since,
						last_read_seq: m.last_read_seq,
						last_post_seq: m.last_post_seq,
						last_post_time: m.last_post_time,
						last_error: m.last_error,
					})),
				});
			}

			if (params.action === "title") {
				if (rt.isWorker) throw new Error("Only the coordinator may set the swarm title");
				if (!params.title?.trim()) throw new Error("title is required");
				const board = ensureBoard(ctx, params.title);
				board.setTitle(params.title);
				return ok({ status: "ok", title: params.title.trim() });
			}

			if (params.action === "channel") {
				const board = ensureBoard(ctx);
				const op = params.op ?? "list";
				if (op === "list") {
					const roster = board.readRoster();
					const counts: Record<string, number> = {};
					for (const m of Object.values(roster.members)) {
						if (m.killed) continue;
						for (const ch of m.channels) counts[ch] = (counts[ch] ?? 0) + 1;
					}
					return ok({
						channels: Object.entries(roster.channels).map(([ch, meta]) => ({
							channel: ch,
							...meta,
							subscribers: counts[ch] ?? 0,
						})),
					});
				}
				if (!params.channel) throw new Error("channel is required");
				if (op === "create") {
					const meta = board.createChannel(params.channel, params.topic ?? "", rt.memberName);
					return ok({ status: "created", channel: normalizeChannel(params.channel), ...meta });
				}
				if (op === "archive") {
					if (rt.isWorker) throw new Error("Only coordinator may archive channels");
					board.archiveChannel(params.channel);
					return ok({ status: "archived", channel: normalizeChannel(params.channel) });
				}
				if (op === "subscribe" || op === "unsubscribe") {
					const target = params.name || rt.memberName;
					const updated = board.subscribeChannel(target, params.channel, op === "subscribe");
					return ok({ status: op, name: target, channels: updated });
				}
				throw new Error(`Unsupported channel op: ${op}`);
			}

			if (params.action === "add") {
				if (!params.name) throw new Error("name is required for action:'add'");
				if (!params.brief?.trim()) throw new Error("brief is required for action:'add'");
				const board = ensureBoard(ctx);
				const wsMode: WorkspaceMode = params.workspace ?? "inherit";
				const resolvedModel = resolveModelSpec(ctx, params.model);
				if (!resolvedModel) {
					throw new Error(`Could not resolve model "${params.model ?? "default"}". Check swarm{action:"models"}.`);
				}

				const rosterBefore = board.readRoster();
				const selfChannels = rosterBefore.members[rt.memberName]?.channels ?? [];
				const targetChannels = (params.channels ?? selfChannels).map((c) => normalizeChannel(c)).filter((c) => c !== "main");
				for (const ch of targetChannels) {
					if (!rosterBefore.channels[ch] || rosterBefore.channels[ch]!.archived) {
						throw new Error(`Channel "#${ch}" does not exist or is archived`);
					}
				}

				let forkFile: string | undefined;
				let forkBaseRef: string | undefined;
				if (params.fork) {
					const src = rosterBefore.members[params.fork];
					if (!src) throw new Error(`Fork source "${params.fork}" not found`);
					forkFile = src.session_file;
					if (src.worktree_branch) {
						forkBaseRef = src.worktree_branch;
					}
				}

				// Expand single / n / tasks slices
				const slices: Array<{ name: string; brief: string }> = [];
				if (Array.isArray(params.tasks) && params.tasks.length > 0) {
					params.tasks.forEach((t, i) => {
						slices.push({ name: `${params.name}-${i + 1}`, brief: `${params.brief}\n\nAssigned slice: ${t}` });
					});
				} else if (params.n && params.n > 1) {
					for (let i = 1; i <= params.n; i++) {
						slices.push({ name: `${params.name}-${i}`, brief: params.brief! });
					}
				} else {
					slices.push({ name: params.name, brief: params.brief });
				}

				for (const s of slices) {
					const err = validateMemberName(s.name);
					if (err) throw new Error(err);
				}

				const spawned: Array<Record<string, unknown>> = [];
				for (const slice of slices) {
					const preparedWs = prepareWorkerWorkspace({
						swarmDir: board.dir,
						workerName: slice.name,
						parentCwd: ctx.cwd,
						mode: wsMode,
						baseRef: forkBaseRef,
					});
					const headBefore = board.getHeadSeq();
					const postChannel = targetChannels[0];
					board.addMember(slice.name, {
						conversation_id: `pending-${slice.name}`,
						role: "worker",
						added_by: rt.memberName,
						model: resolvedModel.full,
						desired_model: resolvedModel.full,
						applied_model: resolvedModel.full,
						provider: resolvedModel.provider,
						model_id: resolvedModel.modelId,
						thinking_level: params.thinking,
						workspace_mode: preparedWs.mode,
						workspace_path: preparedWs.cwd,
						worktree_branch: preparedWs.branch,
						channels: targetChannels,
						state: "working",
						wake_mode: "mentions",
						wait_since: headBefore + 1,
						last_read_seq: headBefore + 1,
						killed: false,
					});

					const { message: briefPost } = board.postMessage(
						rt.memberName,
						`@${slice.name} ${slice.brief}`,
						postChannel,
					);
					rt.lastDispatchedSeq = Math.max(rt.lastDispatchedSeq, briefPost.seq);
					board.updateMember(slice.name, {
						last_read_seq: briefPost.seq,
						wait_since: briefPost.seq,
					});

					const spawnOpts = {
						name: slice.name,
						board,
						extensionEntryPath: EXTENSION_ENTRY_PATH,
						parentCwd: ctx.cwd,
						workerCwd: preparedWs.cwd,
						workspaceMode: preparedWs.mode,
						worktreeBranch: preparedWs.branch,
						workspaceNote: preparedWs.note,
						addedBy: rt.memberName,
						provider: resolvedModel.provider,
						modelId: resolvedModel.modelId,
						thinkingLevel: params.thinking,
						forkSessionFile: forkFile,
						initialPrompt: `You have been assigned brief #${briefPost.seq} by @${rt.memberName}:\n\n${slice.brief}\n\nStart immediately. Post your result to the board addressing @${rt.memberName}, then call swarm_wait{since: <highest seq seen>}.`,
						onStateChange: () => updateFooterStatus(),
					};
					const handle = new RpcWorkerHandle(spawnOpts);
					rt.workers.set(slice.name, handle);
					await handle.start(spawnOpts);
					startCoordinatorLoops(ctx);

					spawned.push({
						name: slice.name,
						model: resolvedModel.full,
						brief_seq: briefPost.seq,
						workspace_mode: preparedWs.mode,
						workspace_path: preparedWs.cwd,
						...(preparedWs.branch ? { branch: preparedWs.branch } : {}),
						...(preparedWs.note ? { workspace_note: preparedWs.note } : {}),
					});
				}

				return ok({
					status: "added",
					workers: spawned,
					open_board: "Run /swarm board (or press Alt+S) to open the live board.",
				});
			}

			if (params.action === "model") {
				const target = params.name || rt.memberName;
				const result = await switchMemberModel(ctx, target, params.model, params.thinking);
				return ok(result);
			}

			if (params.action === "plan") {
				if (rt.isWorker) throw new Error("Only the coordinator may update plan.json");
				const board = ensureBoard(ctx);
				const prev = board.readPlan() ?? {};
				const nextPlan: SwarmPlan = { ...prev };
				if (params.goal !== undefined) {
					nextPlan.goal =
						typeof params.goal === "string"
							? { title: params.title?.trim() || prev.goal?.title || "Swarm Goal", line: params.goal.trim() }
							: { title: params.goal.title.trim(), line: params.goal.line.trim() };
				}
				if (params.tasks !== undefined && !Array.isArray(params.tasks)) {
					nextPlan.tasks = params.tasks;
				}
				if (params.threads !== undefined) {
					nextPlan.threads = params.threads;
				}
				board.writePlan(nextPlan);
				updateFooterStatus(ctx);
				return ok({ status: "ok", plan_path: board.planPath, plan: nextPlan });
			}

			if (params.action === "kill") {
				if (!params.name) throw new Error("name is required for action:'kill'");
				if (!rt.board?.exists()) throw new Error("No active swarm");
				const roster = rt.board.readRoster();
				const prefix = params.name;
				// Support killing either exact name or numbered group prefix (<name>-1..<name>-k) safely without regex injection
				const targets = roster.members[prefix]
					? [prefix]
					: Object.keys(roster.members).filter((n) => {
							if (roster.members[n]!.killed) return false;
							if (!n.startsWith(`${prefix}-`)) return false;
							return /^\d+$/.test(n.slice(prefix.length + 1));
						});
				if (targets.length === 0) throw new Error(`No live member matching "${params.name}"`);
				const results: string[] = [];
				for (const t of targets) {
					results.push(await killWorkerByName(t));
				}
				return ok({ status: "killed", names: targets });
			}

			throw new Error(`Unsupported swarm action: ${String(params.action)}`);
		},
	});

	// --- Tool 2: post_message ---
	pi.registerTool({
		name: "post_message",
		label: "Post Board Message",
		description:
			"Post a message to the swarm shared message board. Mention @name, @all, or @#channel to wake sleeping members.",
		promptSnippet: "Post a message to the swarm shared message board",
		parameters: Type.Object({
			text: Type.String({ description: "Message text to post on the board." }),
			channel: Type.Optional(Type.String({ description: "Optional channel name (defaults to member's home channel or main)." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			rt.lastCtx = ctx;
			const board = ensureBoard(ctx);
			const { message, wakeTargets } = board.postMessage(rt.memberName, params.text, params.channel);
			if (!rt.isWorker || rt.workers.size > 0) {
				rt.lastDispatchedSeq = Math.max(rt.lastDispatchedSeq, message.seq);
				await ringForMessage(message);
			}
			rt.emptyReadStreak = 0;
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({ status: "posted", seq: message.seq, channel: message.channel ?? "main", waking: wakeTargets }),
					},
				],
				details: { seq: message.seq, wakeTargets },
			};
		},
	});

	// --- Tool 3: read_board ---
	pi.registerTool({
		name: "read_board",
		label: "Read Swarm Board",
		description:
			"Read messages from the swarm message board (oldest first after `since`, exact `seqs`, or latest messages). Pass `status: true` to inspect the roster and member cursors.",
		promptSnippet: "Read posts or member roster from the swarm board",
		parameters: Type.Object({
			since: Type.Optional(Type.Integer({ minimum: 0 })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
			seqs: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
			channel: Type.Optional(Type.String({ description: "Specific channel name or '*' for all channels." })),
			status: Type.Optional(Type.Boolean({ description: "Return roster and member wait/read cursors instead of messages." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			rt.lastCtx = ctx;
			if (!rt.board?.exists()) {
				return {
					content: [{ type: "text", text: JSON.stringify({ messages: [], head: 0 }) }],
					details: { head: 0 },
				};
			}
			if (params.status) {
				const roster = rt.board.readRoster();
				const head = rt.board.getHeadSeq();
				return {
					content: [{ type: "text", text: JSON.stringify({ head, title: roster.title, members: roster.members }, null, 2) }],
					details: { head },
				};
			}
			const { messages, head } = rt.board.readMessagesForMember(rt.memberName, {
				since: params.since,
				seqs: params.seqs,
				limit: params.limit,
				channel: params.channel,
			});
			if (head === 0) {
				rt.emptyReadStreak += 1;
				if (rt.emptyReadStreak >= 2) {
					return {
						content: [
							{
								type: "text",
								text: "[board] nothing has been posted yet. Wait for messages rather than looping.",
							},
						],
						details: { head: 0 },
					};
				}
			} else {
				rt.emptyReadStreak = 0;
			}
			return {
				content: [{ type: "text", text: JSON.stringify({ messages, head }, null, 2) }],
				details: { head, count: messages.length },
			};
		},
	});

	// --- Tool 4: swarm_wait (Guard 3: unread wait guard) ---
	pi.registerTool({
		name: "swarm_wait",
		label: "Swarm Wait",
		description:
			"Sleep on the board until a matching post arrives (costs 0 tokens while waiting). Pass the highest seq you have actually read as `since`. End your turn immediately after calling this.",
		promptSnippet: "Park at zero token cost until woken by a board post",
		parameters: Type.Object({
			since: Type.Integer({ minimum: 0, description: "Highest sequence number you have actually seen." }),
			mentions_only: Type.Optional(Type.Boolean({ description: "Wake only on @name/@all/@#channel (default true)." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			rt.lastCtx = ctx;
			if (!rt.board?.exists()) {
				return {
					content: [{ type: "text", text: JSON.stringify({ status: "error", reason: "No active swarm" }) }],
					details: {},
				};
			}
			const mentionsOnly = params.mentions_only ?? true;
			const res = rt.board.parkMember(rt.memberName, params.since, mentionsOnly);
			if (!res.ok) {
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({ status: "unread_messages", reason: res.reason, head: res.head, unread_seqs: res.unreadSeqs }),
						},
					],
					details: res,
				};
			}
			updateFooterStatus(ctx);
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							status: "parked",
							wake_mode: mentionsOnly ? "mentions" : "all",
							since: params.since,
							head: res.head,
							instruction: "You are now parked. End your turn now without calling more tools.",
						}),
					},
				],
				details: res,
			};
		},
	});

	// --- Command `/swarm` and Shortcuts `Alt+S` / `Alt+L` ---
	pi.registerCommand("swarm", {
		description: "Open pigy swarm board (/swarm board), toggle live strip (/swarm live), inspect status (/swarm status), stop (/swarm stop), or start a swarm (/swarm <task>)",
		handler: async (args, ctx) => {
			rt.lastCtx = ctx;
			const trimmed = args.trim();
			if (!trimmed || trimmed === "board") {
				await openBoardOverlay(ctx);
				return;
			}
			if (trimmed === "live") {
				rt.liveWidgetEnabled = !rt.liveWidgetEnabled;
				syncLiveWidget(ctx);
				ctx.ui.notify(
					rt.liveWidgetEnabled ? "Live swarm strip enabled (Alt+L to hide)." : "Live swarm strip hidden (Alt+L to show).",
					"info",
				);
				return;
			}
			if (trimmed === "status") {
				if (!rt.board?.exists()) {
					ctx.ui.notify("No active pigy swarm in this session.", "info");
					return;
				}
				const roster = rt.board.readRoster();
				const live = Object.entries(roster.members)
					.filter(([, m]) => !m.killed)
					.map(([n, m]) => `${n}(${m.state}, ${m.model})`)
					.join(", ");
				ctx.ui.notify(`Swarm "${roster.title || "untitled"}" · head #${rt.board.getHeadSeq()} · ${live}`, "info");
				return;
			}
			if (trimmed === "stop" || trimmed === "kill-all") {
				if (!rt.board?.exists()) {
					ctx.ui.notify("No active pigy swarm.", "info");
					return;
				}
				const roster = rt.board.readRoster();
				let killed = 0;
				for (const [name, m] of Object.entries(roster.members)) {
					if (name !== "coordinator" && !m.killed) {
						await killWorkerByName(name);
						killed++;
					}
				}
				ctx.ui.notify(`Stopped swarm: killed ${killed} worker(s).`, "info");
				return;
			}

			// `/swarm <task>`: initialize swarm board and send coordinator kickoff prompt
			ensureBoard(ctx, trimmed.slice(0, 60));
			pi.sendUserMessage(
				`Start a pigy swarm for the following task. Follow the coordinator playbook: split into independent non-overlapping workers with \`swarm{action:"add"}\`, use \`workspace:"share"\` for concurrent editors, call \`swarm{action:"plan"}\` to populate Overview, and end your turn to let workers run.\n\nTask: ${trimmed}`,
			);
		},
	});

	pi.registerShortcut("alt+s", {
		description: "Open pigy swarm live board overlay",
		handler: async (ctx) => {
			await openBoardOverlay(ctx);
		},
	});

	pi.registerShortcut("alt+l", {
		description: "Toggle above-editor pigy swarm live strip",
		handler: async (ctx) => {
			rt.lastCtx = ctx;
			rt.liveWidgetEnabled = !rt.liveWidgetEnabled;
			syncLiveWidget(ctx);
		},
	});
}
