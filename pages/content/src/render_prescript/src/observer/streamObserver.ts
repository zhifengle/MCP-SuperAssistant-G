// Declare global window properties for TypeScript
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('streamingObservers');

declare global {
  interface Window {
    _isProcessing?: boolean;
    _stalledStreams?: Set<string>;
    _stalledStreamRetryCount?: Map<string, number>;
    _updateQueue?: Map<string, HTMLElement>;
    _processUpdateQueue?: () => void;
  }
}

// Import required functions
import { CONFIG } from '../core/config';
import { renderFunctionCall } from '../renderer/index';
import { extractParameters, containsFunctionCalls, clearParameterParserState } from '../parser/index';
import { scheduleWork } from '../utils/index';
import { extractJSONParameters } from '../parser/jsonFunctionParser';

interface BlockLifecycle {
  blockId: string;
  observer: MutationObserver | null;
  periodicChecker: ReturnType<typeof setInterval> | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  parameterCache: Map<string, string> | null;
}

// Per-node lifecycle state anchored via WeakMap so detached DOM trees release caches automatically.
const blockLifecycles = new WeakMap<HTMLElement, BlockLifecycle>();
// Active blockId -> source HTMLElement index, pruned on teardown or DOM disconnect.
const activeBlockNodes = new Map<string, HTMLElement>();

// Maps to store observers and state for streaming content (kept exported for compatibility)
export const streamingObservers = new Map<string, MutationObserver>();
export const streamingLastUpdated = new Map<string, number>(); // blockId -> timestamp
export const updateQueue = new Map<string, HTMLElement>(); // Store target elements (pre, code, etc.)

// A flag to indicate if updates are currently being processed
const isProcessing = false;

// Flag to detect abrupt ending of streams
export const abruptlyEndedStreams = new Set<string>();

// Map to track which blocks are currently resyncing to prevent jitter
export const resyncingBlocks = new Set<string>();

// Map to track which blocks have completed streaming
export const completedStreams = new Map<string, boolean>();

// Performance cache for pattern matching
const PATTERN_CACHE = {
  allFunctionPatterns: /(<function_calls>|<\/function_calls>|<invoke[^>]*>|<\/invoke>|<parameter[^>]*>|<\/parameter>)/g,
};

const RENDER_DEBOUNCE_MS = 50; // 50ms debounce for smooth rendering

const getLifecycleByBlockId = (blockId: string): BlockLifecycle | undefined => {
  const node = activeBlockNodes.get(blockId);
  return node ? blockLifecycles.get(node) : undefined;
};

/**
 * Completely tear down streaming observers, timers, and per-block state for a blockId.
 */
export const cleanupStreamMonitoring = (blockId: string): void => {
  const node = activeBlockNodes.get(blockId);
  const lifecycle = node ? blockLifecycles.get(node) : undefined;
  if (lifecycle) {
    if (lifecycle.observer) {
      lifecycle.observer.disconnect();
      lifecycle.observer = null;
    }
    if (lifecycle.periodicChecker !== null) {
      clearInterval(lifecycle.periodicChecker);
      lifecycle.periodicChecker = null;
    }
    if (lifecycle.debounceTimer !== null) {
      clearTimeout(lifecycle.debounceTimer);
      lifecycle.debounceTimer = null;
    }
    lifecycle.parameterCache = null;
  }
  if (node) {
    blockLifecycles.delete(node);
    activeBlockNodes.delete(blockId);
  }
  const observer = streamingObservers.get(blockId);
  if (observer) {
    observer.disconnect();
    streamingObservers.delete(blockId);
  }
  completedStreams.delete(blockId);
  streamingLastUpdated.delete(blockId);
  abruptlyEndedStreams.delete(blockId);
  updateQueue.delete(blockId);
  resyncingBlocks.delete(blockId);
  clearParameterParserState(blockId);
};

