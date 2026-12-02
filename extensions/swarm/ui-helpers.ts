/**
 * Pure, zero-dependency layout/state helpers for the swarm board TUI.
 * No imports from @earendil-works/* so everything here is unit-testable
 * under plain Node (`node --test`). Only type-only imports from board.ts.
 */
import type { BoardMessage, MemberRecord, RosterFile, SwarmPlan } from "./board.ts";

// ---------------------------------------------------------------------------
// ANSI / width primitives
// ---------------------------------------------------------------------------

const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function stripAnsi(s: string): string {
	return s.replace(ANSI_RE, "");
}

/** Terminal display width of a single code point (East-Asian wide + emoji ≈ 2). */
export function charWidth(cp: number): number {
	if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0; // ZWJ / variation selectors
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2e80 && cp <= 0x303e) ||
		(cp >= 0x3041 && cp <= 0x33ff) ||
		(cp >= 0x3400 && cp <= 0x4dbf) ||
		(cp >= 0x4e00 && cp <= 0x9fff) ||
		(cp >= 0xa000 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe30 && cp <= 0xfe4f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1faff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	) {
		return 2;
	}
	return 1;
}

/** Visible terminal width of a string, ignoring ANSI SGR sequences. */
export function visibleWidth(s: string): number {
	const plain = stripAnsi(s);
	let w = 0;
	for (const ch of plain) {
		w += charWidth(ch.codePointAt(0)!);
	}
	return w;
}

interface Token {
	ansi: string; // raw SGR sequence ("" for text tokens)
	ch: string; // single code point ("" for ansi tokens)
	width: number;
}

