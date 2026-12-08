// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Attach recovery classification only to a remote `mcp:call-tool` failure.
 *
 * Browser tools run locally through the same message handler but are not MCP server calls; their
 * errors, other message types, and ordinary result text must never receive recovery metadata.
 */

import { attachToolErrorMeta, classifyThrownToolError } from '@extension/shared';

export const attachRemoteToolCallErrorMeta = (error: unknown, isBrowserTool: boolean): void => {
  if (isBrowserTool) return;
  attachToolErrorMeta(error, classifyThrownToolError(error));
};
