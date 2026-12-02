import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { cleanupWorkerWorkspace, prepareWorkerWorkspace } from "../extensions/swarm/workspace.ts";

describe("git worktree workspace isolation", () => {
	function initRepo(repo: string) {
		execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
		fs.writeFileSync(path.join(repo, "hello.txt"), "v1\n", "utf8");
		execFileSync("git", ["add", "hello.txt"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "v1"], { cwd: repo, stdio: "ignore" });
		fs.writeFileSync(path.join(repo, "hello.txt"), "v2\n", "utf8");
		execFileSync("git", ["add", "hello.txt"], { cwd: repo, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "v2"], { cwd: repo, stdio: "ignore" });
	}

	it("creates and cleans up a share worktree cleanly", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pigy-ws-test-"));
		const repo = path.join(tmp, "repo");
		const swarmDir = path.join(tmp, "swarm");
		fs.mkdirSync(repo, { recursive: true });
		try {
			initRepo(repo);

			const ws = prepareWorkerWorkspace({
				swarmDir,
				workerName: "editor",
				parentCwd: repo,
				mode: "share",
			});
			assert.equal(ws.mode, "share");
			assert.ok(ws.branch?.startsWith("pigy-swarm/editor-"));
			assert.equal(fs.readFileSync(path.join(ws.cwd, "hello.txt"), "utf8"), "v2\n");

			// Edit inside worktree does not dirty parent repo
			fs.writeFileSync(path.join(ws.cwd, "hello.txt"), "v3\n", "utf8");
			assert.equal(fs.readFileSync(path.join(repo, "hello.txt"), "utf8"), "v2\n");

			cleanupWorkerWorkspace({
				parentCwd: repo,
				mode: ws.mode,
				workspacePath: ws.cwd,
				branch: ws.branch,
			});
			assert.equal(fs.existsSync(ws.cwd), false);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("creates a share worktree from a specific base ref", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pigy-ws-base-ref-"));
		const repo = path.join(tmp, "repo");
		const swarmDir = path.join(tmp, "swarm");
		fs.mkdirSync(repo, { recursive: true });
		try {
			initRepo(repo);
			const v1Commit = execFileSync("git", ["rev-parse", "HEAD~1"], { cwd: repo, encoding: "utf8" }).trim();

			const ws = prepareWorkerWorkspace({
				swarmDir,
				workerName: "forker",
				parentCwd: repo,
				mode: "share",
				baseRef: v1Commit,
			});
			assert.equal(ws.mode, "share");
			assert.equal(ws.baseRef, v1Commit);
			assert.ok(ws.branch?.startsWith("pigy-swarm/forker-"));
			// Worktree content comes from the requested ref, not from HEAD
			assert.equal(fs.readFileSync(path.join(ws.cwd, "hello.txt"), "utf8"), "v1\n");

			cleanupWorkerWorkspace({
				parentCwd: repo,
				mode: ws.mode,
				workspacePath: ws.cwd,
				branch: ws.branch,
			});
			assert.equal(fs.existsSync(ws.cwd), false);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("creates a branch workspace from a specific base ref", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pigy-ws-branch-base-ref-"));
		const repo = path.join(tmp, "repo");
		const swarmDir = path.join(tmp, "swarm");
		fs.mkdirSync(repo, { recursive: true });
		try {
			initRepo(repo);
			const v1Commit = execFileSync("git", ["rev-parse", "HEAD~1"], { cwd: repo, encoding: "utf8" }).trim();

			const ws = prepareWorkerWorkspace({
				swarmDir,
				workerName: "brancher",
				parentCwd: repo,
				mode: "branch",
				baseRef: v1Commit,
			});
			assert.equal(ws.mode, "branch");
			assert.equal(ws.baseRef, v1Commit);
			assert.ok(ws.branch?.startsWith("pigy-swarm/brancher-"));
			assert.equal(fs.readFileSync(path.join(ws.cwd, "hello.txt"), "utf8"), "v1\n");

			cleanupWorkerWorkspace({
				parentCwd: repo,
				mode: ws.mode,
				workspacePath: ws.cwd,
				branch: ws.branch,
			});
			assert.equal(fs.existsSync(ws.cwd), false);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("falls back to HEAD when baseRef is invalid", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pigy-ws-invalid-base-ref-"));
		const repo = path.join(tmp, "repo");
		const swarmDir = path.join(tmp, "swarm");
		fs.mkdirSync(repo, { recursive: true });
		try {
			initRepo(repo);

			const ws = prepareWorkerWorkspace({
				swarmDir,
				workerName: "fallbacker",
				parentCwd: repo,
				mode: "share",
				baseRef: "definitely-not-a-ref",
			});
			assert.equal(ws.mode, "share");
			assert.equal(ws.baseRef, "HEAD");
			assert.equal(fs.readFileSync(path.join(ws.cwd, "hello.txt"), "utf8"), "v2\n");

			cleanupWorkerWorkspace({
				parentCwd: repo,
				mode: ws.mode,
				workspacePath: ws.cwd,
				branch: ws.branch,
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
