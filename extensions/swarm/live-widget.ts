/**
 * Zero-dependency above-editor live swarm strip.
 * Pure layout: only type-only imports from board.ts and pure helpers from
 * ui-helpers.ts, so it is unit-testable under plain Node (`node --test`).
 */
import type { BoardMessage, MemberRecord, RosterFile, SwarmPlan } from "./board.ts";
import {
	classifyErrorKindLocal,
	padToWidth,
	spinnerFrame,
	stripAnsi,
	truncateToWidth,
	visibleWidth,
} from "./ui-helpers.ts";

export interface LiveWidgetOptions {
	roster: RosterFile;
	plan?: SwarmPlan | null;
	messages: BoardMessage[];
	width: number;
	frame?: number;
	/** Optional compact colored badge renderer (e.g. bee.ts renderBeeChip). */
	beeChip?: (name: string, m: MemberRecord, frame: number) => string;
}

const RESET = "\x1b[0m";

/** Deterministic 24-bit ANSI foreground color from a member name. */
export function memberColorAnsiLocal(name: string): string {
	let h = 0;
	for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
	const hue = h % 360;
	const s = 0.62;
	const l = 0.62;
	const c = (1 - Math.abs(2 * l - 1)) * s;
	const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
	const m = l - c / 2;
	let r = 0;
	let g = 0;
	let b = 0;
	if (hue < 60) [r, g, b] = [c, x, 0];
	else if (hue < 120) [r, g, b] = [x, c, 0];
	else if (hue < 180) [r, g, b] = [0, c, x];
	else if (hue < 240) [r, g, b] = [0, x, c];
	else if (hue < 300) [r, g, b] = [x, 0, c];
	else [r, g, b] = [c, 0, x];
	const to255 = (v: number) => Math.round((v + m) * 255);
	return `\x1b[38;2;${to255(r)};${to255(g)};${to255(b)}m`;
}

/** Built-in compact chip fallback: colored `name·glyph` badge. */
export function defaultBeeChip(name: string, m: MemberRecord, frame: number): string {
	const glyph = m.killed
		? "✕"
		: m.last_error
			? classifyErrorKindLocal(m.last_error) === "quota"
				? "⚠"
				: "!"
			: m.state === "working"
				? spinnerFrame(frame)
				: m.state === "stopped"
					? "■"
					: "○";
	const color = m.killed
		? "\x1b[90m"
		: m.last_error
			? classifyErrorKindLocal(m.last_error) === "quota"
				? "\x1b[38;5;214m"
				: "\x1b[31m"
			: memberColorAnsiLocal(name);
	return `${color}${name}·${glyph}${RESET}`;
}

function chipWidthBudget(width: number): number {
	// reserve room for the leading bee + trailing ellipsis when chips overflow
	return Math.max(8, width - 4);
}

/**
 * Render the 2-4 line live swarm strip. Guarantees:
 * - every line's visible width <= width (for any width >= 1)
 * - line 1: 🐝 title · working/live counts (+ plan progress when it fits)
 * - line 2: colored member chips (activity spinner / quota-error highlight)
 * - line 3: latest post one-line preview `#seq agent: text…`
 */
export function renderLiveWidgetLines(opts: LiveWidgetOptions): string[] {
	const width = Math.max(1, Math.floor(opts.width));
	const frame = opts.frame ?? 0;
	const chip = opts.beeChip ?? defaultBeeChip;
	const entries = Object.entries(opts.roster.members).sort(([a], [b]) => {
		if (a === "coordinator") return -1;
		if (b === "coordinator") return 1;
		return a.localeCompare(b);
	});
	const live = entries.filter(([, m]) => !m.killed);
	const working = live.filter(([, m]) => m.state === "working").length;
	const head = opts.messages.length > 0 ? opts.messages[opts.messages.length - 1]!.seq : 0;

	const lines: string[] = [];

	// Line 1: title + counts (+ plan progress if space allows)
	const title = opts.roster.title || "pigy swarm";
	const counts = `${working}⚙ ${live.length} live`;
	const planTag =
		opts.plan?.threads && opts.plan.threads.length > 0
			? ` · ${opts.plan.threads.length} threads`
			: "";
	const headTag = head > 0 ? ` · #${head}` : "";
	let line1 = `🐝 ${title} · ${counts}${headTag}${planTag}`;
	if (visibleWidth(line1) > width) line1 = `🐝 ${title} · ${counts}`;
	lines.push(truncateToWidth(line1, width));

	// Line 2: member chips, packed left-to-right with overflow ellipsis
	if (entries.length > 0) {
		const budget = chipWidthBudget(width);
		const chips: string[] = [];
		let used = 0;
		let dropped = 0;
		for (const [name, m] of entries) {
			const raw = chip(name, m, frame);
			const w = visibleWidth(raw);
			if (used + w + (chips.length > 0 ? 1 : 0) <= budget) {
				chips.push(raw);
				used += w + (chips.length > 1 ? 1 : 0);
			} else {
				dropped++;
			}
		}
		let chipLine = chips.join(" ");
		if (dropped > 0) chipLine += ` \x1b[90m+${dropped}${RESET}`;
		if (visibleWidth(chipLine) > width) {
			// hard fallback: drop chips from the tail until it fits
			while (chips.length > 0 && visibleWidth(`${chips.join(" ")} …`) > width) chips.pop();
			chipLine = chips.length > 0 ? `${chips.join(" ")} …` : "…";
		}
		lines.push(truncateToWidth(chipLine, width));
	}

	// Line 3: latest post preview
	if (opts.messages.length > 0) {
		const last = opts.messages[opts.messages.length - 1]!;
		const flat = stripAnsi(last.text).replace(/\s+/g, " ").trim();
		const preview = `\x1b[90m#${last.seq}\x1b[0m ${last.agent}: ${flat}`;
		lines.push(truncateToWidth(preview, width));
	}

	// Safety net: never exceed width, never emit more than 4 lines.
	return lines.slice(0, 4).map((l) => {
		const clipped = truncateToWidth(l, width);
		return visibleWidth(clipped) < width && width >= 20 ? padToWidth(clipped, width) : clipped;
	});
}
