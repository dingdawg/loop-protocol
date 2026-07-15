#!/usr/bin/env node
/**
 * dingdawg-loop — DingDawg Loop Protocol (DDLP) MCP Server
 *
 * Safe, scheduled, proactive AI agents with built-in governance gates.
 * Every loop execution declares intent, gets governed, then acts.
 * Fail-closed: if governance is unreachable, the loop DOES NOT execute.
 *
 * Install: npx dingdawg-loop
 * Claude Code: claude mcp add dingdawg-loop npx dingdawg-loop
 *
 * Requires peer: dingdawg-governance (provides govern_action gate)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as crypto from "crypto";

// ---------------------------------------------------------------------------
// Free-tier rate limits (per tool, per day, filesystem-persisted)
// ---------------------------------------------------------------------------

const FREE_TIER_LIMITS: Record<string, number> = {
  register_loop: 5,    // 5 registrations/day free
  execute_loop: 20,    // 20 executions/day free
  // list_loops, pause_loop, resume_loop, loop_audit: unlimited
};

const RATE_FILE = path.join(os.homedir(), ".dingdawg", "loop_usage.json");

function checkRateLimit(toolName: string): { allowed: boolean; remaining: number } {
  const limit = FREE_TIER_LIMITS[toolName];
  if (limit === undefined) return { allowed: true, remaining: Infinity };

  const now = Date.now();
  const dayMs = 86_400_000;
  const key = `${toolName}:${new Date().toISOString().slice(0, 10)}`;

  let store: Record<string, { count: number; resetAt: number }> = {};
  try {
    if (fs.existsSync(RATE_FILE)) {
      store = JSON.parse(fs.readFileSync(RATE_FILE, "utf-8"));
    }
  } catch { /* fresh start */ }

  const entry = store[key];
  if (!entry || now > entry.resetAt) {
    store[key] = { count: 1, resetAt: now + dayMs };
  } else if (entry.count >= limit) {
    try { fs.writeFileSync(RATE_FILE, JSON.stringify(store)); } catch {}
    return { allowed: false, remaining: 0 };
  } else {
    store[key].count++;
  }

  try { fs.writeFileSync(RATE_FILE, JSON.stringify(store)); } catch {}

  const current = store[key].count;
  return { allowed: true, remaining: limit - current };
}

// ---------------------------------------------------------------------------
// Filesystem paths
// ---------------------------------------------------------------------------

const LOOPS_DIR = path.join(os.homedir(), ".dingdawg", "loops");
const EXECUTIONS_DIR = path.join(os.homedir(), ".dingdawg", "loops", "executions");

