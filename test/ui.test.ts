import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { BoardMessage, MemberRecord } from "../extensions/swarm/board.ts";
import {
	INITIAL_COMPOSER,
	INITIAL_GOTO,
	INITIAL_PICKER,
	SPINNER_FRAMES,
	TABS,
	buildReaderLines,
	channelFilterOptions,
	charWidth,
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
	filterModels,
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
	normalizeChannelLocal,
	overviewPlanLines,
	padToWidth,
	planSummaryLines,
	scrollSlice,
	sortMembers,
	spinnerFrame,
	stripAnsi,
	tabFromKey,
	threadStatusGlyph,
	truncateToWidth,
	unreadCount,
	visibleWidth,
	wrapText,
} from "../extensions/swarm/ui-helpers.ts";
import {
	defaultBeeChip,
	memberColorAnsiLocal,
	renderLiveWidgetLines,
} from "../extensions/swarm/live-widget.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeMember(overrides: Partial<MemberRecord> = {}): MemberRecord {
	return {
		conversation_id: "c1",
		role: "worker",
		model: "google/gemini-2.5-pro",
		workspace_mode: "inherit",
		workspace_path: "/tmp/ws",
		channels: [],
		state: "waiting",
		wake_mode: "mentions",
		wait_since: 0,
		last_read_seq: 0,
		last_nudged_seq: 0,
		last_park_blocked_seq: 0,
		last_post_seq: 0,
		killed: false,
		...overrides,
	};
}

function makeMsg(seq: number, overrides: Partial<BoardMessage> = {}): BoardMessage {
	return {
		seq,
		agent: "worker-1",
		text: `message ${seq}`,
		time: "2026-11-28 12:00:00",
		request_id: `req-${seq}`,
		...overrides,
	};
}

const RED = "\x1b[31m";
const RESET = "\x1b[0m";

// ---------------------------------------------------------------------------
// Width primitives
// ---------------------------------------------------------------------------

describe("ui-helpers: ANSI / width primitives", () => {
	it("stripAnsi removes SGR sequences only", () => {
		assert.equal(stripAnsi(`${RED}hello${RESET} world`), "hello world");
		assert.equal(stripAnsi("plain"), "plain");
	});

	it("charWidth: ascii=1, CJK/emoji=2, ZWJ/variation selectors=0", () => {
		assert.equal(charWidth("a".codePointAt(0)!), 1);
		assert.equal(charWidth("汉".codePointAt(0)!), 2);
		assert.equal(charWidth("🐝".codePointAt(0)!), 2);
		assert.equal(charWidth(0x200d), 0);
		assert.equal(charWidth(0xfe0f), 0);
	});

	it("visibleWidth ignores ANSI and counts wide chars", () => {
		assert.equal(visibleWidth("hello"), 5);
		assert.equal(visibleWidth(`${RED}hello${RESET}`), 5);
		assert.equal(visibleWidth("🐝 swarm"), 8);
		assert.equal(visibleWidth("汉字"), 4);
		assert.equal(visibleWidth(""), 0);
	});
});

describe("ui-helpers: truncateToWidth / padToWidth", () => {
	it("leaves short strings untouched", () => {
		assert.equal(truncateToWidth("abc", 10), "abc");
		assert.equal(truncateToWidth("abc", 3), "abc");
	});

	it("truncates with ellipsis within the target width", () => {
		const out = truncateToWidth("abcdefghij", 5);
		assert.equal(out, "abcd…");
		assert.ok(visibleWidth(out) <= 5);
	});

	it("is ANSI-aware: preserves codes, resets, never overflows", () => {
		const out = truncateToWidth(`${RED}abcdefghij${RESET}`, 5);
		assert.ok(out.startsWith(RED));
		assert.ok(out.endsWith(RESET));
		assert.ok(visibleWidth(out) <= 5);
	});

	it("handles wide chars without splitting them", () => {
		const out = truncateToWidth("汉字汉字", 5);
		assert.ok(visibleWidth(out) <= 5);
		assert.ok(out.endsWith("…"));
	});

	it("width 0 yields empty string", () => {
		assert.equal(truncateToWidth("abc", 0), "");
	});

	it("padToWidth produces exactly the requested visible width", () => {
		for (const s of ["", "abc", "a very long string that must be clipped", `${RED}colored${RESET}`, "🐝🐝🐝"]) {
			assert.equal(visibleWidth(padToWidth(s, 20)), 20);
		}
	});
});

// ---------------------------------------------------------------------------
// Wrapping
// ---------------------------------------------------------------------------

describe("ui-helpers: wrapText", () => {
	it("returns single line when it fits", () => {
		assert.deepEqual(wrapText("hello world", 20), ["hello world"]);
	});

	it("empty input yields one empty line", () => {
		assert.deepEqual(wrapText("", 10), [""]);
	});

	it("honors explicit newlines", () => {
		assert.deepEqual(wrapText("a\nb\nc", 10), ["a", "b", "c"]);
	});

	it("word-wraps on spaces without exceeding width", () => {
		const lines = wrapText("the quick brown fox jumps over the lazy dog", 10);
		for (const l of lines) assert.ok(visibleWidth(l) <= 10, `line too wide: ${JSON.stringify(l)}`);
		assert.equal(lines.join(" "), "the quick brown fox jumps over the lazy dog");
	});

	it("hard-breaks overlong words", () => {
		const lines = wrapText("abcdefghijklmnopqrstuvwxyz", 7);
		for (const l of lines) assert.ok(visibleWidth(l) <= 7);
		assert.equal(lines.join(""), "abcdefghijklmnopqrstuvwxyz");
	});

	it("preserves runs of spaces inside a line", () => {
		assert.deepEqual(wrapText("a  b", 10), ["a  b"]);
	});

	it("never exceeds width for any input at widths 1..15", () => {
		const samples = [
			"short",
			"a much longer sentence with many words to wrap around",
			"supercalifragilisticexpialidocious",
			"🐝 bee swarm 汉字 text mixed widths and emoji 🐝🐝",
			"trailing spaces    ",
			"   leading spaces",
		];
		for (const w of [1, 2, 3, 5, 7, 10, 15]) {
			for (const s of samples) {
				for (const l of wrapText(s, w)) {
					// a single wide char (width 2) at width 1 is emitted alone as best effort
					const limit = Math.max(w, 2);
					assert.ok(visibleWidth(l) <= limit, `width=${w} line=${JSON.stringify(l)}`);
				}
			}
		}
	});

	it("carries ANSI state across wrapped lines and resets each line", () => {
		const lines = wrapText(`${RED}alpha beta gamma delta${RESET}`, 8);
		assert.ok(lines.length > 1);
		for (const l of lines) {
			assert.ok(visibleWidth(l) <= 8);
			assert.ok(l.startsWith(RED), "color re-opened on continuation line");
			assert.ok(l.endsWith(RESET), "line terminated with reset");
		}
		assert.equal(stripAnsi(lines.join(" ")), "alpha beta gamma delta");
	});

	it("width <= 0 is safe", () => {
		assert.deepEqual(wrapText("abc", 0), [""]);
	});
});

