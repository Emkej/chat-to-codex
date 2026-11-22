import type { WriteRequestService } from "../write-requests/service.js";
import { patchDetail } from "../inbox/details.js";

/** The broker remains the only authority for patch state and mutation. */
export class WebPatchActions {
  private readonly attempts = new Map<string, { active: boolean; expires: number }>();
  constructor(private readonly writes: WriteRequestService) {}

  async dispatch(id: string, action: "approve" | "reject", attempt: string) {
    if (!/^wr_[a-f0-9]{24}$/.test(id) || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(attempt)) throw new Error("Invalid request.");
    const now = Date.now();
    for (const [key, value] of this.attempts) if (!value.active && value.expires <= now) this.attempts.delete(key);
    if (this.attempts.has(attempt) || this.attempts.size >= 10_000) throw new Error("Attempt unavailable.");
    const entry = { active: true, expires: 0 };
    this.attempts.set(attempt, entry);
    try {
      const receipt = action === "approve" ? await this.writes.approveManualRequest(id) : await this.writes.rejectManualRequest(id);
      return patchDetail(receipt);
    } finally {
      entry.active = false;
      entry.expires = Date.now() + 10 * 60_000;
    }
  }
}