/**
 * Disconnect and release stream monitors whose source elements are no longer connected to the DOM
 * (e.g. after SPA chat switches or virtualized message unmounts).
 */
export const pruneDetachedMonitors = (): string[] => {
  const detachedIds: string[] = [];
  for (const [blockId, node] of Array.from(activeBlockNodes.entries())) {
    if (!node.isConnected) {
      cleanupStreamMonitoring(blockId);
      detachedIds.push(blockId);
    }
  }
  return detachedIds;
};

// Make resyncingBlocks globally accessible to prevent re-rendering during resync
if (typeof window !== 'undefined') {
  (window as any).resyncingBlocks = resyncingBlocks;
}

/**
 * Store parameter content to prevent loss during streaming (supports both XML and JSON)
 */
const cacheParameterContent = (blockId: string, content: string): void => {
  const lifecycle = getLifecycleByBlockId(blockId);
  if (!lifecycle) return;

  // Detect format
  const isJSON =
    content.includes('"type"') && (content.includes('function_call_start') || content.includes('parameter'));

  let params;
  if (isJSON) {
    // Extract JSON parameters
    const jsonParams = extractJSONParameters(content);

    // Convert to array format
    params = Object.entries(jsonParams).map(([name, value]) => ({
      name,
      value: typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value),
    }));
  } else {
    // Extract XML parameters
    params = extractParameters(content);
  }

  if (params.length > 0) {
    const blockCache = lifecycle.parameterCache ?? new Map<string, string>();

    params.forEach(param => {
      // Only update if new content is longer (more complete)
      const existing = blockCache.get(param.name) || '';
      if (param.value.length > existing.length) {
        blockCache.set(param.name, param.value);
      }
    });

    lifecycle.parameterCache = blockCache;

    if (CONFIG.debug) {
      logger.debug(
        `Cached ${isJSON ? 'JSON' : 'XML'} parameter content for ${blockId}:`,
        Array.from(blockCache.entries()),
      );
    }
  }
};

/**
 * Get cached parameter content to prevent loss
 */
const getCachedParameterContent = (blockId: string): Map<string, string> => {
  return getLifecycleByBlockId(blockId)?.parameterCache || new Map();
};

/**
 * Optimized debounced rendering to prevent excessive updates
 */
const scheduleOptimizedRender = (blockId: string, target: HTMLElement): void => {
  const lifecycle = getLifecycleByBlockId(blockId);
  if (!lifecycle) return;

  // Clear any existing debounce timer
  if (lifecycle.debounceTimer !== null) {
    clearTimeout(lifecycle.debounceTimer);
    lifecycle.debounceTimer = null;
  }

  // Schedule new render with debouncing
  const timer = setTimeout(() => {
    if (lifecycle.debounceTimer === timer) {
      lifecycle.debounceTimer = null;
    }

    // Only render if still active, connected, and not completed or resyncing
    if (target.isConnected && !completedStreams.has(blockId) && !resyncingBlocks.has(blockId)) {
      // Cache latest parameter content once per debounce window (consumed by resyncWithOriginalContent)
      cacheParameterContent(blockId, target.textContent || '');

      // Update the queue for rendering
      const targetQueue = window._updateQueue || updateQueue;
      targetQueue.set(blockId, target);

      // Process updates using the global function if available
      if (typeof window !== 'undefined' && window._processUpdateQueue) {
        window._processUpdateQueue();
      }
    }
  }, RENDER_DEBOUNCE_MS);

  lifecycle.debounceTimer = timer;
};

/**
 * Monitors a node for changes to detect streaming content updates
 *
 * @param node The HTML element to monitor
 * @param blockId ID of the function block
 */
