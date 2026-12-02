import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	hueOf,
	memberColorAnsi,
	poseFor,
	renderBeeSprite,
	renderBeeChip,
	type BeePose,
} from "../extensions/swarm/bee.ts";
import { visibleWidth, stripAnsi } from "../extensions/swarm/ui-helpers.ts";

describe("bee: deterministic hue and colors", () => {
	it("produces deterministic hue in [0, 359]", () => {
		const h1 = hueOf("alice");
		const h2 = hueOf("alice");
		const h3 = hueOf("coordinator");
		const h4 = hueOf("worker-1");

		assert.equal(h1, h2);
		assert.ok(h1 >= 0 && h1 < 360);
		assert.ok(h3 >= 0 && h3 < 360);
		assert.ok(h4 >= 0 && h4 < 360);
		assert.notEqual(h1, h3);
	});

	it("produces valid ANSI TrueColor and RGB ranges", () => {
		const color = memberColorAnsi("bee-artist");
		assert.ok(color.r >= 0 && color.r <= 255);
		assert.ok(color.g >= 0 && color.g <= 255);
		assert.ok(color.b >= 0 && color.b <= 255);
		assert.match(color.fg, /^\x1b\[38;2;\d+;\d+;\d+m$/);
	});
});

describe("bee: pose derivation", () => {
	it("derives all 5 poses correctly", () => {
		assert.equal(poseFor("working"), "working");
		assert.equal(poseFor("busy"), "working");
		assert.equal(poseFor("running"), "working");

		assert.equal(poseFor("stopped"), "stopped");
		assert.equal(poseFor("idle"), "stopped");

		assert.equal(poseFor("waiting"), "waiting");
		assert.equal(poseFor("anything_else"), "waiting");

		assert.equal(poseFor("working", true), "error");
		assert.equal(poseFor("error"), "error");

		assert.equal(poseFor("working", false, true), "killed");
		assert.equal(poseFor("killed"), "killed");
		assert.equal(poseFor("working", true, true), "killed");
	});
});

describe("bee: renderBeeSprite", () => {
	const poses: BeePose[] = ["working", "waiting", "stopped", "error", "killed"];

	it("returns exactly 3 lines with equal visible widths and resets", () => {
		for (const pose of poses) {
			for (const role of ["coordinator", "worker"] as const) {
				const lines = renderBeeSprite({ name: "worker-test", role, pose, frame: 0 });
				assert.equal(lines.length, 3, `pose ${pose} role ${role} should have 3 lines`);

				const widths = lines.map((l) => visibleWidth(l));
				// Expected width is 7 columns (between 6-8 cols wide as requested)
				assert.equal(widths[0], 7);
				assert.equal(widths[1], 7);
				assert.equal(widths[2], 7);

				for (const l of lines) {
					assert.ok(l.endsWith("\x1b[0m"), "each line must end with ANSI reset");
				}
			}
		}
	});

	it("coordinator crown alters top lines compared to worker", () => {
		const workerLines = renderBeeSprite({
			name: "bee-worker",
			role: "worker",
			pose: "waiting",
			frame: 0,
		});
		const coordLines = renderBeeSprite({
			name: "bee-worker",
			role: "coordinator",
			pose: "waiting",
			frame: 0,
		});

		// Visible widths remain identical
		assert.equal(visibleWidth(workerLines[0]), visibleWidth(coordLines[0]));
		// Raw ANSI differs on line 0 (where crown pixels are placed)
		assert.notEqual(workerLines[0], coordLines[0]);
	});

	it("working frame animation produces distinct wing flap frames (0..3)", () => {
		const frame0 = renderBeeSprite({
			name: "bee-worker",
			role: "worker",
			pose: "working",
			frame: 0,
		});
		const frame1 = renderBeeSprite({
			name: "bee-worker",
			role: "worker",
			pose: "working",
			frame: 1,
		});
		const frame2 = renderBeeSprite({
			name: "bee-worker",
			role: "worker",
			pose: "working",
			frame: 2,
		});
		const frame3 = renderBeeSprite({
			name: "bee-worker",
			role: "worker",
			pose: "working",
			frame: 3,
		});

		const renders = [frame0.join("\n"), frame1.join("\n"), frame2.join("\n"), frame3.join("\n")];
		const uniqueRenders = new Set(renders);
		assert.equal(uniqueRenders.size, 4, "all 4 frames 0..3 should be distinct");
	});

	it("handles all 5 poses distinctly", () => {
		const poseRenders = poses.map((pose) =>
			renderBeeSprite({ name: "bee-worker", role: "worker", pose, frame: 0 }).join("\n")
		);
		const uniquePoses = new Set(poseRenders);
		assert.equal(uniquePoses.size, 5, "all 5 poses must produce distinct renders");
	});
});

describe("bee: renderBeeChip", () => {
	it("renders compact 1-line badge ending with reset", () => {
		const chipCoord = renderBeeChip({
			name: "coordinator",
			role: "coordinator",
			pose: "working",
			frame: 0,
		});
		assert.ok(chipCoord.includes("👑"));
		assert.ok(chipCoord.includes("coordinator"));
		assert.ok(chipCoord.endsWith("\x1b[0m"));

		const chipWorker = renderBeeChip({
			name: "worker-1",
			role: "worker",
			pose: "error",
			frame: 1,
		});
		assert.ok(!chipWorker.includes("👑"));
		assert.ok(chipWorker.includes("worker-1"));
		assert.ok(chipWorker.endsWith("\x1b[0m"));
	});
});
