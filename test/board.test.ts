import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	SwarmBoard,
	classifyErrorKind,
	computeMentionGraph,
	derivePlanStatus,
	extractMentions,
	isMemberMentioned,
	validateChannelName,
	validateMemberName,
	type BoardMessage,
	type MemberRecord,
	type SwarmPlan,
} from "../extensions/swarm/board.ts";

function makeTempBoard(): { dir: string; board: SwarmBoard } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pigy-board-test-"));
	const board = new SwarmBoard(dir);
	board.init("test-swarm", {
		conversationId: "coord-1",
		model: "google/gemini-2.5-pro",
		cwd: dir,
		title: "Test Swarm",
	});
	return { dir, board };
}

describe("SwarmBoard mentions & naming", () => {
	it("validates member and channel names", () => {
		assert.equal(validateMemberName("parser"), null);
		assert.equal(validateMemberName("worker-1"), null);
		assert.notEqual(validateMemberName("coordinator"), null);
		assert.notEqual(validateMemberName("coordinator-2"), null);
		assert.notEqual(validateMemberName("all"), null);
		assert.notEqual(validateMemberName("BadName"), null);
		assert.equal(validateChannelName("ui-team"), null);
		assert.notEqual(validateChannelName("main"), null);
	});

	it("parses @name, @all, @#channel and numbered group prefixes", () => {
		const m = extractMentions("Hey @parser and @#frontend, also @worker please check @all (ignore foo@bar.com)");
		assert.equal(m.all, true);
		assert.equal(m.members.has("parser"), true);
		assert.equal(m.members.has("worker"), true);
		assert.equal(m.members.has("bar"), false);
		assert.equal(m.channels.has("frontend"), true);
		assert.equal(isMemberMentioned("worker-3", m.members), true);
		assert.equal(isMemberMentioned("worker-a", m.members), false);
	});
});

