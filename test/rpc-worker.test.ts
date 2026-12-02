import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { SwarmBoard, isPidAlive, resolveModelFromList } from "../extensions/swarm/board.ts";
import { RpcWorkerHandle, copyJsonlSnapshotSafe } from "../extensions/swarm/worker-runner.ts";

/**
 * Create a lightweight fake `pi --mode rpc` executable script for deterministic IPC tests
 * (zero external API calls). Speaks exact pi RPC LF JSONL framing.
 */
function writeMockPiBin(dir: string): string {
	const binPath = path.join(dir, "mock-pi.mjs");
	const code = `#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
const getArg = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
let provider = getArg("--provider") || "mock";
let modelId = getArg("--model") || "mock-v1";
const sessionFile = getArg("--session") || "";
const member = process.env.PIGY_SWARM_MEMBER || "worker";

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function appendSession(role, text) {
  if (!sessionFile) return;
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.appendFileSync(sessionFile, JSON.stringify({
    type: "message",
    message: { role, content: [{ type: "text", text }] }
  }) + "\\n", "utf8");
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) handle(JSON.parse(line));
    nl = buf.indexOf("\\n");
  }
});

function handle(cmd) {
  if (cmd.type === "get_state") {
    emit({
      type: "response",
      id: cmd.id,
      command: "get_state",
      success: true,
      data: { sessionId: "sess-" + member, sessionFile, model: { provider, id: modelId } }
    });
    return;
  }
  if (cmd.type === "set_model") {
    provider = cmd.provider;
    modelId = cmd.modelId;
    emit({ type: "response", id: cmd.id, command: "set_model", success: true, data: { provider, id: modelId } });
    return;
  }
  if (cmd.type === "set_thinking_level" || cmd.type === "abort") {
    emit({ type: "response", id: cmd.id, command: cmd.type, success: true });
    return;
  }
  if (cmd.type === "prompt" || cmd.type === "follow_up") {
    const promptText = String(cmd.message || "");
    emit({ type: "response", id: cmd.id, command: cmd.type, success: true });
    emit({ type: "agent_start" });
    appendSession("user", promptText);
    if (promptText.includes("QUOTA_ERROR")) {
      emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "429 rate limit exceeded" } });
    } else if (promptText.includes("GENERIC_ERROR")) {
      emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "Something went wrong" } });
    }
    emit({ type: "tool_execution_start", toolName: "post_message" });
    appendSession("assistant", "Handled on " + provider + "/" + modelId + ": " + promptText.slice(0, 40));
    emit({ type: "agent_end" });
    return;
  }
  emit({ type: "response", id: cmd.id, command: cmd.type, success: false, error: "unknown command" });
}
`;
	fs.writeFileSync(binPath, code, { encoding: "utf8", mode: 0o755 });
	return binPath;
}