export const monitorNode = (node: HTMLElement, blockId: string): void => {
  if (streamingObservers.has(blockId)) return;

  const content = node.textContent?.substring(0, 100) || '';
  const isJSON = content.includes('"type"');

  if (CONFIG.debug) {
    logger.debug(
      `Setting up monitoring for block: ${blockId}, element: ${node.tagName}, format: ${isJSON ? 'JSON' : 'XML'}`,
    );
    logger.debug(`Content preview:`, content);
  }

  // Initialize the last updated timestamp
  streamingLastUpdated.set(blockId, Date.now());

  // Set an attribute on the node for easier identification
  node.setAttribute('data-monitored-node', blockId);

  // Create unified per-node lifecycle record
  const lifecycle: BlockLifecycle = {
    blockId,
    observer: null,
    periodicChecker: null,
    debounceTimer: null,
    parameterCache: null,
  };
  blockLifecycles.set(node, lifecycle);
  activeBlockNodes.set(blockId, node);

  // Track consecutive inactive periods (no content changes)
  let inactivePeriods = 0;
  let lastContentLength = node.textContent?.length || 0;
  let pausedAfterWarning = false;

  // Setup a periodic checker for this node that can detect abrupt endings
  const stopPeriodicChecker = (): void => {
    if (lifecycle.periodicChecker !== null) {
      clearInterval(lifecycle.periodicChecker);
      lifecycle.periodicChecker = null;
    }
  };

  const checkForAbruptEnd = (): void => {
    // Stop checking completed blocks so intervals don't accumulate in long chats
    if (completedStreams.has(blockId)) {
      stopPeriodicChecker();
      lifecycle.parameterCache = null;
      clearParameterParserState(blockId);
      return;
    }

    // If node is no longer in the DOM, tear down its observer, timers, and caches completely
    if (!node.isConnected) {
      cleanupStreamMonitoring(blockId);
      return;
    }

    // Query loading cards before reading textContent: a giant source block's text must not be
    // serialized once per second for a block that already finished rendering.
    const loadingCards = document.querySelectorAll<HTMLElement>(
      `.function-block.function-loading:is([data-block-id="${blockId}"], [data-block-id^="${blockId}-s"])`,
    );

    if (loadingCards.length === 0) {
      // No card is streaming anymore (completed, stalled warning shown, or rolled back). Stop the
      // periodic checker and release cached parameter strings instead of retaining them for the
      // page's lifetime; future mutations (stall recovery or multi-call segments) are driven by
      // the MutationObserver installed below.
      inactivePeriods = 0;
      lifecycle.parameterCache = null;
      clearParameterParserState(blockId);
      stopPeriodicChecker();
      return;
    }

    const currentContent = node.textContent || '';
    const currentLength = currentContent.length;

    const info = containsFunctionCalls(node);
    if (info.detectionStatus === 'not_mcp') {
      stopPeriodicChecker();
      document.dispatchEvent(
        new CustomEvent('mcp:rollback-loading-block', {
          detail: { element: node, blockId },
        }),
      );
      return;
    }

    if (currentLength === lastContentLength) {
      inactivePeriods++;

      if (inactivePeriods >= 3) {
        if (info.detectionStatus !== 'confirmed_mcp') {
          stopPeriodicChecker();
          document.dispatchEvent(
            new CustomEvent('mcp:rollback-loading-block', {
              detail: { element: node, blockId },
            }),
          );
          return;
        }

        if (info.isComplete) {
          // Source is already complete; trigger a catch-up render instead of marking it stalled
          renderFunctionCall(node as HTMLPreElement, { current: false });
          inactivePeriods = 0;
          lastContentLength = currentLength;
          return;
        }

        // Confirmed MCP stream is still incomplete -> mark loading cards as abruptly ended
        abruptlyEndedStreams.add(blockId);

        for (const card of loadingCards) {
          if (card.classList.contains('function-stalled') || card.classList.contains('function-complete')) continue;
          const cardId = card.getAttribute('data-block-id') || blockId;
          document.dispatchEvent(
            new CustomEvent('stream-abruptly-ended', {
              detail: { blockId: cardId, element: card, rawContent: currentContent },
            }),
          );
        }

        if (CONFIG.debug) {
          logger.debug(`Detected abruptly ended stream for block ${blockId} (${loadingCards.length} loading card(s))`);
        }
        // Wait for fresh source text before checking for another stalled segment.
        pausedAfterWarning = true;
        stopPeriodicChecker();
      }
    } else {
      // Reset if content changed
      inactivePeriods = 0;
      lastContentLength = currentLength;
    }
  };
  lifecycle.periodicChecker = setInterval(checkForAbruptEnd, 1000);

  const observer = new MutationObserver(mutations => {
    if (!node.isConnected) {
      cleanupStreamMonitoring(blockId);
      return;
    }

    const isProcessingFlag = window._isProcessing !== undefined ? window._isProcessing : isProcessing;
    if (isProcessingFlag) return;

    // Skip if this block is already complete to prevent thrashing
    if (completedStreams.has(blockId)) return;

    // Skip if block is currently transitioning to prevent conflicts
    const functionBlock = document.querySelector(`.function-block[data-block-id="${blockId}"]`);
    if (functionBlock?.hasAttribute('data-completing')) return;

    if (CONFIG.debug) {
      logger.debug(`Mutation detected for blockId: ${blockId}, mutations: ${mutations.length}`);
    }

    let contentChanged = false;
    let significantChange = false;
    let functionCallPattern = false;

    // Batch analyze all mutations for better performance; skip expensive textContent/regex scans
    // when debug logging is off since significantChange and functionCallPattern are debug-only.
    for (const mutation of mutations) {
      if (mutation.type === 'characterData' || mutation.type === 'childList') {
        contentChanged = true;
        if (!CONFIG.debug) break;

        // Get the content once for debug analysis
        const targetNode = mutation.target;
        const textContent = targetNode.textContent || '';

        if (!functionCallPattern) {
          PATTERN_CACHE.allFunctionPatterns.lastIndex = 0;
          const hasXMLPattern = PATTERN_CACHE.allFunctionPatterns.test(textContent);
          const hasJSONPattern =
            textContent.includes('"type"') &&
            (textContent.includes('function_call') || textContent.includes('parameter'));
          functionCallPattern = hasXMLPattern || hasJSONPattern;
        }

        if (mutation.type === 'characterData') {
          significantChange = textContent.length > 0;
        }

        if (mutation.type === 'childList' && (mutation.addedNodes.length > 0 || mutation.removedNodes.length > 0)) {
          significantChange = true;
        }
      }
    }

    if (contentChanged) {
      // Reset the inactive periods counter since we've seen new content
      inactivePeriods = 0;
      lastContentLength = node.textContent?.length || 0;
      if (pausedAfterWarning || lifecycle.periodicChecker === null) {
        pausedAfterWarning = false;
        stopPeriodicChecker();
        lifecycle.periodicChecker = setInterval(checkForAbruptEnd, 1000);
      }

      // Update the last updated timestamp when content changes
      streamingLastUpdated.set(blockId, Date.now());

      // Remove from abruptly ended if it was previously marked
      if (abruptlyEndedStreams.has(blockId)) {
        abruptlyEndedStreams.delete(blockId);
      }

      // Find the nearest element that contains our monitored node
      let target = node;
      while (target && !CONFIG.targetSelectors.some(selector => target.matches(selector))) {
        target = target.parentElement as HTMLElement;
        if (!target) break;
      }

      if (target) {
        // Log significant changes if debugging is enabled
        if (CONFIG.debug && (significantChange || functionCallPattern)) {
          logger.debug(`Significant content change detected in block ${blockId}`, {
            significantChange,
            functionCallPattern,
          });
        }

        // Use optimized scheduling for better performance
        scheduleOptimizedRender(blockId, target);
      }
    }
  });

  // Configure the observer to watch the node and its descendants with optimized options.
  // Omit characterDataOldValue so the engine doesn't duplicate large text buffers on every token.
  observer.observe(node, {
    childList: true,
    characterData: true,
    subtree: true,
    attributes: false,
  });

  // Store the observer on the lifecycle record and exported map for compatibility
  lifecycle.observer = observer;
  streamingObservers.set(blockId, observer);
};

