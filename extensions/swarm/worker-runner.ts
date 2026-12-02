import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { classifyErrorKind, type SwarmBoard, type WorkspaceMode } from "./board.ts";
import { cleanupWorkerWorkspace } from "./workspace.ts";

export interface SpawnWorkerOptions {
	name: string;
	board: SwarmBoard;
	extensionEntryPath: string;
	parentCwd: string;
	workerCwd: string;
	workspaceMode: WorkspaceMode;
	worktreeBranch?: string;
	workspaceNote?: string;
	addedBy: string;
	provider?: string;
	modelId?: string;
	thinkingLevel?: string;
	existingSessionFile?: string;
	forkSessionFile?: string;
	initialPrompt?: string;
	onStateChange?: () => void;
}

interface PendingRpc {
	resolve: (resp: Record<string, unknown>) => void;
	reject: (err: Error) => void;
	timer: NodeJS.Timeout;
}

/**
 * Copy only complete, valid JSONL lines from `srcFile` into `dstFile`
 * so forking a live parent session never inherits a partially written trailing line.
 */
export function copyJsonlSnapshotSafe(srcFile: string, dstFile: string): number {
	const raw = fs.readFileSync(srcFile, "utf8");
	const validLines: string[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			JSON.parse(trimmed);
			validLines.push(trimmed);
		} catch {
			// Skip incomplete trailing or corrupt line
		}
	}
	fs.mkdirSync(path.dirname(dstFile), { recursive: true });
	fs.writeFileSync(dstFile, validLines.length > 0 ? validLines.join("\n") + "\n" : "", "utf8");
	return validLines.length;
}

/**
 * Persistent `pi --mode rpc` worker process.
 * - Sleeps at 0 tokens when idle/waiting on the board.
 * - Uses strict LF (`\n`) JSONL framing per pi RPC spec (never Node `readline`).
 * - Supports hot model switching (`set_model`) keeping full conversation context.
 */
export class RpcWorkerHandle {
	readonly name: string;
	readonly sessionDir: string;
	readonly sessionFile: string;
	readonly workspacePath: string;
	readonly workspaceMode: WorkspaceMode;
	readonly worktreeBranch?: string;
	private readonly parentCwd: string;
	private readonly board: SwarmBoard;
	private readonly onStateChange?: () => void;
	private proc: ChildProcessWithoutNullStreams | null = null;
	private stdoutBuf = "";
	private pending = new Map<string, PendingRpc>();
	private streaming = false;
	private disposed = false;
	private stopping = false;

	constructor(opts: SpawnWorkerOptions) {
		this.name = opts.name;
		this.board = opts.board;
		this.parentCwd = opts.parentCwd;
		this.workspacePath = opts.workerCwd;
		this.workspaceMode = opts.workspaceMode;
		this.worktreeBranch = opts.worktreeBranch;
		this.onStateChange = opts.onStateChange;

		this.sessionDir = path.join(opts.board.dir, "sessions", opts.name);
		fs.mkdirSync(this.sessionDir, { recursive: true });
		this.sessionFile = opts.existingSessionFile || path.join(this.sessionDir, `${opts.name}.jsonl`);

		if (!fs.existsSync(this.sessionFile) && opts.forkSessionFile && fs.existsSync(opts.forkSessionFile)) {
			copyJsonlSnapshotSafe(opts.forkSessionFile, this.sessionFile);
		}
	}

	getPid(): number | undefined {
		return this.proc?.pid;
	}

	isRunning(): boolean {
		return this.proc !== null && this.proc.exitCode === null && !this.disposed;
	}

	isStreaming(): boolean {
		return this.streaming;
	}

