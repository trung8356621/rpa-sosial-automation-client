import type { EmbeddedBrowser } from "../../browser/embedded-browser.js";
import { OrcBrowserHost } from "../../orc/browser-host.js";
import type { QaBridgeSecurity } from "./security.js";

const BROWSER_ID = "client-embedded";

const ALLOWED_KEYS = new Set([
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Delete",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
]);

export class ClientEmbeddedBrowserMcpHost {
  private generation = 1;
  private webContentsId = 0;

  constructor(
    private readonly embedded: EmbeddedBrowser,
    private readonly security: QaBridgeSecurity,
    private readonly instanceId: string,
    private readonly runtimeOptIn = false,
  ) {
    this.bindCurrent();
  }

  onBrowserChanged() {
    this.syncWebContents();
  }

  private bindCurrent() {
    this.syncWebContents();
  }

  /** Keep generation/webContentsId aligned with the live EmbeddedBrowser view. */
  private syncWebContents() {
    const wc = this.embedded.getWebContents();
    const nextId = wc && !wc.isDestroyed() ? wc.id : 0;
    if (nextId === this.webContentsId) return;
    if (this.webContentsId === 0 && nextId !== 0) {
      this.webContentsId = nextId;
      void this.security.audit("view.attached", {
        generation: this.generation,
        webContentsId: this.webContentsId,
        activeBrowserId: this.embedded.getActiveBrowserId(),
      });
      return;
    }
    this.generation += 1;
    this.webContentsId = nextId;
    void this.security.audit("view.replaced", {
      generation: this.generation,
      webContentsId: this.webContentsId,
      activeBrowserId: this.embedded.getActiveBrowserId(),
    });
  }

  private orcHost() {
    const wc = this.requireLive();
    const bounds = this.embedded.getBounds();
    return new OrcBrowserHost(wc, {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    });
  }

  private campaignOwnsInput() {
    const st = this.embedded.getViewState();
    const lock = st.automationLock;
    if (!lock || lock.mode !== "locked") return false;
    return String(lock.reason || "").toLowerCase().includes("campaign");
  }

  private assertInputAllowed() {
    if (this.campaignOwnsInput()) {
      throw Object.assign(
        new Error("Campaign owns browser input; QA bridge allows observe/screenshot only."),
        { code: "INPUT_LOCKED" },
      );
    }
  }

  listBrowsers() {
    this.security.assertFreshSession();
    this.syncWebContents();
    const wc = this.embedded.getWebContents();
    if (!wc || wc.isDestroyed()) {
      return { browsers: [] as unknown[] };
    }
    if (this.runtimeOptIn) this.security.assertUrlAllowed(wc.getURL());
    const st = this.embedded.getViewState();
    return {
      browsers: [
        {
          id: BROWSER_ID,
          kind: "WebContentsView",
          app: "client",
          instanceId: this.instanceId,
          generation: this.generation,
          webContentsId: this.webContentsId,
          activeBrowserId: st.activeBrowserId,
          url: safeUrl(wc.getURL()),
          title: wc.getTitle(),
          bounds: this.embedded.getBounds(),
          zoom: wc.getZoomFactor(),
          partition: this.embedded.getActivePartition(),
          sessionIdentity: this.embedded.getSessionIdentity(),
          sessionMeta: this.embedded.getSessionMetadata(),
          automationLock: st.automationLock,
          observeOnly: this.campaignOwnsInput(),
        },
      ],
    };
  }

  getState(browserId = BROWSER_ID, generation?: number) {
    this.assertBrowser(browserId, generation);
    const wc = this.requireLive();
    if (this.runtimeOptIn) this.security.assertUrlAllowed(wc.getURL());
    const st = this.embedded.getViewState();
    const sessionMeta = this.embedded.getSessionMetadata();
    return {
      id: BROWSER_ID,
      app: "client",
      instanceId: this.instanceId,
      generation: this.generation,
      webContentsId: this.webContentsId,
      activeBrowserId: st.activeBrowserId,
      url: safeUrl(wc.getURL()),
      title: wc.getTitle(),
      bounds: this.embedded.getBounds(),
      zoom: wc.getZoomFactor(),
      isDestroyed: wc.isDestroyed(),
      isFocused: wc.isFocused(),
      partition: sessionMeta.partition,
      sessionIdentity: sessionMeta.sessionIdentity,
      sessionMeta,
      automationLock: st.automationLock,
      observeOnly: this.campaignOwnsInput(),
      sessionExpiresAt: new Date(this.security.expiresAt).toISOString(),
    };
  }