/**
 * Check for streaming updates in all active blocks
 */
export const checkStreamingUpdates = (): void => {
  if (CONFIG.debug) {
    logger.debug('Checking streaming updates...');
  }
  const targetContainers = [];
  for (const selector of CONFIG.streamingContainerSelectors) {
    const containers = document.querySelectorAll<HTMLElement>(selector);
    targetContainers.push(...Array.from(containers));
  }

  // Find all elements in these containers
  for (const container of targetContainers) {
    for (const selector of CONFIG.targetSelectors) {
      const elements = container.querySelectorAll<HTMLElement>(selector);
      for (const element of elements) {
        const blockId = element.getAttribute('data-block-id');
        if (!blockId) continue;

        renderFunctionCall(element as HTMLPreElement, { current: false });
      }
    }
  }
};

/**
 * Start progressive updates for large streaming content
 */
export let progressiveUpdateTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Perform seamless completion transition without DOM disruption
 *
 * @param blockId ID of the function block to complete
 * @param finalContent Final content of the stream
 */
const performSeamlessCompletion = (blockId: string, finalContent: string): void => {
  if (CONFIG.debug) {
    logger.debug(`Performing seamless completion for block ${blockId}`);
  }

  // Find the function block
  const functionBlock = document.querySelector(`.function-block[data-block-id="${blockId}"]`);
  if (!functionBlock) {
    if (CONFIG.debug) {
      logger.debug(`Function block not found for completion: ${blockId}`);
    }
    return;
  }

  // Skip if already completed or currently transitioning
  if (functionBlock.classList.contains('function-complete') || functionBlock.hasAttribute('data-completing')) {
    if (CONFIG.debug) {
      logger.debug(`Block ${blockId} already completed or completing`);
    }
    return;
  }

  // Mark as transitioning to prevent duplicate completion attempts
  functionBlock.setAttribute('data-completing', 'true');

  // Schedule the completion transition (must run even when the tab is hidden)
  scheduleWork(() => {
    scheduleWork(() => {
      // Remove loading state and add complete state
      functionBlock.classList.remove('function-loading');
      functionBlock.classList.add('function-complete');

      // Remove spinner if present
      const spinner = functionBlock.querySelector('.spinner');
      if (spinner) {
        spinner.remove();
      }

      // Remove data-completing attribute
      functionBlock.removeAttribute('data-completing');

      // Mark as completed
      completedStreams.set(blockId, true);
    });
  });
};