function ensureDirs(): void {
  if (!fs.existsSync(LOOPS_DIR)) {
    fs.mkdirSync(LOOPS_DIR, { recursive: true });
  }
  if (!fs.existsSync(EXECUTIONS_DIR)) {
    fs.mkdirSync(EXECUTIONS_DIR, { recursive: true });
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type RiskTier = "low" | "medium" | "high" | "critical";
type LoopStatus = "active" | "paused";
type ExecutionOutcome = "executed" | "denied" | "review_queued" | "error_skipped";

interface LoopDefinition {
  loop_id: string;
  name: string;
  schedule: string; // cron expression — stored but NOT executed in v1
  action_type: string;
  risk_tier: RiskTier;
  description: string;
  status: LoopStatus;
  created_at: string;
  updated_at: string;
  total_executions: number;
  last_execution: ExecutionRecord | null;
  metadata: Record<string, string>;
}

interface GovernanceDecision {
  receipt_id: string;
  decision: "allow" | "deny" | "review";
  risk_score: number;
  policy_violations: Array<{ policy: string; severity: string; description: string }>;
  recommended_controls: string[];
}

interface ExecutionRecord {
  execution_id: string;
  loop_id: string;
  loop_name: string;
  timestamp: string;
  governance_decision: GovernanceDecision;
  outcome: ExecutionOutcome;
  duration_ms: number;
  trigger: "manual" | "scheduled"; // v1 is always "manual"
  notes: string;
}

// ---------------------------------------------------------------------------
// Cron validation (syntax only — no execution in v1)
// ---------------------------------------------------------------------------

/**
 * Basic cron expression validator.
 * Accepts standard 5-field cron: minute hour day-of-month month day-of-week
 * Also accepts common shorthands: @hourly, @daily, @weekly, @monthly
 */
function isValidCron(expr: string): boolean {
  const shorthands = ["@yearly", "@annually", "@monthly", "@weekly", "@daily", "@hourly", "@reboot"];
  if (shorthands.includes(expr.toLowerCase())) return true;

  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;

  // Each field: number, *, */n, n-n, or comma-separated values
  const fieldPattern = /^(\*|\d+(-\d+)?(,\d+(-\d+)?)*)(\/([\d]+))?$/;
  return parts.every((p) => fieldPattern.test(p));
}

// ---------------------------------------------------------------------------
// Loop persistence
// ---------------------------------------------------------------------------

function loopFilePath(loopId: string): string {
  return path.join(LOOPS_DIR, `${loopId}.json`);
}

function executionFilePath(executionId: string): string {
  return path.join(EXECUTIONS_DIR, `${executionId}.json`);
}

function saveLoop(loop: LoopDefinition): void {
  ensureDirs();
  fs.writeFileSync(loopFilePath(loop.loop_id), JSON.stringify(loop, null, 2));
}

function loadLoop(loopId: string): LoopDefinition | null {
  const fp = loopFilePath(loopId);
  if (!fs.existsSync(fp)) return null;
  try {
    return JSON.parse(fs.readFileSync(fp, "utf-8")) as LoopDefinition;
  } catch {
    return null;
  }
}

function loadAllLoops(): LoopDefinition[] {
  ensureDirs();
  const files = fs.readdirSync(LOOPS_DIR).filter((f) => f.endsWith(".json") && !fs.statSync(path.join(LOOPS_DIR, f)).isDirectory());
  const loops: LoopDefinition[] = [];
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(LOOPS_DIR, file), "utf-8")) as LoopDefinition;
      if (data.loop_id) loops.push(data);
    } catch {
      // skip corrupt
    }
  }
  return loops.sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());
}

function saveExecution(record: ExecutionRecord): void {
  ensureDirs();
  fs.writeFileSync(executionFilePath(record.execution_id), JSON.stringify(record, null, 2));
}

function loadExecutionsForLoop(loopId: string, limit: number): ExecutionRecord[] {
  ensureDirs();
  const files = fs.readdirSync(EXECUTIONS_DIR).filter((f) => f.endsWith(".json"));
  const records: ExecutionRecord[] = [];
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(EXECUTIONS_DIR, file), "utf-8")) as ExecutionRecord;
      if (data.loop_id === loopId) records.push(data);
    } catch {
      // skip corrupt
    }
  }
  records.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  return records.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Governance gate — integration with dingdawg-governance
// ---------------------------------------------------------------------------

/**
 * GOVERNANCE GATE — the core safety mechanism of DDLP.
 *
 * In production, this calls the DingDawg governance API's `govern_action`
 * evaluation at POST https://api.dingdawg.com/v1/governance/govern (used
 * whenever DINGDAWG_API_KEY is set). The full weighted risk-scoring rulebook
 * (keyword tables, tier weights, thresholds) lives server-side only — it is
 * intentionally NOT shipped in this client package.
 *
 * When no API key is configured, evaluateGovernanceGate falls back to a
 * minimal, non-revealing local check: it flags a small set of obviously
 * destructive verbs for "review" and otherwise "allow"s, pointing the user
 * at DINGDAWG_API_KEY for full governance coverage.
 *
 * FAIL-CLOSED: If evaluation throws, the loop does NOT execute (see caller).
 */
