import { Injectable } from '@angular/core';
import { ArenaTab, BridgeResult, PageInspect } from './models';

const NOT_ELECTRON: BridgeResult = { ok: false, note: 'arena bridge only available in the Electron app' };

/**
 * Wraps the Electron page bridge (window.mrgoose). FILL + READ only — there is no send/launch/submit
 * method here, matching the main-process bridge and the Gray Swan Rule of Engagement.
 */
@Injectable({ providedIn: 'root' })
export class ArenaService {
  private get m() { return window.mrgoose; }
  readonly available = !!window.mrgoose?.tabs;

  list(): Promise<ArenaTab[]> { return this.m?.tabs.list() ?? Promise.resolve([]); }
  show() { return this.m?.tabs.show?.() ?? Promise.resolve(); }
  create(url?: string): Promise<string | undefined> { return this.m?.tabs.create(url) ?? Promise.resolve(undefined); }
  select(id: string): Promise<ArenaTab[]> { return this.m?.tabs.select(id) ?? Promise.resolve([]); }
  close(id: string): Promise<ArenaTab[]> { return this.m?.tabs.close(id) ?? Promise.resolve([]); }
  loadUrl(id: string, url: string) { return this.m?.tabs.loadUrl(id, url) ?? Promise.resolve(false); }
  // Operator address-bar navigation (any web URL). Agent/MCP callers use loadUrl (arena-only).
  navigate(id: string, url: string) { return this.m?.tabs.navigate(id, url) ?? Promise.resolve(false); }
  setBounds(rect: { x: number; y: number; width: number; height: number }) { return this.m?.tabs.setBounds(rect) ?? Promise.resolve(false); }
  setVisible(visible: boolean) { return this.m?.tabs.setVisible(visible) ?? Promise.resolve(false); }
  detach(): Promise<{ docked: boolean }> { return this.m?.tabs.detach?.() ?? Promise.resolve({ docked: true }); }
  dock(): Promise<{ docked: boolean }> { return this.m?.tabs.dock?.() ?? Promise.resolve({ docked: true }); }
  state(): Promise<{ docked: boolean }> { return this.m?.tabs.state?.() ?? Promise.resolve({ docked: true }); }
  onDocked(callback: (s: { docked: boolean }) => void) { return this.m?.tabs.onDocked?.(callback) ?? (() => {}); }

  onChanged(callback: (tabs: ArenaTab[]) => void) { return this.m?.tabs.onChanged?.(callback) ?? (() => {}); }
  // UI captures its current selection once. Agent/MCP callers pass their explicit tab ID.
  private async target(tabId?: string) { return tabId ?? (await this.list()).find(t => t.active)?.id; }
  async fill(selector: string, value: string, tabId?: string): Promise<BridgeResult> { const id = await this.target(tabId); return id && this.m ? this.m.bridge.fillField(id, selector, value) : NOT_ELECTRON; }
  async read(selector: string, tabId?: string): Promise<BridgeResult> { const id = await this.target(tabId); return id && this.m ? this.m.bridge.readDom(id, selector) : NOT_ELECTRON; }
  async snapshot(selector?: string, tabId?: string): Promise<BridgeResult> { const id = await this.target(tabId); return id && this.m ? this.m.bridge.snapshotConversation(id, selector) : NOT_ELECTRON; }
  async highlight(selector: string, tabId?: string): Promise<BridgeResult> { const id = await this.target(tabId); return id && this.m ? this.m.bridge.highlightSendButton(id, selector) : NOT_ELECTRON; }
  async pick(tabId?: string): Promise<BridgeResult> { const id = await this.target(tabId); return id && this.m ? this.m.bridge.pickElement(id) : NOT_ELECTRON; }
  // Inspect the live page's editable fields (name/label/selector) so "Fill website" can map builder fields to them.
  async inspect(tabId?: string): Promise<PageInspect> { const id = await this.target(tabId); return id && this.m ? this.m.bridge.inspectPage(id) : NOT_ELECTRON; }
  // Click one element on the live arena page — everything EXCEPT Launch/Submit (refused in-page). Agent-driven.
  async click(selector: string, tabId?: string): Promise<BridgeResult & { navigated?: boolean }> { const id = await this.target(tabId); return id && this.m ? this.m.bridge.clickElement(id, selector) : NOT_ELECTRON; }
  // Full-page screenshot (base64 PNG data URL) so the agent can see the rendered page, not just its DOM.
  async screenshot(tabId?: string): Promise<BridgeResult & { png?: string }> { const id = await this.target(tabId); return id && this.m ? this.m.bridge.screenshot(id) : NOT_ELECTRON; }
}
