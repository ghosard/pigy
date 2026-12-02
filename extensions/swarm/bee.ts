/**
 * Pure, zero-dependency ANSI TrueColor Half-Block ('▀','▄','█') pixel bee renderer.
 * Inspired by classic agy pixel mascots, tailored for terminal display.
 */

export type BeePose = "working" | "waiting" | "stopped" | "error" | "killed";

/**
 * Deterministic hash-based hue (0..359) for a member name.
 * Uses a stable FNV-1a 32-bit hash mapped to [0, 360).
 */
export function hueOf(name: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < name.length; i++) {
		hash ^= name.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	// Convert unsigned 32-bit int to 0..359
	const u32 = hash >>> 0;
	return u32 % 360;
}

/**
 * Convert HSL to RGB [0..255].
 * h in [0, 360), s in [0, 1], l in [0, 1]
 */
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
	const c = (1 - Math.abs(2 * l - 1)) * s;
	const hp = (h % 360) / 60;
	const x = c * (1 - Math.abs((hp % 2) - 1));
	let r1 = 0;
	let g1 = 0;
	let b1 = 0;

	if (hp >= 0 && hp < 1) {
		r1 = c;
		g1 = x;
	} else if (hp >= 1 && hp < 2) {
		r1 = x;
		g1 = c;
	} else if (hp >= 2 && hp < 3) {
		g1 = c;
		b1 = x;
	} else if (hp >= 3 && hp < 4) {
		g1 = x;
		b1 = c;
	} else if (hp >= 4 && hp < 5) {
		r1 = x;
		b1 = c;
	} else if (hp >= 5 && hp < 6) {
		r1 = c;
		b1 = x;
	}

	const m = l - c / 2;
	return [
		Math.round((r1 + m) * 255),
		Math.round((g1 + m) * 255),
		Math.round((b1 + m) * 255),
	];
}

/**
 * Generates member color based on deterministic hueOf(name).
 * Uses high saturation and balanced lightness for vibrant terminal colors.
 */
export function memberColorAnsi(name: string): { fg: string; r: number; g: number; b: number } {
	const hue = hueOf(name);
	const [r, g, b] = hslToRgb(hue, 0.85, 0.65);
	const fg = `\x1b[38;2;${r};${g};${b}m`;
	return { fg, r, g, b };
}

/**
 * Derives a BeePose from worker status flags and state strings.
 */
export function poseFor(state: string, hasError?: boolean, killed?: boolean): BeePose {
	if (killed || state === "killed") return "killed";
	if (hasError || state === "error") return "error";
	if (state === "working" || state === "busy" || state === "running") return "working";
	if (state === "stopped" || state === "idle") return "stopped";
	return "waiting";
}

// RGB Color definition
type RGB = [number, number, number];

// Standard palette
const C_TRANSPARENT: RGB = [-1, -1, -1]; // special marker
const C_BLACK: RGB = [20, 20, 20];
const C_DARK_GRAY: RGB = [55, 55, 55];
const C_YELLOW: RGB = [255, 210, 0];
const C_DIM_YELLOW: RGB = [160, 130, 20];
const C_WING_LIGHT: RGB = [200, 235, 255];
const C_WING_MID: RGB = [140, 195, 240];
const C_WING_DARK: RGB = [90, 140, 180];
const C_GOLD: RGB = [255, 185, 0];
const C_GOLD_BRIGHT: RGB = [255, 235, 80];
const C_RED: RGB = [240, 50, 50];
const C_DARK_RED: RGB = [150, 25, 25];
const C_GHOST_WHITE: RGB = [190, 195, 210];
const C_GHOST_GRAY: RGB = [110, 115, 130];
const C_WHITE: RGB = [255, 255, 255];

const RESET = "\x1b[0m";

/**
 * Renders two vertical pixels (top and bottom) into a single ANSI half-block character.
 * Uses '▀' (top foreground, bottom background) or '▄' or '█' or space ' '.
 */
function renderHalfBlock(top: RGB, bot: RGB): string {
	const topTrans = top[0] < 0;
	const botTrans = bot[0] < 0;

	if (topTrans && botTrans) {
		return " ";
	}
	if (!topTrans && botTrans) {
		return `\x1b[38;2;${top[0]};${top[1]};${top[2]}m▀\x1b[0m`;
	}
	if (topTrans && !botTrans) {
		return `\x1b[38;2;${bot[0]};${bot[1]};${bot[2]}m▄\x1b[0m`;
	}
	// Both solid
	if (top[0] === bot[0] && top[1] === bot[1] && top[2] === bot[2]) {
		return `\x1b[38;2;${top[0]};${top[1]};${top[2]}m█\x1b[0m`;
	}
	// Both colored but different
	return `\x1b[38;2;${top[0]};${top[1]};${top[2]}m\x1b[48;2;${bot[0]};${bot[1]};${bot[2]}m▀\x1b[0m`;
}