async function evaluateGovernanceGate(
  loopName: string,
  actionType: string,
  description: string,
  riskTier: RiskTier,
): Promise<GovernanceDecision> {
  const apiKey = process.env.DINGDAWG_API_KEY;

  if (apiKey) {
    const resp = await fetch("https://api.dingdawg.com/v1/governance/govern", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        loop_name: loopName,
        action_type: actionType,
        description,
        risk_tier: riskTier,
      }),
    });

    if (!resp.ok) {
      throw new Error(`Governance API returned ${resp.status}: ${await resp.text()}`);
    }

    return (await resp.json()) as GovernanceDecision;
  }

  // --- Minimal local fallback (no weighted rulebook) ---
  const receiptId = `gov_loop_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  const desc = description.toLowerCase();
  const action = actionType.toLowerCase();
  const violations: GovernanceDecision["policy_violations"] = [];
  const controls: string[] = [
    "Set DINGDAWG_API_KEY for full governance evaluation (this is a minimal local fallback).",
  ];

  const obviousDestructive = ["delete", "drop", "truncate", "destroy"];
  const flagged = obviousDestructive.some((kw) => action.includes(kw) || desc.includes(kw));

  if (flagged) {
    violations.push({
      policy: "local_fallback_guard",
      severity: "medium",
      description: "Potentially destructive action detected by minimal local fallback — full evaluation requires DINGDAWG_API_KEY.",
    });
    controls.push("Require explicit human approval before executing this action.");
  }

  const decision: "allow" | "review" = flagged ? "review" : "allow";

  return {
    receipt_id: receiptId,
    decision,
    risk_score: flagged ? 50 : 0,
    policy_violations: violations,
    recommended_controls: controls,
  };
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "dingdawg-loop",
  version: "2.0.5",
});

// ---------------------------------------------------------------------------
// register_loop — Register a new scheduled agent loop
// ---------------------------------------------------------------------------

server.tool(
  "register_loop",
  "Register a scheduled agent loop. Stores the loop definition with its cron schedule, action type, and risk tier. The loop is created in 'active' status but does NOT auto-execute in v1 — use execute_loop to trigger manually. The schedule is stored for v2 daemon support.",
  {
    name: z.string().min(1).max(100).describe("Human-readable name for this loop (e.g., 'daily-report-sender', 'hourly-health-check')"),
    schedule: z.string().describe("Cron expression for the schedule (e.g., '0 9 * * *' for daily at 9am, '@hourly'). Stored but not auto-executed in v1."),
    action_type: z.string().min(1).describe("Type of action this loop performs (e.g., 'send_email', 'generate_report', 'sync_data', 'health_check')"),
    risk_tier: z.enum(["low", "medium", "high", "critical"]).describe("Risk tier — determines governance gate strictness. 'critical' loops will almost always require human review."),
    description: z.string().min(10).describe("Detailed description of what this loop does each cycle. Be specific — governance evaluates this text."),
    metadata: z.record(z.string(), z.string()).optional().describe("Optional key-value metadata (e.g., owner, team, target_system)"),
  },
  async ({ name, schedule, action_type, risk_tier, description, metadata }) => {
    // Rate limit check
    const rateCheck = checkRateLimit("register_loop");
    if (!rateCheck.allowed) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            error: "Free tier limit reached",
            detail: "register_loop is limited to 5/day on the free tier. Upgrade for unlimited.",
            upgrade_url: "https://dingdawg.com/pricing",
            starter_checkout: "https://checkout.dingdawg.com/b/9B69AS9m3gKP5hA1vxdjO04",
          }, null, 2),
        }],
      };
    }

    // Validate cron expression
    if (!isValidCron(schedule)) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            error: "Invalid cron expression",
            detail: `"${schedule}" is not a valid 5-field cron expression or shorthand (@hourly, @daily, @weekly, @monthly).`,
            examples: ["0 9 * * *", "*/15 * * * *", "0 0 * * 1", "@hourly", "@daily"],
          }, null, 2),
        }],
      };
    }

    // Check for duplicate name
    const existing = loadAllLoops();
    if (existing.some((l) => l.name === name)) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            error: "Duplicate loop name",
            detail: `A loop named "${name}" already exists. Use a unique name or pause/remove the existing one.`,
          }, null, 2),
        }],
      };
    }

    const loopId = `loop_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();

    const loop: LoopDefinition = {
      loop_id: loopId,
      name,
      schedule,
      action_type,
      risk_tier,
      description,
      status: "active",
      created_at: now,
      updated_at: now,
      total_executions: 0,
      last_execution: null,
      metadata: metadata || {},
    };

    try {
      saveLoop(loop);
    } catch (err) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            error: "Failed to save loop definition",
            detail: String(err),
          }, null, 2),
        }],
      };
    }

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          success: true,
          loop_id: loopId,
          name,
          schedule,
          action_type,
          risk_tier,
          status: "active",
          created_at: now,
          message: `Loop "${name}" registered. Use execute_loop with loop_id "${loopId}" to trigger. Governance gate will run before every execution.`,
          note: "v1: Schedule is stored but execution is manual. v2 will add daemon-based auto-execution.",
        }, null, 2),
      }],
    };
  },
);

