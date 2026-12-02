import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type MemberRole = "coordinator" | "worker";
export type WorkspaceMode = "inherit" | "share" | "branch";
export type MemberState = "working" | "waiting" | "stopped" | "killed";
export type WakeMode = "working" | "mentions" | "all";

export interface SwarmMeta {
	version: 1;
	backend: "local";
	swarm_id: string;
	created_at: string;
}

export interface ChannelMeta {
	topic: string;
	created_by: string;
	created_at: string;
	archived?: boolean;
}

export interface MemberRecord {
	conversation_id: string;
	session_file?: string;
	pid?: number;
	role: MemberRole;
	added_by?: string;
	model: string;
	provider?: string;
	model_id?: string;
	desired_model?: string;
	applied_model?: string;
	thinking_level?: string;
	workspace_mode: WorkspaceMode;
	workspace_path: string;
	worktree_branch?: string;
	channels: string[];
	state: MemberState;
	wake_mode: WakeMode;
	wait_since: number;
	last_read_seq: number;
	last_nudged_seq: number;
	last_park_blocked_seq: number;
	last_post_seq: number;
	last_post_time?: string;
	last_activity?: string;
	last_error?: string;
	last_error_kind?: "quota" | "error";
	killed: boolean;
}

export function isPidAlive(pid?: number): boolean {
	if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: unknown) {
		const code = (err as NodeJS.ErrnoException)?.code;
		// EPERM means the process exists but belongs to another user
		return code === "EPERM";
	}
}

/** Classify an error message as a quota/rate-limit issue or a generic error. */
export function classifyErrorKind(errMsg?: string): "quota" | "error" {
	if (!errMsg) return "error";
	const normalized = errMsg.toLowerCase();
	const quotaTokens = [
		"429",
		"rate limit",
		"quota",
		"model_not_in_plan",
		"insufficient_quota",
		"overloaded",
	];
	for (const token of quotaTokens) {
		if (normalized.includes(token)) return "quota";
	}
	return "error";
}

export function resolveModelFromList(
	available: Array<{ provider: string; id: string; name: string }>,
	current: { provider: string; id: string } | undefined | null,
	spec?: string,
): { provider: string; modelId: string; full: string } | null {
	if (!spec || !spec.trim()) {
		if (current) {
			return {
				provider: current.provider,
				modelId: current.id,
				full: `${current.provider}/${current.id}`,
			};
		}
		return null;
	}
	const trimmed = spec.trim();

	// 1. Exact `provider/id` match first (handles model IDs containing `/`, e.g. `openrouter/google/gemini-2.5-pro`)
	const exactFull = available.find((m) => `${m.provider}/${m.id}` === trimmed);
	if (exactFull) {
		return { provider: exactFull.provider, modelId: exactFull.id, full: `${exactFull.provider}/${exactFull.id}` };
	}

	// 2. Exact `id` or `name` match (handles passing `google/gemini-2.5-pro` without provider prefix)
	const byId = available.find((m) => m.id === trimmed || m.name.toLowerCase() === trimmed.toLowerCase());
	if (byId) {
		return { provider: byId.provider, modelId: byId.id, full: `${byId.provider}/${byId.id}` };
	}

	// 3. Fallback: explicit `provider/modelId` for dynamic or uncached models
	const slash = trimmed.indexOf("/");
	if (slash > 0) {
		const prov = trimmed.slice(0, slash);
		const id = trimmed.slice(slash + 1);
		if (prov && id) {
			return { provider: prov, modelId: id, full: `${prov}/${id}` };
		}
	}
	return null;
}

export interface RosterFile {
	title: string;
	channels: Record<string, ChannelMeta>;
	members: Record<string, MemberRecord>;
}

export interface BoardMessage {
	seq: number;
	agent: string;
	text: string;
	time: string;
	channel?: string;
	request_id: string;
}

export interface SwarmPlan {
	goal?: { title: string; line: string };
	tasks?: Record<string, string>;
	threads?: Array<{
		id: string;
		title: string;
		goal: string;
		tasks: string[];
	}>;
}