describe("Swarm model resolution, safe fork snapshot, and RPC worker lifecycle", () => {
	it("resolves aggregator model IDs containing slashes cleanly", () => {
		const avail = [
			{ provider: "openrouter", id: "google/gemini-2.5-pro", name: "Gemini 2.5 Pro" },
			{ provider: "openrouter", id: "openai/gpt-5-mini", name: "GPT 5 Mini" },
			{ provider: "google", id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
		];
		assert.deepEqual(
			resolveModelFromList(avail, null, "openrouter/google/gemini-2.5-pro"),
			{ provider: "openrouter", modelId: "google/gemini-2.5-pro", full: "openrouter/google/gemini-2.5-pro" },
		);
		// Passing just the slash-containing ID should still resolve to openrouter
		assert.deepEqual(
			resolveModelFromList(avail, null, "google/gemini-2.5-pro"),
			{ provider: "openrouter", modelId: "google/gemini-2.5-pro", full: "openrouter/google/gemini-2.5-pro" },
		);
		assert.deepEqual(
			resolveModelFromList(avail, { provider: "openrouter", id: "openai/gpt-5-mini" }, undefined),
			{ provider: "openrouter", modelId: "openai/gpt-5-mini", full: "openrouter/openai/gpt-5-mini" },
		);
	});

	it("copies only complete valid JSONL lines on fork snapshot", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pigy-fork-test-"));
		try {
			const src = path.join(dir, "parent.jsonl");
			const dst = path.join(dir, "child.jsonl");
			fs.writeFileSync(src, '{"a":1}\n{"b":2}\n{"partial":', "utf8");
			const kept = copyJsonlSnapshotSafe(src, dst);
			assert.equal(kept, 2);
			assert.equal(fs.readFileSync(dst, "utf8"), '{"a":1}\n{"b":2}\n');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("spawns RPC worker, records PID, hot-switches model, survives restart & cleans up", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pigy-rpc-test-"));
		const prevBin = process.env.PIGY_PI_BIN;
		try {
			const mockBin = writeMockPiBin(dir);
			process.env.PIGY_PI_BIN = mockBin;

			const board = new SwarmBoard(path.join(dir, "swarm"));
			board.init("rpc-test", {
				conversationId: "coord",
				model: "openrouter/google/gemini-2.5-pro",
				cwd: dir,
			});
			board.addMember("coder", {
				conversation_id: "pending-coder",
				role: "worker",
				added_by: "coordinator",
				model: "openrouter/google/gemini-2.5-pro",
				provider: "openrouter",
				model_id: "google/gemini-2.5-pro",
				workspace_mode: "inherit",
				workspace_path: dir,
				channels: [],
				state: "working",
				wake_mode: "mentions",
				wait_since: 0,
				last_read_seq: 0,
				killed: false,
			});

			const opts = {
				name: "coder",
				board,
				extensionEntryPath: path.join(dir, "unused.ts"),
				parentCwd: dir,
				workerCwd: dir,
				workspaceMode: "inherit" as const,
				addedBy: "coordinator",
				provider: "openrouter",
				modelId: "google/gemini-2.5-pro",
				initialPrompt: "Implement helper",
			};
			const h1 = new RpcWorkerHandle(opts);
			await h1.start(opts);

			const rec1 = board.readRoster().members.coder!;
			assert.ok(rec1.pid && isPidAlive(rec1.pid), "worker PID should be recorded and alive");
			assert.equal(rec1.provider, "openrouter");
			assert.equal(rec1.model_id, "google/gemini-2.5-pro");

			// Wait briefly for agent_end to mark worker waiting
			await new Promise((r) => setTimeout(r, 80));
			assert.equal(board.readRoster().members.coder!.state, "waiting");

			// Hot-switch model keeping session
			await h1.switchModel("openrouter", "openai/gpt-5-mini", "medium");
			const rec2 = board.readRoster().members.coder!;
			assert.equal(rec2.model, "openrouter/openai/gpt-5-mini");
			assert.equal(rec2.provider, "openrouter");
			assert.equal(rec2.model_id, "openai/gpt-5-mini");

			// Graceful stop() marks state='stopped', killed=false, clears PID so worker can be revived
			await h1.stop();
			const recStopped = board.readRoster().members.coder!;
			assert.equal(recStopped.killed, false);
			assert.equal(recStopped.state, "stopped");
			assert.equal(recStopped.pid, undefined);

			// Revive using existingSessionFile
			const h2 = new RpcWorkerHandle({ ...opts, existingSessionFile: h1.sessionFile, initialPrompt: undefined });
			await h2.start({ ...opts, existingSessionFile: h1.sessionFile, initialPrompt: undefined });
			const recRevived = board.readRoster().members.coder!;
			assert.ok(recRevived.pid && isPidAlive(recRevived.pid), "revived worker PID should be alive");
			assert.equal(recRevived.state, "waiting");

			// Kill & verify PID cleared and marked killed
			await h2.kill(false);
			const rec3 = board.readRoster().members.coder!;
			assert.equal(rec3.killed, true);
			assert.equal(rec3.state, "killed");
			assert.equal(rec3.pid, undefined);

			// --- agy-parity / pi-native feature checks ---

			// applied_model is set on start and follows the model registry
			assert.equal(rec1.applied_model, "openrouter/google/gemini-2.5-pro");

			// desired_model and applied_model updated during hot model switch
			assert.equal(rec2.desired_model, "openrouter/openai/gpt-5-mini");
			assert.equal(rec2.applied_model, "openrouter/openai/gpt-5-mini");
		} finally {
			if (prevBin === undefined) delete process.env.PIGY_PI_BIN;
			else process.env.PIGY_PI_BIN = prevBin;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("classifies message_end errors and clears last_error_kind on agent_start", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pigy-rpc-error-test-"));
		const prevBin = process.env.PIGY_PI_BIN;
		try {
			const mockBin = writeMockPiBin(dir);
			process.env.PIGY_PI_BIN = mockBin;

			const board = new SwarmBoard(path.join(dir, "swarm"));
			board.init("rpc-error-test", {
				conversationId: "coord",
				model: "openrouter/google/gemini-2.5-pro",
				cwd: dir,
			});
			board.addMember("troubled", {
				conversation_id: "pending-troubled",
				role: "worker",
				added_by: "coordinator",
				model: "openrouter/google/gemini-2.5-pro",
				provider: "openrouter",
				model_id: "google/gemini-2.5-pro",
				workspace_mode: "inherit",
				workspace_path: dir,
				channels: [],
				state: "working",
				wake_mode: "mentions",
				wait_since: 0,
				last_read_seq: 0,
				killed: false,
			});

			const opts = {
				name: "troubled",
				board,
				extensionEntryPath: path.join(dir, "unused.ts"),
				parentCwd: dir,
				workerCwd: dir,
				workspaceMode: "inherit" as const,
				addedBy: "coordinator",
				provider: "openrouter",
				modelId: "google/gemini-2.5-pro",
				initialPrompt: "trigger QUOTA_ERROR",
			};
			const h = new RpcWorkerHandle(opts);
			await h.start(opts);

			// Wait for the mock agent lifecycle to finish
			await new Promise((r) => setTimeout(r, 120));

			const rec = board.readRoster().members.troubled!;
			assert.equal(rec.last_error_kind, "quota");
			assert.ok(rec.last_error?.includes("429"));

			// A subsequent normal prompt clears the error kind on agent_start
			await h.sendPrompt("all good now");
			await new Promise((r) => setTimeout(r, 80));
			const rec2 = board.readRoster().members.troubled!;
			assert.equal(rec2.last_error_kind, undefined);

			await h.kill(false);
		} finally {
			if (prevBin === undefined) delete process.env.PIGY_PI_BIN;
			else process.env.PIGY_PI_BIN = prevBin;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
