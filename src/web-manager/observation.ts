import { compareInbox, type InboxItem } from "../inbox/contract.js";
import { commandDetail, patchDetail } from "../inbox/details.js";
import type { WriteRequestService } from "../write-requests/service.js";
import type { CommandRequestService } from "../command-requests/service.js";
import { WriteReadBudget } from "../write-requests/read-budget.js";
import { patchSections } from "../write-requests/patch.js";

type InboxSnapshot = { schema_version: number; state: string; captured_at: string; total_pending: number;
  requests: InboxItem[]; overflow: boolean; next_expiry_at: string | null };
type Detail = ReturnType<typeof patchDetail> & { file_lines?: number[] } | ReturnType<typeof commandDetail>;

function boundedJson(value: unknown, budget: WriteReadBudget): string {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > 8 * 1024 * 1024) throw new Error("Observation unavailable");
  budget.check();
  return json;
}

export class WebObservation {
  constructor(private readonly writes: WriteRequestService, private readonly commands: CommandRequestService) {}

  inbox(signal: AbortSignal): Promise<InboxSnapshot>;
  inbox(signal: AbortSignal, format: "json"): Promise<string>;
  async inbox(signal: AbortSignal, format?: "json"): Promise<InboxSnapshot | string> {
    const at = Date.now(), budget = new WriteReadBudget(signal);
    try {
      const options = { signal: budget.signal, at };
      const [patches, commands] = await Promise.all([this.writes.observeInbox({ ...options, includeFiles: true }), this.commands.observeInbox(options)]);
      budget.check();
      const total = patches.total_pending + commands.total_pending;
      if (!Number.isSafeInteger(total)) throw new Error("Inbox unavailable");
      const result = { schema_version: 1, state: "ok", captured_at: new Date(at).toISOString(), total_pending: total,
        requests: [...patches.requests, ...commands.requests].sort(compareInbox).slice(0, 100), overflow: total > 100,
        next_expiry_at: [patches.next_expiry_at, commands.next_expiry_at].filter((x): x is string => x !== null)
          .sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null };
      const json = boundedJson(result, budget);
      return format === "json" ? json : result;
    } catch (error) {
      budget.abort();
      throw error;
    } finally { budget.close(); }
  }

  detail(id: string, signal: AbortSignal, receiptOnly?: boolean): Promise<Detail>;
  detail(id: string, signal: AbortSignal, receiptOnly: boolean, format: "json"): Promise<string>;
  async detail(id: string, signal: AbortSignal, receiptOnly = false, format?: "json"): Promise<Detail | string> {
    const budget = new WriteReadBudget(signal);
    try {
      let result;
      if (/^wr_[a-f0-9]{24}$/.test(id)) {
        const receipt = await this.writes.observeRequest(id, undefined, false, { signal: budget.signal });
        const observed = receipt.status === "pending" && !receiptOnly
          ? await this.writes.observeRequest(id, undefined, true, { signal: budget.signal })
          : receipt;
        const sections = observed.patch === undefined ? undefined : patchSections(observed.patch);
        if (sections && (sections.length !== observed.files.length || sections.some((section, i) => {
          const file = observed.files[i];
          return !file || file.path !== section.path || file.operation !== section.operation ||
            file.additions !== section.additions || file.deletions !== section.deletions;
        }))) throw new Error("Incomplete patch metadata");
        result = { ...patchDetail(observed), ...(sections ? { file_lines: sections.map(section => section.line) } : {}) };
      } else if (/^cr_[a-f0-9]{24}$/.test(id)) {
        result = commandDetail(await this.commands.observeRequest(id, { signal: budget.signal }));
      } else throw new Error("Invalid request");
      const json = boundedJson(result, budget);
      return format === "json" ? json : result;
    } finally { budget.close(); }
  }
}