/**
 * Re-sync the rendered function block with the original pre block content
 * This is a truly seamless update that never removes or replaces DOM elements
 *
 * @param blockId ID of the function block to re-sync
 */
export const resyncWithOriginalContent = (blockId: string): void => {
  if (CONFIG.debug) {
    logger.debug(`Starting seamless content resync for block ${blockId}`);
  }

  // Skip if already completed to prevent jitter
  if (completedStreams.has(blockId)) {
    if (CONFIG.debug) {
      logger.debug(`Skipping resync for already completed block ${blockId}`);
    }
    resyncingBlocks.delete(blockId);
    return;
  }

  // Mark as resyncing to prevent conflicting updates
  resyncingBlocks.add(blockId);

  // Find the original pre element
  const originalPre = document.querySelector(`div[data-block-id="${blockId}"]`);
  if (!originalPre || !originalPre.textContent) {
    if (CONFIG.debug) {
      logger.debug(`Original pre element not found for block ${blockId}`);
    }
    resyncingBlocks.delete(blockId);
    return;
  }

  // Find the rendered function block
  const functionBlock = document.querySelector(`.function-block[data-block-id="${blockId}"]`);
  if (!functionBlock) {
    if (CONFIG.debug) {
      logger.debug(`Rendered function block not found for block ${blockId}`);
    }
    resyncingBlocks.delete(blockId);
    return;
  }

  // Extract final parameters from the original content
  const originalContent = originalPre.textContent.trim();
  const originalParams = extractParameters(originalContent);

  // Get cached parameter content to ensure we don't lose any streaming content
  const cachedParams = getCachedParameterContent(blockId);

  // Merge original parameters with cached content (cached takes priority if longer)
  const mergedParams = originalParams.map(param => {
    const cachedContent = cachedParams.get(param.name);
    if (cachedContent && cachedContent.length > param.value.length) {
      return { ...param, value: cachedContent };
    }
    return param;
  });

  // Extract function name directly
  const invokeMatch = originalContent.match(/<invoke name="([^"]+)"(?:\s+call_id="([^"]+)")?>/);
  const originalFunctionName = invokeMatch && invokeMatch[1] ? invokeMatch[1] : null;

  if (CONFIG.debug) {
    logger.debug(`Resync found ${mergedParams.length} parameters and function name: ${originalFunctionName}`);
  }

  // **CRITICAL**: Only update content seamlessly within existing elements
  // NEVER disconnect observers or modify DOM structure
  // Use minimal, gradual updates to prevent jitter

  // Check if the function block is already stable before making changes
  const isAlreadyComplete = functionBlock.classList.contains('function-complete');
  const isCurrentlyLoading = functionBlock.classList.contains('function-loading');

  // Batch all updates; schedule so it still runs when the tab is hidden
  scheduleWork(() => {
    // Only update function name if it's actually different and won't cause jitter
    if (originalFunctionName && !isAlreadyComplete) {
      const functionNameElement = functionBlock.querySelector('.function-name-text');
      if (functionNameElement && functionNameElement.textContent !== originalFunctionName) {
        functionNameElement.textContent = originalFunctionName;
      }
    }

    // Update parameter content with minimal disruption
    let hasContentChanges = false;
    mergedParams.forEach(param => {
      const paramId = `${blockId}-${param.name}`;
      const paramValueElement = functionBlock.querySelector(`.param-value[data-param-id="${paramId}"]`);

      if (paramValueElement) {
        const currentContent = paramValueElement.textContent || '';
        if (currentContent !== param.value) {
          // Find or create pre element for seamless update
          const preElement = paramValueElement.querySelector('pre');
          if (preElement) {
            if (preElement.textContent !== param.value) {
              preElement.textContent = param.value;
              hasContentChanges = true;
            }
          } else if (paramValueElement.textContent !== param.value) {
            paramValueElement.textContent = param.value;
            hasContentChanges = true;
          }
        }
      }
    });

    // Only transition to complete state if there were actual content changes and we're not already complete
    if (hasContentChanges && isCurrentlyLoading && !isAlreadyComplete) {
      // Use the seamless completion function
      performSeamlessCompletion(blockId, originalContent);
    } else if (isAlreadyComplete || !isCurrentlyLoading) {
      // Already in a stable state, just clean up
      completedStreams.set(blockId, true);
    }

    // Always clean up the resync state quickly
    setTimeout(() => {
      resyncingBlocks.delete(blockId);
    }, 150);
  });
};

/**
 * Start progressive updates for large streaming content
 */
export const startProgressiveUpdates = (): void => {
  if (progressiveUpdateTimer) {
    clearInterval(progressiveUpdateTimer);
  }

  progressiveUpdateTimer = setInterval(() => {
    if (!document.body.contains(document.querySelector('.large-content'))) {
      // No more large content visible, stop the timer
      clearInterval(progressiveUpdateTimer!);
      progressiveUpdateTimer = null;
      return;
    }

    checkStreamingUpdates();
  }, CONFIG.progressiveUpdateInterval);
};
