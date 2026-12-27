import type {
  AdapterPlugin,
  PluginContext,
  AdapterCapability,
  DetectedTool,
  ChipAnchors,
  AttachmentAttachResult,
  AttachmentReadyOptions,
} from '../plugin-types';
import { registerSpaRouteListener } from '../../render_prescript/src/provenance/spaNavigation';
import { subscribeBodyChildList, type BodyChildListSubscriptionOptions } from '../../utils/lifecycle';

/**
 * BaseAdapterPlugin provides a foundational class for all adapter plugins.
 * It includes common lifecycle methods and utility functions that can be overridden or extended by specific adapters.
 */
export abstract class BaseAdapterPlugin implements AdapterPlugin {
  abstract readonly name: string;
  abstract readonly version: string;
  abstract readonly hostnames: string[] | RegExp[];
  abstract readonly capabilities: AdapterCapability[];

  protected context!: PluginContext;
  protected currentStatus: 'pending' | 'initializing' | 'active' | 'inactive' | 'error' | 'disabled' = 'pending';
  protected lastUrl: string = '';

  private unsubscribeUrlTracking: (() => void) | null = null;
  private unsubscribeBodyObserver: (() => void) | null = null;
  private popoverGuardTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    // Constructor can be used for initial setup common to all plugins derived from BaseAdapterPlugin
    // but before context is available.
  }

  async initialize(context: PluginContext): Promise<void> {
    this.context = context;
    this.currentStatus = 'initializing';
    this.context.logger.debug(`Initializing (Base)`);
    // Basic initialization logic common to all plugins
    // Specific plugins should override this and call super.initialize(context) if needed.
    this.currentStatus = 'inactive'; // Default to inactive after base initialization
  }

  async activate(): Promise<void> {
    this.context.logger.debug(`Activating (Base)`);
    // Basic activation logic
    // Specific plugins should override this and call super.activate() if needed.
    this.currentStatus = 'active';
  }

  async deactivate(): Promise<void> {
    this.context.logger.debug(`Deactivating (Base)`);
    this.stopPopoverPresenceGuard();
    // Basic deactivation logic
    // Specific plugins should override this and call super.deactivate() if needed.
    this.currentStatus = 'inactive';
  }

  async cleanup(): Promise<void> {
    this.context.logger.debug(`Cleaning up (Base)`);
    this.cleanupUrlTracking();
    this.stopPopoverPresenceGuard();
    // Basic cleanup logic
    // Specific plugins should override this and call super.cleanup() if needed.
    this.currentStatus = 'disabled'; // Or 'pending' if it can be reinitialized
  }

  /**
   * Subscribe to the shared SPA route bus instead of running a per-adapter URL polling interval.
   */
  protected setupUrlTracking(): void {
    if (typeof window === 'undefined') return;
    if (!this.lastUrl) {
      this.lastUrl = window.location.href;
    }
    if (this.unsubscribeUrlTracking) return;

    this.unsubscribeUrlTracking = registerSpaRouteListener(() => {
      const currentUrl = window.location.href;
      if (currentUrl !== this.lastUrl) {
        const previousUrl = this.lastUrl;
        this.context?.logger.debug(`URL changed from ${previousUrl} to ${currentUrl}`);
        this.lastUrl = currentUrl;
        if (this.onPageChanged) {
          this.onPageChanged(currentUrl, previousUrl);
        }
      }
    });
  }

  protected cleanupUrlTracking(): void {
    if (this.unsubscribeUrlTracking) {
      this.unsubscribeUrlTracking();
      this.unsubscribeUrlTracking = null;
    }
  }

  /**
   * Subscribe to the single shared document.body childList observer while this adapter is active.
   */
  protected startBodyChildListObserver(
    listener: () => void,
    options?: BodyChildListSubscriptionOptions,
  ): void {
    this.stopBodyChildListObserver();
    this.unsubscribeBodyObserver = subscribeBodyChildList(() => {
      if (this.currentStatus !== 'active') return;
      listener();
    }, options);
  }

  protected stopBodyChildListObserver(): void {
    if (this.unsubscribeBodyObserver) {
      this.unsubscribeBodyObserver();
      this.unsubscribeBodyObserver = null;
    }
  }

  /**
   * Throttled presence guard for injected UI (e.g. #mcp-popover-container) backed by the shared
   * body childList observer. Prevents per-mutation re-injection storms during streaming.
   */
  protected startPopoverPresenceGuard(
    onMissing: () => void,
    options: {
      elementId?: string;
      throttleMs?: number;
      shouldReinject?: () => boolean;
    } = {},
  ): void {
    const elementId = options.elementId ?? 'mcp-popover-container';
    const throttleMs = options.throttleMs ?? 150;
    this.stopPopoverPresenceGuard();
    this.startBodyChildListObserver(() => {
      if (typeof document === 'undefined') return;
      if (document.getElementById(elementId)) return;
      if (this.popoverGuardTimer !== null) return;
      this.popoverGuardTimer = setTimeout(() => {
        this.popoverGuardTimer = null;
        if (this.currentStatus !== 'active') return;
        if (document.getElementById(elementId)) return;
        if (options.shouldReinject && !options.shouldReinject()) return;
        onMissing();
      }, throttleMs);
    });
  }

  protected stopPopoverPresenceGuard(): void {
    if (this.popoverGuardTimer !== null) {
      clearTimeout(this.popoverGuardTimer);
      this.popoverGuardTimer = null;
    }
    this.stopBodyChildListObserver();
  }

  // Core functionality - to be implemented by specific adapters if capability is supported
  async insertText(text: string, options?: { targetElement?: HTMLElement; source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown'; label?: string }): Promise<boolean> {
    this.context.logger.warn('insertText not implemented by this adapter.');
    return false;
  }

  getChipAnchors(): ChipAnchors | null {
    return null; // ponytail: chip support is opt-in per adapter; null = raw-insert fallback
  }

  async submitForm(options?: { formElement?: HTMLFormElement }): Promise<boolean> {
    this.context.logger.warn('submitForm not implemented by this adapter.');
    return false;
  }

  async attachFile(file: File, options?: { inputElement?: HTMLInputElement }): Promise<boolean> {
    this.context.logger.warn('attachFile not implemented by this adapter.');
    return false;
  }

  getAttachmentCount(): number {
    return 0;
  }

  async attachFiles(
    _files: File[],
    options?: {
      baselineCount?: number;
      signal?: AbortSignal;
    },
  ): Promise<AttachmentAttachResult> {
    this.context?.logger?.warn('attachFiles not implemented by this adapter.');
    return {
      success: false,
      baselineCount: options?.baselineCount ?? 0,
      attachedCount: 0,
      error: 'attachFiles not implemented by this adapter',
    };
  }

  async waitForAttachmentsReady(_options: AttachmentReadyOptions): Promise<boolean> {
    this.context?.logger?.warn('waitForAttachmentsReady not implemented by this adapter.');
    return false;
  }

  // Optional capabilities - to be implemented by specific adapters
  async captureScreenshot(): Promise<string> {
    this.context.logger.warn('captureScreenshot not implemented by this adapter.');
    throw new Error('Not implemented');
  }

  async selectElement(selector: string): Promise<HTMLElement | null> {
    this.context.logger.warn('selectElement not implemented by this adapter.');
    return null;
  }

  async navigateToUrl(url: string): Promise<boolean> {
    this.context.logger.warn('navigateToUrl not implemented by this adapter.');
    return false;
  }
  
  async executeScript<T>(script: string | (() => T)): Promise<T | null> {
    this.context.logger.warn('executeScript not implemented by this adapter.');
    return null;
  }

  // Utility methods
  isSupported(): boolean | Promise<boolean> {
    // By default, if an adapter is defined for a hostname, it's considered supported.
    // Specific adapters can override this for more complex checks (e.g., specific page elements exist).
    return true;
  }

  getStatus(): 'active' | 'inactive' | 'error' | 'initializing' | 'disabled' | 'pending' {
    return this.currentStatus;
  }

  protected setStatus(status: 'active' | 'inactive' | 'error' | 'initializing' | 'disabled' | 'pending', error?: string | Error): void {
    this.currentStatus = status;
    if (status === 'error' && error) {
        this.context.logger.error('Status set to error:', error);
        // Optionally emit an event or update store directly if context allows
    }
  }

  // Event handlers - can be overridden by specific adapters
  onToolDetected?(tools: DetectedTool[]): void {
    this.context.logger.debug('onToolDetected (Base):', tools);
  }

  onPageChanged?(url: string, oldUrl?: string): void {
    this.context.logger.debug(`onPageChanged (Base): from ${oldUrl || 'N/A'} to ${url}`);
  }
  
  onHostChanged?(newHost: string, oldHost?: string): void {
    this.context.logger.debug(`onHostChanged (Base): from ${oldHost || 'N/A'} to ${newHost}`);
    // Base implementation could re-check isSupported or trigger adapter re-evaluation
    // For example, if an adapter is only for a specific path on a host.
  }

  /**
   * Check if this adapter should handle events
   * Only active adapters on supported sites should handle events
   */
  protected shouldHandleEvents(): boolean {
    // Only handle events if adapter is active
    if (this.currentStatus !== 'active') {
      return false;
    }

    // Only handle events if the current site is supported
    try {
      const isSupported = this.isSupported();
      // Handle both sync and async isSupported implementations
      if (typeof isSupported === 'boolean') {
        return isSupported;
      }
      // For async implementations, we assume supported for now
      // (this could be improved with caching)
      return true;
    } catch (error) {
      this.context.logger.error('Error checking if site is supported:', error);
      return false;
    }
  }
}