describe("SwarmBoard lifecycle, channels, guards & stall detection", () => {
	it("handles posts, wake targeting, wait guard, lag guard, and park guard", () => {
		const { dir, board } = makeTempBoard();
		try {
			board.addMember("parser", {
				conversation_id: "w-1",
				role: "worker",
				added_by: "coordinator",
				model: "google/gemini-2.5-pro",
				workspace_mode: "inherit",
				workspace_path: dir,
				channels: [],
				state: "waiting",
				wake_mode: "mentions",
				wait_since: 0,
				last_read_seq: 0,
				killed: false,
			});

			// Post addressing @parser
			const { message: m1, wakeTargets: w1 } = board.postMessage("coordinator", "@parser fix src/parser.ts");
			assert.equal(m1.seq, 1);
			assert.deepEqual(w1, ["parser"]);

			// Lag guard triggers once per seq
			const lag1 = board.checkLagNudge("parser");
			assert.ok(lag1?.includes("#1"));
			assert.equal(board.checkLagNudge("parser"), null);

			// Wait guard refuses parking while unread #1 exists
			const badPark = board.parkMember("parser", 0, true);
			assert.equal(badPark.ok, false);
			if (!badPark.ok) assert.deepEqual(badPark.unreadSeqs, [1]);

			// Park guard stop hook blocks once for unread @parser call
			const guard1 = board.checkParkGuard("parser");
			assert.ok(guard1?.includes("new messages call on you"));
			assert.equal(board.checkParkGuard("parser"), null);

			// Read board advances cursor -> parking succeeds
			const read = board.readMessagesForMember("parser", { since: 0 });
			assert.equal(read.messages.length, 1);
			assert.equal(read.head, 1);

			const okPark = board.parkMember("parser", 1, true);
			assert.equal(okPark.ok, true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("isolates channels while allowing cross-channel @#channel mentions", () => {
		const { dir, board } = makeTempBoard();
		try {
			board.createChannel("backend", "API & DB", "coordinator");
			board.createChannel("frontend", "TUI & Web", "coordinator");

			board.addMember("be", {
				conversation_id: "w-be",
				role: "worker",
				added_by: "coordinator",
				model: "anthropic/claude-sonnet-4-5",
				workspace_mode: "inherit",
				workspace_path: dir,
				channels: ["backend"],
				state: "waiting",
				wake_mode: "all",
				wait_since: 0,
				last_read_seq: 0,
				killed: false,
			});
			board.addMember("fe", {
				conversation_id: "w-fe",
				role: "worker",
				added_by: "coordinator",
				model: "google/gemini-2.5-pro",
				workspace_mode: "inherit",
				workspace_path: dir,
				channels: ["frontend"],
				state: "waiting",
				wake_mode: "all",
				wait_since: 0,
				last_read_seq: 0,
				killed: false,
			});

			// Unmentioned post in #backend wakes be (wake_mode=all), NOT fe
			const p1 = board.postMessage("coordinator", "Starting DB migration", "backend");
			assert.deepEqual(p1.wakeTargets, ["be"]);

			// Cross-channel @#frontend wakes fe even from #backend
			const p2 = board.postMessage("be", "@#frontend schema v2 is ready", "backend");
			assert.ok(p2.wakeTargets.includes("fe"));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("diagnoses stalls deterministically and clears on coordinator [done]", () => {
		const { dir, board } = makeTempBoard();
		try {
			board.addMember("auditor", {
				conversation_id: "w-a",
				role: "worker",
				added_by: "coordinator",
				model: "google/gemini-2.5-flash",
				workspace_mode: "inherit",
				workspace_path: dir,
				channels: [],
				state: "waiting",
				wake_mode: "mentions",
				wait_since: 0,
				last_read_seq: 0,
				killed: false,
			});

			board.postMessage("coordinator", "@auditor review diff");
			board.updateMember("coordinator", { state: "waiting" });

			// Auditor was @mentioned and hasn't posted -> stall points at auditor
			const d1 = board.diagnoseStall();
			assert.equal(d1?.target, "auditor");

			// Auditor posts unaddressed result -> stall points at coordinator
			board.readMessagesForMember("auditor", { since: 0 });
			board.postMessage("auditor", "Review complete: 2 bugs found.");
			board.updateMember("auditor", { state: "waiting" });
			const d2 = board.diagnoseStall();
			assert.equal(d2?.target, "coordinator");

			// Coordinator marks [done] -> no stall
			board.postMessage("coordinator", "[done] all bugs resolved.");
			assert.equal(board.diagnoseStall(), null);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("classifyErrorKind", () => {
	it("classifies quota / rate-limit / plan keywords as 'quota'", () => {
		assert.equal(classifyErrorKind("HTTP 429 Too Many Requests"), "quota");
		assert.equal(classifyErrorKind("Rate limit exceeded"), "quota");
		assert.equal(classifyErrorKind("You have exceeded your quota"), "quota");
		assert.equal(classifyErrorKind("MODEL_NOT_IN_PLAN for model x"), "quota");
		assert.equal(classifyErrorKind("insufficient_quota"), "quota");
		assert.equal(classifyErrorKind("The model is overloaded, retry later"), "quota");
	});

	it("classifies generic or empty messages as 'error'", () => {
		assert.equal(classifyErrorKind("Something went wrong"), "error");
		assert.equal(classifyErrorKind(undefined), "error");
		assert.equal(classifyErrorKind(""), "error");
	});
});

function makeMemberRecord(partial: Partial<MemberRecord>): MemberRecord {
	return {
		conversation_id: "",
		role: "worker",
		model: "mock/model",
		workspace_mode: "inherit",
		workspace_path: "/tmp",
		channels: [],
		state: "waiting",
		wake_mode: "mentions",
		wait_since: 0,
		last_read_seq: 0,
		last_nudged_seq: 0,
		last_park_blocked_seq: 0,
		last_post_seq: 0,
		killed: false,
		...partial,
	};
}

describe("computeMentionGraph", () => {
	it("computes directed edges and unanswered calls", () => {
		const roster: Record<string, MemberRecord> = {
			coordinator: makeMemberRecord({ role: "coordinator", state: "working" }),
			alice: makeMemberRecord({ state: "waiting" }),
			bob: makeMemberRecord({ state: "waiting" }),
		};
		const messages: BoardMessage[] = [
			{ seq: 1, agent: "coordinator", text: "@alice start task one", time: "t1" },
			{ seq: 2, agent: "alice", text: "On it", time: "t2" },
			{ seq: 3, agent: "coordinator", text: "@bob help alice with task two", time: "t3" },
		];

		const { edges, unanswered } = computeMentionGraph(messages, roster);

		const edgeMap = new Map(edges.map((e) => [`${e.from}→${e.to}`, e]));
		assert.equal(edgeMap.size, 2);

		const aliceEdge = edgeMap.get("coordinator→alice")!;
		assert.equal(aliceEdge.count, 1);
		assert.equal(aliceEdge.lastSeq, 1);

		const bobEdge = edgeMap.get("coordinator→bob")!;
		assert.equal(bobEdge.count, 1);
		assert.equal(bobEdge.lastSeq, 3);

		// Alice has posted since the mention, so only Bob is unanswered
		assert.equal(unanswered.length, 1);
		assert.equal(unanswered[0]!.member, "bob");
		assert.equal(unanswered[0]!.seq, 3);
		assert.equal(unanswered[0]!.from, "coordinator");
	});

	it("skips killed members and collapses repeated mentions", () => {
		const roster: Record<string, MemberRecord> = {
			coordinator: makeMemberRecord({ role: "coordinator" }),
			alice: makeMemberRecord({}),
			bob: makeMemberRecord({ killed: true }),
		};
		const messages: BoardMessage[] = [
			{ seq: 1, agent: "coordinator", text: "@alice @bob @all", time: "t1" },
			{ seq: 2, agent: "coordinator", text: "@alice again", time: "t2" },
		];

		const { edges, unanswered } = computeMentionGraph(messages, roster);
		const aliceEdge = edges.find((e) => e.to === "alice");
		assert.ok(aliceEdge);
		assert.equal(aliceEdge!.count, 2);
		assert.equal(aliceEdge!.lastSeq, 2);
		assert.equal(unanswered.length, 1);
		assert.equal(unanswered[0]!.member, "alice");
	});
});

describe("derivePlanStatus", () => {
	it("derives done / active / pending from [done] posts and member states", () => {
		const plan: SwarmPlan = {
			goal: { title: "Goal", line: "Build it" },
			threads: [
				{ id: "t1", title: "Thread One", goal: "do one", tasks: ["alice"] },
				{ id: "t2", title: "Thread Two", goal: "do two", tasks: ["bob"] },
				{ id: "t3", title: "Thread Three", goal: "do three", tasks: ["carol"] },
			],
		};
		const roster: Record<string, MemberRecord> = {
			alice: makeMemberRecord({ state: "waiting", last_error: undefined }),
			bob: makeMemberRecord({ state: "working", last_error: undefined }),
			carol: makeMemberRecord({ state: "waiting", last_error: "boom", last_error_kind: "error" }),
		};
		const messages: BoardMessage[] = [
			{ seq: 1, agent: "coordinator", text: "[done] Thread One is finished", time: "t1" },
			{ seq: 2, agent: "bob", text: "working on Thread Two", time: "t2" },
		];

		const status = derivePlanStatus(plan, messages, roster);

		assert.equal(status.totalCount, 3);
		assert.equal(status.doneCount, 1);

		const t1 = status.threads.find((t) => t.id === "t1")!;
		const t2 = status.threads.find((t) => t.id === "t2")!;
		const t3 = status.threads.find((t) => t.id === "t3")!;

		assert.equal(t1.status, "done");
		assert.equal(t2.status, "active");
		assert.equal(t3.status, "pending");

		assert.deepEqual(status.failedMembers, ["carol"]);
	});

	it("treats members with quota errors as not failed", () => {
		const plan: SwarmPlan = {
			goal: { title: "Goal", line: "Build it" },
			threads: [{ id: "t1", title: "T", goal: "g", tasks: [] }],
		};
		const roster: Record<string, MemberRecord> = {
			alice: makeMemberRecord({ state: "waiting", last_error: "429", last_error_kind: "quota" }),
		};
		const status = derivePlanStatus(plan, [], roster);
		assert.deepEqual(status.failedMembers, []);
	});

	it("synthesizes a single thread when the plan has no explicit threads", () => {
		const plan: SwarmPlan = { goal: { title: "Ship it", line: "ship the feature" }, tasks: { a: "write code", b: "write tests" } };
		const status = derivePlanStatus(plan, [], {});
		assert.equal(status.totalCount, 1);
		assert.equal(status.threads[0]!.title, "Ship it");
		assert.equal(status.threads[0]!.goal, "ship the feature");
		assert.deepEqual(status.threads[0]!.tasks, ["write code", "write tests"]);
	});

	it("recognizes @mentioned [done] completion posts from workers (P0 review fix)", () => {
		const plan: SwarmPlan = {
			goal: { title: "Parity", line: "align swarm" },
			threads: [{ id: "bee", title: "Bee Mascot", goal: "pixel bee", tasks: ["bee-artist"] }],
		};
		const messages: BoardMessage[] = [
			{ seq: 1, agent: "bee-artist", text: "@coordinator [done] Bee Mascot implemented", time: "t1", request_id: "r1" },
		];
		const status = derivePlanStatus(plan, messages, {});
		assert.equal(status.doneCount, 1);
		assert.equal(status.threads[0]!.status, "done");
	});

	it("does not advance global last_read_seq past unread other-channel posts on channel-filtered read (P1 review fix)", () => {
		const { dir, board } = makeTempBoard();
		try {
			board.createChannel("dev", "dev work", "coordinator");
			board.addMember("alice", {
				conversation_id: "w-a",
				role: "worker",
				added_by: "coordinator",
				model: "openrouter/google/gemini-2.5-flash",
				workspace_mode: "inherit",
				workspace_path: dir,
				channels: ["dev"],
				state: "waiting",
				wake_mode: "mentions",
				wait_since: 0,
				last_read_seq: 0,
				killed: false,
			});
			board.postMessage("coordinator", "dev kickoff", "dev"); // #1 in #dev
			board.postMessage("coordinator", "@alice check main", "main"); // #2 in main

			board.readMessagesForMember("alice", { since: 0, channel: "dev" });
			assert.equal(board.readRoster().members.alice!.last_read_seq, 1);

			// Unfiltered read advances cursor to #2
			const allRead = board.readMessagesForMember("alice", { since: 1 });
			assert.equal(allRead.messages.length, 1);
			assert.equal(allRead.messages[0]!.seq, 2);
			assert.equal(board.readRoster().members.alice!.last_read_seq, 2);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