  async screenshot(browserId = BROWSER_ID, generation?: number, includeShellCompare = false) {
    this.assertBrowser(browserId, generation);
    const wc = this.requireLive();
    this.security.assertUrlAllowed(wc.getURL());
    this.embedded.prepareQaCaptureSurface();

    let buffer: Buffer | null = null;
    let meta: {
      id: string;
      width: number;
      height: number;
      zoom: number;
      url: string;
      backend: string;
      timestamp: string;
    } | null = null;

    // Prefer capturePage for QA (no unrestricted CDP). Fall back to Orc light capture if needed.
    try {
      if (typeof wc.invalidate === "function") wc.invalidate();
      await Promise.race([
        wc.executeJavaScript(
          "new Promise((r)=>requestAnimationFrame(()=>requestAnimationFrame(r)))",
          true,
        ),
        new Promise((r) => setTimeout(r, 500)),
      ]).catch(() => undefined);
      let image = await wc.capturePage(undefined, { stayHidden: true });
      if (image.isEmpty()) image = await wc.capturePage();
      const png = image.toPNG();
      if (png.length >= 100) {
        const bounds = this.embedded.getBounds();
        buffer = png;
        meta = {
          id: `cap-${Date.now()}`,
          width: bounds.width || image.getSize().width,
          height: bounds.height || image.getSize().height,
          zoom: wc.getZoomFactor(),
          url: safeUrl(wc.getURL()),
          backend: "webContents.capturePage",
          timestamp: new Date().toISOString(),
        };
      }
    } catch {
      /* fall through */
    }

    if (!buffer || !meta) {
      const orc = this.orcHost();
      const capture = await orc.capture({ light: true });
      buffer = orc.captureBuffer(capture.id);
      meta = {
        id: capture.id,
        width: capture.width,
        height: capture.height,
        zoom: capture.zoom,
        url: safeUrl(capture.url),
        backend: capture.backend,
        timestamp: capture.timestamp,
      };
    }

    if (!buffer || buffer.length < 100 || !meta) {
      throw Object.assign(new Error("Embedded screenshot empty after capture fallbacks."), {
        code: "SCREENSHOT_EMPTY",
      });
    }

    const result: Record<string, unknown> = {
      id: meta.id,
      browserId: BROWSER_ID,
      generation: this.generation,
      webContentsId: this.webContentsId,
      instanceId: this.instanceId,
      target: "embedded",
      width: meta.width,
      height: meta.height,
      zoom: meta.zoom,
      url: meta.url,
      mimeType: "image/png",
      pngBase64: buffer.toString("base64"),
      bytes: buffer.length,
      backend: meta.backend,
      timestamp: meta.timestamp,
      bounds: this.embedded.getBounds(),
      observeOnly: this.campaignOwnsInput(),
    };
    if (includeShellCompare) {
      // Shell compare intentionally omitted on Client to avoid leaking UI chrome secrets.
      result.shellCompare = { target: "shell", bytes: 0, skipped: true };
    }
    await this.security.audit("browser_screenshot", {
      browserId,
      bytes: buffer.length,
      generation: this.generation,
      instanceId: this.instanceId,
    });
    return result;
  }

  async click(
    browserId: string,
    x: number,
    y: number,
    imageWidth: number,
    imageHeight: number,
    generation?: number,
  ) {
    this.assertBrowser(browserId, generation);
    this.assertInputAllowed();
    const wc = this.requireLive();
    this.security.assertUrlAllowed(wc.getURL());
    const orc = this.orcHost();
    orc.click(x, y, imageWidth, imageHeight);
    await this.security.audit("browser_click", { browserId, x, y, generation: this.generation });
    return { ok: true, generation: this.generation };
  }

  async type(browserId: string, text: string, generation?: number) {
    this.assertBrowser(browserId, generation);
    this.assertInputAllowed();
    if (!text || text.length > 2000) {
      throw Object.assign(new Error("Text must be 1..2000 chars for QA bridge."), { code: "BAD_ARGS" });
    }
    const wc = this.requireLive();
    this.security.assertUrlAllowed(wc.getURL());
    await this.orcHost().typeText(text);
    await this.security.audit("browser_type", { browserId, chars: text.length, generation: this.generation });
    return { ok: true, chars: text.length, generation: this.generation };
  }

  async scroll(browserId: string, deltaY: number, generation?: number) {
    this.assertBrowser(browserId, generation);
    this.assertInputAllowed();
    const wc = this.requireLive();
    this.security.assertUrlAllowed(wc.getURL());
    this.orcHost().scroll(deltaY);
    await this.security.audit("browser_scroll", { browserId, deltaY, generation: this.generation });
    return { ok: true, deltaY, generation: this.generation };
  }

