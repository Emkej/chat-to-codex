import type { Command } from "commander";
import { ensureBroker } from "../broker/daemon.js";
import type { RuntimeState } from "../bridge/runtime.js";
import { adminFetch } from "../process/daemon.js";
import { resolveContainingLocalTarget, type LocalTargetRegistration } from "../workspace/local-target.js";
import type { WriteRequestDetails } from "../write-requests/service.js";
import type { WriteRequestReceipt } from "../write-requests/types.js";
import { CommandRequestCliError, commandRequestAction, describeCommand, listPendingCommands, printCommandAction } from "./command-requests.js";
import { escapeTerminalText, terminalSafeJson } from "../terminal/escape.js";
import { observedRuntime, verifyObservedRuntime } from "./inbox-client.js";
import { agentRequestAction, confirmAgent, describeAgent } from "./agent-requests.js";

async function actionRuntime(existingOnly: boolean, expectedInstallation?: string): Promise<RuntimeState> {
  if (expectedInstallation !== undefined && !existingOnly) throw new WriteRequestCliError("ADMIN_REQUEST_FAILED", "Expected installation requires --existing-broker.");
  if (!existingOnly) return ensureBroker();
  const runtime = observedRuntime();
  if (expectedInstallation !== undefined && expectedInstallation !== runtime.workspaceId) throw new WriteRequestCliError("ADMIN_REQUEST_FAILED", "Selected installation does not match.");
  await verifyObservedRuntime(runtime, AbortSignal.timeout(5000));
  return runtime;
}

interface CliWriteRequest {
  request_id: string;
  status: string;
  workspace_id: string;
  worktree_id?: string;
  files: Array<{ path: string; action: string; additions: number; deletions: number }>;
  created_at: string;
  expires_at?: string;
  resolved_at?: string;
  resolution_code?: string;
  patch?: string;
}

export class WriteRequestCliError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly candidates: readonly WriteRequestReceipt[] = [],
    public readonly status?: number
  ) {
    super(message);
    this.name = "WriteRequestCliError";
  }
}

export function toCliWriteRequest(record: WriteRequestDetails, includePatch = false): CliWriteRequest {
  return {
    request_id: record.id,
    status: record.status,
    workspace_id: record.workspaceId,
    ...(record.worktreeId ? { worktree_id: record.worktreeId } : {}),
    files: record.files.map((file) => ({
      path: file.path,
      action: file.operation,
      additions: file.additions,
      deletions: file.deletions,
    })),
    created_at: record.createdAt,
    ...(record.expiresAt ? { expires_at: record.expiresAt } : {}),
    ...(record.resolvedAt ? { resolved_at: record.resolvedAt } : {}),
    ...(record.resolutionCode ? { resolution_code: record.resolutionCode } : {}),
    ...(includePatch && record.patch !== undefined ? { patch: record.patch } : {}),
  };
}

export function selectOnePendingRequest(records: readonly WriteRequestReceipt[]): WriteRequestReceipt {
  if (records.length === 0) {
    throw new WriteRequestCliError("WRITE_REQUEST_NOT_FOUND", "No pending write request exists for the current target.");
  }
  if (records.length > 1) {
    throw new WriteRequestCliError(
      "WRITE_REQUEST_AMBIGUOUS",
      `More than one pending request exists for the current target: ${records.map((record) => record.id).join(", ")}. Specify a request id.`,
      records
    );
  }
  return records[0];
}

async function relevantPendingRequests(existingRuntime?: RuntimeState) {
  const runtime = existingRuntime ?? (await ensureBroker());
  const { workspaces } = await adminFetch<{ workspaces: LocalTargetRegistration[] }>(runtime, "GET", "/admin/workspaces");
  const target = resolveContainingLocalTarget(process.cwd(), workspaces);
  if (target.kind === "unregistered" || !target.registration) {
    throw new WriteRequestCliError("WORKSPACE_UNAVAILABLE", "Current directory is not inside a registered workspace or valid linked worktree.");
  }
  const query = new URLSearchParams({
    workspaceId: target.registration.id,
    worktreeId: target.worktreeId ?? "",
    status: "pending",
    limit: "100",
  });
  const { requests } = await writeRequestAdminFetch<{ requests: WriteRequestReceipt[] }>(
    runtime,
    "GET",
    `/admin/write-requests?${query.toString()}`
  );
  return { runtime, requests, target: { workspaceId: target.registration.id, ...(target.worktreeId ? { worktreeId: target.worktreeId } : {}) } };
}

async function readRequest(runtime: Awaited<ReturnType<typeof ensureBroker>>, id: string, includePatch: boolean) {
  const query = includePatch ? "?includePatch=true" : "";
  return writeRequestAdminFetch<WriteRequestDetails>(runtime, "GET", `/admin/write-requests/${encodeURIComponent(id)}${query}`);
}