// ---------------------------------------------------------------------------
// Box layout: zero overflow at 70 and 115 (and extremes)
// ---------------------------------------------------------------------------

describe("ui-helpers: makeBox zero-overflow guarantee", () => {
	for (const width of [70, 115, 20, 40, 200]) {
		it(`all box lines fit width ${width}`, () => {
			const box = makeBox(width);
			assert.ok(visibleWidth(box.top) <= width);
			assert.ok(visibleWidth(box.bottom) <= width);
			const contents = [
				"",
				"short",
				"x".repeat(500),
				`${RED}${"colored ".repeat(60)}${RESET}`,
				"🐝 ".repeat(100),
				"汉字".repeat(100),
			];
			for (const c of contents) {
				const line = box.row(c);
				assert.ok(visibleWidth(line) <= width, `overflow at width ${width}: ${visibleWidth(line)}`);
				assert.equal(visibleWidth(line), box.boxW);
			}
		});
	}

	it("caps box width at maxBoxW", () => {
		assert.equal(makeBox(200).boxW, 112);
		assert.equal(makeBox(70).boxW, 70);
		assert.equal(makeBox(115).boxW, 112);
	});
});

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

describe("ui-helpers: tabs", () => {
	it("maps 1/2/3/4 keys to tabs", () => {
		assert.equal(tabFromKey("1"), "overview");
		assert.equal(tabFromKey("2"), "board");
		assert.equal(tabFromKey("3"), "members");
		assert.equal(tabFromKey("4"), "graph");
		assert.equal(tabFromKey("5"), null);
		assert.equal(tabFromKey("x"), null);
	});

	it("Tab cycles forward and backward with wraparound over 4 tabs", () => {
		assert.equal(nextTab("overview"), "board");
		assert.equal(nextTab("board"), "members");
		assert.equal(nextTab("members"), "graph");
		assert.equal(nextTab("graph"), "overview");
		assert.equal(nextTab("overview", -1), "graph");
		assert.equal(nextTab("graph", -1), "members");
		assert.equal(nextTab("members", -1), "board");
	});

	it("TABS order is stable", () => {
		assert.deepEqual([...TABS], ["overview", "board", "members", "graph"]);
	});
});

// ---------------------------------------------------------------------------
// Channel filter
// ---------------------------------------------------------------------------

describe("ui-helpers: channel filtering", () => {
	const roster = { channels: { frontend: { topic: "", created_by: "coordinator", created_at: "" }, backend: { topic: "", created_by: "coordinator", created_at: "" } } };
	const msgs = [
		makeMsg(1),
		makeMsg(2, { channel: "frontend" }),
		makeMsg(3, { channel: "ops" }),
		makeMsg(4, { channel: "frontend" }),
	];

	it("normalizeChannelLocal defaults to main and strips #", () => {
		assert.equal(normalizeChannelLocal(undefined), "main");
		assert.equal(normalizeChannelLocal(""), "main");
		assert.equal(normalizeChannelLocal("#FrontEnd"), "frontend");
	});

	it("options = all, main, then sorted union of roster + message channels", () => {
		assert.deepEqual(channelFilterOptions(roster, msgs), ["all", "main", "backend", "frontend", "ops"]);
		assert.deepEqual(channelFilterOptions({ channels: {} }, []), ["all", "main"]);
	});

	it("cycles with wraparound in both directions", () => {
		const opts = ["all", "main", "frontend"];
		assert.equal(cycleChannelFilter("all", opts), "main");
		assert.equal(cycleChannelFilter("main", opts), "frontend");
		assert.equal(cycleChannelFilter("frontend", opts), "all");
		assert.equal(cycleChannelFilter("all", opts, -1), "frontend");
	});

	it("unknown current filter resets to first option; empty options → all", () => {
		assert.equal(cycleChannelFilter("gone", ["all", "main"]), "all");
		assert.equal(cycleChannelFilter("x", []), "all");
	});

	it("filterMessages: all passes everything, main matches untagged, #chan matches tagged", () => {
		assert.equal(filterMessages(msgs, "all").length, 4);
		assert.deepEqual(filterMessages(msgs, "main").map((m) => m.seq), [1]);
		assert.deepEqual(filterMessages(msgs, "frontend").map((m) => m.seq), [2, 4]);
		assert.deepEqual(filterMessages(msgs, "#frontend").map((m) => m.seq), [2, 4]);
		assert.deepEqual(filterMessages(msgs, "nope"), []);
	});
});

// ---------------------------------------------------------------------------
// Feed formatting & scrolling
// ---------------------------------------------------------------------------