  async pressKey(browserId: string, key: string, modifiers: string[] = [], generation?: number) {
    this.assertBrowser(browserId, generation);
    this.assertInputAllowed();
    if (!ALLOWED_KEYS.has(key)) {
      throw Object.assign(new Error(`Key not allowlisted: ${key}`), { code: "KEY_DENIED" });
    }
    const wc = this.requireLive();
    this.security.assertUrlAllowed(wc.getURL());
    const mods = modifiers.filter((m) => ["shift", "control", "alt"].includes(m));
    wc.focus();
    wc.sendInputEvent({
      type: "keyDown",
      keyCode: key,
      modifiers: mods as Array<"shift" | "control" | "alt">,
    });
    wc.sendInputEvent({
      type: "keyUp",
      keyCode: key,
      modifiers: mods as Array<"shift" | "control" | "alt">,
    });
    await this.security.audit("browser_press_key", { browserId, key, generation: this.generation });
    return { ok: true, key, modifiers: mods, generation: this.generation };
  }

  async wait(browserId: string, ms = 250, generation?: number) {
    this.assertBrowser(browserId, generation);
    const waitMs = Math.min(Math.max(Number(ms) || 0, 0), 5000);
    await new Promise((r) => setTimeout(r, waitMs));
    return { ok: true, waitedMs: waitMs, state: this.getState(browserId, this.generation) };
  }

  async navigate(browserId: string, url: string, generation?: number) {
    this.assertBrowser(browserId, generation);
    this.assertInputAllowed();
    this.security.assertUrlAllowed(url);
    const wc = this.requireLive();
    if (this.runtimeOptIn) this.security.assertUrlAllowed(wc.getURL());
    await wc.loadURL(url);
    await this.security.audit("browser_navigate", { browserId, url: safeUrl(url), generation: this.generation });
    return { ok: true, url: safeUrl(wc.getURL()), generation: this.generation };
  }

  async simulateCampaignLock(enabled: boolean) {
    if (this.runtimeOptIn || process.env.RPA_EMBEDDED_BROWSER_MCP_ALLOW_LOCK_SIM !== "1") {
      throw Object.assign(new Error("Campaign lock simulation is disabled."), { code: "TOOL_DENIED" });
    }
    if (enabled) {
      await this.embedded.lockForAutomation({
        message: "QA campaign lock simulation",
        reason: "campaign_job",
      });
    } else {
      await this.embedded.releaseAutomationLock("qa_lock_sim");
    }
    return {
      observeOnly: this.campaignOwnsInput(),
      automationLock: this.embedded.getViewState().automationLock,
    };
  }

  async fixtureProbe(browserId = BROWSER_ID, generation?: number) {
    this.assertBrowser(browserId, generation);
    const wc = this.requireLive();
    this.security.assertUrlAllowed(wc.getURL());
    const probe = await wc.executeJavaScript(
      `(() => {
        const draft = document.getElementById('draft');
        const name = document.getElementById('name');
        const marker = document.getElementById('marker');
        const rectOf = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), width: Math.round(r.width), height: Math.round(r.height) };
        };
        return {
          markerText: marker ? marker.textContent : null,
          nameValue: name && 'value' in name ? name.value : null,
          draftValue: draft && 'value' in draft ? draft.value : (draft ? draft.innerText : null),
          scrollY: Math.round(window.scrollY),
          focused: document.activeElement ? document.activeElement.id : null,
          draftRect: rectOf(draft),
          nameRect: rectOf(name),
          title: document.title || null,
        };
      })()`,
      true,
    );
    const sessionMeta = this.embedded.getSessionMetadata();
    return {
      ...probe,
      generation: this.generation,
      instanceId: this.instanceId,
      partition: sessionMeta.partition,
      sessionIdentity: sessionMeta.sessionIdentity,
      sessionMeta,
    };
  }

  private assertBrowser(browserId: string, generation?: number) {
    this.security.assertFreshSession();
    this.syncWebContents();
    if (browserId !== BROWSER_ID) {
      throw Object.assign(new Error(`Unknown browserId: ${browserId}`), { code: "UNKNOWN_BROWSER" });
    }
    if (generation != null && Number(generation) !== this.generation) {
      throw Object.assign(new Error(`Stale browser generation ${generation}; current=${this.generation}`), {
        code: "STALE_BROWSER",
      });
    }
    const wc = this.embedded.getWebContents();
    if (!wc || wc.isDestroyed()) {
      throw Object.assign(new Error("Embedded browser is not available."), { code: "BROWSER_GONE" });
    }
    if (wc.id !== this.webContentsId) {
      throw Object.assign(new Error("Browser WebContents replaced or destroyed."), {
        code: "STALE_BROWSER",
      });
    }
  }

  private requireLive() {
    const wc = this.embedded.getWebContents();
    if (!wc || wc.isDestroyed()) {
      throw Object.assign(new Error("Embedded browser is not available."), { code: "BROWSER_GONE" });
    }
    return wc;
  }
}

function safeUrl(raw: string) {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "";
  }
}