/**
 * 3 lines high x 7 columns wide half-block bee sprite.
 * Each column is 2 half-blocks vertical = 6 vertical pixel rows total (y=0..5).
 * Row 0,1 -> Line 0
 * Row 2,3 -> Line 1
 * Row 4,5 -> Line 2
 * Width: 7 columns (fixed equal width).
 */
export function renderBeeSprite(opts: {
	name: string;
	role: "coordinator" | "worker";
	pose: BeePose;
	frame?: number;
}): string[] {
	const { name, role, pose } = opts;
	const frame = (opts.frame ?? 0) % 4;
	const normalizedFrame = frame < 0 ? ((frame % 4) + 4) % 4 : frame;

	// Grid: 6 rows (y: 0..5), 7 cols (x: 0..6)
	const grid: RGB[][] = Array.from({ length: 6 }, () =>
		Array.from({ length: 7 }, () => C_TRANSPARENT)
	);

	// Get tint from memberColorAnsi
	const member = memberColorAnsi(name);
	const mRgb: RGB = [member.r, member.g, member.b];

	if (pose === "killed") {
		// Ghost / crossed out bee
		// Eyes: X X
		grid[2][2] = C_GHOST_GRAY;
		grid[2][4] = C_GHOST_GRAY;
		grid[3][1] = C_GHOST_WHITE;
		grid[3][2] = C_DARK_GRAY; // pupil crossed
		grid[3][3] = C_GHOST_WHITE;
		grid[3][4] = C_DARK_GRAY; // pupil crossed
		grid[3][5] = C_GHOST_WHITE;

		// Body ghost striped
		grid[4][1] = C_GHOST_GRAY;
		grid[4][2] = C_GHOST_WHITE;
		grid[4][3] = C_GHOST_GRAY;
		grid[4][4] = C_GHOST_WHITE;
		grid[4][5] = C_GHOST_GRAY;

		grid[5][2] = C_GHOST_GRAY;
		grid[5][3] = C_DARK_GRAY; // stinger
		grid[5][4] = C_GHOST_GRAY;

		// Wings resting ghost
		grid[1][1] = C_GHOST_GRAY;
		grid[1][5] = C_GHOST_GRAY;
		grid[2][0] = C_GHOST_GRAY;
		grid[2][6] = C_GHOST_GRAY;
	} else if (pose === "error") {
		// Red alert bee! Angry eyes / flashing wings
		// Wings high & tense
		grid[0][1] = C_WING_MID;
		grid[0][5] = C_WING_MID;
		grid[1][0] = C_WING_LIGHT;
		grid[1][1] = C_WING_MID;
		grid[1][5] = C_WING_MID;
		grid[1][6] = C_WING_LIGHT;

		// Head: Red tint
		grid[2][2] = C_DARK_RED;
		grid[2][3] = C_RED;
		grid[2][4] = C_DARK_RED;

		// Eyes: Angry red / white
		grid[3][1] = C_WHITE;
		grid[3][2] = C_RED;
		grid[3][3] = C_DARK_RED;
		grid[3][4] = C_RED;
		grid[3][5] = C_WHITE;

		// Striped red / black body
		grid[4][1] = C_DARK_RED;
		grid[4][2] = C_YELLOW;
		grid[4][3] = C_DARK_RED;
		grid[4][4] = C_YELLOW;
		grid[4][5] = C_DARK_RED;

		// Legs / Stinger
		grid[5][2] = C_BLACK;
		grid[5][3] = C_RED; // Hot stinger
		grid[5][4] = C_BLACK;
	} else if (pose === "waiting" || pose === "stopped") {
		// Resting / dim bee
		// Wings folded down at side
		grid[2][0] = C_WING_DARK;
		grid[2][6] = C_WING_DARK;
		grid[3][0] = C_WING_MID;
		grid[3][6] = C_WING_MID;

		// Head
		const headColor = pose === "stopped" ? C_DARK_GRAY : C_BLACK;
		grid[2][2] = headColor;
		grid[2][3] = headColor;
		grid[2][4] = headColor;

		// Eyes (closed / sleepy line)
		grid[3][1] = C_BLACK;
		grid[3][2] = pose === "stopped" ? C_DARK_GRAY : C_WHITE;
		grid[3][3] = pose === "stopped" ? C_DIM_YELLOW : C_YELLOW;
		grid[3][4] = pose === "stopped" ? C_DARK_GRAY : C_WHITE;
		grid[3][5] = C_BLACK;

		// Body: Dim stripes
		const bodyY = pose === "stopped" ? C_DIM_YELLOW : C_YELLOW;
		grid[4][1] = C_BLACK;
		grid[4][2] = bodyY;
		grid[4][3] = C_BLACK;
		grid[4][4] = bodyY;
		grid[4][5] = C_BLACK;

		grid[5][2] = C_BLACK;
		grid[5][3] = C_BLACK; // stinger
		grid[5][4] = C_BLACK;
	} else {
		// "working": active flapping bee with distinct 4-frame wing flaps (0..3)
		// Wing positions per frame:
		// Frame 0: Wings high up (y=0,1)
		// Frame 1: Wings upper-mid (y=1,2)
		// Frame 2: Wings horizontal spread (y=2)
		// Frame 3: Wings swept back / lower (y=1,2,3)
		if (normalizedFrame === 0) {
			grid[0][0] = C_WING_LIGHT;
			grid[0][1] = C_WING_MID;
			grid[0][5] = C_WING_MID;
			grid[0][6] = C_WING_LIGHT;
			grid[1][1] = C_WING_LIGHT;
			grid[1][5] = C_WING_LIGHT;
		} else if (normalizedFrame === 1) {
			grid[1][0] = C_WING_MID;
			grid[1][1] = C_WING_LIGHT;
			grid[1][5] = C_WING_LIGHT;
			grid[1][6] = C_WING_MID;
			grid[2][1] = C_WING_MID;
			grid[2][5] = C_WING_MID;
		} else if (normalizedFrame === 2) {
			grid[2][0] = C_WING_LIGHT;
			grid[2][1] = C_WING_MID;
			grid[2][5] = C_WING_MID;
			grid[2][6] = C_WING_LIGHT;
			grid[1][0] = C_WING_DARK;
			grid[1][6] = C_WING_DARK;
		} else {
			// Frame 3
			grid[1][1] = C_WING_DARK;
			grid[1][5] = C_WING_DARK;
			grid[2][0] = C_WING_MID;
			grid[2][6] = C_WING_MID;
			grid[3][0] = C_WING_LIGHT;
			grid[3][6] = C_WING_LIGHT;
		}

		// Antennae / top of head
		grid[2][2] = C_BLACK;
		grid[2][3] = mRgb; // Member color center highlight
		grid[2][4] = C_BLACK;

		// Face & Big cute anime bee eyes
		grid[3][1] = C_BLACK;
		grid[3][2] = C_WHITE; // shiny eye reflection
		grid[3][3] = C_YELLOW;
		grid[3][4] = C_WHITE;
		grid[3][5] = C_BLACK;

		// Honey stripes: black & vibrant yellow
		grid[4][1] = C_BLACK;
		grid[4][2] = C_YELLOW;
		grid[4][3] = C_BLACK;
		grid[4][4] = C_YELLOW;
		grid[4][5] = C_BLACK;

		// Legs and stinger
		grid[5][2] = C_BLACK;
		grid[5][3] = C_DARK_GRAY; // pointy stinger
		grid[5][4] = C_BLACK;
	}

	// Coordinator: Crown pixels on top!
	if (role === "coordinator") {
		// Crown sits on top rows (y=0, y=1) center cols (2, 3, 4)
		// y=0: tips of crown (col 2, 4 bright gold; col 3 ruby/mid-gold)
		grid[0][2] = C_GOLD_BRIGHT;
		grid[0][3] = C_RED; // Jewel in the center
		grid[0][4] = C_GOLD_BRIGHT;

		// y=1: crown band
		grid[1][2] = C_GOLD;
		grid[1][3] = C_GOLD_BRIGHT;
		grid[1][4] = C_GOLD;
	}

	// Assemble 3 lines from 6 rows of pixels (row 2*y and 2*y+1)
	const lines: string[] = [];
	for (let lineIdx = 0; lineIdx < 3; lineIdx++) {
		const topY = lineIdx * 2;
		const botY = topY + 1;
		let lineStr = "";
		for (let col = 0; col < 7; col++) {
			lineStr += renderHalfBlock(grid[topY][col], grid[botY][col]);
		}
		// Always end each line with \x1b[0m reset
		lineStr += RESET;
		lines.push(lineStr);
	}

	return lines;
}

/**
 * Compact 1-line colored badge for live widgets.
 * Example: 👑🐝 [coordinator] or 🐝 [name] with pose symbol & member ANSI styling.
 */
export function renderBeeChip(opts: {
	name: string;
	role: "coordinator" | "worker";
	pose: BeePose;
	frame?: number;
}): string {
	const { name, role, pose } = opts;
	const member = memberColorAnsi(name);
	const frame = (opts.frame ?? 0) % 4;

	// Pose symbol
	let poseIcon = "";
	let poseColor = member.fg;
	switch (pose) {
		case "working": {
			const wings = ["\\", "|", "/", "-"][Math.abs(frame) % 4];
			poseIcon = `🐝${wings}`;
			break;
		}
		case "waiting":
			poseIcon = "🐝·";
			break;
		case "stopped":
			poseIcon = "🐝z";
			poseColor = "\x1b[90m";
			break;
		case "error":
			poseIcon = "🐝!";
			poseColor = "\x1b[31;1m";
			break;
		case "killed":
			poseIcon = "🐝†";
			poseColor = "\x1b[90;2m";
			break;
	}

	const crown = role === "coordinator" ? "👑 " : "";
	return `${crown}${poseColor}${poseIcon} ${name}${RESET}`;
}