describe("ui-helpers: formatFeed", () => {
	it("emits header + wrapped body lines within width", () => {
		const long = "word ".repeat(50).trim();
		const msgs = [makeMsg(7, { agent: "coordinator", text: `line one\n${long}` })];
		const feed = formatFeed(msgs, 30);
		assert.ok(feed.length > 3);
		assert.equal(feed[0]!.kind, "header");
		assert.ok(feed[0]!.text.includes("#7"));
		assert.ok(feed[0]!.text.includes("12:00:00"));
		assert.ok(feed[0]!.text.includes("coordinator:"));
		for (const fl of feed) {
			assert.ok(visibleWidth(fl.text) <= 30);
			assert.equal(fl.seq, 7);
		}
		const body = feed.filter((f) => f.kind === "body").map((f) => f.text);
		assert.equal(body[0], "line one");
		assert.equal(body.slice(1).join(" "), long);
	});

	it("tags non-main channels in the header, omits main", () => {
		const feed = formatFeed([makeMsg(1, { channel: "ops" }), makeMsg(2)], 60);
		const headers = feed.filter((f) => f.kind === "header");
		assert.ok(headers[0]!.text.includes("#ops"));
		assert.ok(!headers[1]!.text.includes("#main"));
	});

	it("empty messages → empty feed", () => {
		assert.deepEqual(formatFeed([], 40), []);
	});
});

describe("ui-helpers: scroll math", () => {
	it("clampScroll bounds offsets", () => {
		assert.equal(clampScroll(-5, 100, 10), 0);
		assert.equal(clampScroll(3, 100, 10), 3);
		assert.equal(clampScroll(999, 100, 10), 90);
		assert.equal(clampScroll(50, 5, 10), 0);
	});

	it("scrollSlice returns the bottom window at offset 0", () => {
		const items = Array.from({ length: 30 }, (_, i) => i);
		const { slice, offset, maxScroll } = scrollSlice(items, 0, 10);
		assert.deepEqual(slice, items.slice(20));
		assert.equal(offset, 0);
		assert.equal(maxScroll, 20);
	});

	it("scrollSlice moves the window up with offset and clamps", () => {
		const items = Array.from({ length: 30 }, (_, i) => i);
		assert.deepEqual(scrollSlice(items, 5, 10).slice, items.slice(15, 25));
		assert.deepEqual(scrollSlice(items, 999, 10).slice, items.slice(0, 10));
	});

	it("scrollSlice handles empty and short lists", () => {
		assert.deepEqual(scrollSlice([], 5, 10), { slice: [], offset: 0, maxScroll: 0 });
		assert.deepEqual(scrollSlice([1, 2], 5, 10), { slice: [1, 2], offset: 0, maxScroll: 0 });
	});
});

// ---------------------------------------------------------------------------
// Members / overview
// ---------------------------------------------------------------------------

describe("ui-helpers: members & overview", () => {
	it("sortMembers puts coordinator first, then alphabetical", () => {
		const members = {
			zeta: makeMember(),
			coordinator: makeMember({ role: "coordinator" }),
			alpha: makeMember(),
		};
		assert.deepEqual(sortMembers(members).map(([n]) => n), ["coordinator", "alpha", "zeta"]);
	});

	it("unreadCount = head - last_read_seq, zero for killed or caught up", () => {
		assert.equal(unreadCount(makeMember({ last_read_seq: 3 }), 10), 7);
		assert.equal(unreadCount(makeMember({ last_read_seq: 10 }), 10), 0);
		assert.equal(unreadCount(makeMember({ last_read_seq: 20 }), 10), 0);
		assert.equal(unreadCount(makeMember({ killed: true, last_read_seq: 0 }), 10), 0);
	});

	it("spinnerFrame cycles through all frames incl. negative ticks", () => {
		for (let i = 0; i < SPINNER_FRAMES.length; i++) {
			assert.equal(spinnerFrame(i), SPINNER_FRAMES[i]);
		}
		assert.equal(spinnerFrame(SPINNER_FRAMES.length), SPINNER_FRAMES[0]);
		assert.equal(spinnerFrame(-1), SPINNER_FRAMES[SPINNER_FRAMES.length - 1]);
	});

	it("memberBadge reflects state and animates working", () => {
		assert.equal(memberBadge(makeMember({ killed: true, state: "killed" }), 0), "✕ killed");
		assert.equal(memberBadge(makeMember({ state: "stopped" }), 0), "■ stopped");
		assert.equal(memberBadge(makeMember({ state: "waiting" }), 0), "○ waiting");
		const w0 = memberBadge(makeMember({ state: "working" }), 0);
		const w1 = memberBadge(makeMember({ state: "working" }), 1);
		assert.ok(w0.endsWith(" working"));
		assert.notEqual(w0, w1);
	});

	it("planSummaryLines handles null / empty / full plans within width", () => {
		const nullLines = planSummaryLines(null, 40);
		assert.ok(nullLines.length > 0);
		assert.ok(nullLines[0]!.includes("no plan"));

		const empty = planSummaryLines({}, 40);
		assert.ok(empty[0]!.includes("empty"));

		const plan = {
			goal: { title: "Ship the swarm TUI", line: "3 tabs + composer" },
			threads: [{ id: "t1", title: "UI", goal: "polish".repeat(20), tasks: ["a", "b"] }],
			tasks: { "tui-builder": "in-progress", "core-fixer": "done" },
		};
		const lines = planSummaryLines(plan, 40);
		const flat = lines.join("\n");
		assert.ok(flat.includes("Goal: Ship the swarm TUI"));
		assert.ok(flat.includes("Thread t1: UI"));
		assert.ok(flat.includes("tui-builder: in-progress"));
		for (const l of lines) assert.ok(visibleWidth(l) <= 40);
	});
});

// ---------------------------------------------------------------------------
// Composer
// ---------------------------------------------------------------------------