async function writeRequestAdminFetch<T>(
  runtime: Awaited<ReturnType<typeof ensureBroker>>,
  method: "GET" | "POST",
  route: string,
  body?: unknown
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch(`http://127.0.0.1:${runtime.port}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${runtime.adminToken}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const parsed = (await response.json().catch(() => ({}))) as { error?: string; code?: string; message?: string };
    if (!response.ok) {
      throw new WriteRequestCliError(
        parsed.error ?? parsed.code ?? "ADMIN_REQUEST_FAILED",
        parsed.message ?? `Admin request failed (${response.status})`,
        [],
        response.status
      );
    }
    return parsed as T;
  } finally {
    clearTimeout(timer);
  }
}

function say(message: string): void {
  process.stdout.write(message + "\n");
}

function invokedCliName(): string {
  const raw = process.argv[1] ?? "c2c";
  const name = raw.split(/[\\/]/).at(-1)?.replace(/\.[^.]+$/, "") ?? "c2c";
  return name || "c2c";
}

function describeRequest(record: CliWriteRequest): void {
  const target = record.worktree_id ? `${record.workspace_id}/${record.worktree_id}` : record.workspace_id;
  say(`${escapeTerminalText(record.request_id)}  ${escapeTerminalText(record.status)}  ${escapeTerminalText(target)}  ${record.files.length} file(s)`);
  for (const file of record.files) {
    say(`  ${escapeTerminalText(file.action)} ${escapeTerminalText(file.path)} (+${file.additions}/-${file.deletions})`);
  }
  if (record.expires_at) say(`  expires: ${escapeTerminalText(record.expires_at)}`);
}

function describePatchActions(requestId: string): void {
  const executable = escapeTerminalText(invokedCliName());
  const id = escapeTerminalText(requestId);
  say(`  review: ${executable} pending ${id} --diff`);
  say(`  approve: ${executable} approve ${id}`);
  say(`  reject: ${executable} reject ${id}`);
}

function reportError(error: unknown, json: boolean): void {
  const code =
    error instanceof WriteRequestCliError || error instanceof CommandRequestCliError
      ? error.code
      : "ADMIN_REQUEST_FAILED";
  const status = error instanceof WriteRequestCliError || error instanceof CommandRequestCliError ? error.status : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const candidates = error instanceof WriteRequestCliError ? error.candidates : [];
  if (json) {
    say(
      terminalSafeJson({
        ok: false,
        error: code,
        ...(status !== undefined ? { status } : {}),
        message,
        ...(candidates.length > 0 ? { candidates: candidates.map((record) => toCliWriteRequest(record)) } : {}),
      })
    );
  } else {
    say(`✗ ${error instanceof CommandRequestCliError ? escapeTerminalText(message) : message}`);
    if (candidates.length > 0) {
      for (const candidate of candidates) say(`  ${candidate.id} (${candidate.files.length} file(s))`);
    }
  }
  process.exitCode = 1;
}

export function registerWriteRequestCommands(program: Command): void {
  program.command("recovery-blocks")
    .description("List interrupted command reservations that need local verification")
    .option("--existing-broker", "use only the already running broker", false)
    .option("--expected-installation <id>", "require the selected installation")
    .option("--json", "machine-readable output", false)
    .action(async (options: { existingBroker: boolean; expectedInstallation?: string; json: boolean }) => {
      try {
        const runtime = await actionRuntime(options.existingBroker, options.expectedInstallation);
        const result = await writeRequestAdminFetch<{ requests: Array<{ id: string; workspaceId: string; worktreeId?: string }> }>(runtime, "GET", "/admin/command-requests/recovery-blocks");
        if (options.json) say(terminalSafeJson({ ok: true, ...result }));
        else if (!result.requests.length) say("No command recovery reservations.");
        else for (const item of result.requests) say(`${escapeTerminalText(item.id)}  ${escapeTerminalText(item.workspaceId)}${item.worktreeId ? ` / ${escapeTerminalText(item.worktreeId)}` : ""}`);
      } catch (error) { reportError(error, options.json); }
    });
  program.command("resolve-command")
    .description("Locally release an interrupted command reservation after verifying the command and its descendants are inactive")
    .argument("<request-id>")
    .requiredOption("--verified-inactive", "confirm that the command and its descendants are no longer active")
    .option("--existing-broker", "use only the already running broker", false)
    .option("--expected-installation <id>", "require the selected installation")
    .option("--json", "machine-readable output", false)
    .action(async (id: string, options: { existingBroker: boolean; expectedInstallation?: string; json: boolean }) => {
      try {
        if (!/^cr_[a-f0-9]{24}$/.test(id)) throw new CommandRequestCliError("COMMAND_INVALID", "A valid command request ID is required.");
        const runtime = await actionRuntime(options.existingBroker, options.expectedInstallation);
        const record = await writeRequestAdminFetch(runtime, "POST", `/admin/command-requests/${id}/resolve-recovery`, { verified_inactive: true });
        if (options.json) say(terminalSafeJson({ ok: true, request: record })); else say(`Released reservation for ${escapeTerminalText(id)} after local verification.`);
      } catch (error) { reportError(error, options.json); }
    });
  program.command("resolve-agent")
    .description("Locally release an unknown agent claim after independently verifying that no turn remains active")
    .argument("<request-id>")
    .requiredOption("--verified-inactive", "confirm that no associated Codex turn remains active")
    .option("--existing-broker", "use only the already running broker", false)
    .option("--expected-installation <id>", "require the selected installation")
    .option("--json", "machine-readable output", false)
    .action(async (id: string, options: { existingBroker: boolean; expectedInstallation?: string; json: boolean }) => {
      try {
        const record = await agentRequestAction(await actionRuntime(options.existingBroker, options.expectedInstallation), id, "resolve-unknown");
        if (options.json) say(terminalSafeJson({ ok: true, request: record })); else describeAgent(record);
      } catch (error) { reportError(error, options.json); }
    });
  program
    .command("pending")
    .description("List pending patch/command requests for the current target or inspect one explicit id")
    .argument("[request-id]")
    .option("--diff", "show the pending unified-text patch")
    .option("--output", "show retained command output for an explicit cr_ id")
    .option("--json", "machine-readable output", false)
    .action(async (requestId: string | undefined, options: { diff?: boolean; output?: boolean; json: boolean }) => {
      try {
        if (requestId?.startsWith("ar_")) {
          if (options.diff || options.output) throw new CommandRequestCliError("AGENT_INVALID", "Agent detail does not support diff or output selectors.");
          const detail = await agentRequestAction(await ensureBroker(), requestId, "detail");
          if (options.json) say(terminalSafeJson({ ok: true, requests: [detail] })); else describeAgent(detail);
          return;
        }
        if (options.output && !requestId?.startsWith("cr_")) throw new CommandRequestCliError("COMMAND_INVALID", "--output requires an explicit cr_ request id.");
        if (requestId?.startsWith("cr_")) {
          if (options.diff) throw new CommandRequestCliError("COMMAND_INVALID", "--diff is available only for patch requests.");
          const detail = await commandRequestAction(await ensureBroker(), requestId, "detail", options.output);
          if (options.json) say(terminalSafeJson({ ok: true, requests: [detail] }));
          else describeCommand(detail, true, options.output);
          return;
        }
        if (requestId) {
          const runtime = await ensureBroker();
          const detail = await readRequest(runtime, requestId, Boolean(options.diff));
          const item = toCliWriteRequest(detail, Boolean(options.diff));
          if (options.json) say(JSON.stringify({ ok: true, requests: [item] }));
          else {
            describeRequest(item);
            if (options.diff && item.patch !== undefined) say(item.patch);
            else if (options.diff) say("Patch content is unavailable for this terminal request.");
            if (item.status === "pending") describePatchActions(item.request_id);
          }
          return;
        }

        const { runtime, requests, target } = await relevantPendingRequests();
        if (options.diff && requests.length > 1) selectOnePendingRequest(requests);
        const commands = await listPendingCommands(runtime, target);
        const items = options.diff
          ? await Promise.all(requests.map(async (request) => toCliWriteRequest(await readRequest(runtime, request.id, true), true)))
          : requests.map((request) => toCliWriteRequest(request));
        if (options.json) {
          say(terminalSafeJson({ ok: true, requests: [...items, ...commands] }));
          return;
        }
        if (items.length === 0 && commands.length === 0) {
          say("No pending write requests for the current target.");
          return;
        }
        for (const item of items) {
          describeRequest(item);
          if (options.diff && item.patch !== undefined) say(item.patch);
        }
        if (requests.length === 1 && commands.length === 0 && items[0]?.status === "pending") {
          describePatchActions(items[0].request_id);
        }
        for (const command of commands) describeCommand(command);
      } catch (error) {
        reportError(error, options.json);
      }
    });

  program
    .command("approve")
    .description("Approve one request; commands require an explicit cr_ id")
    .argument("[request-id]")
    .option("--json", "machine-readable output", false)
    .option("--existing-broker", "use only the already running broker", false)
    .option("--expected-installation <id>", "require the selected installation")
    .option("--review-token <token>", "review capability from the exact agent detail")
    .action(async (requestId: string | undefined, options: { json: boolean; existingBroker: boolean; expectedInstallation?: string; reviewToken?: string }) => {
      try {
        if ((options.existingBroker || options.expectedInstallation !== undefined) && (!requestId || !/^(wr|cr|ar)_[a-f0-9]{24}$/.test(requestId))) throw new WriteRequestCliError("WRITE_REQUEST_NOT_FOUND", "A valid explicit request ID is required.");
        if (requestId?.startsWith("ar_")) {
          const runtime = await actionRuntime(options.existingBroker, options.expectedInstallation);
          if (options.json && (!options.existingBroker || !options.expectedInstallation || !options.reviewToken)) throw new CommandRequestCliError("AGENT_CONFIRMATION_REQUIRED", "Machine approval requires the exact reviewed detail and selected installation.");
          let token = options.reviewToken;
          if (!options.json) {
            const reviewed = await agentRequestAction(runtime, requestId, "detail");
            if (!await confirmAgent(reviewed)) throw new CommandRequestCliError("AGENT_CONFIRMATION_REQUIRED", "Agent approval cancelled.");
            token = reviewed.review_token;
          }
          const record = await agentRequestAction(runtime, requestId, "approve", token);
          if (options.json) say(terminalSafeJson({ ok: true, request: record })); else describeAgent(record);
          return;
        }
        if (requestId?.startsWith("cr_")) {
          printCommandAction(await commandRequestAction(await actionRuntime(options.existingBroker, options.expectedInstallation), requestId, "approve"), "approve", options.json);
          return;
        }
        let selectedId = requestId;
        let runtime: Awaited<ReturnType<typeof ensureBroker>>;
        if (selectedId) {
          runtime = await actionRuntime(options.existingBroker, options.expectedInstallation);
        } else {
          const selection = await relevantPendingRequests();
          runtime = selection.runtime;
          selectedId = selectOnePendingRequest(selection.requests).id;
        }
        if (!selectedId) throw new WriteRequestCliError("WRITE_REQUEST_NOT_FOUND", "No request id was selected.");
        const receipt = await writeRequestAdminFetch<WriteRequestReceipt>(
          runtime,
          "POST",
          `/admin/write-requests/${encodeURIComponent(selectedId)}/approve`
        );
        const item = toCliWriteRequest(receipt);
        if (options.json) say(JSON.stringify({ ok: true, request: item }));
        else say(`✓ Applied ${receipt.id}`);
      } catch (error) {
        reportError(error, options.json);
      }
    });

  program
    .command("reject")
    .description("Reject one request; commands require an explicit cr_ id")
    .argument("[request-id]")
    .option("--json", "machine-readable output", false)
    .option("--existing-broker", "use only the already running broker", false)
    .option("--expected-installation <id>", "require the selected installation")
    .action(async (requestId: string | undefined, options: { json: boolean; existingBroker: boolean; expectedInstallation?: string }) => {
      try {
        if ((options.existingBroker || options.expectedInstallation !== undefined) && (!requestId || !/^(wr|cr|ar)_[a-f0-9]{24}$/.test(requestId))) throw new WriteRequestCliError("WRITE_REQUEST_NOT_FOUND", "A valid explicit request ID is required.");
        if (requestId?.startsWith("ar_")) {
          const record = await agentRequestAction(await actionRuntime(options.existingBroker, options.expectedInstallation), requestId, "reject");
          if (options.json) say(terminalSafeJson({ ok: true, request: record })); else describeAgent(record);
          return;
        }
        if (requestId?.startsWith("cr_")) {
          printCommandAction(await commandRequestAction(await actionRuntime(options.existingBroker, options.expectedInstallation), requestId, "reject"), "reject", options.json);
          return;
        }
        let selectedId = requestId;
        let runtime: Awaited<ReturnType<typeof ensureBroker>>;
        if (selectedId) {
          runtime = await actionRuntime(options.existingBroker, options.expectedInstallation);
        } else {
          const selection = await relevantPendingRequests();
          runtime = selection.runtime;
          selectedId = selectOnePendingRequest(selection.requests).id;
        }
        if (!selectedId) throw new WriteRequestCliError("WRITE_REQUEST_NOT_FOUND", "No request id was selected.");
        const receipt = await writeRequestAdminFetch<WriteRequestReceipt>(
          runtime,
          "POST",
          `/admin/write-requests/${encodeURIComponent(selectedId)}/reject`
        );
        const item = toCliWriteRequest(receipt);
        if (options.json) say(JSON.stringify({ ok: true, request: item }));
        else say(`✓ Rejected ${receipt.id}`);
      } catch (error) {
        reportError(error, options.json);
      }
    });
}