	async start(opts: SpawnWorkerOptions): Promise<void> {
		const args = [
			"--mode",
			"rpc",
			"--session-dir",
			this.sessionDir,
			"--session",
			this.sessionFile,
			"-e",
			opts.extensionEntryPath,
		];
		if (opts.provider) args.push("--provider", opts.provider);
		if (opts.modelId) args.push("--model", opts.modelId);
		if (opts.thinkingLevel) args.push("--thinking", opts.thinkingLevel);

		const env: NodeJS.ProcessEnv = {
			...process.env,
			PIGY_SWARM_DIR: this.board.dir,
			PIGY_SWARM_MEMBER: this.name,
			PIGY_SWARM_ROLE: "worker",
			PIGY_SWARM_ADDED_BY: opts.addedBy,
			PIGY_SWARM_COORDINATOR_CWD: opts.parentCwd,
			...(opts.workspaceNote ? { PIGY_SWARM_WORKSPACE_NOTE: opts.workspaceNote } : {}),
		};

		const piBin = process.env.PIGY_PI_BIN || "pi";
		const proc = spawn(piBin, args, {
			cwd: this.workspacePath,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc = proc;

		proc.stdout.on("data", (chunk: Buffer) => {
			this.stdoutBuf += chunk.toString("utf8");
			let nlIdx = this.stdoutBuf.indexOf("\n");
			while (nlIdx !== -1) {
				let line = this.stdoutBuf.slice(0, nlIdx);
				this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1);
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (line.trim()) this.handleLine(line);
				nlIdx = this.stdoutBuf.indexOf("\n");
			}
		});

		proc.stderr.on("data", (chunk: Buffer) => {
			const errTxt = chunk.toString("utf8").trim();
			if (errTxt) {
				const logPath = path.join(this.sessionDir, "stderr.log");
				try {
					fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${errTxt}\n`, "utf8");
				} catch {
					// Ignore
				}
			}
		});

		proc.on("exit", (code, signal) => {
			this.streaming = false;
			for (const [, p] of this.pending) {
				clearTimeout(p.timer);
				p.reject(new Error(`Worker ${this.name} exited (code=${code}, signal=${signal})`));
			}
			this.pending.clear();
			this.proc = null;
			if (!this.disposed) {
				const rec = this.board.readRoster().members[this.name];
				if (rec && !rec.killed) {
					this.board.updateMember(this.name, {
						pid: undefined,
						state: "stopped",
						last_error: code && code !== 0 ? `exited with code ${code}` : undefined,
					});
					this.onStateChange?.();
				}
			}
		});

		// Verify RPC readiness via get_state before sending the initial brief
		const stateResp = await this.rpc({ type: "get_state" }, 20_000);
		const data = (stateResp.data ?? {}) as { sessionId?: string; sessionFile?: string; model?: { provider?: string; id?: string } };
		this.board.updateMember(this.name, {
			pid: proc.pid,
			...(data.sessionId ? { conversation_id: data.sessionId } : {}),
			...(data.sessionFile ? { session_file: data.sessionFile } : { session_file: this.sessionFile }),
			...(data.model?.id
				? {
						model: data.model.provider ? `${data.model.provider}/${data.model.id}` : data.model.id,
						provider: data.model.provider,
						model_id: data.model.id,
						applied_model: data.model.provider ? `${data.model.provider}/${data.model.id}` : data.model.id,
					}
				: {}),
			state: opts.initialPrompt ? "working" : "waiting",
			last_activity: opts.initialPrompt ? "Starting brief" : "Revived and ready",
		});
		this.onStateChange?.();

		if (opts.initialPrompt) {
			await this.sendPrompt(opts.initialPrompt);
		}
	}

	private handleLine(line: string): void {
		let obj: Record<string, unknown>;
		try {
			obj = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}
		if (obj.type === "response" && typeof obj.id === "string") {
			const p = this.pending.get(obj.id);
			if (p) {
				this.pending.delete(obj.id);
				clearTimeout(p.timer);
				if (obj.success === false) {
					p.reject(new Error(String(obj.error ?? `RPC ${obj.command} failed`)));
				} else {
					p.resolve(obj);
				}
			}
			return;
		}

		// Handle live agent events to keep members.json accurate
		const evType = String(obj.type ?? "");
		if (evType === "agent_start") {
			this.streaming = true;
			this.board.updateMember(this.name, { state: "working", last_error: undefined, last_error_kind: undefined });
			this.onStateChange?.();
		} else if (evType === "tool_execution_start") {
			const toolName = String(obj.toolName ?? "tool");
			this.board.updateMember(this.name, { state: "working", last_activity: `Running ${toolName}` });
			this.onStateChange?.();
		} else if (evType === "agent_end") {
			this.streaming = false;
			const rec = this.board.readRoster().members[this.name];
			if (rec && !rec.killed) {
				this.board.updateMember(this.name, { state: "waiting", last_activity: "Waiting on board" });
				this.onStateChange?.();
			}
		} else if (evType === "message_end") {
			const msg = obj.message as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
			if (msg?.role === "assistant" && msg.stopReason === "error" && msg.errorMessage) {
				this.board.updateMember(this.name, {
					last_error: msg.errorMessage.slice(0, 200),
					last_error_kind: classifyErrorKind(msg.errorMessage),
				});
				this.onStateChange?.();
			}
		}
	}

	rpc(cmd: Record<string, unknown>, timeoutMs = 15_000): Promise<Record<string, unknown>> {
		return new Promise((resolve, reject) => {
			if (!this.proc || this.proc.exitCode !== null) {
				reject(new Error(`Worker "${this.name}" is not running`));
				return;
			}
			const id = `pigy-${crypto.randomBytes(6).toString("hex")}`;
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`RPC ${String(cmd.type)} to worker "${this.name}" timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			const payload = JSON.stringify({ ...cmd, id }) + "\n";
			this.proc.stdin.write(payload, "utf8");
		});
	}

	async sendPrompt(message: string): Promise<void> {
		if (!this.isRunning()) {
			throw new Error(`Worker "${this.name}" is not running`);
		}
		this.board.updateMember(this.name, { state: "working", last_activity: "Woken by board" });
		this.onStateChange?.();
		if (this.streaming) {
			await this.rpc({ type: "follow_up", message });
		} else {
			try {
				await this.rpc({ type: "prompt", message });
			} catch {
				// Race: worker started streaming right before prompt arrived
				await this.rpc({ type: "follow_up", message });
			}
		}
	}

	async switchModel(provider: string, modelId: string, thinkingLevel?: string): Promise<void> {
		const full = `${provider}/${modelId}`;
		this.board.updateMember(this.name, { desired_model: full });
		this.onStateChange?.();
		await this.rpc({ type: "set_model", provider, modelId });
		if (thinkingLevel) {
			await this.rpc({ type: "set_thinking_level", level: thinkingLevel }).catch(() => {});
		}
		this.board.updateMember(this.name, {
			model: full,
			provider,
			model_id: modelId,
			applied_model: full,
			...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
			last_error: undefined,
			last_error_kind: undefined,
		});
		this.onStateChange?.();
	}

	private async terminateChild(child: ChildProcessWithoutNullStreams | null, waitForExit: boolean): Promise<void> {
		if (!child || child.exitCode !== null) return;
		try {
			await this.rpc({ type: "abort" }, 1500);
		} catch {
			// Proceed to terminate
		}
		if (child.exitCode !== null) return;
		const exitPromise = new Promise<void>((resolve) => {
			if (child.exitCode !== null) {
				resolve();
				return;
			}
			const onDone = () => {
				clearTimeout(killTimer);
				resolve();
			};
			const killTimer = setTimeout(() => {
				if (child.exitCode === null) {
					try {
						child.kill("SIGKILL");
					} catch {
						// Ignore
					}
				}
				resolve();
			}, 1500);
			killTimer.unref?.();
			child.once("exit", onDone);
		});
		try {
			child.kill("SIGTERM");
		} catch {
			// Ignore
		}
		if (waitForExit) {
			await exitPromise;
		}
	}

	/**
	 * Gracefully stop the worker child process without killing or deleting its worktree.
	 * Marks state='stopped', killed=false, pid=undefined so the worker can be revived on resume.
	 */
	async stop(): Promise<void> {
		if (this.stopping || this.disposed) return;
		this.stopping = true;
		this.disposed = true;
		const child = this.proc;
		await this.terminateChild(child, true);
		this.board.updateMember(this.name, {
			pid: undefined,
			state: "stopped",
			killed: false,
			wake_mode: "mentions",
		});
		this.onStateChange?.();
	}

	async kill(cleanupWs = true): Promise<void> {
		if (this.stopping) return;
		this.stopping = true;
		this.disposed = true;
		const child = this.proc;
		await this.terminateChild(child, false);
		this.board.updateMember(this.name, { pid: undefined });
		this.board.markKilled(this.name);
		if (cleanupWs) {
			cleanupWorkerWorkspace({
				parentCwd: this.parentCwd,
				mode: this.workspaceMode,
				workspacePath: this.workspacePath,
				branch: this.worktreeBranch,
			});
		}
		this.onStateChange?.();
	}
}
