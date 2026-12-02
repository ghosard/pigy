import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { WorkspaceMode } from "./board.ts";

export interface PreparedWorkspace {
	mode: WorkspaceMode;
	cwd: string;
	branch?: string;
	note?: string;
	baseRef?: string;
}

function runGit(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function gitRefExists(cwd: string, ref: string): boolean {
	try {
		execFileSync("git", ["rev-parse", "--verify", ref], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return true;
	} catch {
		return false;
	}
}

export function findGitRoot(cwd: string): string | null {
	try {
		return runGit(cwd, ["rev-parse", "--show-toplevel"]);
	} catch {
		return null;
	}
}

/**
 * Prepare a workspace for a new swarm worker:
 * - `inherit`: use parent cwd directly
 * - `share`: create a git worktree sharing the parent's .git repository (fast, lightweight)
 * - `branch`: create an isolated full git clone (for fully independent builds/deps)
 *
 * `baseRef` is an git ref to start the worktree/branch from. If omitted or invalid, HEAD is used.
 */
export function prepareWorkerWorkspace(opts: {
	swarmDir: string;
	workerName: string;
	parentCwd: string;
	mode: WorkspaceMode;
	baseRef?: string;
}): PreparedWorkspace {
	const { swarmDir, workerName, parentCwd, mode, baseRef } = opts;
	if (mode === "inherit") {
		return { mode: "inherit", cwd: parentCwd };
	}

	const gitRoot = findGitRoot(parentCwd);
	if (!gitRoot) {
		return {
			mode: "inherit",
			cwd: parentCwd,
			note: `workspace:"${mode}" requested, but ${parentCwd} is not inside a git repository; falling back to inherit`,
		};
	}

	const relSubdir = path.relative(gitRoot, parentCwd);
	const wsRoot = path.join(swarmDir, "workspaces", workerName);
	fs.mkdirSync(path.dirname(wsRoot), { recursive: true });
	if (fs.existsSync(wsRoot)) {
		fs.rmSync(wsRoot, { recursive: true, force: true });
	}

	const branch = `pigy-swarm/${workerName}-${Date.now().toString(36)}`;
	const startRef = baseRef && gitRefExists(gitRoot, baseRef) ? baseRef : "HEAD";
	if (mode === "share") {
		runGit(gitRoot, ["worktree", "add", "-b", branch, wsRoot, startRef]);
		const workerCwd = relSubdir ? path.join(wsRoot, relSubdir) : wsRoot;
		return {
			mode: "share",
			cwd: fs.existsSync(workerCwd) ? workerCwd : wsRoot,
			branch,
			baseRef: startRef,
			note: `git worktree at ${wsRoot} on branch ${branch} (started from ${startRef}; uncommitted parent edits are NOT copied)`,
		};
	}

	// mode === "branch": isolated local clone
	runGit(gitRoot, ["clone", "--local", gitRoot, wsRoot]);
	runGit(wsRoot, ["checkout", "-b", branch, startRef]);
	const workerCwd = relSubdir ? path.join(wsRoot, relSubdir) : wsRoot;
	return {
		mode: "branch",
		cwd: fs.existsSync(workerCwd) ? workerCwd : wsRoot,
		branch,
		baseRef: startRef,
		note: `isolated git clone at ${wsRoot} on branch ${branch} (from ${startRef})`,
	};
}

/** Remove a worker's `share` worktree or `branch` clone when killed. Never touches `inherit` workspaces. */
export function cleanupWorkerWorkspace(opts: {
	parentCwd: string;
	mode: WorkspaceMode;
	workspacePath: string;
	branch?: string;
}): void {
	if (opts.mode === "inherit") return;
	const gitRoot = findGitRoot(opts.parentCwd);
	if (opts.mode === "share" && gitRoot) {
		try {
			runGit(gitRoot, ["worktree", "remove", "--force", opts.workspacePath]);
		} catch {
			try {
				fs.rmSync(opts.workspacePath, { recursive: true, force: true });
				runGit(gitRoot, ["worktree", "prune"]);
			} catch {
				// Best effort
			}
		}
		if (opts.branch) {
			try {
				runGit(gitRoot, ["branch", "-D", opts.branch]);
			} catch {
				// Branch may already be deleted or merged
			}
		}
		return;
	}
	if (opts.mode === "branch") {
		try {
			fs.rmSync(opts.workspacePath, { recursive: true, force: true });
		} catch {
			// Best effort
		}
	}
}
