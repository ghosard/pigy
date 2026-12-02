import * as fs from "node:fs";
import * as path from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type Focusable, matchesKey } from "@earendil-works/pi-tui";
import type { MemberRecord, SwarmBoard } from "./board.ts";
import {
	type ComposerState,
	INITIAL_COMPOSER,
	INITIAL_GOTO,
	INITIAL_PICKER,
	type GotoState,
	type ModelEntry,
	type ModelPickerState,
	type TabId,
	buildReaderLines,
	channelFilterOptions,
	clampPostIdx,
	clampScroll,
	classifyErrorKindLocal,
	composerDisplayLines,
	composerReduce,
	computeMentionGraphLocal,
	cycleChannelFilter,
	derivePlanView,
	extractSeqRefs,
	feedWindowForPost,
	filterMessages,
	formatFeed,
	gotoReduce,
	graphLines,
	makeBox,
	memberBadge,
	memberCardGrid,
	modelPickerLines,
	modelPickerReduce,
	modelSpec,
	nextTab,
	overviewPlanLines,
	padToWidth,
	scrollSlice,
	sortMembers,
	stripAnsi,
	tabFromKey,
	truncateToWidth,
	unreadCount,
	wrapText,
} from "./ui-helpers.ts";

export interface SwarmBoardOverlayOptions {
	board: SwarmBoard;
	theme: Theme;
	onKillMember?: (name: string) => Promise<void>;
	onClose: () => void;
	requestRender: () => void;
	/** Optional host-provided post hook (wakes targets, updates footer). Falls back to board.postMessage("coordinator", ...). */
	onPostMessage?: (text: string, channel?: string) => Promise<void>;
	/** Optional host hook listing available cross-provider models (for the 'M' picker). */
	onListModels?: () => Promise<ModelEntry[]>;
	/** Optional host hook hot-switching a member's model. */
	onSwitchModel?: (name: string, spec: string) => Promise<void>;
	/** Optional sprite renderer (e.g. bee.ts renderBeeSprite) for Overview member cards. */
	beeSprite?: (name: string, m: MemberRecord, tick: number) => string[];
}

function summarizeSessionTail(sessionFile: string | undefined, maxItems = 12): string[] {
	if (!sessionFile || !fs.existsSync(sessionFile)) {
		return ["(no session transcript file yet)"];
	}
	try {
		const raw = fs.readFileSync(sessionFile, "utf8");
		const out: string[] = [];
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			let obj: Record<string, unknown>;
			try {
				obj = JSON.parse(trimmed) as Record<string, unknown>;
			} catch {
				continue;
			}
			if (obj.type !== "message") continue;
			const msg = obj.message as { role?: string; content?: unknown } | undefined;
			if (!msg?.role) continue;
			if (msg.role === "toolResult") continue;
			const parts: string[] = [];
			if (typeof msg.content === "string") {
				parts.push(msg.content);
			} else if (Array.isArray(msg.content)) {
				for (const blk of msg.content) {
					if (!blk || typeof blk !== "object") continue;
					const b = blk as { type?: string; text?: string; name?: string };
					if (b.type === "text" && b.text) parts.push(b.text);
					else if (b.type === "toolCall" && b.name) parts.push(`[tool:${b.name}]`);
				}
			}
			const flat = parts.join(" ").replace(/\s+/g, " ").trim();
			if (!flat) continue;
			out.push(`${msg.role}: ${flat}`);
		}
		return out.length > 0 ? out.slice(-maxItems) : ["(no messages recorded yet)"];
	} catch (err) {
		return [`(failed to read transcript: ${String(err)})`];
	}
}