export interface StallDiagnosis {
	target: string;
	reason: string;
	cites: number[];
}

export const MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

export function validateMemberName(name: string): string | null {
	if (!MEMBER_NAME_RE.test(name)) {
		return `Invalid member name "${name}": must match ${MEMBER_NAME_RE.source}`;
	}
	if (name === "all" || name === "coordinator" || name.startsWith("coordinator-")) {
		return `Reserved member name "${name}"`;
	}
	return null;
}

export function validateChannelName(name: string): string | null {
	if (!CHANNEL_NAME_RE.test(name)) {
		return `Invalid channel name "${name}": must match ${CHANNEL_NAME_RE.source}`;
	}
	if (name === "main" || name === "*") {
		return `Reserved channel name "${name}"`;
	}
	return null;
}

export function normalizeChannel(ch?: string): string {
	if (!ch || !ch.trim()) return "main";
	return ch.trim().replace(/^#/, "").toLowerCase();
}

export function formatLocalTime(d = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return (
		`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
		`${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
	);
}

/**
 * Extract @mentions from message text.
 * Matches `@name`, `@all`, and `@#channel` at word starts, case-insensitive.
 */
export function extractMentions(text: string): {
	members: Set<string>;
	channels: Set<string>;
	all: boolean;
} {
	const members = new Set<string>();
	const channels = new Set<string>();
	let all = false;
	const re = /(?:^|[^a-zA-Z0-9_-])@(#?[a-zA-Z0-9][a-zA-Z0-9_-]{0,23})(?![a-zA-Z0-9_-])/g;
	for (const m of text.matchAll(re)) {
		const token = m[1]!.toLowerCase();
		if (token === "all") {
			all = true;
		} else if (token.startsWith("#")) {
			const ch = token.slice(1);
			if (ch && ch !== "main") channels.add(ch);
		} else {
			members.add(token);
		}
	}
	return { members, channels, all };
}

/** Check whether a member's name is addressed directly or via numbered group prefix (e.g. `@worker` matches `worker-1`). */
export function isMemberMentioned(memberName: string, mentions: Set<string>): boolean {
	const lower = memberName.toLowerCase();
	if (mentions.has(lower)) return true;
	const dashIdx = lower.lastIndexOf("-");
	if (dashIdx > 0) {
		const suffix = lower.slice(dashIdx + 1);
		if (/^\d+$/.test(suffix)) {
			const prefix = lower.slice(0, dashIdx);
			if (mentions.has(prefix)) return true;
		}
	}
	return false;
}

/** Whether a member sees messages in `channel`. Coordinator sees all channels; workers see `main` + subscribed channels. */
export function memberSeesChannel(member: MemberRecord, channel: string): boolean {
	if (member.role === "coordinator") return true;
	const norm = normalizeChannel(channel);
	if (norm === "main") return true;
	return member.channels.includes(norm);
}

/** Whether `msg` calls on `memberName` (explicit @mention, @group-prefix, @all, or @#channel the member belongs to). */
export function isCalledOn(memberName: string, member: MemberRecord, msg: BoardMessage): boolean {
	if (msg.agent === memberName) return false;
	const parsed = extractMentions(msg.text);
	if (parsed.all) return true;
	if (isMemberMentioned(memberName, parsed.members)) return true;
	for (const ch of parsed.channels) {
		if (member.role === "coordinator" || member.channels.includes(ch)) {
			return true;
		}
	}
	return false;
}

export interface MentionEdge {
	from: string;
	to: string;
	count: number;
	lastSeq: number;
}

export interface UnansweredCall {
	member: string;
	seq: number;
	from: string;
}

/**
 * Compute a directed @mention graph from board messages.
 * `unanswered` contains the latest call to each live member that has not yet posted after the call.
 */
export function computeMentionGraph(
	messages: BoardMessage[],
	roster: Record<string, MemberRecord>,
): { edges: MentionEdge[]; unanswered: UnansweredCall[] } {
	const edgeMap = new Map<string, MentionEdge>();
	const lastPostSeqByMember = new Map<string, number>();
	const lastCallSeqByMember = new Map<string, { seq: number; from: string }>();

	for (const msg of messages) {
		if (msg.agent) {
			lastPostSeqByMember.set(msg.agent, Math.max(lastPostSeqByMember.get(msg.agent) ?? 0, msg.seq));
		}
		const parsed = extractMentions(msg.text);
		const targets = new Set<string>();
		for (const name of parsed.members) {
			const rec = roster[name];
			if (!rec || rec.killed) continue;
			targets.add(name);
		}
		if (parsed.all) {
			for (const [name, rec] of Object.entries(roster)) {
				if (!rec.killed && name !== msg.agent) targets.add(name);
			}
		}
		for (const ch of parsed.channels) {
			for (const [name, rec] of Object.entries(roster)) {
				if (rec.killed || name === msg.agent) continue;
				if (rec.role === "coordinator" || rec.channels.includes(ch)) {
					targets.add(name);
				}
			}
		}
		for (const to of targets) {
			const key = `${msg.agent}→${to}`;
			const existing = edgeMap.get(key);
			if (existing) {
				existing.count++;
				if (msg.seq > existing.lastSeq) existing.lastSeq = msg.seq;
			} else {
				edgeMap.set(key, { from: msg.agent, to, count: 1, lastSeq: msg.seq });
			}
			const lastCall = lastCallSeqByMember.get(to);
			if (!lastCall || msg.seq > lastCall.seq) {
				lastCallSeqByMember.set(to, { seq: msg.seq, from: msg.agent });
			}
		}
	}

	const unanswered: UnansweredCall[] = [];
	for (const [member, call] of lastCallSeqByMember.entries()) {
		const lastPost = lastPostSeqByMember.get(member) ?? 0;
		if (call.seq > lastPost) {
			unanswered.push({ member, seq: call.seq, from: call.from });
		}
	}

	return { edges: Array.from(edgeMap.values()), unanswered };
}

export interface ThreadStatus {
	id: string;
	title: string;
	goal: string;
	status: "done" | "active" | "pending";
	tasks: string[];
}

export interface PlanStatus {
	threads: ThreadStatus[];
	failedMembers: string[];
	doneCount: number;
	totalCount: number;
}

/** Derive thread progress and failed members from plan.json, [done] board posts, and member states. */
export function derivePlanStatus(
	plan: SwarmPlan | null,
	messages: BoardMessage[],
	roster: Record<string, MemberRecord>,
): PlanStatus {
	const rawThreads =
		plan?.threads && plan.threads.length > 0
			? plan.threads
			: plan?.goal
				? [{ id: "default", title: plan.goal.title || "Plan", goal: plan.goal.line || "", tasks: plan.tasks ? Object.values(plan.tasks) : [] }]
				: [];

	const donePosts = messages.filter((m) => /(?:^|\s)\[done\]/i.test(m.text));

	const threads: ThreadStatus[] = rawThreads.map((t) => {
		const threadDone = donePosts.some((m) => {
			const text = m.text.toLowerCase();
			const idMatch = t.id !== "default" && text.includes(t.id.toLowerCase());
			const titleMatch = t.title && text.includes(t.title.toLowerCase());
			const goalMatch = t.goal && text.includes(t.goal.toLowerCase());
			return idMatch || titleMatch || goalMatch;
		});

		if (threadDone) {
			return { id: t.id, title: t.title, goal: t.goal, status: "done", tasks: t.tasks ?? [] };
		}

		const hasActivity = messages.some((m) => {
			const text = m.text.toLowerCase();
			return (
				(t.id !== "default" && text.includes(t.id.toLowerCase())) ||
				(t.title && text.includes(t.title.toLowerCase())) ||
				(t.goal && text.includes(t.goal.toLowerCase()))
			);
		});

		const memberWorking = Object.entries(roster).some(([name, rec]) => {
			if (rec.killed || rec.state !== "working") return false;
			if (t.tasks?.some((task) => task.toLowerCase().includes(name.toLowerCase()))) return true;
			return false;
		});

		const status: ThreadStatus["status"] = hasActivity || memberWorking ? "active" : "pending";
		return { id: t.id, title: t.title, goal: t.goal, status, tasks: t.tasks ?? [] };
	});

	const failedMembers = Object.entries(roster)
		.filter(([_, rec]) => {
			if (rec.killed) return false;
			if (!rec.last_error) return false;
			return rec.last_error_kind === "error" || rec.last_error_kind === undefined;
		})
		.map(([name]) => name);

	const doneCount = threads.filter((t) => t.status === "done").length;
	return { threads, failedMembers, doneCount, totalCount: threads.length };
}

/** Whether `msg` should wake `memberName` given its current `wake_mode` and `wait_since`. */
export function shouldWakeMember(memberName: string, member: MemberRecord, msg: BoardMessage): boolean {
	if (member.killed) return false;
	if (msg.agent === memberName) return false;
	if (msg.seq <= member.wait_since) return false;
	if (member.wake_mode === "all") {
		return memberSeesChannel(member, msg.channel ?? "main") || isCalledOn(memberName, member, msg);
	}
	// Default ("mentions" or even while "working" if called on for queuing)
	return isCalledOn(memberName, member, msg);
}

export class SwarmBoard {
	readonly dir: string;
	readonly metaPath: string;
	readonly boardPath: string;
	readonly membersPath: string;
	readonly planPath: string;
	private readonly lockDir: string;

	constructor(dir: string) {
		this.dir = dir;
		this.metaPath = path.join(dir, "swarm.json");
		this.boardPath = path.join(dir, "board.jsonl");
		this.membersPath = path.join(dir, "members.json");
		this.planPath = path.join(dir, "plan.json");
		this.lockDir = path.join(dir, ".lock");
	}

	exists(): boolean {
		return fs.existsSync(this.metaPath) && fs.existsSync(this.membersPath);
	}

	/** Synchronized cross-process lock using atomic mkdir with stale-lock recovery. */
	withLock<T>(fn: () => T, timeoutMs = 4000): T {
		fs.mkdirSync(this.dir, { recursive: true });
		const deadline = Date.now() + timeoutMs;
		let acquired = false;
		while (Date.now() < deadline) {
			try {
				fs.mkdirSync(this.lockDir);
				acquired = true;
				break;
			} catch (err: unknown) {
				const code = (err as NodeJS.ErrnoException)?.code;
				if (code !== "EEXIST") throw err;
				try {
					const st = fs.statSync(this.lockDir);
					if (Date.now() - st.mtimeMs > 10_000) {
						fs.rmSync(this.lockDir, { recursive: true, force: true });
						continue;
					}
				} catch {
					// Lock disappeared; retry immediately
					continue;
				}
				// Brief spin-sleep (5ms) using Atomics.wait
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
			}
		}
		if (!acquired) {
			throw new Error(`Timed out waiting for swarm board lock at ${this.lockDir}`);
		}
		try {
			return fn();
		} finally {
			try {
				fs.rmSync(this.lockDir, { recursive: true, force: true });
			} catch {
				// Best effort unlock
			}
		}
	}

	private writeAtomicJson(filePath: string, data: unknown): void {
		const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
		fs.renameSync(tmp, filePath);
	}

	init(swarmId: string, coordinator: { conversationId: string; sessionFile?: string; model: string; cwd: string; title?: string }): RosterFile {
		return this.withLock(() => {
			if (!fs.existsSync(this.metaPath)) {
				const meta: SwarmMeta = {
					version: 1,
					backend: "local",
					swarm_id: swarmId,
					created_at: new Date().toISOString(),
				};
				this.writeAtomicJson(this.metaPath, meta);
			}
			if (!fs.existsSync(this.boardPath)) {
				fs.writeFileSync(this.boardPath, "", "utf8");
			}
			if (fs.existsSync(this.membersPath)) {
				const roster = this.readRosterUnlocked();
				if (!roster.members.coordinator) {
					roster.members.coordinator = this.makeCoordinatorRecord(coordinator);
					this.writeAtomicJson(this.membersPath, roster);
				}
				return roster;
			}
			const roster: RosterFile = {
				title: coordinator.title ?? "",
				channels: {},
				members: {
					coordinator: this.makeCoordinatorRecord(coordinator),
				},
			};
			this.writeAtomicJson(this.membersPath, roster);
			return roster;
		});
	}

	private makeCoordinatorRecord(c: { conversationId: string; sessionFile?: string; model: string; cwd: string }): MemberRecord {
		return {
			conversation_id: c.conversationId,
			session_file: c.sessionFile,
			role: "coordinator",
			model: c.model,
			workspace_mode: "inherit",
			workspace_path: c.cwd,
			channels: [],
			state: "working",
			wake_mode: "working",
			wait_since: 0,
			last_read_seq: 0,
			last_nudged_seq: 0,
			last_park_blocked_seq: 0,
			last_post_seq: 0,
			killed: false,
		};
	}

	readRosterUnlocked(): RosterFile {
		if (!fs.existsSync(this.membersPath)) {
			return { title: "", channels: {}, members: {} };
		}
		const raw = JSON.parse(fs.readFileSync(this.membersPath, "utf8")) as Partial<RosterFile>;
		return {
			title: raw.title ?? "",
			channels: raw.channels ?? {},
			members: raw.members ?? {},
		};
	}

	readRoster(): RosterFile {
		return this.readRosterUnlocked();
	}

	readPlan(): SwarmPlan | null {
		if (!fs.existsSync(this.planPath)) return null;
		try {
			return JSON.parse(fs.readFileSync(this.planPath, "utf8")) as SwarmPlan;
		} catch {
			return null;
		}
	}

	writePlan(plan: SwarmPlan): void {
		this.withLock(() => {
			this.writeAtomicJson(this.planPath, plan);
		});
	}

	readAllMessagesUnlocked(): BoardMessage[] {
		if (!fs.existsSync(this.boardPath)) return [];
		const content = fs.readFileSync(this.boardPath, "utf8");
		const out: BoardMessage[] = [];
		for (const line of content.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				out.push(JSON.parse(trimmed) as BoardMessage);
			} catch {
				// Ignore partial trailing line
			}
		}
		return out;
	}

	readAllMessages(): BoardMessage[] {
		return this.readAllMessagesUnlocked();
	}

	getHeadSeq(): number {
		const msgs = this.readAllMessagesUnlocked();
		return msgs.length > 0 ? msgs[msgs.length - 1]!.seq : 0;
	}

	setTitle(title: string): void {
		this.withLock(() => {
			const roster = this.readRosterUnlocked();
			roster.title = title.trim();
			this.writeAtomicJson(this.membersPath, roster);
		});
	}

	addMember(name: string, record: Omit<MemberRecord, "last_nudged_seq" | "last_park_blocked_seq" | "last_post_seq">): void {
		this.withLock(() => {
			const roster = this.readRosterUnlocked();
			if (roster.members[name]) {
				throw new Error(`Member "${name}" already exists (killed names cannot be reused)`);
			}
			roster.members[name] = {
				...record,
				last_nudged_seq: record.last_read_seq,
				last_park_blocked_seq: 0,
				last_post_seq: 0,
			};
			this.writeAtomicJson(this.membersPath, roster);
		});
	}

	updateMember(name: string, patch: Partial<MemberRecord>): MemberRecord | null {
		return this.withLock(() => {
			const roster = this.readRosterUnlocked();
			const existing = roster.members[name];
			if (!existing) return null;
			Object.assign(existing, patch);
			this.writeAtomicJson(this.membersPath, roster);
			return { ...existing };
		});
	}

	markKilled(name: string): MemberRecord | null {
		return this.updateMember(name, {
			killed: true,
			state: "killed",
			wake_mode: "working",
		});
	}

	createChannel(name: string, topic: string, creator: string): ChannelMeta {
		const norm = normalizeChannel(name);
		const err = validateChannelName(norm);
		if (err) throw new Error(err);
		return this.withLock(() => {
			const roster = this.readRosterUnlocked();
			if (roster.channels[norm]) {
				throw new Error(`Channel "#${norm}" already exists`);
			}
			const meta: ChannelMeta = {
				topic: topic.trim(),
				created_by: creator,
				created_at: new Date().toISOString(),
				archived: false,
			};
			roster.channels[norm] = meta;
			this.writeAtomicJson(this.membersPath, roster);
			return meta;
		});
	}

	archiveChannel(name: string): void {
		const norm = normalizeChannel(name);
		this.withLock(() => {
			const roster = this.readRosterUnlocked();
			const ch = roster.channels[norm];
			if (!ch) throw new Error(`Unknown channel "#${norm}"`);
			ch.archived = true;
			this.writeAtomicJson(this.membersPath, roster);
		});
	}

	subscribeChannel(memberName: string, channelName: string, subscribe: boolean): string[] {
		const norm = normalizeChannel(channelName);
		return this.withLock(() => {
			const roster = this.readRosterUnlocked();
			const m = roster.members[memberName];
			if (!m || m.killed) throw new Error(`Member "${memberName}" is not live`);
			if (!roster.channels[norm]) throw new Error(`Unknown channel "#${norm}"`);
			const set = new Set(m.channels);
			if (subscribe) set.add(norm);
			else set.delete(norm);
			m.channels = Array.from(set).sort();
			this.writeAtomicJson(this.membersPath, roster);
			return m.channels;
		});
	}

	postMessage(agent: string, text: string, channel?: string): { message: BoardMessage; wakeTargets: string[] } {
		const trimmed = text.trim();
		if (!trimmed) throw new Error("Message text cannot be empty");
		return this.withLock(() => {
			const roster = this.readRosterUnlocked();
			const author = roster.members[agent];
			if (!author || author.killed) {
				throw new Error(`Author "${agent}" is not a live member of this swarm`);
			}
			let targetChannel = channel ? normalizeChannel(channel) : author.channels[0] ?? "main";
			if (targetChannel !== "main") {
				const chMeta = roster.channels[targetChannel];
				if (!chMeta) throw new Error(`Unknown channel "#${targetChannel}"`);
				if (chMeta.archived) throw new Error(`Channel "#${targetChannel}" is archived`);
			}
			const msgs = this.readAllMessagesUnlocked();
			const nextSeq = msgs.length > 0 ? msgs[msgs.length - 1]!.seq + 1 : 1;
			const now = formatLocalTime();
			const message: BoardMessage = {
				seq: nextSeq,
				agent,
				text: trimmed,
				time: now,
				...(targetChannel !== "main" ? { channel: targetChannel } : {}),
				request_id: crypto.randomUUID(),
			};
			fs.appendFileSync(this.boardPath, JSON.stringify(message) + "\n", "utf8");

			author.last_post_seq = nextSeq;
			author.last_post_time = now;
			if (nextSeq > author.last_read_seq) {
				author.last_read_seq = nextSeq;
			}
			if (nextSeq > author.last_nudged_seq) {
				author.last_nudged_seq = nextSeq;
			}

			const wakeTargets: string[] = [];
			for (const [name, rec] of Object.entries(roster.members)) {
				if (name === agent || rec.killed) continue;
				if (shouldWakeMember(name, rec, message)) {
					wakeTargets.push(name);
				}
			}
			this.writeAtomicJson(this.membersPath, roster);
			return { message, wakeTargets };
		});
	}

	readMessagesForMember(
		memberName: string,
		opts: { since?: number; seqs?: number[]; limit?: number; channel?: string },
	): { messages: BoardMessage[]; head: number } {
		return this.withLock(() => {
			const roster = this.readRosterUnlocked();
			const member = roster.members[memberName];
			const all = this.readAllMessagesUnlocked();
			const head = all.length > 0 ? all[all.length - 1]!.seq : 0;
			const limit = Math.max(1, Math.min(200, opts.limit ?? 20));

			const isVisible = (msg: BoardMessage): boolean => {
				if (opts.channel === "*") return true;
				if (opts.channel) {
					return normalizeChannel(msg.channel) === normalizeChannel(opts.channel);
				}
				if (!member) return true;
				return memberSeesChannel(member, msg.channel ?? "main") || isCalledOn(memberName, member, msg);
			};

			let selected: BoardMessage[];
			if (opts.seqs && opts.seqs.length > 0) {
				const wanted = new Set(opts.seqs);
				selected = all.filter((m) => wanted.has(m.seq));
			} else if (opts.since !== undefined) {
				selected = all.filter((m) => m.seq > opts.since! && isVisible(m)).slice(0, limit);
			} else {
				const vis = all.filter(isVisible);
				selected = vis.slice(-limit);
			}

			if (member) {
				let maxSeen = member.last_read_seq;
				for (const m of selected) {
					if (m.seq > maxSeen) maxSeen = m.seq;
				}
				// If caught up to head on an unfiltered read, advance cursor to head.
				// Channel-filtered reads must NOT mark unread messages in other channels as read.
				const unfilteredChannel = !opts.channel || opts.channel === "*";
				if (
					!opts.seqs &&
					unfilteredChannel &&
					(selected.length < limit || (selected.length > 0 && selected[selected.length - 1]!.seq === head))
				) {
					maxSeen = Math.max(maxSeen, head);
				}
				if (maxSeen > member.last_read_seq) {
					member.last_read_seq = maxSeen;
					member.last_nudged_seq = Math.max(member.last_nudged_seq, maxSeen);
					this.writeAtomicJson(this.membersPath, roster);
				}
			}
			return { messages: selected, head };
		});
	}

	/**
	 * Record a member's intent to park via `swarm_wait`.
	 * Returns an error string if unread waking messages already exist past `since` (wait guard).
	 */
	parkMember(
		memberName: string,
		since: number,
		mentionsOnly: boolean,
	): { ok: true; head: number } | { ok: false; reason: string; head: number; unreadSeqs: number[] } {
		return this.withLock(() => {
			const roster = this.readRosterUnlocked();
			const member = roster.members[memberName];
			if (!member || member.killed) {
				return { ok: false, reason: `Member "${memberName}" is not live`, head: 0, unreadSeqs: [] };
			}
			const all = this.readAllMessagesUnlocked();
			const head = all.length > 0 ? all[all.length - 1]!.seq : 0;
			const probeMember: MemberRecord = {
				...member,
				wake_mode: mentionsOnly ? "mentions" : "all",
				wait_since: since,
			};
			const unread = all.filter((msg) => shouldWakeMember(memberName, probeMember, msg));
			if (unread.length > 0) {
				return {
					ok: false,
					reason: "[board] new messages arrived; read_board before waiting again",
					head,
					unreadSeqs: unread.map((m) => m.seq),
				};
			}
			member.wake_mode = mentionsOnly ? "mentions" : "all";
			member.wait_since = Math.max(since, 0);
			member.state = "waiting";
			this.writeAtomicJson(this.membersPath, roster);
			return { ok: true, head };
		});
	}

	/**
	 * Board lag guard:
	 * Returns a one-time lag reminder if board head > last_read_seq and > last_nudged_seq.
	 */
	checkLagNudge(memberName: string): string | null {
		return this.withLock(() => {
			const roster = this.readRosterUnlocked();
			const member = roster.members[memberName];
			if (!member || member.killed) return null;
			const all = this.readAllMessagesUnlocked();
			const head = all.length > 0 ? all[all.length - 1]!.seq : 0;
			if (head <= member.last_read_seq || head <= member.last_nudged_seq) return null;
			const visibleUnread = all.some(
				(m) =>
					m.seq > member.last_read_seq &&
					m.agent !== memberName &&
					(memberSeesChannel(member, m.channel ?? "main") || isCalledOn(memberName, member, m)),
			);
			if (!visibleUnread) {
				member.last_nudged_seq = head;
				this.writeAtomicJson(this.membersPath, roster);
				return null;
			}
			const lastRead = member.last_read_seq;
			member.last_nudged_seq = head;
			this.writeAtomicJson(this.membersPath, roster);
			return `[board] the latest message is #${head} (you have read up to #${lastRead}). Read anything you have missed, and wait for messages when you have nothing left to do.`;
		});
	}

	/**
	 * Park stop guard:
	 * Returns a stop-blocking reminder if unread posts call on `memberName` beyond `last_park_blocked_seq`.
	 */
	checkParkGuard(memberName: string): string | null {
		return this.withLock(() => {
			const roster = this.readRosterUnlocked();
			const member = roster.members[memberName];
			if (!member || member.killed) return null;
			const all = this.readAllMessagesUnlocked();
			const unreadCalls = all.filter((m) => m.seq > member.last_read_seq && isCalledOn(memberName, member, m));
			if (unreadCalls.length === 0) return null;
			const newestCallSeq = unreadCalls[unreadCalls.length - 1]!.seq;
			if (newestCallSeq <= member.last_park_blocked_seq) return null;
			member.last_park_blocked_seq = newestCallSeq;
			this.writeAtomicJson(this.membersPath, roster);
			return "[board] new messages call on you; read_board before ending your turn";
		});
	}

	/**
	 * Deterministic zero-token stall detector (replaces LLM swarm_monitor cron):
	 * Triggers only when ALL live members (including coordinator) are waiting/stopped and job is not marked `[done]`.
	 */
	diagnoseStall(): StallDiagnosis | null {
		const roster = this.readRosterUnlocked();
		const liveEntries = Object.entries(roster.members).filter(([, m]) => !m.killed);
		if (liveEntries.length <= 1) return null; // Only coordinator, no live workers
		if (liveEntries.some(([, m]) => m.state === "working")) return null;

		const msgs = this.readAllMessagesUnlocked();
		if (msgs.length === 0) return null;
		const head = msgs[msgs.length - 1]!;
		if (head.agent === "coordinator" && head.text.trim().startsWith("[done]")) {
			return null;
		}

		// 1. Any waiting member was @mentioned after its own last_post_seq
		for (const [name, member] of liveEntries) {
			if (name === "coordinator") continue;
			const calls = msgs.filter((m) => m.seq > member.last_post_seq && isCalledOn(name, member, m));
			if (calls.length > 0) {
				const lastCall = calls[calls.length - 1]!;
				return {
					target: name,
					reason: `#${lastCall.seq} called on @${name}, who has not posted since`,
					cites: [lastCall.seq],
				};
			}
		}

		// 2. Unread worker posts after coordinator's last_read_seq
		const coord = roster.members.coordinator;
		if (coord) {
			const unreadForCoord = msgs.filter((m) => m.seq > coord.last_read_seq && m.agent !== "coordinator");
			if (unreadForCoord.length > 0) {
				return {
					target: "coordinator",
					reason: `unread worker post(s) ${unreadForCoord.map((m) => `#${m.seq}`).join(", ")} while everyone is waiting`,
					cites: unreadForCoord.map((m) => m.seq),
				};
			}
			// 3. Last post is from a worker and coordinator hasn't posted after it
			if (head.agent !== "coordinator") {
				return {
					target: "coordinator",
					reason: `all members are waiting after #${head.seq} (${head.agent}) with no [done] summary`,
					cites: [head.seq],
				};
			}
		}

		return null;
	}
}