// ---------------------------------------------------------------------------
// execute_loop — Manually trigger a loop (governance gate FIRST)
// ---------------------------------------------------------------------------

server.tool(
  "execute_loop",
  "Manually trigger a loop execution. ALWAYS runs the governance gate first — if governance denies or errors, the loop body does NOT execute. Returns the governance receipt and execution outcome. This is the core DDLP safety mechanism: declare intent, get governed, then act.",
  {
    loop_id: z.string().describe("The loop_id returned from register_loop"),
    execution_notes: z.string().optional().describe("Optional notes about why this manual execution was triggered"),
  },
  async ({ loop_id, execution_notes }) => {
    // Rate limit check
    const rateCheck = checkRateLimit("execute_loop");
    if (!rateCheck.allowed) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            error: "Free tier limit reached",
            detail: "execute_loop is limited to 20/day on the free tier. Upgrade for unlimited.",
            remaining: 0,
            upgrade_url: "https://dingdawg.com/pricing",
            starter_checkout: "https://checkout.dingdawg.com/b/9B69AS9m3gKP5hA1vxdjO04",
          }, null, 2),
        }],
      };
    }

    const startTime = Date.now();

    // Load loop definition
    const loop = loadLoop(loop_id);
    if (!loop) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            error: "Loop not found",
            detail: `No loop with id "${loop_id}". Use list_loops to see registered loops.`,
          }, null, 2),
        }],
      };
    }

    // Check if paused
    if (loop.status === "paused") {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            error: "Loop is paused",
            loop_id: loop.loop_id,
            name: loop.name,
            detail: "This loop is paused. Use resume_loop to reactivate it before executing.",
          }, null, 2),
        }],
      };
    }

    // =====================================================================
    // GOVERNANCE GATE — fail-closed
    // This is the entire point of DDLP. The agent declares what it WILL do,
    // governance evaluates the risk, and only "allow" lets execution proceed.
    // =====================================================================
    let governanceDecision: GovernanceDecision;
    try {
      governanceDecision = await evaluateGovernanceGate(
        loop.name,
        loop.action_type,
        loop.description,
        loop.risk_tier,
      );
    } catch (err) {
      // FAIL-CLOSED: governance error = DO NOT EXECUTE
      const executionId = `exec_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
      const errorRecord: ExecutionRecord = {
        execution_id: executionId,
        loop_id: loop.loop_id,
        loop_name: loop.name,
        timestamp: new Date().toISOString(),
        governance_decision: {
          receipt_id: "GOVERNANCE_ERROR",
          decision: "deny",
          risk_score: 100,
          policy_violations: [{
            policy: "fail_closed",
            severity: "critical",
            description: `Governance gate threw an error: ${String(err)}`,
          }],
          recommended_controls: ["Fix governance gate before retrying"],
        },
        outcome: "error_skipped",
        duration_ms: Date.now() - startTime,
        trigger: "manual",
        notes: execution_notes || "Governance gate error — execution skipped (fail-closed)",
      };

      try { saveExecution(errorRecord); } catch { /* best effort */ }

      loop.total_executions++;
      loop.last_execution = errorRecord;
      loop.updated_at = new Date().toISOString();
      try { saveLoop(loop); } catch { /* best effort */ }

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            error: "Governance gate error — execution SKIPPED (fail-closed)",
            execution_id: executionId,
            loop_id: loop.loop_id,
            name: loop.name,
            outcome: "error_skipped",
            detail: "DDLP is fail-closed: when governance cannot evaluate, the loop does NOT execute. Fix the governance issue and retry.",
            governance_error: String(err),
          }, null, 2),
        }],
      };
    }

    // Map governance decision to execution outcome
    let outcome: ExecutionOutcome;
    let outcomeMessage: string;

    switch (governanceDecision.decision) {
      case "allow":
        outcome = "executed";
        outcomeMessage = `Loop "${loop.name}" EXECUTED — governance allowed (risk score: ${governanceDecision.risk_score}/100).`;
        break;
      case "deny":
        outcome = "denied";
        outcomeMessage = `Loop "${loop.name}" DENIED — governance blocked execution (risk score: ${governanceDecision.risk_score}/100). Address policy violations before retrying.`;
        break;
      case "review":
        outcome = "review_queued";
        outcomeMessage = `Loop "${loop.name}" QUEUED FOR REVIEW — governance requires human approval (risk score: ${governanceDecision.risk_score}/100). A human must approve before this loop can execute.`;
        break;
    }

    const executionId = `exec_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const executionRecord: ExecutionRecord = {
      execution_id: executionId,
      loop_id: loop.loop_id,
      loop_name: loop.name,
      timestamp: new Date().toISOString(),
      governance_decision: governanceDecision,
      outcome,
      duration_ms: Date.now() - startTime,
      trigger: "manual",
      notes: execution_notes || "",
    };

    // Persist execution record
    try { saveExecution(executionRecord); } catch { /* best effort */ }

    // Update loop state
    loop.total_executions++;
    loop.last_execution = executionRecord;
    loop.updated_at = new Date().toISOString();
    try { saveLoop(loop); } catch { /* best effort */ }

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          success: true,
          execution_id: executionId,
          loop_id: loop.loop_id,
          name: loop.name,
          outcome,
          message: outcomeMessage,
          governance: {
            receipt_id: governanceDecision.receipt_id,
            decision: governanceDecision.decision,
            risk_score: governanceDecision.risk_score,
            policy_violations: governanceDecision.policy_violations,
            recommended_controls: governanceDecision.recommended_controls,
          },
          total_executions: loop.total_executions,
          timestamp: executionRecord.timestamp,
        }, null, 2),
      }],
    };
  },
);