describe("ui-helpers: composer reducer", () => {
	const active = { ...INITIAL_COMPOSER, active: true };

	it("ignores keys when inactive", () => {
		const res = composerReduce(INITIAL_COMPOSER, { type: "char", char: "x" });
		assert.equal(res.state, INITIAL_COMPOSER);
		assert.equal(res.action, "none");
	});

	it("appends printable chars and ignores control chars", () => {
		let s = active;
		for (const ch of "hi @all") {
			s = composerReduce(s, { type: "char", char: ch }).state;
		}
		assert.equal(s.text, "hi @all");
		s = composerReduce(s, { type: "char", char: "\x01" }).state;
		assert.equal(s.text, "hi @all");
	});

	it("backspace removes one code point at a time (unicode-safe)", () => {
		let s = { ...active, text: "ab🐝" };
		s = composerReduce(s, { type: "backspace" }).state;
		assert.equal(s.text, "ab");
		s = composerReduce(s, { type: "backspace" }).state;
		s = composerReduce(s, { type: "backspace" }).state;
		s = composerReduce(s, { type: "backspace" }).state;
		assert.equal(s.text, "");
	});

	it("enter with empty/whitespace text sets error, does not submit", () => {
		const r1 = composerReduce(active, { type: "enter" });
		assert.equal(r1.action, "none");
		assert.ok(r1.state.error.length > 0);
		const r2 = composerReduce({ ...active, text: "   " }, { type: "enter" });
		assert.equal(r2.action, "none");
	});

	it("enter with text submits and locks further edits until resolved", () => {
		const r = composerReduce({ ...active, text: "hello" }, { type: "enter" });
		assert.equal(r.action, "submit");
		assert.equal(r.state.submitting, true);
		const r2 = composerReduce(r.state, { type: "char", char: "x" });
		assert.equal(r2.state.text, "hello");
		assert.equal(r2.action, "none");
		const r3 = composerReduce(r.state, { type: "enter" });
		assert.equal(r3.action, "none");
	});

	it("escape cancels and fully resets, even while submitting", () => {
		const r = composerReduce({ ...active, text: "draft", submitting: true }, { type: "escape" });
		assert.equal(r.action, "cancel");
		assert.deepEqual(r.state, INITIAL_COMPOSER);
	});

	it("typing clears a previous error", () => {
		const errState = composerReduce(active, { type: "enter" }).state;
		assert.ok(errState.error);
		const next = composerReduce(errState, { type: "char", char: "a" }).state;
		assert.equal(next.error, "");
	});

	it("composerDisplayLines respects width, shows channel tag and cursor", () => {
		const s = { ...active, text: "a long draft message ".repeat(10), channel: "ops" };
		for (const width of [20, 69, 114]) {
			const lines = composerDisplayLines(s, width);
			assert.ok(lines.length <= 3);
			for (const l of lines) assert.ok(visibleWidth(l) <= width);
			assert.ok(lines[lines.length - 1]!.includes("▌"), "cursor visible on last line");
		}
		const short = composerDisplayLines({ ...active, text: "hi", channel: "ops" }, 60);
		assert.equal(short.length, 1);
		assert.ok(short[0]!.startsWith("msg #ops > "));
		const mainCh = composerDisplayLines({ ...active, text: "hi", channel: "main" }, 60);
		assert.ok(mainCh[0]!.startsWith("msg > "));
	});
});

// ---------------------------------------------------------------------------
// End-to-end pure layout pipeline at widths 70 and 115
// ---------------------------------------------------------------------------

describe("ui-helpers: full feed layout pipeline has zero overflow", () => {
	for (const width of [70, 115]) {
		it(`rendered board rows fit width ${width}`, () => {
			const box = makeBox(width);
			const contentW = box.innerW - 1;
			const msgs = [
				makeMsg(1, { agent: "coordinator", text: "@worker-1 please build the TUI with a very long instruction line ".repeat(5) }),
				makeMsg(2, { channel: "frontend", text: "multi\nline\npost with 汉字 and 🐝 emoji ".repeat(8) }),
				makeMsg(3, { text: "x".repeat(400) }),
			];
			const feed = formatFeed(filterMessages(msgs, "all"), contentW - 2);
			for (const fl of feed) {
				const content = fl.kind === "header" ? `${RED}${fl.text}${RESET}` : `  ${fl.text}`;
				const line = box.row(content);
				assert.ok(visibleWidth(line) <= width, `overflow: ${visibleWidth(line)} > ${width}`);
			}
			// member card style rows
			const card = `▶ ${padToWidth("some-very-long-member-name", 14)} ${memberBadge(makeMember({ state: "working" }), 3)} ${"model/x".repeat(20)} +9 unread`;
			assert.ok(visibleWidth(box.row(truncateToWidth(card, contentW))) <= width);
		});
	}
});

// ---------------------------------------------------------------------------
// Source hygiene guards
// ---------------------------------------------------------------------------