function tokenize(s: string): Token[] {
	const out: Token[] = [];
	let i = 0;
	while (i < s.length) {
		if (s[i] === "\x1b" && s[i + 1] === "[") {
			const m = /^\x1b\[[0-9;]*m/.exec(s.slice(i));
			if (m) {
				out.push({ ansi: m[0], ch: "", width: 0 });
				i += m[0].length;
				continue;
			}
		}
		const cp = s.codePointAt(i)!;
		const ch = String.fromCodePoint(cp);
		out.push({ ansi: "", ch, width: charWidth(cp) });
		i += ch.length;
	}
	return out;
}

const RESET = "\x1b[0m";

/** Truncate to at most `width` visible columns; ANSI-aware, appends ellipsis when cut. */
export function truncateToWidth(s: string, width: number, ellipsis = "…"): string {
	if (width <= 0) return "";
	if (visibleWidth(s) <= width) return s;
	const ellW = visibleWidth(ellipsis);
	const target = Math.max(0, width - ellW);
	const tokens = tokenize(s);
	let out = "";
	let w = 0;
	let hadAnsi = false;
	for (const t of tokens) {
		if (t.ansi) {
			out += t.ansi;
			hadAnsi = true;
			continue;
		}
		if (w + t.width > target) break;
		out += t.ch;
		w += t.width;
	}
	out += ellipsis;
	if (hadAnsi) out += RESET;
	return out;
}

/** Truncate then right-pad with spaces to exactly `width` visible columns. */
export function padToWidth(s: string, width: number): string {
	const clipped = truncateToWidth(s, width);
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

/**
 * Word-wrap plain or ANSI-colored text to `width` columns.
 * - Honors explicit "\n" breaks.
 * - Breaks on spaces when possible; hard-breaks overlong words.
 * - ANSI SGR state is carried across wrapped lines (reset at EOL, re-opened on next line).
 * Never returns a line wider than `width`. Empty input yields [""].
 */
export function wrapText(text: string, width: number): string[] {
	if (width <= 0) return [""];
	const out: string[] = [];
	for (const paragraph of text.split("\n")) {
		out.push(...wrapParagraph(paragraph, width));
	}
	return out.length > 0 ? out : [""];
}

function wrapParagraph(paragraph: string, width: number): string[] {
	const tokens = tokenize(paragraph);
	if (tokens.length === 0) return [""];

	// Group tokens into word chunks and space runs.
	interface Chunk {
		toks: Token[];
		width: number;
		space: boolean;
	}
	const chunks: Chunk[] = [];
	for (const t of tokens) {
		const isSpace = t.ch === " ";
		const last = chunks[chunks.length - 1];
		if (t.ansi && last) {
			last.toks.push(t);
			continue;
		}
		if (last && (last.space === isSpace || t.ansi)) {
			last.toks.push(t);
			last.width += t.width;
		} else {
			chunks.push({ toks: [t], width: t.width, space: isSpace });
		}
	}

	const lines: string[] = [];
	let cur: Token[] = [];
	let curW = 0;
	let startActive: string[] = [];
	let active: string[] = [];
	let pending: Chunk | null = null; // space run awaiting the next word

	const applyAnsi = (code: string) => {
		if (code === RESET) active = [];
		else active.push(code);
	};
	const addTok = (t: Token) => {
		cur.push(t);
		curW += t.width;
		if (t.ansi) applyAnsi(t.ansi);
	};
	const flush = () => {
		let s = startActive.join("") + cur.map((t) => t.ansi || t.ch).join("");
		if (active.length > 0) s += RESET;
		lines.push(s);
		cur = [];
		curW = 0;
		startActive = [...active];
		pending = null;
	};

	for (const chunk of chunks) {
		if (chunk.space) {
			if (curW === 0 && cur.every((t) => t.ansi)) continue; // drop leading spaces
			if (pending) {
				// preserve runs of spaces
				pending.toks.push(...chunk.toks);
				pending.width += chunk.width;
			} else {
				pending = { toks: [...chunk.toks], width: chunk.width, space: true };
			}
			if (curW + pending.width > width) flush();
			continue;
		}
		// word chunk
		if (curW > 0 || cur.some((t) => !t.ansi)) {
			const need = (pending?.width ?? 0) + chunk.width;
			if (curW + need <= width) {
				if (pending) {
					for (const t of pending.toks) addTok(t);
					pending = null;
				}
				for (const t of chunk.toks) addTok(t);
				continue;
			}
			flush(); // move whole word to the next line (drop break spaces)
		}
		// place word on a fresh line; hard-split only if wider than the whole line
		for (const t of chunk.toks) {
			if (t.ansi) {
				addTok(t);
				continue;
			}
			if (curW + t.width > width && curW > 0) flush();
			addTok(t);
			if (curW >= width) flush();
		}
	}
	// final line (drop trailing pending spaces)
	let s = startActive.join("") + cur.map((t) => t.ansi || t.ch).join("");
	if (active.length > 0) s += RESET;
	lines.push(s);
	return lines;
}

// ---------------------------------------------------------------------------
// Box layout (guaranteed zero overflow)
// ---------------------------------------------------------------------------

export interface BoxLayout {
	boxW: number;
	innerW: number;
	top: string;
	bottom: string;
	row: (content: string) => string;
}

/**
 * Build a rounded box layout for a given terminal width.
 * Every produced line has visible width <= width (and box lines exactly boxW).
 */
export function makeBox(width: number, maxBoxW = 112): BoxLayout {
	const boxW = Math.max(20, Math.min(width, maxBoxW));
	const innerW = boxW - 2;
	return {
		boxW,
		innerW,
		top: `╭${"─".repeat(innerW)}╮`,
		bottom: `╰${"─".repeat(innerW)}╯`,
		row: (content: string) => `│${padToWidth(` ${content}`, innerW)}│`,
	};
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

export const TABS = ["overview", "board", "members", "graph"] as const;
export type TabId = (typeof TABS)[number];

export function tabFromKey(key: string): TabId | null {
	if (key === "1") return "overview";
	if (key === "2") return "board";
	if (key === "3") return "members";
	if (key === "4") return "graph";
	return null;
}

export function nextTab(current: TabId, dir: 1 | -1 = 1): TabId {
	const idx = TABS.indexOf(current);
	return TABS[(idx + dir + TABS.length) % TABS.length]!;
}

// ---------------------------------------------------------------------------
// Channel filter
// ---------------------------------------------------------------------------

export function normalizeChannelLocal(ch?: string): string {
	if (!ch || !ch.trim()) return "main";
	return ch.trim().replace(/^#/, "").toLowerCase();
}

/** Filter options: "all", "main", then every known channel (roster + seen in messages), sorted. */
export function channelFilterOptions(roster: Pick<RosterFile, "channels">, messages: BoardMessage[]): string[] {
	const set = new Set<string>(Object.keys(roster.channels));
	for (const m of messages) set.add(normalizeChannelLocal(m.channel));
	set.delete("main");
	return ["all", "main", ...Array.from(set).sort()];
}

export function cycleChannelFilter(current: string, options: string[], dir: 1 | -1 = 1): string {
	if (options.length === 0) return "all";
	const idx = options.indexOf(current);
	if (idx === -1) return options[0]!;
	return options[(idx + dir + options.length) % options.length]!;
}

export function filterMessages(messages: BoardMessage[], filter: string): BoardMessage[] {
	if (filter === "all") return messages;
	const norm = normalizeChannelLocal(filter);
	return messages.filter((m) => normalizeChannelLocal(m.channel) === norm);
}

// ---------------------------------------------------------------------------
// Feed formatting (pure, ANSI-free; coloring happens in the component)
// ---------------------------------------------------------------------------

export interface FeedLine {
	seq: number;
	agent: string;
	channel: string;
	time: string;
	kind: "header" | "body";
	text: string;
}

/** Format messages into wrapped header + body lines fitting `width` columns. */
export function formatFeed(messages: BoardMessage[], width: number): FeedLine[] {
	const out: FeedLine[] = [];
	for (const msg of messages) {
		const timeShort = msg.time.split(" ")[1] ?? msg.time;
		const channel = normalizeChannelLocal(msg.channel);
		const chTag = channel !== "main" ? `#${channel} ` : "";
		const header = `#${msg.seq} ${timeShort} ${chTag}${msg.agent}:`;
		for (const hl of wrapText(header, width)) {
			out.push({ seq: msg.seq, agent: msg.agent, channel, time: timeShort, kind: "header", text: hl });
		}
		for (const bl of wrapText(msg.text, width)) {
			out.push({ seq: msg.seq, agent: msg.agent, channel, time: timeShort, kind: "body", text: bl });
		}
	}
	return out;
}

/** Clamp a scroll offset (lines from bottom) into [0, max(0, total - pageSize)]. */
export function clampScroll(offset: number, totalLines: number, pageSize: number): number {
	const maxScroll = Math.max(0, totalLines - pageSize);
	return Math.max(0, Math.min(offset, maxScroll));
}

/** Slice the visible window of `pageSize` lines ending `offset` lines above the bottom. */
export function scrollSlice<T>(items: T[], offset: number, pageSize: number): { slice: T[]; offset: number; maxScroll: number } {
	const clamped = clampScroll(offset, items.length, pageSize);
	const end = Math.max(0, items.length - clamped);
	const start = Math.max(0, end - pageSize);
	return { slice: items.slice(start, end), offset: clamped, maxScroll: Math.max(0, items.length - pageSize) };
}

// ---------------------------------------------------------------------------
// Members / overview
// ---------------------------------------------------------------------------

export function sortMembers(members: Record<string, MemberRecord>): Array<[string, MemberRecord]> {
	return Object.entries(members).sort(([a], [b]) => {
		if (a === "coordinator") return -1;
		if (b === "coordinator") return 1;
		return a.localeCompare(b);
	});
}

export function unreadCount(m: MemberRecord, head: number): number {
	if (m.killed) return 0;
	return Math.max(0, head - m.last_read_seq);
}

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function spinnerFrame(tick: number): string {
	const n = SPINNER_FRAMES.length;
	return SPINNER_FRAMES[((tick % n) + n) % n]!;
}

/** Badge text for a member card, e.g. "⠹ working", "○ waiting", "■ stopped", "✕ killed". */
export function memberBadge(m: MemberRecord, tick: number): string {
	if (m.killed) return "✕ killed";
	if (m.state === "working") return `${spinnerFrame(tick)} working`;
	if (m.state === "stopped") return "■ stopped";
	return "○ waiting";
}

/** Pure summary lines for the Overview tab from plan.json (wrapped to width). */
export function planSummaryLines(plan: SwarmPlan | null, width: number): string[] {
	const out: string[] = [];
	if (!plan) {
		out.push(...wrapText("(no plan.json yet — coordinator can set one via swarm plan)", width));
		return out;
	}
	if (plan.goal?.title) {
		out.push(...wrapText(`Goal: ${plan.goal.title}`, width));
		if (plan.goal.line) out.push(...wrapText(`  ${plan.goal.line}`, width));
	}
	for (const thread of plan.threads ?? []) {
		out.push(...wrapText(`Thread ${thread.id}: ${thread.title}`, width));
		if (thread.goal) out.push(...wrapText(`  goal: ${thread.goal}`, width));
		if (thread.tasks.length > 0) out.push(...wrapText(`  tasks: ${thread.tasks.join(", ")}`, width));
	}
	const tasks = Object.entries(plan.tasks ?? {});
	if (tasks.length > 0) {
		out.push(...wrapText("Tasks:", width));
		for (const [name, status] of tasks) {
			out.push(...wrapText(`  ${name}: ${status}`, width));
		}
	}
	if (out.length === 0) out.push(...wrapText("(plan.json is empty)", width));
	return out;
}

// ---------------------------------------------------------------------------
// Composer (pure reducer)
// ---------------------------------------------------------------------------

export interface ComposerState {
	active: boolean;
	text: string;
	channel?: string;
	submitting: boolean;
	error: string;
}

export const INITIAL_COMPOSER: ComposerState = {
	active: false,
	text: "",
	submitting: false,
	error: "",
};

export type ComposerKey =
	| { type: "char"; char: string }
	| { type: "backspace" }
	| { type: "enter" }
	| { type: "escape" };

export interface ComposerResult {
	state: ComposerState;
	action: "none" | "submit" | "cancel";
}

/** Pure composer reducer. `submit` fires only for non-empty trimmed text. */
export function composerReduce(state: ComposerState, key: ComposerKey): ComposerResult {
	if (!state.active) return { state, action: "none" };
	if (key.type === "escape") {
		return { state: { ...INITIAL_COMPOSER }, action: "cancel" };
	}
	if (state.submitting) return { state, action: "none" };
	if (key.type === "backspace") {
		const chars = Array.from(state.text);
		chars.pop();
		return { state: { ...state, text: chars.join(""), error: "" }, action: "none" };
	}
	if (key.type === "enter") {
		if (!state.text.trim()) {
			return { state: { ...state, error: "Message cannot be empty" }, action: "none" };
		}
		return { state: { ...state, submitting: true, error: "" }, action: "submit" };
	}
	// printable char (ignore control chars)
	if (key.char.length > 0 && key.char >= " ") {
		return { state: { ...state, text: state.text + key.char, error: "" }, action: "none" };
	}
	return { state, action: "none" };
}

/** Wrap the composer prompt + text + cursor for display within `width` columns. */
export function composerDisplayLines(state: ComposerState, width: number): string[] {
	const chTag = state.channel && state.channel !== "main" ? `#${state.channel} ` : "";
	const prompt = `msg ${chTag}> `;
	const cursor = state.submitting ? "…" : "▌";
	const full = prompt + state.text + cursor;
	const lines = wrapText(full, width);
	// keep only the tail so the cursor is always visible
	return lines.slice(-3);
}

// ---------------------------------------------------------------------------
// Error classification (pure local copy; engine may expose its own later)
// ---------------------------------------------------------------------------

/** Classify a member error message as quota/rate-limit vs generic error. */
export function classifyErrorKindLocal(errMsg?: string): "quota" | "error" | null {
	if (!errMsg || !errMsg.trim()) return null;
	if (/429|rate[ _-]?limit|quota|MODEL_NOT_IN_PLAN|insufficient_quota|overloaded|resource[ _-]?exhausted/i.test(errMsg)) {
		return "quota";
	}
	return "error";
}

// ---------------------------------------------------------------------------
// Plan / thread status derivation (pure)
// ---------------------------------------------------------------------------

export type ThreadStatus = "done" | "active" | "pending";

export interface ThreadView {
	id: string;
	title: string;
	goal: string;
	status: ThreadStatus;
	tasks: string[];
}

export interface PlanView {
	threads: ThreadView[];
	failedMembers: string[];
	doneCount: number;
	totalCount: number;
}

/** Whether a post is a completion report (`[done]` marker anywhere in the text). */
export function isDonePost(text: string): boolean {
	return /\[done\]/i.test(text);
}

/**
 * Derive per-thread done/active/pending status from plan.json, board posts and
 * the roster. A thread is `done` when a [done] post cites its id/title or a
 * member named in its tasks reported [done] (or plan.tasks marks it done).
 * It is `active` when a named live member is working or has posted; otherwise
 * `pending` (also for threads with no recognizable assignee).
 */
export function derivePlanView(
	plan: SwarmPlan | null,
	messages: BoardMessage[],
	roster: Pick<RosterFile, "members">,
): PlanView {
	const entries = Object.entries(roster.members);
	const live = entries.filter(([, m]) => !m.killed);
	const failedMembers = live
		.filter(([, m]) => m.state === "stopped" || !!m.last_error)
		.map(([n]) => n)
		.sort();
	const donePosts = messages.filter((m) => isDonePost(m.text));
	const threads: ThreadView[] = [];
	for (const t of plan?.threads ?? []) {
		const haystack = `${t.id} ${t.title} ${t.goal} ${t.tasks.join(" ")}`.toLowerCase();
		const named = live.filter(([n]) => haystack.includes(n.toLowerCase()));
		const citedDone = donePosts.some((m) => {
			const txt = m.text.toLowerCase();
			return txt.includes(t.id.toLowerCase()) || (t.title.length > 0 && txt.includes(t.title.toLowerCase()));
		});
		const memberDone = named.some(([n]) => donePosts.some((m) => m.agent === n));
		const taskDone = t.tasks.some((task) =>
			Object.entries(plan?.tasks ?? {}).some(([name, status]) => task.includes(name) && /done|complete/i.test(status)),
		);
		let status: ThreadStatus;
		if (citedDone || memberDone || taskDone) {
			status = "done";
		} else if (named.length > 0) {
			status = named.some(([, m]) => m.state === "working" || m.last_post_seq > 0) ? "active" : "pending";
		} else {
			// No recognizable assignee: stay pending until a [done] post cites it.
			status = "pending";
		}
		threads.push({ id: t.id, title: t.title, goal: t.goal, status, tasks: t.tasks });
	}
	return {
		threads,
		failedMembers,
		doneCount: threads.filter((t) => t.status === "done").length,
		totalCount: threads.length,
	};
}

/** Status glyph for a thread view. */
export function threadStatusGlyph(status: ThreadStatus): string {
	if (status === "done") return "✔";
	if (status === "active") return "●";
	return "○";
}

/** Overview lines: goal + thread statuses + failed/quota members, wrapped to width. */
export function overviewPlanLines(
	plan: SwarmPlan | null,
	view: PlanView,
	roster: Pick<RosterFile, "members">,
	width: number,
): string[] {
	const out: string[] = [];
	const push = (s: string) => out.push(...wrapText(s, width));
	if (!plan) {
		push("(no plan.json yet — coordinator can set one via swarm plan)");
	} else {
		if (plan.goal?.title) {
			push(`Goal: ${plan.goal.title}`);
			if (plan.goal.line) push(`  ${plan.goal.line}`);
		}
		if (view.threads.length > 0) {
			push(`Threads: ${view.doneCount}/${view.totalCount} done`);
			for (const t of view.threads) {
				push(`  ${threadStatusGlyph(t.status)} ${t.id}: ${t.title} [${t.status}]`);
			}
		} else if (!plan.goal?.title && Object.keys(plan.tasks ?? {}).length === 0) {
			push("(plan.json is empty)");
		}
		for (const [name, status] of Object.entries(plan.tasks ?? {})) {
			push(`  task ${name}: ${status}`);
		}
	}
	if (view.failedMembers.length > 0) {
		const tags = view.failedMembers.map((n) => {
			const kind = classifyErrorKindLocal(roster.members[n]?.last_error);
			return `@${n}${kind === "quota" ? " (quota)" : ""}`;
		});
		push(`⚠ failed/quota: ${tags.join(", ")}`);
	}
	return out;
}

// ---------------------------------------------------------------------------
// Multi-column member cards (Overview)
// ---------------------------------------------------------------------------

/** One rendered member card cell: fixed visible width, ANSI-aware. */
export interface MemberCardCell {
	name: string;
	lines: string[];
}

export interface MemberCardOptions {
	tick?: number;
	head?: number;
	/** Optional sprite renderer (e.g. bee.ts renderBeeSprite); lines are used verbatim. */
	beeSprite?: (name: string, m: MemberRecord, tick: number) => string[];
	/** Column width per card (visible columns). */
	cardWidth?: number;
}

/** Plain-text card body lines (no ANSI): badge, model, unread, error/activity. */
export function memberCardBody(m: MemberRecord, head: number, tick: number, width: number): string[] {
	const out: string[] = [];
	out.push(truncateToWidth(memberBadge(m, tick), width));
	out.push(truncateToWidth(m.model, width));
	const unread = unreadCount(m, head);
	const bits: string[] = [];
	if (unread > 0) bits.push(`+${unread} unread`);
	if (m.workspace_mode !== "inherit") bits.push(`[${m.workspace_mode}]`);
	if (bits.length > 0) out.push(truncateToWidth(bits.join(" "), width));
	if (m.last_error) {
		const kind = classifyErrorKindLocal(m.last_error);
		out.push(truncateToWidth(`! ${kind === "quota" ? "QUOTA " : ""}${m.last_error}`, width));
	} else if (m.last_activity) {
		out.push(truncateToWidth(`· ${m.last_activity}`, width));
	}
	return out;
}

/**
 * Lay out member cards into `cols` columns of `cardWidth` visible columns,
 * separated by two spaces. Killed members are collapsed into a summary line
 * appended after the grid. Every returned line fits `width` columns.
 */
export function memberCardGrid(
	members: Array<[string, MemberRecord]>,
	width: number,
	opts: MemberCardOptions = {},
): string[] {
	const tick = opts.tick ?? 0;
	const head = opts.head ?? 0;
	const live = members.filter(([, m]) => !m.killed);
	const killed = members.filter(([, m]) => m.killed);
	const out: string[] = [];
	if (live.length === 0 && killed.length === 0) {
		out.push(truncateToWidth("(no members)", width));
		return out;
	}
	const gap = 2;
	const cols = Math.max(1, Math.min(opts.cardWidth ? Math.floor((width + gap) / (opts.cardWidth + gap)) : Math.floor((width + gap) / (26 + gap)), 4));
	const cardWidth = opts.cardWidth ?? Math.max(10, Math.floor((width - gap * (cols - 1)) / cols));
	const cells: MemberCardCell[] = live.map(([name, m]) => {
		const sprite = opts.beeSprite ? opts.beeSprite(name, m, tick) : [];
		const body = memberCardBody(m, head, tick, cardWidth);
		const lines = [...sprite.map((l) => truncateToWidth(l, cardWidth)), padToWidth(name, cardWidth), ...body];
		return { name, lines: lines.map((l) => padToWidth(l, cardWidth)) };
	});
	for (let i = 0; i < cells.length; i += cols) {
		const rowCells = cells.slice(i, i + cols);
		const height = Math.max(...rowCells.map((c) => c.lines.length));
		for (let r = 0; r < height; r++) {
			const parts = rowCells.map((c) => c.lines[r] ?? " ".repeat(cardWidth));
			out.push(truncateToWidth(parts.join(" ".repeat(gap)), width));
		}
		out.push("");
	}
	if (out[out.length - 1] === "") out.pop();
	if (killed.length > 0) {
		out.push(truncateToWidth(`✕ killed (${killed.length}): ${killed.map(([n]) => n).join(", ")}`, width));
	}
	return out;
}

// ---------------------------------------------------------------------------
// Post selection / Full Message Reader (pure helpers)
// ---------------------------------------------------------------------------

/** Clamp a post selection index into [0, len-1] (0 for empty). */
export function clampPostIdx(idx: number, len: number): number {
	if (len <= 0) return 0;
	return Math.max(0, Math.min(idx, len - 1));
}

/** Extract `#123` sequence references from text, in order, deduped. */
export function extractSeqRefs(text: string): number[] {
	const out: number[] = [];
	for (const m of text.matchAll(/#(\d+)\b/g)) {
		const n = Number.parseInt(m[1]!, 10);
		if (!out.includes(n)) out.push(n);
	}
	return out;
}

export interface ReaderLine {
	kind: "header" | "body" | "refs";
	text: string;
}

/** Build the full (pre-scroll) reader body for one post, wrapped to width. */
export function buildReaderLines(msg: BoardMessage, width: number): ReaderLine[] {
	const out: ReaderLine[] = [];
	const channel = normalizeChannelLocal(msg.channel);
	const chTag = channel !== "main" ? ` · #${channel}` : "";
	for (const hl of wrapText(`#${msg.seq} ${msg.agent} · ${msg.time}${chTag}`, width)) {
		out.push({ kind: "header", text: hl });
	}
	for (const bl of wrapText(msg.text, width)) {
		out.push({ kind: "body", text: bl });
	}
	const refs = extractSeqRefs(msg.text).filter((s) => s !== msg.seq);
	if (refs.length > 0) {
		for (const rl of wrapText(`refs: ${refs.map((s) => `#${s}`).join(" ")} (n/p follow)`, width)) {
			out.push({ kind: "refs", text: rl });
		}
	}
	return out;
}

/**
 * Feed window that keeps the selected post's header visible.
 * Returns the line slice plus the clamped scroll offset (lines above bottom).
 */
export function feedWindowForPost(
	feed: FeedLine[],
	postSeq: number,
	currentOffset: number,
	pageSize: number,
): { slice: FeedLine[]; offset: number; maxScroll: number } {
	const maxScroll = Math.max(0, feed.length - pageSize);
	let offset = clampScroll(currentOffset, feed.length, pageSize);
	const headerIdx = feed.findIndex((f) => f.kind === "header" && f.seq === postSeq);
	if (headerIdx >= 0) {
		const end = feed.length - offset; // exclusive
		const start = Math.max(0, end - pageSize);
		if (headerIdx < start) {
			offset = clampScroll(feed.length - headerIdx - 1, feed.length, pageSize);
		} else if (headerIdx >= end) {
			offset = clampScroll(feed.length - headerIdx - pageSize, feed.length, pageSize);
		}
	}
	return { ...scrollSlice(feed, offset, pageSize), offset };
}

// ---------------------------------------------------------------------------
// Goto-seq prompt (pure reducer)
// ---------------------------------------------------------------------------

export interface GotoState {
	active: boolean;
	text: string;
}

export const INITIAL_GOTO: GotoState = { active: false, text: "" };

export type GotoKey = { type: "char"; char: string } | { type: "backspace" } | { type: "enter" } | { type: "escape" };

export interface GotoResult {
	state: GotoState;
	action: "none" | "jump" | "cancel";
	seq?: number;
}

export function gotoReduce(state: GotoState, key: GotoKey): GotoResult {
	if (!state.active) return { state, action: "none" };
	if (key.type === "escape") return { state: { ...INITIAL_GOTO }, action: "cancel" };
	if (key.type === "backspace") {
		const chars = Array.from(state.text);
		chars.pop();
		return { state: { ...state, text: chars.join("") }, action: "none" };
	}
	if (key.type === "enter") {
		const n = Number.parseInt(state.text, 10);
		if (!Number.isFinite(n) || n <= 0 || !/^\d+$/.test(state.text)) {
			return { state: { ...INITIAL_GOTO }, action: "cancel" };
		}
		return { state: { ...INITIAL_GOTO }, action: "jump", seq: n };
	}
	if (/^[0-9]$/.test(key.char)) {
		return { state: { ...state, text: (state.text + key.char).slice(0, 9) }, action: "none" };
	}
	return { state, action: "none" };
}

// ---------------------------------------------------------------------------
// Cross-Provider Model Switcher (pure reducer + display)
// ---------------------------------------------------------------------------

export interface ModelEntry {
	provider: string;
	id: string;
	name?: string;
}

export function modelSpec(m: ModelEntry): string {
	return `${m.provider}/${m.id}`;
}

export interface ModelPickerState {
	active: boolean;
	member: string;
	filter: string;
	selectedIdx: number;
	models: ModelEntry[];
	loading: boolean;
	switching: boolean;
	error: string;
}

export const INITIAL_PICKER: ModelPickerState = {
	active: false,
	member: "",
	filter: "",
	selectedIdx: 0,
	models: [],
	loading: false,
	switching: false,
	error: "",
};

/** Case-insensitive substring filter over provider/id and display name. */
export function filterModels(models: ModelEntry[], filter: string): ModelEntry[] {
	const f = filter.trim().toLowerCase();
	if (!f) return models;
	return models.filter(
		(m) => modelSpec(m).toLowerCase().includes(f) || (m.name ?? "").toLowerCase().includes(f),
	);
}

export type PickerKey =
	| { type: "char"; char: string }
	| { type: "backspace" }
	| { type: "up" }
	| { type: "down" }
	| { type: "enter" }
	| { type: "escape" };

export interface PickerResult {
	state: ModelPickerState;
	action: "none" | "switch" | "cancel";
	model?: ModelEntry;
}

/** Pure model-picker reducer: incremental filter typing, ↑↓ select, Enter switch, Esc cancel. */
export function modelPickerReduce(state: ModelPickerState, key: PickerKey): PickerResult {
	if (!state.active) return { state, action: "none" };
	if (key.type === "escape") return { state: { ...INITIAL_PICKER }, action: "cancel" };
	if (state.loading || state.switching) return { state, action: "none" };
	const visible = filterModels(state.models, state.filter);
	if (key.type === "up" || key.type === "down") {
		if (visible.length === 0) return { state, action: "none" };
		const dir = key.type === "down" ? 1 : -1;
		const idx = Math.max(0, Math.min(visible.length - 1, state.selectedIdx + dir));
		return { state: { ...state, selectedIdx: idx }, action: "none" };
	}
	if (key.type === "enter") {
		const pick = visible[Math.max(0, Math.min(state.selectedIdx, visible.length - 1))];
		if (!pick) return { state: { ...state, error: "No model matches the filter" }, action: "none" };
		return { state: { ...state, switching: true, error: "" }, action: "switch", model: pick };
	}
	if (key.type === "backspace") {
		const chars = Array.from(state.filter);
		chars.pop();
		return { state: { ...state, filter: chars.join(""), selectedIdx: 0, error: "" }, action: "none" };
	}
	if (key.char.length > 0 && key.char >= " " && !key.char.includes("\x1b")) {
		return { state: { ...state, filter: state.filter + key.char, selectedIdx: 0, error: "" }, action: "none" };
	}
	return { state, action: "none" };
}

/** Render the picker modal body (ANSI-free) within `width`; max `page` model rows. */
export function modelPickerLines(state: ModelPickerState, width: number, page = 8): string[] {
	const out: string[] = [];
	const push = (s: string) => out.push(truncateToWidth(s, width));
	push(`Model switcher · @${state.member}`);
	push(`filter: ${state.filter}${state.loading || state.switching ? "" : "▌"}`);
	if (state.loading) {
		push("loading models…");
		return out;
	}
	const visible = filterModels(state.models, state.filter);
	if (visible.length === 0) {
		push(state.models.length === 0 ? "(no models available)" : "(no match)");
	} else {
		const idx = Math.max(0, Math.min(state.selectedIdx, visible.length - 1));
		const start = Math.max(0, Math.min(idx - Math.floor(page / 2), visible.length - page));
		const window = visible.slice(start, start + page);
		for (let i = 0; i < window.length; i++) {
			const m = window[i]!;
			const sel = start + i === idx ? "▶ " : "  ";
			const nameTag = m.name && m.name !== m.id ? ` (${m.name})` : "";
			push(`${sel}${modelSpec(m)}${nameTag}`);
		}
		if (visible.length > page) push(`… ${visible.length} models, ${start + 1}-${start + window.length} shown`);
	}
	if (state.error) push(`! ${state.error}`);
	push(state.switching ? "switching…" : "type filter · ↑↓ select · Enter switch · Esc cancel");
	return out;
}

// ---------------------------------------------------------------------------
// @mention collaboration graph (pure)
// ---------------------------------------------------------------------------

export interface GraphEdge {
	from: string;
	to: string;
	count: number;
	lastSeq: number;
}

export interface UnansweredPing {
	member: string;
	seq: number;
	from: string;
}

export interface MentionGraph {
	edges: GraphEdge[];
	unanswered: UnansweredPing[];
}

const MENTION_TOKEN_RE = /(?:^|[^a-zA-Z0-9_-])@(#?[a-zA-Z0-9][a-zA-Z0-9_-]{0,23})(?![a-zA-Z0-9_-])/g;

/**
 * Compute the directed @mention collaboration graph. Edges aggregate per
 * (from → to) pair with counts and the latest seq. `@all` fans out to every
 * other live member. A ping is unanswered when the target has not posted
 * since the ping (last_post_seq < seq) and is still live.
 */
export function computeMentionGraphLocal(
	messages: BoardMessage[],
	roster: Pick<RosterFile, "members">,
): MentionGraph {
	const names = Object.keys(roster.members).map((n) => n.toLowerCase());
	const nameSet = new Set(names);
	const liveNames = Object.entries(roster.members)
		.filter(([, m]) => !m.killed)
		.map(([n]) => n.toLowerCase());
	const edgeMap = new Map<string, GraphEdge>();
	const unanswered: UnansweredPing[] = [];
	const addEdge = (from: string, to: string, seq: number) => {
		const key = `${from}\u0000${to}`;
		const e = edgeMap.get(key);
		if (e) {
			e.count++;
			e.lastSeq = Math.max(e.lastSeq, seq);
		} else {
			edgeMap.set(key, { from, to, count: 1, lastSeq: seq });
		}
	};
	for (const msg of messages) {
		const from = msg.agent.toLowerCase();
		const targets = new Set<string>();
		let all = false;
		for (const m of msg.text.matchAll(MENTION_TOKEN_RE)) {
			const token = m[1]!.toLowerCase();
			if (token === "all") all = true;
			else if (!token.startsWith("#")) targets.add(token);
		}
		if (all) {
			for (const n of liveNames) if (n !== from) targets.add(n);
		}
		for (const to of targets) {
			if (to === from) continue;
			// resolve numbered group prefixes: @worker matches worker-1..
			const resolved = nameSet.has(to)
				? [to]
				: liveNames.filter((n) => {
						const dash = n.lastIndexOf("-");
						return dash > 0 && /^\d+$/.test(n.slice(dash + 1)) && n.slice(0, dash) === to;
					});
			for (const r of resolved) {
				if (r === from) continue;
				addEdge(from, r, msg.seq);
				const rec = roster.members[r];
				if (rec && !rec.killed && rec.last_post_seq < msg.seq) {
					unanswered.push({ member: r, seq: msg.seq, from: msg.agent });
				}
			}
		}
	}
	const edges = Array.from(edgeMap.values()).sort(
		(a, b) => b.count - a.count || b.lastSeq - a.lastSeq || a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
	);
	return { edges, unanswered };
}

/** Render the collaboration graph as plain lines within `width`. */
export function graphLines(graph: MentionGraph, width: number): string[] {
	const out: string[] = [];
	const push = (s: string) => out.push(...wrapText(s, width));
	if (graph.edges.length === 0) {
		push("(no @mention traffic yet)");
	} else {
		push(`MENTION GRAPH (${graph.edges.length} edges)`);
		for (const e of graph.edges) {
			const bar = "─".repeat(Math.max(1, Math.min(e.count, 12)));
			push(`  @${e.from} ${bar}▶ @${e.to}  ×${e.count} (last #${e.lastSeq})`);
		}
	}
	if (graph.unanswered.length > 0) {
		const latest = new Map<string, UnansweredPing>();
		for (const u of graph.unanswered) {
			const prev = latest.get(u.member);
			if (!prev || u.seq > prev.seq) latest.set(u.member, u);
		}
		push(`UNANSWERED PINGS (${graph.unanswered.length})`);
		for (const u of latest.values()) {
			push(`  ⚠ @${u.member} has not replied to #${u.seq} from @${u.from}`);
		}
	}
	return out;
}