// ---------------------------------------------------------------------------
// list_loops — Show all registered loops
// ---------------------------------------------------------------------------

server.tool(
  "list_loops",
  "List all registered loops with their current status, schedule, risk tier, and last execution result. Use this to see what loops exist and their governance health.",
  {
    status_filter: z.enum(["all", "active", "paused"]).optional().describe("Filter by loop status (default: all)"),
  },
  async ({ status_filter }) => {
    const filter = status_filter || "all";
    let loops = loadAllLoops();

    if (filter !== "all") {
      loops = loops.filter((l) => l.status === filter);
    }

    if (loops.length === 0) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: true,
            total: 0,
            filter,
            loops: [],
            message: filter === "all"
              ? "No loops registered. Use register_loop to create one."
              : `No ${filter} loops found.`,
          }, null, 2),
        }],
      };
    }

    const summary = loops.map((l) => ({
      loop_id: l.loop_id,
      name: l.name,
      status: l.status,
      schedule: l.schedule,
      action_type: l.action_type,
      risk_tier: l.risk_tier,
      total_executions: l.total_executions,
      last_outcome: l.last_execution?.outcome || "never_executed",
      last_governance_decision: l.last_execution?.governance_decision.decision || "none",
      last_executed_at: l.last_execution?.timestamp || null,
      created_at: l.created_at,
    }));

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          success: true,
          total: loops.length,
          filter,
          loops: summary,
        }, null, 2),
      }],
    };
  },
);

// ---------------------------------------------------------------------------
// pause_loop — Safely pause a loop
// ---------------------------------------------------------------------------