describe("ui source hygiene", () => {
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

	it("ui-helpers.ts has no runtime host imports (type-only board import allowed)", () => {
		const src = fs.readFileSync(path.join(root, "extensions/swarm/ui-helpers.ts"), "utf8");
		const importLines = src.split("\n").filter((l) => /^\s*import\s/.test(l));
		for (const line of importLines) {
			assert.ok(line.startsWith("import type "), `runtime import found: ${line}`);
			assert.ok(!line.includes("@earendil-works"), `host import found: ${line}`);
		}
	});

	it("SwarmBoardOverlayOptions stays backwards-compatible and adds onPostMessage", () => {
		const src = fs.readFileSync(path.join(root, "extensions/swarm/ui.ts"), "utf8");
		const optsBlock = src.slice(src.indexOf("export interface SwarmBoardOverlayOptions"), src.indexOf("function summarizeSessionTail"));
		for (const field of ["board: SwarmBoard", "theme: Theme", "onKillMember?:", "onClose: () => void", "requestRender: () => void"]) {
			assert.ok(optsBlock.includes(field), `missing original field: ${field}`);
		}
		assert.ok(optsBlock.includes("onPostMessage?: (text: string, channel?: string) => Promise<void>"));
		assert.ok(optsBlock.includes("onListModels?:"), "missing onListModels hook");
		assert.ok(optsBlock.includes("onSwitchModel?:"), "missing onSwitchModel hook");
		assert.ok(optsBlock.includes("beeSprite?:"), "missing beeSprite hook");
	});

	it("ui.ts does not import ./bee.ts (standalone build; sprite via callback)", () => {
		const src = fs.readFileSync(path.join(root, "extensions/swarm/ui.ts"), "utf8");
		assert.ok(!/from\s+"\.\/bee\.ts"/.test(src), "ui.ts must not import bee.ts directly");
	});

	it("clears the animation timer before onClose (auditor bug #8) and wraps feed/detail (bugs #7/#10)", () => {
		const src = fs.readFileSync(path.join(root, "extensions/swarm/ui.ts"), "utf8");
		assert.ok(/this\.dispose\(\);\s*\n\s*this\.onClose\(\);/.test(src), "timer must be cleared before onClose");
		assert.ok(src.includes("formatFeed("), "feed must use multi-line wrapping");
		assert.ok(src.includes("wrapText(s, width)"), "detail lines must be wrapped");
		assert.ok(src.includes("lastBoardMaxScroll"), "scroll must be clamped in handleInput (bug #9)");
	});
});

// ---------------------------------------------------------------------------
// Error classification & plan/thread status derivation
// ---------------------------------------------------------------------------

describe("ui-helpers: classifyErrorKindLocal", () => {
	it("detects quota / rate-limit errors", () => {
		for (const s of ["HTTP 429 too many requests", "rate limit exceeded", "insufficient_quota", "MODEL_NOT_IN_PLAN", "model overloaded", "RESOURCE_EXHAUSTED"]) {
			assert.equal(classifyErrorKindLocal(s), "quota", s);
		}
	});
	it("generic errors and empty input", () => {
		assert.equal(classifyErrorKindLocal("spawn ENOENT"), "error");
		assert.equal(classifyErrorKindLocal(undefined), null);
		assert.equal(classifyErrorKindLocal("  "), null);
	});
});

describe("ui-helpers: derivePlanView thread statuses", () => {
	const plan = {
		goal: { title: "Ship parity", line: "4 tabs" },
		threads: [
			{ id: "t1", title: "Bee art", goal: "sprites", tasks: ["bee-artist builds sprites"] },
			{ id: "t2", title: "Engine", goal: "board", tasks: ["engine-dev upgrades board"] },
			{ id: "t3", title: "Docs", goal: "readme", tasks: ["docs later"] },
		],
	};
	const roster = {
		members: {
			coordinator: makeMember({ role: "coordinator", state: "working" }),
			"bee-artist": makeMember({ state: "waiting", last_post_seq: 5 }),
			"engine-dev": makeMember({ state: "working" }),
		},
	};

	it("done via [done] post citing thread id/title, active via working assignee, pending otherwise", () => {
		const msgs = [makeMsg(5, { agent: "bee-artist", text: "@coordinator [done] t1 sprites shipped" })];
		const view = derivePlanView(plan, msgs, roster);
		assert.deepEqual(view.threads.map((t) => t.status), ["done", "active", "pending"]);
		assert.equal(view.doneCount, 1);
		assert.equal(view.totalCount, 3);
	});

	it("done via assignee [done] post even without citing the thread", () => {
		const msgs = [makeMsg(5, { agent: "bee-artist", text: "[done] all finished" })];
		const view = derivePlanView(plan, msgs, roster);
		assert.equal(view.threads[0]!.status, "done");
	});

	it("failedMembers lists stopped/error members sorted; quota tagged in overview lines", () => {
		const r = {
			members: {
				...roster.members,
				"engine-dev": makeMember({ state: "stopped", last_error: "429 rate limit" }),
			},
		};
		const view = derivePlanView(plan, [], r);
		assert.deepEqual(view.failedMembers, ["engine-dev"]);
		const lines = overviewPlanLines(plan, view, r, 80);
		const flat = lines.join("\n");
		assert.ok(flat.includes("⚠ failed/quota: @engine-dev (quota)"));
		assert.ok(flat.includes("Goal: Ship parity"));
		assert.ok(flat.includes("Threads: 0/3 done"));
		for (const l of lines) assert.ok(visibleWidth(l) <= 80);
	});

	it("null plan and empty threads are safe", () => {
		const view = derivePlanView(null, [], roster);
		assert.deepEqual(view.threads, []);
		assert.equal(view.doneCount, 0);
		const lines = overviewPlanLines(null, view, roster, 40);
		assert.ok(lines[0]!.includes("no plan"));
		assert.equal(threadStatusGlyph("done"), "✔");
		assert.equal(threadStatusGlyph("active"), "●");
		assert.equal(threadStatusGlyph("pending"), "○");
	});
});

// ---------------------------------------------------------------------------
// Multi-column member cards
// ---------------------------------------------------------------------------

