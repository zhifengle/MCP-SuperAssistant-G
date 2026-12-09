/**
 * Cross-context timeout defaults and execution-update contracts shared by
 * background (chrome-extension) and content scripts (pages/content).
 */

import { MCP_TOOL_CALL_TIMEOUT_MS } from '../mcpToolTimeout.js';

export const TOOL_TIMEOUT_DEFAULTS = {
  defaultMs: MCP_TOOL_CALL_TIMEOUT_MS,
  longRunningMs: MCP_TOOL_CALL_TIMEOUT_MS,
  maxTotalMs: 300_000,
  bridgeBufferMs: 5_000,
  settleHardCapMs: 310_000,
  nonExecutingSubmitCapMs: 60_000,
} as const;

export interface ToolExecutionProgress {
  progress: number;
  total?: number;
  message?: string;
}

export type ToolExecutionUpdateStatus =
  | 'running'
  | 'progress'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled';

export interface ToolExecutionUpdatePayload {
  executionId: string;
  status: ToolExecutionUpdateStatus;
  progress?: ToolExecutionProgress;
  error?: string;
}