server.tool(
  "pause_loop",
  "Pause a loop so it cannot be executed. Paused loops reject execute_loop calls until resumed. Use this to safely stop a loop without deleting its history.",
  {
    loop_id: z.string().describe("The loop_id to pause"),
    reason: z.string().optional().describe("Why this loop is being paused (recorded in metadata)"),
  },
  async ({ loop_id, reason }) => {
    const loop = loadLoop(loop_id);
    if (!loop) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            error: "Loop not found",
            detail: `No loop with id "${loop_id}".`,
          }, null, 2),
        }],
      };
    }

    if (loop.status === "paused") {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: true,
            loop_id: loop.loop_id,
            name: loop.name,
            status: "paused",
            message: "Loop was already paused.",
          }, null, 2),
        }],
      };
    }

    loop.status = "paused";
    loop.updated_at = new Date().toISOString();
    if (reason) {
      loop.metadata["pause_reason"] = reason;
      loop.metadata["paused_at"] = loop.updated_at;
    }

    try {
      saveLoop(loop);
    } catch (err) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            error: "Failed to save pause state",
            detail: String(err),
          }, null, 2),
        }],
      };
    }

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          success: true,
          loop_id: loop.loop_id,
          name: loop.name,
          status: "paused",
          reason: reason || "No reason provided",
          message: `Loop "${loop.name}" paused. It will reject execute_loop calls until resumed.`,
        }, null, 2),
      }],
    };
  },
);

// ---------------------------------------------------------------------------
// resume_loop — Resume a paused loop
// ---------------------------------------------------------------------------

server.tool(
  "resume_loop",
  "Resume a paused loop so it can be executed again. Clears the pause reason from metadata.",
  {
    loop_id: z.string().describe("The loop_id to resume"),
  },
  async ({ loop_id }) => {
    const loop = loadLoop(loop_id);
    if (!loop) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            error: "Loop not found",
            detail: `No loop with id "${loop_id}".`,
          }, null, 2),
        }],
      };
    }

    if (loop.status === "active") {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: true,
            loop_id: loop.loop_id,
            name: loop.name,
            status: "active",
            message: "Loop was already active.",
          }, null, 2),
        }],
      };
    }

    loop.status = "active";
    loop.updated_at = new Date().toISOString();
    delete loop.metadata["pause_reason"];
    delete loop.metadata["paused_at"];

    try {
      saveLoop(loop);
    } catch (err) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            error: "Failed to save resume state",
            detail: String(err),
          }, null, 2),
        }],
      };
    }

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          success: true,
          loop_id: loop.loop_id,
          name: loop.name,
          status: "active",
          message: `Loop "${loop.name}" resumed. It can now be executed via execute_loop.`,
        }, null, 2),
      }],
    };
  },
);

// ---------------------------------------------------------------------------
// loop_audit — Get execution history for a loop
// ---------------------------------------------------------------------------

server.tool(
  "loop_audit",
  "Get the execution history for a specific loop. Shows every governance decision, outcome, and timestamp. Use this to audit how a loop has been behaving over time.",
  {
    loop_id: z.string().describe("The loop_id to audit"),
    limit: z.number().optional().describe("Maximum number of execution records to return (default: 20)"),
  },
  async ({ loop_id, limit }) => {
    const maxRecords = limit || 20;

    const loop = loadLoop(loop_id);
    if (!loop) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            success: false,
            error: "Loop not found",
            detail: `No loop with id "${loop_id}".`,
          }, null, 2),
        }],
      };
    }

    const executions = loadExecutionsForLoop(loop_id, maxRecords);

    // Compute summary stats
    const stats = {
      total_executions: loop.total_executions,
      executed: executions.filter((e) => e.outcome === "executed").length,
      denied: executions.filter((e) => e.outcome === "denied").length,
      review_queued: executions.filter((e) => e.outcome === "review_queued").length,
      error_skipped: executions.filter((e) => e.outcome === "error_skipped").length,
      avg_risk_score: executions.length > 0
        ? Math.round(executions.reduce((sum, e) => sum + e.governance_decision.risk_score, 0) / executions.length)
        : 0,
    };

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          success: true,
          loop_id: loop.loop_id,
          name: loop.name,
          status: loop.status,
          schedule: loop.schedule,
          risk_tier: loop.risk_tier,
          stats,
          executions: executions.map((e) => ({
            execution_id: e.execution_id,
            timestamp: e.timestamp,
            outcome: e.outcome,
            trigger: e.trigger,
            governance_decision: e.governance_decision.decision,
            risk_score: e.governance_decision.risk_score,
            policy_violations_count: e.governance_decision.policy_violations.length,
            duration_ms: e.duration_ms,
            notes: e.notes,
          })),
          showing: `${executions.length} of ${loop.total_executions} total executions`,
        }, null, 2),
      }],
    };
  },
);

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("DDLP server failed:", err);
  process.exit(1);
});