function readStderrTail(boardDir: string, memberName: string, maxLines = 3): string[] {
	const p = path.join(boardDir, "sessions", memberName, "stderr.log");
	if (!fs.existsSync(p)) return [];
	try {
		const lines = fs.readFileSync(p, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
		return lines.slice(-maxLines);
	} catch {
		return [];
	}
}

const BOARD_PAGE = 14;
const DETAIL_PAGE = 16;
const READER_PAGE = 16;
const PICKER_PAGE = 8;

/**
 * Interactive `/swarm board` (Alt+S) overlay component.
 * Four tabs (1/2/3/4 or Tab/Shift-Tab): Overview (plan + thread statuses +
 * multi-column member cards), Board (post selection; Enter opens the Full
 * Message Reader; g/# jumps to a seq), Members (Enter detail, M opens the
 * cross-provider Model Switcher), Graph (@mention collaboration graph).
 * Press `m` for the inline message composer.
 */
export class SwarmBoardOverlay implements Component, Focusable {
	focused = false;
	private readonly board: SwarmBoard;
	private readonly theme: Theme;
	private readonly onKillMember?: (name: string) => Promise<void>;
	private readonly onClose: () => void;
	private readonly requestRender: () => void;
	private readonly onPostMessage?: (text: string, channel?: string) => Promise<void>;
	private readonly onListModels?: () => Promise<ModelEntry[]>;
	private readonly onSwitchModel?: (name: string, spec: string) => Promise<void>;
	private readonly beeSprite?: (name: string, m: MemberRecord, tick: number) => string[];
	private tab: TabId = "overview";
	private selectedMemberIdx = 0;
	private detailMember: string | null = null;
	private detailScroll = 0;
	private boardScroll = 0;
	private boardSelectedIdx = 0;
	private lastBoardMaxScroll = 0;
	private lastDetailMaxScroll = 0;
	private readerSeq: number | null = null;
	private readerScroll = 0;
	private lastReaderMaxScroll = 0;
	private goto: GotoState = { ...INITIAL_GOTO };
	private picker: ModelPickerState = { ...INITIAL_PICKER };
	private channelFilter = "all";
	private composer: ComposerState = { ...INITIAL_COMPOSER };
	private tick = 0;
	private timer: NodeJS.Timeout | null = null;
	private statusNotice = "";

	constructor(opts: SwarmBoardOverlayOptions) {
		this.board = opts.board;
		this.theme = opts.theme;
		this.onKillMember = opts.onKillMember;
		this.onClose = opts.onClose;
		this.requestRender = opts.requestRender;
		this.onPostMessage = opts.onPostMessage;
		this.onListModels = opts.onListModels;
		this.onSwitchModel = opts.onSwitchModel;
		this.beeSprite = opts.beeSprite;
		this.timer = setInterval(() => {
			this.tick++;
			this.requestRender();
		}, 250);
		this.timer.unref?.();
	}

	private getSortedMembers(): Array<[string, MemberRecord]> {
		return sortMembers(this.board.readRoster().members);
	}

	private getFilteredMessages() {
		return filterMessages(this.board.readAllMessages(), this.channelFilter);
	}

	/** Switch tabs; entering Board selects the newest post (feed opens at bottom). */
	private switchTab(tab: TabId): void {
		if (tab === "board" && this.tab !== "board") {
			const posts = this.getFilteredMessages();
			this.boardSelectedIdx = Math.max(0, posts.length - 1);
			this.boardScroll = 0;
		}
		this.tab = tab;
	}

	// -------------------------------------------------------------------------
	// Input
	// -------------------------------------------------------------------------

	handleInput(data: string): void {
		if (this.composer.active) {
			this.handleComposerInput(data);
			return;
		}
		if (this.picker.active) {
			this.handlePickerInput(data);
			return;
		}
		if (this.readerSeq !== null) {
			this.handleReaderInput(data);
			return;
		}
		if (this.goto.active) {
			this.handleGotoInput(data);
			return;
		}
		if (this.detailMember !== null) {
			this.handleDetailInput(data);
			return;
		}

		if (matchesKey(data, "escape") || data === "q" || data === "Q") {
			// Clear the animation timer before closing so no render fires on a dead
			// overlay even if the host never calls dispose() (auditor bug #8).
			this.dispose();
			this.onClose();
			return;
		}

		const tabKey = tabFromKey(data);
		if (tabKey) {
			this.switchTab(tabKey);
			this.requestRender();
			return;
		}
		if (matchesKey(data, "tab") || data === "\t") {
			this.switchTab(nextTab(this.tab, 1));
			this.requestRender();
			return;
		}
		if (data === "\x1b[Z") {
			// shift+tab
			this.switchTab(nextTab(this.tab, -1));
			this.requestRender();
			return;
		}
		if (data === "m") {
			this.composer = {
				...INITIAL_COMPOSER,
				active: true,
				channel: this.channelFilter !== "all" ? this.channelFilter : undefined,
			};
			this.requestRender();
			return;
		}
		if (data === "c") {
			const options = channelFilterOptions(this.board.readRoster(), this.board.readAllMessages());
			this.channelFilter = cycleChannelFilter(this.channelFilter, options, 1);
			this.boardScroll = 0;
			const postsAfterFilter = this.getFilteredMessages();
			this.boardSelectedIdx = Math.max(0, postsAfterFilter.length - 1);
			this.tab = "board";
			this.requestRender();
			return;
		}
		if (data === "r") {
			this.statusNotice = "Refreshed";
			this.requestRender();
			return;
		}
		if ((data === "#" || data === "g") && this.tab === "board") {
			this.goto = { active: true, text: "" };
			this.requestRender();
			return;
		}
		if (data === "M" && (this.tab === "members" || this.tab === "overview")) {
			const members = this.getSortedMembers();
			const entry = members[this.selectedMemberIdx];
			if (entry) this.openModelPicker(entry[0]);
			return;
		}

		const members = this.getSortedMembers();
		const posts = this.getFilteredMessages();
		if (matchesKey(data, "return")) {
			if (this.tab === "board") {
				const msg = posts[clampPostIdx(this.boardSelectedIdx, posts.length)];
				if (msg) this.openReader(msg.seq);
			} else if ((this.tab === "members" || this.tab === "overview") && members.length > 0) {
				const entry = members[this.selectedMemberIdx];
				if (entry) {
					this.detailMember = entry[0];
					this.detailScroll = 0;
					this.requestRender();
				}
			}
			return;
		}
		// Scroll convention: ↑ moves back into history (older), ↓ toward newest.
		// Offsets are clamped here in handleInput, not only at render time (auditor bug #9).
		if (matchesKey(data, "up") || data === "k") {
			if (this.tab === "board") {
				this.boardSelectedIdx = clampPostIdx(this.boardSelectedIdx - 1, posts.length);
				this.boardScroll = Math.min(this.boardScroll + 2, this.lastBoardMaxScroll);
			} else {
				this.selectedMemberIdx = Math.max(0, this.selectedMemberIdx - 1);
			}
			this.requestRender();
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			if (this.tab === "board") {
				this.boardSelectedIdx = clampPostIdx(this.boardSelectedIdx + 1, posts.length);
				this.boardScroll = Math.max(0, this.boardScroll - 2);
			} else {
				this.selectedMemberIdx = Math.min(Math.max(0, members.length - 1), this.selectedMemberIdx + 1);
			}
			this.requestRender();
			return;
		}
		if (data === "K" && this.onKillMember && members.length > 0) {
			const entry = members[this.selectedMemberIdx];
			if (entry && entry[0] !== "coordinator" && !entry[1].killed) {
				this.killMember(entry[0]);
			}
		}
	}

	private openReader(seq: number): void {
		const msg = this.board.readAllMessages().find((m) => m.seq === seq);
		if (!msg) {
			this.statusNotice = `No post #${seq}`;
			this.requestRender();
			return;
		}
		this.readerSeq = seq;
		this.readerScroll = 0;
		this.requestRender();
	}

	private handleReaderInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "backspace") || data === "q" || data === "Q") {
			this.readerSeq = null;
			this.requestRender();
			return;
		}
		if (matchesKey(data, "up")) {
			this.readerScroll = Math.min(this.readerScroll + 2, this.lastReaderMaxScroll);
			this.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			this.readerScroll = Math.max(0, this.readerScroll - 2);
			this.requestRender();
			return;
		}
		if (data === "n" || data === "p" || data === "]" || data === "[") {
			const msg = this.board.readAllMessages().find((m) => m.seq === this.readerSeq);
			if (!msg) return;
			const refs = extractSeqRefs(msg.text).filter((s) => s !== msg.seq);
			if (refs.length === 0) {
				this.statusNotice = "No #seq references in this post";
				this.requestRender();
				return;
			}
			const dir = data === "n" || data === "]" ? 1 : -1;
			const pos = refs.indexOf(this.readerSeq!);
			const next = refs[((pos === -1 ? (dir === 1 ? -1 : 0) : pos) + dir + refs.length) % refs.length]!;
			this.openReader(next);
			return;
		}
	}

	private handleGotoInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.goto = gotoReduce(this.goto, { type: "escape" }).state;
			this.requestRender();
			return;
		}
		if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") {
			this.goto = gotoReduce(this.goto, { type: "backspace" }).state;
			this.requestRender();
			return;
		}
		if (matchesKey(data, "return") || data === "\r" || data === "\n") {
			const res = gotoReduce(this.goto, { type: "enter" });
			this.goto = res.state;
			if (res.action === "jump" && res.seq !== undefined) this.openReader(res.seq);
			this.requestRender();
			return;
		}
		if (data.length > 0 && !data.includes("\x1b") && !/[\x00-\x1f\x7f]/.test(data)) {
			for (const ch of data) {
				this.goto = gotoReduce(this.goto, { type: "char", char: ch }).state;
			}
			this.requestRender();
		}
	}

	private openModelPicker(name: string): void {
		if (!this.onListModels || !this.onSwitchModel) {
			this.statusNotice = "Model switching unavailable (host hooks not wired)";
			this.requestRender();
			return;
		}
		this.picker = { ...INITIAL_PICKER, active: true, member: name, loading: true };
		this.requestRender();
		void this.onListModels()
			.then((models) => {
				if (!this.picker.active || this.picker.member !== name) return;
				this.picker = { ...this.picker, models, loading: false };
				this.requestRender();
			})
			.catch((err) => {
				if (!this.picker.active) return;
				this.picker = { ...this.picker, loading: false, error: String(err) };
				this.requestRender();
			});
	}

	private handlePickerInput(data: string): void {
		if (matchesKey(data, "escape")) {
			const res = modelPickerReduce(this.picker, { type: "escape" });
			this.picker = res.state;
			this.statusNotice = "Model switch cancelled";
			this.requestRender();
			return;
		}
		if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") {
			this.picker = modelPickerReduce(this.picker, { type: "backspace" }).state;
			this.requestRender();
			return;
		}
		if (matchesKey(data, "up")) {
			this.picker = modelPickerReduce(this.picker, { type: "up" }).state;
			this.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			this.picker = modelPickerReduce(this.picker, { type: "down" }).state;
			this.requestRender();
			return;
		}
		if (matchesKey(data, "return") || data === "\r" || data === "\n") {
			const res = modelPickerReduce(this.picker, { type: "enter" });
			this.picker = res.state;
			if (res.action === "switch" && res.model) this.submitModelSwitch(res.model);
			this.requestRender();
			return;
		}
		if (data.length > 0 && !data.includes("\x1b") && !/[\x00-\x1f\x7f]/.test(data)) {
			for (const ch of data) {
				this.picker = modelPickerReduce(this.picker, { type: "char", char: ch }).state;
			}
			this.requestRender();
		}
	}

	private submitModelSwitch(model: ModelEntry): void {
		if (!this.onSwitchModel) return;
		const member = this.picker.member;
		const spec = modelSpec(model);
		void this.onSwitchModel(member, spec)
			.then(() => {
				this.picker = { ...INITIAL_PICKER };
				this.statusNotice = `Switched @${member} → ${spec}`;
				this.requestRender();
			})
			.catch((err) => {
				this.picker = { ...this.picker, switching: false, error: String(err) };
				this.requestRender();
			});
	}

	private handleDetailInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "backspace") || data === "q" || data === "Q") {
			this.detailMember = null;
			this.requestRender();
			return;
		}
		if (matchesKey(data, "up")) {
			this.detailScroll = Math.min(this.detailScroll + 2, this.lastDetailMaxScroll);
			this.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			this.detailScroll = Math.max(0, this.detailScroll - 2);
			this.requestRender();
			return;
		}
		if (data === "M" && this.detailMember) {
			this.openModelPicker(this.detailMember);
			return;
		}
		if (data === "K" && this.onKillMember && this.detailMember !== "coordinator") {
			const m = this.board.readRoster().members[this.detailMember!];
			if (m && !m.killed) this.killMember(this.detailMember!);
		}
	}

	private handleComposerInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.composer = composerReduce(this.composer, { type: "escape" }).state;
			this.statusNotice = "Compose cancelled";
			this.requestRender();
			return;
		}
		if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") {
			this.composer = composerReduce(this.composer, { type: "backspace" }).state;
			this.requestRender();
			return;
		}
		if (matchesKey(data, "return") || data === "\r" || data === "\n") {
			const res = composerReduce(this.composer, { type: "enter" });
			this.composer = res.state;
			if (res.action === "submit") this.submitComposer();
			this.requestRender();
			return;
		}
		// Printable input (incl. multi-char paste); ignore escape sequences / control chars.
		if (data.length > 0 && !data.includes("\x1b") && !/[\x00-\x1f\x7f]/.test(data)) {
			for (const ch of data) {
				this.composer = composerReduce(this.composer, { type: "char", char: ch }).state;
			}
			this.requestRender();
		}
	}

	private submitComposer(): void {
		const text = this.composer.text.trim();
		const channel = this.composer.channel;
		const done = (err?: string) => {
			this.composer = { ...INITIAL_COMPOSER };
			this.statusNotice = err ? `Post failed: ${err}` : "Posted to board";
			if (!err) {
				this.tab = "board";
				this.boardScroll = 0;
				const posts = this.getFilteredMessages();
				this.boardSelectedIdx = Math.max(0, posts.length - 1);
			}
			this.requestRender();
		};
		if (this.onPostMessage) {
			void this.onPostMessage(text, channel)
				.then(() => done())
				.catch((err) => done(String(err)));
			return;
		}
		try {
			this.board.postMessage("coordinator", text, channel);
			done();
		} catch (err) {
			done(String(err));
		}
	}

	private killMember(target: string): void {
		if (!this.onKillMember) return;
		this.statusNotice = `Killing @${target}...`;
		this.requestRender();
		void this.onKillMember(target)
			.then(() => {
				this.statusNotice = `Killed @${target}`;
				this.requestRender();
			})
			.catch((err) => {
				this.statusNotice = `Failed to kill @${target}: ${String(err)}`;
				this.requestRender();
			});
	}

	// -------------------------------------------------------------------------
	// Rendering
	// -------------------------------------------------------------------------

	/** Highlight [done] markers and @mentions inside an already-wrapped plain line. */
	private highlightPostLine(text: string): string {
		const th = this.theme;
		return text
			.replace(/\[done\]/gi, (m) => th.fg("success", m))
			.replace(/@[#]?[a-zA-Z0-9][a-zA-Z0-9_-]{0,23}/g, (m) => th.fg("accent", m));
	}

	render(width: number): string[] {
		const th = this.theme;
		const box = makeBox(width);
		const innerW = box.innerW;
		const contentW = innerW - 1; // row() prepends one space
		const row = (content: string) => th.fg("border", box.row(content));
		const sep = () => row(th.fg("dim", "─".repeat(Math.max(1, contentW))));

		const roster = this.board.readRoster();
		const messages = this.board.readAllMessages();
		const head = messages.length > 0 ? messages[messages.length - 1]!.seq : 0;
		const members = sortMembers(roster.members);
		if (this.selectedMemberIdx >= members.length) {
			this.selectedMemberIdx = Math.max(0, members.length - 1);
		}

		const lines: string[] = [];
		lines.push(th.fg("border", box.top));

		// --- Full Message Reader modal ---
		if (this.readerSeq !== null) {
			const msg = messages.find((m) => m.seq === this.readerSeq);
			lines.push(row(`${th.fg("accent", `📖 Post Reader: #${this.readerSeq}`)} ${th.fg("dim", "(Esc back · ↑↓ scroll · n/p follow refs)")}`));
			lines.push(sep());
			if (!msg) {
				lines.push(row(th.fg("error", "Post no longer exists.")));
			} else {
				const body = buildReaderLines(msg, contentW);
				const { slice, offset, maxScroll } = scrollSlice(body, this.readerScroll, READER_PAGE);
				this.readerScroll = offset;
				this.lastReaderMaxScroll = maxScroll;
				for (const rl of slice) {
					const colored =
						rl.kind === "header"
							? th.fg("accent", rl.text)
							: rl.kind === "refs"
								? th.fg("warning", rl.text)
								: th.fg("text", this.highlightPostLine(rl.text));
					lines.push(row(colored));
				}
			}
			lines.push(sep());
			lines.push(row(th.fg("dim", `Esc back · ↑↓ scroll (${this.readerScroll}/${this.lastReaderMaxScroll}) · n/p follow #refs`)));
			lines.push(th.fg("border", box.bottom));
			return lines;
		}

		// --- Model Switcher modal ---
		if (this.picker.active) {
			lines.push(row(`${th.fg("accent", `🔀 Cross-Provider Model Switcher`)} ${th.fg("dim", `· @${this.picker.member}`)}`));
			lines.push(sep());
			for (const pl of modelPickerLines(this.picker, contentW, PICKER_PAGE)) {
				const color = pl.startsWith("▶") ? "accent" : pl.startsWith("!") ? "error" : pl.startsWith("filter:") ? "warning" : "text";
				lines.push(row(th.fg(color, pl)));
			}
			lines.push(sep());
			lines.push(row(th.fg("dim", "type to filter · ↑↓ select · Enter switch · Esc cancel")));
			lines.push(th.fg("border", box.bottom));
			return lines;
		}

		if (this.detailMember !== null) {
			lines.push(row(`${th.fg("accent", `🐝 Worker Detail: @${this.detailMember}`)} ${th.fg("dim", "(Esc back · ↑↓ scroll · M model · K kill)")}`));
			lines.push(sep());
			const detail = this.buildDetailLines(this.detailMember, contentW);
			const { slice, offset, maxScroll } = scrollSlice(detail, this.detailScroll, DETAIL_PAGE);
			this.detailScroll = offset;
			this.lastDetailMaxScroll = maxScroll;
			for (const dl of slice) lines.push(row(dl));
			lines.push(sep());
			lines.push(row(th.fg("dim", maxScroll > 0 ? `Esc back · ↑↓ scroll (${offset}/${maxScroll}) · M model · K kill` : "Esc/Backspace back · M model switch · K kill worker")));
			lines.push(th.fg("border", box.bottom));
			return lines;
		}

		const live = members.filter(([, m]) => !m.killed).length;
		const title = roster.title || "pigy swarm";
		lines.push(row(`${th.fg("accent", `🐝 ${title}`)} ${th.fg("dim", `· head #${head} · ${live} live`)}`));
		lines.push(row(this.renderTabBar()));

		if (this.tab === "overview") {
			lines.push(sep());
			const plan = this.board.readPlan();
			const view = derivePlanView(plan, messages, roster);
			for (const pl of overviewPlanLines(plan, view, roster, contentW)) {
				const color = pl.startsWith("⚠") ? "error" : pl.includes("[done]") ? "success" : pl.startsWith("Goal:") ? "accent" : "text";
				lines.push(row(th.fg(color, pl)));
			}
			lines.push(sep());
			const selName = members[this.selectedMemberIdx]?.[0] ?? "";
			lines.push(row(th.fg("dim", `MEMBERS · selected @${selName} (j/k · Enter detail · M model · K kill)`)));
			const grid = memberCardGrid(members, contentW, {
				tick: this.tick,
				head,
				beeSprite: this.beeSprite,
			});
			for (const gl of grid) {
				lines.push(row(this.colorizeCardLine(gl)));
			}
		} else if (this.tab === "board") {
			lines.push(sep());
			const filtered = filterMessages(messages, this.channelFilter);
			this.boardSelectedIdx = clampPostIdx(this.boardSelectedIdx, filtered.length);
			const selectedSeq = filtered[this.boardSelectedIdx]?.seq ?? -1;
			const filterTag = this.channelFilter === "all" ? "all" : this.channelFilter === "main" ? "main" : `#${this.channelFilter}`;
			lines.push(row(th.fg("dim", `BOARD (${filtered.length}/${messages.length} posts · filter: ${filterTag} · j/k select · Enter read · g/# goto · c cycle)`)));
			const feed = formatFeed(filtered, contentW - 2);
			const win = feedWindowForPost(feed, selectedSeq, this.boardScroll, BOARD_PAGE);
			this.boardScroll = win.offset;
			this.lastBoardMaxScroll = win.maxScroll;
			if (win.maxScroll > 0 && win.offset < win.maxScroll) {
				lines.push(row(th.fg("dim", `↑ ${win.offset} more line(s) above`)));
			}
			if (win.slice.length === 0) {
				lines.push(row(th.fg("dim", "(no messages match this filter)")));
			} else {
				for (const fl of win.slice) {
					const isSel = fl.seq === selectedSeq;
					const colored =
						fl.kind === "header"
							? isSel
								? th.fg("accent", `▶${fl.text}`)
								: th.fg("dim", ` ${fl.text}`)
							: `  ${th.fg("text", this.highlightPostLine(fl.text))}`;
					lines.push(row(colored));
				}
			}
			if (win.offset > 0) {
				lines.push(row(th.fg("dim", `↓ ${win.offset} line(s) below (↓ to newest)`)));
			}
		} else if (this.tab === "members") {
			lines.push(sep());
			lines.push(row(th.fg("dim", `MEMBERS (${members.length} · j/k select · Enter detail · M model switch · K kill)`)));
			for (let i = 0; i < members.length; i++) {
				lines.push(row(this.memberCardLine(members[i]!, i === this.selectedMemberIdx, head, contentW)));
			}
		} else {
			// graph tab
			lines.push(sep());
			const graph = computeMentionGraphLocal(messages, roster);
			for (const gl of graphLines(graph, contentW)) {
				const color = gl.startsWith("  ⚠") ? "warning" : gl.startsWith("MENTION") || gl.startsWith("UNANSWERED") ? "accent" : "text";
				lines.push(row(th.fg(color, gl)));
			}
		}

		lines.push(sep());
		if (this.goto.active) {
			lines.push(row(th.fg("accent", `goto #> ${this.goto.text}▌  (Enter jump · Esc cancel)`)));
		} else if (this.composer.active) {
			for (const cl of composerDisplayLines(this.composer, contentW)) {
				lines.push(row(th.fg("accent", cl)));
			}
			if (this.composer.error) {
				lines.push(row(th.fg("error", this.composer.error)));
			}
			lines.push(row(th.fg("dim", this.composer.submitting ? "Posting..." : "Enter send · Backspace edit · Esc cancel")));
		} else {
			const footer = this.statusNotice
				? `${this.statusNotice} · 1/2/3/4 tabs · m compose · Esc/q close`
				: "1/2/3/4 or Tab tabs · c channel · m compose · j/k select · Enter read/detail · M model · K kill · Esc/q close";
			for (const fl of wrapText(footer, contentW)) {
				lines.push(row(th.fg("dim", fl)));
			}
		}
		lines.push(th.fg("border", box.bottom));
		return lines;
	}

	private renderTabBar(): string {
		const th = this.theme;
		const labels: Array<[TabId, string]> = [
			["overview", "1 Overview"],
			["board", "2 Board"],
			["members", "3 Members"],
			["graph", "4 Graph"],
		];
		return labels
			.map(([id, label]) =>
				id === this.tab ? th.fg("accent", `[${label}]`) : th.fg("dim", ` ${label} `),
			)
			.join(" ");
	}

	/** Apply theme colors to a plain grid line (error/quota highlights, killed dim). */
	private colorizeCardLine(line: string): string {
		const th = this.theme;
		const plain = stripAnsi(line);
		if (plain.startsWith("✕ killed")) return th.fg("dim", line);
		if (plain.includes("! QUOTA")) return th.fg("warning", line);
		if (/^\s*! /.test(plain) || plain.includes(" ! ")) return th.fg("error", line);
		return th.fg("text", line);
	}

	private memberCardLine(entry: [string, MemberRecord], selected: boolean, head: number, width: number): string {
		const th = this.theme;
		const [name, m] = entry;
		const sel = selected ? th.fg("accent", "▶ ") : "  ";
		const badge = m.killed
			? th.fg("dim", memberBadge(m, this.tick))
			: m.state === "working"
				? th.fg("success", memberBadge(m, this.tick))
				: m.state === "stopped"
					? th.fg("error", memberBadge(m, this.tick))
					: th.fg("warning", memberBadge(m, this.tick));
		const unread = unreadCount(m, head);
		const unreadTxt = unread > 0 ? th.fg("warning", ` +${unread} unread`) : "";
		const wsTag = m.workspace_mode !== "inherit" ? th.fg("dim", ` [${m.workspace_mode}]`) : "";
		const errKind = classifyErrorKindLocal(m.last_error);
		const errTxt = m.last_error
			? errKind === "quota"
				? th.fg("warning", ` ! QUOTA ${m.last_error}`)
				: th.fg("error", ` ! ${m.last_error}`)
			: "";
		const actTxt = !m.last_error && m.last_activity ? th.fg("dim", ` · ${m.last_activity}`) : "";
		const content = `${sel}${padToWidth(name, 14)} ${badge} ${th.fg("dim", m.model)}${wsTag}${unreadTxt}${actTxt}${errTxt}`;
		return truncateToWidth(content, width);
	}

	/** Build the full (pre-scroll) detail body as ANSI-colored lines wrapped to `width`. */
	private buildDetailLines(name: string, width: number): string[] {
		const th = this.theme;
		const m = this.board.readRoster().members[name];
		const out: string[] = [];
		const push = (s: string, color: "text" | "dim" | "error" = "text") => {
			for (const wl of wrapText(s, width)) out.push(th.fg(color, wl));
		};
		if (!m) {
			push("Member not found.", "error");
			return out;
		}
		push(`State: ${m.state}  Model: ${m.model}  Wake: ${m.wake_mode} (since #${m.wait_since}, read #${m.last_read_seq})`);
		if (m.desired_model && m.applied_model && m.desired_model !== m.applied_model) {
			push(`Model sync: desired=${m.desired_model}  applied=${m.applied_model}`, "dim");
		}
		push(`Workspace: [${m.workspace_mode}] ${m.workspace_path}${m.worktree_branch ? ` (${m.worktree_branch})` : ""}`);
		if (m.channels.length > 0) {
			push(`Channels: ${m.channels.map((c) => `#${c}`).join(", ")}`);
		}
		if (m.last_error) push(`Last error: ${m.last_error}`, "error");
		push("── RECENT SESSION TURNS ──", "dim");
		for (const item of summarizeSessionTail(m.session_file, 12)) {
			push(item, "dim");
		}
		const errLines = readStderrTail(this.board.dir, name, 3);
		if (errLines.length > 0) {
			push("── STDERR TAIL ──", "error");
			for (const el of errLines) push(el, "dim");
		}
		return out;
	}

	invalidate(): void {}

	dispose(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}
}