describe("ui-helpers: memberCardGrid", () => {
	const members = sortMembers({
		coordinator: makeMember({ role: "coordinator", state: "working" }),
		alpha: makeMember({ state: "working", last_activity: "editing ui.ts" }),
		beta: makeMember({ last_read_seq: 2, last_error: "429 quota exceeded" }),
		ghost: makeMember({ killed: true, state: "killed" }),
	});

	it("renders multi-column grid within width and collapses killed members", () => {
		for (const width of [60, 80, 120]) {
			const lines = memberCardGrid(members, width, { tick: 3, head: 9 });
			for (const l of lines) assert.ok(visibleWidth(l) <= width, `overflow at ${width}`);
			const flat = lines.join("\n");
			assert.ok(flat.includes("coordinator"));
			assert.ok(flat.includes("alpha"));
			assert.ok(flat.includes("+7 unread"));
			assert.ok(flat.includes("QUOTA"));
			assert.ok(flat.includes("✕ killed (1): ghost"));
			assert.ok(!flat.includes("ghost\n"), "killed member not a full card");
		}
	});

	it("uses beeSprite rows when provided", () => {
		const sprite = (name: string) => [`[${name}-sprite]`];
		const lines = memberCardGrid(members, 100, { beeSprite: sprite });
		assert.ok(lines.join("\n").includes("[alpha-sprite]"));
	});

	it("at narrow widths falls back to a single column without overflow", () => {
		const lines = memberCardGrid(members, 24, { tick: 0, head: 9 });
		for (const l of lines) assert.ok(visibleWidth(l) <= 24);
	});

	it("empty roster is safe", () => {
		assert.deepEqual(memberCardGrid([], 60), ["(no members)"]);
	});
});

// ---------------------------------------------------------------------------
// Post Reader helpers
// ---------------------------------------------------------------------------

describe("ui-helpers: post reader", () => {
	it("extractSeqRefs finds #n references in order, deduped", () => {
		assert.deepEqual(extractSeqRefs("see #3 and #12, also #3 again; #abc ignored"), [3, 12]);
		assert.deepEqual(extractSeqRefs("no refs here"), []);
	});

	it("buildReaderLines wraps header/body/refs within width", () => {
		const msg = makeMsg(7, { agent: "coordinator", text: `@worker-1 [done] see #3\n${"long word ".repeat(30)}`, channel: "ops" });
		const lines = buildReaderLines(msg, 40);
		assert.equal(lines[0]!.kind, "header");
		assert.ok(lines[0]!.text.includes("#7"));
		assert.ok(lines.some((l) => l.kind === "header" && l.text.includes("#ops")));
		assert.ok(lines.some((l) => l.kind === "body" && l.text.includes("[done]")));
		const refs = lines.filter((l) => l.kind === "refs");
		assert.ok(refs.length > 0);
		assert.ok(refs[0]!.text.includes("#3"));
		assert.ok(!refs[0]!.text.includes("#7"), "self-reference excluded");
		for (const l of lines) assert.ok(visibleWidth(l.text) <= 40);
	});

	it("clampPostIdx bounds selection", () => {
		assert.equal(clampPostIdx(-3, 5), 0);
		assert.equal(clampPostIdx(99, 5), 4);
		assert.equal(clampPostIdx(2, 0), 0);
	});

	it("feedWindowForPost keeps the selected post header visible", () => {
		const msgs = Array.from({ length: 12 }, (_, i) => makeMsg(i + 1, { text: "body line" }));
		const feed = formatFeed(msgs, 60); // 2 lines per post = 24 lines
		// selected oldest post, window at bottom → must scroll up to reveal header
		const win = feedWindowForPost(feed, 1, 0, 10);
		assert.ok(win.slice.some((f) => f.kind === "header" && f.seq === 1));
		assert.equal(win.offset, win.maxScroll);
		// selected newest post while scrolled to top → must scroll down
		const win2 = feedWindowForPost(feed, 12, win.maxScroll, 10);
		assert.ok(win2.slice.some((f) => f.kind === "header" && f.seq === 12));
		assert.equal(win2.offset, 0);
		// already-visible selection keeps offset
		const win3 = feedWindowForPost(feed, 12, 0, 10);
		assert.equal(win3.offset, 0);
	});
});

// ---------------------------------------------------------------------------
// Goto-seq reducer
// ---------------------------------------------------------------------------

describe("ui-helpers: goto reducer", () => {
	const active = { ...INITIAL_GOTO, active: true };

	it("accepts digits only, backspace edits, enter jumps", () => {
		let s = active;
		for (const ch of "1a2") s = gotoReduce(s, { type: "char", char: ch }).state;
		assert.equal(s.text, "12");
		s = gotoReduce(s, { type: "backspace" }).state;
		assert.equal(s.text, "1");
		const r = gotoReduce(s, { type: "enter" });
		assert.equal(r.action, "jump");
		assert.equal(r.seq, 1);
		assert.deepEqual(r.state, INITIAL_GOTO);
	});

	it("empty/invalid enter cancels; escape cancels; inactive ignores keys", () => {
		assert.equal(gotoReduce(active, { type: "enter" }).action, "cancel");
		assert.equal(gotoReduce(active, { type: "escape" }).action, "cancel");
		assert.equal(gotoReduce(INITIAL_GOTO, { type: "char", char: "5" }).action, "none");
	});
});

// ---------------------------------------------------------------------------
// Cross-Provider Model Switcher reducer
// ---------------------------------------------------------------------------

