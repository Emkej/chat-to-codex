import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import { AgentRequestError, type AgentRequestService } from "../agent-requests/service.js";
import { localAgentDetail } from "../agent-requests/receipt.js";
import { AGENT_ID } from "../agent-requests/store.js";
import type { AgentReviewTokens } from "../agent-requests/review.js";
import { targetDirty } from "../agent-requests/target-status.js";

/** Local admin only; remote MCP has no corresponding approval operation. */
export function createAgentRequestAdminRouter(service: AgentRequestService, guard: RequestHandler, reviews: AgentReviewTokens): express.Router {
  const router = express.Router();
  router.use(guard);
  router.use(express.json({ limit: "4kb" }));
  router.get("/:id", async (req, res) => {
    if (!AGENT_ID.test(req.params.id)) throw new AgentRequestError("AGENT_NOT_FOUND", "Agent request not found.");
    const first = service.get(req.params.id);
    const dirty = first.status === 'pending' ? await targetDirty(first.targetRoot) : undefined;
    const record = service.get(req.params.id);
    res.json(localAgentDetail(record, reviews.issue(record), dirty, service.nativeObservation(record.id), service.progress(record.id)));
  });
  router.post("/:id/approve", async (req, res) => {
    if (!AGENT_ID.test(req.params.id)) throw new AgentRequestError("AGENT_NOT_FOUND", "Agent request not found.");
    if (!req.body || Object.keys(req.body).length !== 1 || !reviews.verify(service.get(req.params.id), req.body.review_token)) throw new AgentRequestError("AGENT_REVIEW_REQUIRED", "Review the complete agent detail before approval.");
    res.json(localAgentDetail(await service.approve(req.params.id)));
  });
  router.post("/:id/reject", (req, res) => {
    if (!AGENT_ID.test(req.params.id)) throw new AgentRequestError("AGENT_NOT_FOUND", "Agent request not found.");
    res.json(localAgentDetail(service.reject(req.params.id)));
  });
  router.post("/:id/resolve-unknown", (req, res) => {
    if (!AGENT_ID.test(req.params.id)) throw new AgentRequestError("AGENT_NOT_FOUND", "Agent request not found.");
    if (!req.body || Object.keys(req.body).length !== 1 || req.body.verified_inactive !== true) throw new AgentRequestError("AGENT_INVALID", "Explicit verification that no turn remains active is required.");
    res.json(localAgentDetail(service.resolveUnknown(req.params.id)));
  });
  const handler: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof AgentRequestError) {
      const status = error.code === "AGENT_NOT_FOUND" ? 404 : error.code === "AGENT_INVALID" ? 400 : 409;
      res.status(status).json({ error: error.code, message: error.message });
    } else res.status(500).json({ error: "AGENT_UNAVAILABLE", message: "Agent operation is unavailable; inspect its state before retrying." });
  };
  router.use(handler);
  return router;
}