describe("ui-helpers: model picker reducer", () => {
	const models = [
		{ provider: "google", id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
		{ provider: "anthropic", id: "claude-opus-5", name: "Claude Opus 5" },
		{ provider: "openai-codex", id: "gpt-6-codex", name: "GPT-6 Codex" },
	];
	const open: typeof INITIAL_PICKER = { ...INITIAL_PICKER, active: true, member: "worker-1", models };

	it("modelSpec and filterModels match provider/id and display name", () => {
		assert.equal(modelSpec(models[0]!), "google/gemini-2.5-pro");
		assert.deepEqual(filterModels(models, "").length, 3);
		assert.deepEqual(filterModels(models, "claude").map((m) => m.id), ["claude-opus-5"]);
		assert.deepEqual(filterModels(models, "GPT-6").map((m) => m.id), ["gpt-6-codex"]);
		assert.deepEqual(filterModels(models, "openai-codex/").map((m) => m.id), ["gpt-6-codex"]);
		assert.deepEqual(filterModels(models, "zzz"), []);
	});

	it("incremental filter typing resets selection; backspace widens", () => {
		let s = open;
		for (const ch of "gem") s = modelPickerReduce(s, { type: "char", char: ch }).state;
		assert.equal(s.filter, "gem");
		assert.equal(s.selectedIdx, 0);
		s = modelPickerReduce(s, { type: "backspace" }).state;
		assert.equal(s.filter, "ge");
	});

	it("up/down clamp within filtered list", () => {
		let s = modelPickerReduce(open, { type: "down" }).state;
		assert.equal(s.selectedIdx, 1);
		s = modelPickerReduce(s, { type: "down" }).state;
		s = modelPickerReduce(s, { type: "down" }).state;
		assert.equal(s.selectedIdx, 2);
		s = modelPickerReduce(s, { type: "up" }).state;
		assert.equal(s.selectedIdx, 1);
		const filtered = modelPickerReduce({ ...open, filter: "claude" }, { type: "down" }).state;
		assert.equal(filtered.selectedIdx, 0);
	});

	it("enter switches the selected filtered model and locks while switching", () => {
		const s = { ...open, filter: "opus", selectedIdx: 0 };
		const r = modelPickerReduce(s, { type: "enter" });
		assert.equal(r.action, "switch");
		assert.equal(r.model?.id, "claude-opus-5");
		assert.equal(r.state.switching, true);
		const r2 = modelPickerReduce(r.state, { type: "char", char: "x" });
		assert.equal(r2.action, "none");
		assert.equal(r2.state.filter, "opus");
	});

	it("enter with no match sets error; escape cancels fully; inactive ignores", () => {
		const r = modelPickerReduce({ ...open, filter: "zzz" }, { type: "enter" });
		assert.equal(r.action, "none");
		assert.ok(r.state.error.length > 0);
		const esc = modelPickerReduce(open, { type: "escape" });
		assert.equal(esc.action, "cancel");
		assert.deepEqual(esc.state, INITIAL_PICKER);
		assert.equal(modelPickerReduce(INITIAL_PICKER, { type: "enter" }).action, "none");
	});

	it("loading state blocks keys except escape", () => {
		const loading = { ...open, loading: true };
		assert.equal(modelPickerReduce(loading, { type: "down" }).state.selectedIdx, 0);
		assert.equal(modelPickerReduce(loading, { type: "escape" }).action, "cancel");
	});

	it("modelPickerLines renders within width with selection marker and filter cursor", () => {
		const s = { ...open, filter: "e", selectedIdx: 1 };
		for (const width of [30, 60, 100]) {
			const lines = modelPickerLines(s, width);
			for (const l of lines) assert.ok(visibleWidth(l) <= width);
			assert.ok(lines.some((l) => l.startsWith("▶")));
			assert.ok(lines.some((l) => l.startsWith("filter: e▌")));
		}
		const loadingLines = modelPickerLines({ ...open, loading: true }, 60);
		assert.ok(loadingLines.join("\n").includes("loading models"));
		const emptyLines = modelPickerLines({ ...open, models: [] }, 60);
		assert.ok(emptyLines.join("\n").includes("no models available"));
	});
});

// ---------------------------------------------------------------------------
// @mention collaboration graph
// ---------------------------------------------------------------------------

describe("ui-helpers: mention graph", () => {
	const roster = {
		members: {
			coordinator: makeMember({ role: "coordinator", last_post_seq: 4 }),
			"worker-1": makeMember({ last_post_seq: 3 }),
			"worker-2": makeMember({ last_post_seq: 0 }),
			ghost: makeMember({ killed: true, state: "killed" }),
		},
	};
	const msgs = [
		makeMsg(1, { agent: "coordinator", text: "@worker-1 build the TUI" }),
		makeMsg(2, { agent: "coordinator", text: "@worker-1 also add tests" }),
		makeMsg(3, { agent: "worker-1", text: "@coordinator [done] TUI shipped" }),
		makeMsg(4, { agent: "coordinator", text: "@worker-2 please review #3" }),
	];

	it("aggregates directed edges with counts and lastSeq", () => {
		const g = computeMentionGraphLocal(msgs, roster);
		const e = g.edges.find((e) => e.from === "coordinator" && e.to === "worker-1");
		assert.ok(e);
		assert.equal(e!.count, 2);
		assert.equal(e!.lastSeq, 2);
		const back = g.edges.find((e) => e.from === "worker-1" && e.to === "coordinator");
		assert.equal(back?.count, 1);
	});

	it("flags unanswered pings (target has not posted since)", () => {
		const g = computeMentionGraphLocal(msgs, roster);
		assert.ok(g.unanswered.some((u) => u.member === "worker-2" && u.seq === 4 && u.from === "coordinator"));
		assert.ok(!g.unanswered.some((u) => u.member === "worker-1"), "worker-1 replied at #3");
		assert.ok(!g.unanswered.some((u) => u.member === "coordinator"), "coordinator posted at #4");
	});

	it("@all fans out to live members only; group prefix resolves; killed excluded", () => {
		const g = computeMentionGraphLocal([makeMsg(1, { agent: "coordinator", text: "@all stand up" })], roster);
		const targets = g.edges.map((e) => e.to).sort();
		assert.deepEqual(targets, ["worker-1", "worker-2"]);
		const g2 = computeMentionGraphLocal([makeMsg(1, { agent: "coordinator", text: "@worker check in" })], roster);
		assert.deepEqual(g2.edges.map((e) => e.to).sort(), ["worker-1", "worker-2"]);
	});

	it("graphLines renders edges + unanswered within width; empty graph safe", () => {
		const g = computeMentionGraphLocal(msgs, roster);
		for (const width of [40, 80]) {
			const lines = graphLines(g, width);
			for (const l of lines) assert.ok(visibleWidth(l) <= width);
			const flat = lines.join("\n");
			assert.ok(flat.includes("MENTION GRAPH"));
			assert.ok(flat.includes("@coordinator"));
			assert.ok(flat.includes("▶ @worker-1"));
			assert.ok(flat.includes("×2"));
			assert.ok(flat.includes("UNANSWERED PINGS"));
			assert.ok(flat.includes("@worker-2 has not replied to #4"));
		}
		assert.ok(graphLines({ edges: [], unanswered: [] }, 60)[0]!.includes("no @mention traffic"));
	});
});

// ---------------------------------------------------------------------------
// Live widget: zero overflow at widths 60..140
// ---------------------------------------------------------------------------

describe("live-widget: renderLiveWidgetLines", () => {
	const roster = {
		title: "parity swarm",
		channels: {},
		members: {
			coordinator: makeMember({ role: "coordinator", state: "working" }),
			"bee-artist": makeMember({ state: "working", last_activity: "drawing" }),
			"engine-dev": makeMember({ state: "waiting" }),
			"tui-dev": makeMember({ state: "stopped", last_error: "429 rate limit exceeded" }),
			ghost: makeMember({ killed: true, state: "killed" }),
		},
	};
	const plan = { goal: { title: "parity", line: "x" }, threads: [{ id: "t1", title: "a", goal: "b", tasks: [] }] };
	const messages = [
		makeMsg(1, { agent: "coordinator", text: "@bee-artist draw the bee" }),
		makeMsg(2, { agent: "bee-artist", text: "[done] sprites ready\nsee #1 for the original brief ".repeat(6) }),
	];

	it("produces 2-4 lines with zero overflow at widths 60..140", () => {
		for (let width = 60; width <= 140; width += 4) {
			const lines = renderLiveWidgetLines({ roster, plan, messages, width, frame: 2 });
			assert.ok(lines.length >= 2 && lines.length <= 4, `line count at ${width}`);
			for (const l of lines) {
				assert.ok(visibleWidth(l) <= width, `overflow at width ${width}: ${visibleWidth(l)} ${JSON.stringify(stripAnsi(l))}`);
			}
		}
	});

	it("shows title, working/live counts, chips and latest #seq preview at 60/80/120", () => {
		for (const width of [60, 80, 120]) {
			const lines = renderLiveWidgetLines({ roster, plan, messages, width, frame: 0 });
			const flat = stripAnsi(lines.join("\n"));
			assert.ok(flat.includes("parity swarm"), "title");
			assert.ok(flat.includes("2⚙"), "working count");
			assert.ok(flat.includes("4 live"), "live count");
			assert.ok(flat.includes("coordinator"), "coordinator chip");
			assert.ok(flat.includes("#2 bee-artist:"), "latest post preview");
			assert.equal(lines.filter((l) => stripAnsi(l).includes("#2 bee-artist:")).length, 1, "preview is one line");
			assert.ok(lines.some((l) => l.includes("\x1b[")), "colored output");
		}
	});

	it("quota error member gets warning highlight; working spinner animates", () => {
		const lines = renderLiveWidgetLines({ roster, plan, messages, width: 120, frame: 0 });
		const chipLine = lines[1]!;
		assert.ok(chipLine.includes("tui-dev"));
		assert.ok(chipLine.includes("⚠"), "quota glyph");
		assert.ok(chipLine.includes("\x1b[38;5;214m"), "quota orange highlight");
		const f0 = stripAnsi(renderLiveWidgetLines({ roster, messages, width: 120, frame: 0 })[1]!);
		const f1 = stripAnsi(renderLiveWidgetLines({ roster, messages, width: 120, frame: 1 })[1]!);
		assert.notEqual(f0, f1, "working spinner animates between frames");
	});

	it("uses beeChip callback when provided", () => {
		const lines = renderLiveWidgetLines({
			roster,
			messages,
			width: 120,
			beeChip: (name) => `<${name}>`,
		});
		assert.ok(lines[1]!.includes("<coordinator>"));
		assert.ok(lines[1]!.includes("<bee-artist>"));
	});

	it("handles empty swarm, no messages, and tiny widths without overflow", () => {
		const empty = renderLiveWidgetLines({ roster: { title: "", channels: {}, members: {} }, messages: [], width: 60 });
		assert.ok(empty.length >= 1 && empty.length <= 4);
		assert.ok(stripAnsi(empty[0]!).includes("pigy swarm"));
		for (const width of [1, 5, 10, 20, 40]) {
			const lines = renderLiveWidgetLines({ roster, plan, messages, width });
			for (const l of lines) assert.ok(visibleWidth(l) <= Math.max(width, 0), `tiny width ${width}`);
		}
	});

	it("defaultBeeChip and memberColorAnsiLocal are deterministic and reset", () => {
		const m = makeMember({ state: "working" });
		const c1 = defaultBeeChip("alpha", m, 0);
		const c2 = defaultBeeChip("alpha", m, 0);
		assert.equal(c1, c2);
		assert.ok(c1.endsWith("\x1b[0m"));
		assert.equal(memberColorAnsiLocal("alpha"), memberColorAnsiLocal("alpha"));
		assert.notEqual(memberColorAnsiLocal("alpha"), memberColorAnsiLocal("beta"));
		assert.match(memberColorAnsiLocal("alpha"), /^\x1b\[38;2;\d+;\d+;\d+m$/);
	});

	it("live-widget.ts is zero-dep (type-only board import + ui-helpers only)", () => {
		const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
		const src = fs.readFileSync(path.join(root, "extensions/swarm/live-widget.ts"), "utf8");
		const specs = Array.from(src.matchAll(/from\s+"([^"]+)"/g)).map((m) => m[1]!);
		assert.ok(specs.length > 0);
		for (const spec of specs) {
			assert.ok(spec === "./board.ts" || spec === "./ui-helpers.ts", `unexpected import: ${spec}`);
		}
		assert.ok(/import type \{[^}]*\} from "\.\/board\.ts"/.test(src), "board import must be type-only");
		assert.ok(!src.includes("@earendil-works"), "no host imports");
	});
});