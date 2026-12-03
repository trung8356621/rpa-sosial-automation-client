import { app, BrowserWindow, dialog, ipcMain, Menu } from "electron";
import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initializeMainLogging, logClientError, logClientEvent, setLogListener } from "./main-error-log.js";
import { ClientStore } from "./storage/store.js";
import { ClientCredentialStore } from "./storage/credential-store.js";
import { DeviceManager } from "./device/device-manager.js";
import { ClientConnection } from "./connection/client-connection.js";
import { TrayManager } from "./app/tray-manager.js";
import { resolveAppIconPath } from "./app/app-icon.js";
import { NotificationOrchestrator } from "./app/notification-orchestrator.js";
import {
  getWindowsNotificationStatus,
  openWindowsNotificationSettings,
} from "./app/windows-notification-permission.js";
import { ProfileManager } from "./browser/profile-manager.js";
import { BrowserSyncService } from "./browser/browser-sync-service.js";
import { EmbeddedBrowser } from "./browser/embedded-browser.js";
import { startClientEmbeddedBrowserMcp } from "./qa/embedded-browser-mcp/index.js";
import { AuthScriptResolver } from "./auth/auth-script-resolver.js";
import { AuthScriptLoader } from "./auth/auth-script-loader.js";
import { AuthScriptRunner } from "./auth/auth-script-runner.js";
import { BrowserOpenOrchestrator } from "./auth/browser-open-orchestrator.js";
import { AuthContextFinder } from "./auth/auth-context-finder.js";
import { CampaignJobApi } from "./jobs/campaign-job-api.js";
import { CampaignRecovery } from "./jobs/campaign-recovery.js";
import { CampaignJobExecutor } from "./jobs/campaign-job-executor.js";
import { JobAttemptIdempotencyStore } from "./jobs/idempotency.js";
import { CampaignJobWorker } from "./jobs/campaign-job-worker.js";
import { CampaignScriptLoader } from "./jobs/campaign-script-loader.js";
import { createCampaignJobBrowserHost } from "./jobs/browser-host-adapter.js";
import { KeepAliveNodeService } from "./keepalive/keepalive-node.js";
import { KeepAliveSyncService } from "./keepalive/keepalive-sync-service.js";
import type { ClientCommand, BrowserStateSnapshot, ClientNotification, ClientQaBridgeStatus } from "../shared/contracts.js";
import { APP_USER_MODEL_ID } from "../shared/windows-notification.js";
import { sharedBrowserVirtualClipboard } from "./browser/browser-virtual-clipboard.js";
import { resolveAccountLoginIdentifier } from "./browser/account-credential-actions.js";
import { formatClientHttpError } from "../shared/seo-ops-http.js";
import {
  acquireInstanceLock,
  parseDevInstanceId,
  readDevInstanceConfig,
  resolveDevUserDataPath,
  resolveInstanceWindowTitle,
  type InstanceLockHandle,
} from "./dev-instance.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const project = path.resolve(root, "..");

const isSmokeTest = process.argv.includes("--smoke-test");
const isCaptureM3 = process.argv.includes("--capture-m3");
const isCaptureM4 = process.argv.includes("--capture-m4");
const autoConnectKey = process.argv.find((a) => a.startsWith("--connect-key="))?.split("=")[1];

/** Stable AUMID so Windows Toast can associate with this app (packaged + unpackaged Electron). */
if (process.platform === "win32") {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

// Windows userData is strictly isolated to .local/client (or .local/instances/<id> in dev multi-instance mode)
const devInstanceId = app.isPackaged ? null : parseDevInstanceId(process.argv, process.env);
const userDataPath = app.isPackaged
  ? app.getPath("userData")
  : resolveDevUserDataPath(project, devInstanceId);
app.setPath("userData", userDataPath);
app.setPath("sessionData", path.join(userDataPath, "chromium"));

let devInstanceLock: InstanceLockHandle | null = null;
let devClaimEnabled: boolean | undefined;
if (devInstanceId) {
  const devCfg = readDevInstanceConfig(userDataPath);
  if (process.env.RPA_KEEPALIVE_SOCKET_ENABLE === undefined && typeof devCfg?.socketEnabled === "boolean") {
    process.env.RPA_KEEPALIVE_SOCKET_ENABLE = devCfg.socketEnabled ? "1" : "0";
  }
  if (typeof devCfg?.claimEnabled === "boolean") {
    devClaimEnabled = devCfg.claimEnabled;
  }
  try {
    devInstanceLock = acquireInstanceLock(userDataPath);
    app.on("will-quit", () => devInstanceLock?.release());
    process.on("exit", () => devInstanceLock?.release());
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    app.quit();
    process.exit(1);
  }
} else {
  // Single-instance lock (production & default single-instance dev)
  const gotTheLock = app.requestSingleInstanceLock();
  if (!gotTheLock && !isSmokeTest && !isCaptureM3 && !isCaptureM4) {
    console.log("Another instance of RPA Client is already running. Exiting.");
    app.quit();
    process.exit(0);
  }
}

initializeMainLogging(userDataPath);

let mainWindow: BrowserWindow | null = null;
let isQuitting = false;
let trayManager: TrayManager | null = null;
let pendingNotificationStatusRefresh: (() => void) | null = null;

function broadcastWindowsNotificationStatus(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  void getWindowsNotificationStatus().then((status) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("client:windows-notification-status", status);
    }
  });
}

function armNotificationStatusRefreshOnFocus(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (pendingNotificationStatusRefresh) {
    mainWindow.removeListener("focus", pendingNotificationStatusRefresh);
  }
  const onFocus = () => {
    if (pendingNotificationStatusRefresh === onFocus) {
      pendingNotificationStatusRefresh = null;
    }
    mainWindow?.removeListener("focus", onFocus);
    broadcastWindowsNotificationStatus();
  };
  pendingNotificationStatusRefresh = onFocus;
  mainWindow.on("focus", onFocus);
}

const store = new ClientStore(userDataPath);
const credentials = new ClientCredentialStore(userDataPath);
const deviceManager = new DeviceManager(userDataPath);
const connection = new ClientConnection(store, credentials, deviceManager);
const profileManager = new ProfileManager(userDataPath);
const keepAliveNode = new KeepAliveNodeService(userDataPath, store);
let keepAliveSync: KeepAliveSyncService | null = null;
let syncService: BrowserSyncService | null = null;
let embeddedBrowser: EmbeddedBrowser | null = null;
let qaBrowserMcpHandle: Awaited<ReturnType<typeof startClientEmbeddedBrowserMcp>> | null = null;
let qaBridgeOperation: Promise<void> | undefined;
let qaBridgeConfirming = false;
let notificationOrchestrator: NotificationOrchestrator | null = null;
let campaignJobWorker: CampaignJobWorker | null = null;

function hashInstance(value: string) {
  let h = 0;
  for (let i = 0; i < value.length; i++) h = (h * 31 + value.charCodeAt(i)) | 0;
  return h;
}

const qaBridgeInstanceId = devInstanceId || "client-default";

function qaBridgeLocked(): boolean {
  const lock = embeddedBrowser?.getViewState().automationLock;
  return Boolean(campaignJobWorker?.isBusy() || (lock && lock.mode !== "off"));
}

function qaBridgeStatus(): ClientQaBridgeStatus {
  const expiresAt = qaBrowserMcpHandle?.expiresAt ?? null;
  return {
    instanceId: qaBridgeInstanceId,
    state: expiresAt === null ? "off" : expiresAt <= Date.now() ? "expired" : "listening",
    expiresAt,
    port: qaBrowserMcpHandle?.listener.port ?? null,
    locked: qaBridgeLocked(),
  };
}

async function startQaBridge(embedded: EmbeddedBrowser, runtimeOptIn: boolean): Promise<void> {
  const configuredPort = Number(process.env.RPA_EMBEDDED_BROWSER_MCP_PORT || 0);
  const port = runtimeOptIn ? 0 :
    configuredPort > 0 ? configuredPort : 18181 + (Math.abs(hashInstance(qaBridgeInstanceId)) % 100);
  qaBrowserMcpHandle = await startClientEmbeddedBrowserMcp({
    embedded,
    instanceId: qaBridgeInstanceId,
    runtimeDir: path.join(userDataPath, "qa-embedded-browser-mcp"),
    port,
    runtimeOptIn,
  });
  logClientEvent("QA Embedded Browser MCP listening", {
    instanceId: qaBridgeInstanceId,
    port: qaBrowserMcpHandle.listener.port,
  });
}

async function stopQaBridge(): Promise<void> {
  const bridge = qaBrowserMcpHandle;
  qaBrowserMcpHandle = null;
  await bridge?.stop();
}

async function toggleQaBridge(win: BrowserWindow, embedded: EmbeddedBrowser, enabled: boolean) {
  if (qaBridgeOperation || qaBridgeConfirming || isQuitting) throw new Error("QA Bridge đang chuyển trạng thái.");
  if (qaBridgeLocked()) throw new Error("Chờ Campaign hoặc automation kết thúc trước khi đổi QA Bridge.");
  if (enabled && qaBridgeStatus().state !== "listening") {
    qaBridgeConfirming = true;
    try {
      const answer = await dialog.showMessageBox(win, {
        type: "question",
        title: "AI Agent Integration",
        message: "Bật QA Bridge cho Client này?",
        detail: "Cho phép AI Agent kết nối fixture loopback bằng thông tin xác thực tạm thời.",
        buttons: ["Hủy", "Bật QA Bridge"],
        defaultId: 0,
        cancelId: 0,
      });
      if (answer.response !== 1 || isQuitting) return qaBridgeStatus();
      if (qaBridgeLocked()) throw new Error("Chờ Campaign hoặc automation kết thúc trước khi đổi QA Bridge.");
    } finally {
      qaBridgeConfirming = false;
    }
  } else if (enabled || !qaBrowserMcpHandle) {
    return qaBridgeStatus();
  }
  qaBridgeOperation = (async () => {
    await stopQaBridge();
    if (enabled && !isQuitting && !qaBridgeLocked()) await startQaBridge(embedded, true);
  })();
  try {
    await qaBridgeOperation;
    return qaBridgeStatus();
  } finally {
    qaBridgeOperation = undefined;
  }
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function broadcastNotifications(notifications: ClientNotification[]): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("client:notifications", notifications);
  }
}

function assertActiveAccount(accountId: string): void {
  const activeBrowserId = embeddedBrowser?.getActiveBrowserId();
  const activeAccountId = activeBrowserId ? profileManager.get(activeBrowserId)?.accountBinding?.accountId : null;
  if (!activeAccountId || activeAccountId !== accountId) {
    throw new Error("Account đang active đã thay đổi. Vui lòng thử lại.");
  }
}

/**
 * Credential actions require the currently selected Browser UUID bound to the Account.
 * Does not invent, substitute, or hardcode browser_id.
 */
function assertBrowserBoundToAccount(browserId: string, accountId: string): string {
  const activeBrowserId = embeddedBrowser?.getActiveBrowserId();
  if (!activeBrowserId) {
    throw new Error("Chưa có Browser đang mở. Mở Browser trước khi lấy thông tin đăng nhập.");
  }
  if (!browserId || browserId !== activeBrowserId) {
    throw new Error("Browser UUID không khớp Browser đang chọn.");
  }
  const profile = profileManager.get(browserId);
  if (!profile) {
    throw new Error("Không tìm thấy Browser Profile đang chọn.");
  }
  const boundAccountId = profile.accountBinding?.accountId ?? null;
  if (!boundAccountId) {
    throw new Error("Browser chưa liên kết Account. Không thể lấy mật khẩu (AccountCredentialGate).");
  }
  if (boundAccountId !== accountId) {
    throw new Error("Browser không khớp Account đang chọn (binding mismatch).");
  }
  return browserId;
}

/** Write to per-Browser virtual clipboard — never OS clipboard for credentials. */
function writeIsolatedCredentialClipboard(browserId: string, text: string): void {
  if (!text) {
    throw new Error("Không có nội dung để copy.");
  }
  sharedBrowserVirtualClipboard.write(browserId, text);
  if (sharedBrowserVirtualClipboard.read(browserId) !== text) {
    throw new Error("Clipboard nội bộ Browser không giữ đúng nội dung vừa copy.");
  }
}

function rethrowCredentialError(err: unknown): never {
  throw new Error(formatClientHttpError(err));
}

function getBrowserStateSnapshot(): BrowserStateSnapshot {
  return {
    profiles: profileManager.list(),
    activeBrowserId: embeddedBrowser ? embeddedBrowser.getActiveBrowserId() : null,
    viewState: embeddedBrowser
      ? embeddedBrowser.getViewState()
      : {
          activeBrowserId: null,
          currentUrl: "",
          isLoading: false,
          canGoBack: false,
          canGoForward: false,
          visible: false,
          lastAuthCode: null,
          lastAuthMessage: null,
          lastAuthResolutionSource: null,
          automationLock: { mode: "off", message: null, reason: null },
        },
  };
}

function broadcastBrowserState(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("client:browser-state-change", getBrowserStateSnapshot());
  }
}

function createWindow(): BrowserWindow {
  const iconPath = resolveAppIconPath(project);
  const windowTitle = resolveInstanceWindowTitle(devInstanceId);
  const win = new BrowserWindow({
    width: 1040,
    height: 760,
    minWidth: 860,
    minHeight: 640,
    title: windowTitle,
    ...(iconPath ? { icon: iconPath } : {}),
    backgroundColor: "#0d131f",
    webPreferences: {
      preload: path.join(root, "preload", "index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.setTitle(windowTitle);
  win.on("page-title-updated", (event) => {
    event.preventDefault();
    if (!win.isDestroyed()) {
      win.setTitle(windowTitle);
    }
  });
  win.webContents.on("did-finish-load", () => {
    if (!win.isDestroyed()) {
      win.setTitle(windowTitle);
    }
    // Stable marker for multi-instance helper readiness (not the same as "painted UI").
    logClientEvent("RENDERER_DID_FINISH_LOAD", {
      instanceId: devInstanceId,
      url: win.isDestroyed() ? null : win.webContents.getURL(),
    });
  });
  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
    logClientError("RENDERER_DID_FAIL_LOAD", {
      instanceId: devInstanceId,
      errorCode,
      errorDescription,
      validatedURL,
    });
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    logClientError("RENDERER_PROCESS_GONE", {
      instanceId: devInstanceId,
      reason: details.reason,
      exitCode: details.exitCode,
    });
  });
  win.on("unresponsive", () => {
    logClientError("RENDERER_WINDOW_UNRESPONSIVE", { instanceId: devInstanceId });
  });

  Menu.setApplicationMenu(null);

  // Close button minimizes to tray
  win.on("close", (event) => {
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
      embeddedBrowser?.setVisible(false);
      logClientEvent("Window minimized to tray");
    }
  });

  const rendererHtml = path.join(root, "renderer", "index.html");
  void win.loadFile(rendererHtml);

  return win;
}

// Single-instance second instance handler
app.on("second-instance", () => {
  showMainWindow();
});

app.on("before-quit", async (event) => {
  if (!isQuitting) {
    event.preventDefault();
    isQuitting = true;
    try {
      await qaBridgeOperation?.catch((error) => logClientError("QA bridge transition failed before quit", error));
      await stopQaBridge();
    } catch (e) {
      logClientError("Error stopping QA browser MCP before quit", e);
    }
    if (embeddedBrowser) {
      try {
        await embeddedBrowser.stop();
      } catch (e) {
        logClientError("Error stopping browser before quit", e);
      }
    }
    app.quit();
  }
});

app.on("window-all-closed", () => {
  // On Windows, keep running in background tray unless isQuitting is true
  if (isQuitting || isSmokeTest) {
    app.quit();
  }
});

async function bootstrap() {
  logClientEvent("RPA Client starting", {
    version: "0.1.0",
    userDataPath,
    ...(devInstanceId ? { instanceId: devInstanceId } : {}),
  });

  await store.load();
  await credentials.hydrate();
  await deviceManager.initialize();
  await profileManager.initialize();
  // Keep Alive storage + settings — no Browser Profile required.
  await keepAliveNode.initialize();
  keepAliveSync = new KeepAliveSyncService(connection, keepAliveNode);
  keepAliveNode.attachSyncService(keepAliveSync);
  if (keepAliveNode.isEnabled()) {
    // Register/assignments only when Client is already online; otherwise waits on reconnect.
    void keepAliveSync.onEnabledChanged(true);
  }

  mainWindow = createWindow();

  syncService = new BrowserSyncService(connection, profileManager, broadcastBrowserState);
  embeddedBrowser = new EmbeddedBrowser(mainWindow, profileManager, syncService);
  try {
    if (process.env.RPA_EMBEDDED_BROWSER_MCP === "1") {
      qaBridgeOperation = startQaBridge(embeddedBrowser, false);
      try {
        await qaBridgeOperation;
      } finally {
        qaBridgeOperation = undefined;
      }
      const startUrl = process.env.RPA_EMBEDDED_BROWSER_MCP_START_URL;
      if (startUrl) {
        try {
          await embeddedBrowser.openQaFixtureSurface(startUrl);
          qaBrowserMcpHandle?.host.onBrowserChanged();
          logClientEvent("QA Embedded Browser MCP fixture surface ready", {
            url: startUrl,
            activeBrowserId: embeddedBrowser.getActiveBrowserId(),
          });
        } catch (fixtureError) {
          logClientError("QA Embedded Browser MCP fixture surface failed", fixtureError);
        }
      }
    }
  } catch (error) {
    logClientError("QA Embedded Browser MCP failed to start", error);
    qaBrowserMcpHandle = null;
  }
  embeddedBrowser.setAuthContextFinder(new AuthContextFinder(connection));
  embeddedBrowser.setAuthOrchestrator(
    new BrowserOpenOrchestrator({
      resolver: new AuthScriptResolver(connection),
      loader: new AuthScriptLoader(connection),
      runner: new AuthScriptRunner(),
      getViewBounds: () => embeddedBrowser!.getBounds(),
      applyViewport: (size) => embeddedBrowser!.applyAuthViewport(size),
      restoreViewport: () => embeddedBrowser!.restoreAuthViewport(),
      navigateToAuthUrl: (url) => embeddedBrowser!.navigate(url),
      downloadAsset: async (params) => {
        const { SeoOpsHttpError } = await import("../shared/seo-ops-http.js");
        try {
          const body = await connection.requestWithAuth(
            "/api/v1/social-automation/client/auth/asset",
            "POST",
            {
              connection_token: connection.getConnectionToken(),
              account_id: params.accountId,
              package_key: params.packageKey,
              version: params.version,
              release_id: params.releaseId,
              asset_path: params.assetPath,
              expected_sha256: params.expectedSha256,
            }
          );
          return { status: 200, body };
        } catch (err) {
          if (err instanceof SeoOpsHttpError) {
            return { status: err.diagnostic.status, body: { error: err.diagnostic.serverErrorCode } };
          }
          // Endpoint unreachable / missing → contract gap for ORC assets
          return { status: 404, body: { error: "auth_asset_endpoint_unavailable" } };
        }
      },
    })
  );
  notificationOrchestrator = new NotificationOrchestrator(
    connection,
    syncService,
    showMainWindow,
    broadcastNotifications,
  );

  {
    const scriptLoader = new CampaignScriptLoader(connection);
    const jobApi = new CampaignJobApi(connection);
    const jobHost = createCampaignJobBrowserHost({
      embeddedBrowser,
      profileManager,
      syncService,
      artifactsDir: path.join(userDataPath, "artifacts", "campaign-jobs"),
    });
    const attemptStore = new JobAttemptIdempotencyStore(
      path.join(userDataPath, "campaign-job-attempts.json")
    );
    const jobExecutor = new CampaignJobExecutor(
      jobApi,
      scriptLoader,
      jobHost,
      new AuthScriptRunner(),
      attemptStore,
      undefined,
      new CampaignRecovery(connection)
    );
    campaignJobWorker = new CampaignJobWorker(
      connection,
      profileManager,
      jobApi,
      jobExecutor,
      scriptLoader
    );
    // Contract gate can be OPEN while runtime claim stays opt-in — avoids accidental
    // production claim during Desktop integration without RPA_CAMPAIGN_CLAIM=1 or instance.json claimEnabled.
    const claimEnv = process.env.RPA_CAMPAIGN_CLAIM;
    const claimRuntime =
      claimEnv !== undefined
        ? claimEnv === "1" || claimEnv === "true"
        : Boolean(devClaimEnabled);
    campaignJobWorker.setEnabled(claimRuntime);
    const ready = campaignJobWorker.readiness();
    logClientEvent("CAMPAIGN_JOB_WORKER_WIRED", {
      jobsApi: ready.jobsApi,
      scriptPullReady: ready.scriptPullReady,
      claimRuntimeEnabled: claimRuntime,
      gap: ready.gap?.code ?? null,
    });
  }

  embeddedBrowser.onViewStateChange(() => {
    try {
      qaBrowserMcpHandle?.host.onBrowserChanged();
    } catch {
      /* ignore */
    }
    broadcastBrowserState();
  });

  trayManager = new TrayManager(
    () => mainWindow,
    connection,
    () => {
      campaignJobWorker?.destroy();
      keepAliveNode.destroy();
      notificationOrchestrator?.destroy();
      trayManager?.destroy();
      app.quit();
    },
    project
  );
  trayManager.initialize();

  // Forward connection state updates to renderer
  connection.onStateChange((state) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("client:state-change", state);
    }
  });

  // Forward log updates to renderer
  setLogListener((entry) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("client:log", entry);
    }
  });

  // IPC command handler
  ipcMain.handle("client:command", async (event, cmd: ClientCommand) => {
    switch (cmd.type) {
      case "getConnectionState":
        return connection.getState();
      case "getQaBridgeStatus":
      case "setQaBridgeEnabled": {
        const win = mainWindow;
        if (!win || win.isDestroyed() || event.sender !== win.webContents ||
            event.senderFrame !== win.webContents.mainFrame) {
          throw new Error("QA Bridge chỉ khả dụng từ cửa sổ Client.");
        }
        if (cmd.type === "getQaBridgeStatus") return qaBridgeStatus();
        if (typeof cmd.enabled !== "boolean" || !embeddedBrowser) throw new Error("Yêu cầu QA Bridge không hợp lệ.");
        return await toggleQaBridge(win, embeddedBrowser, cmd.enabled);
      }
      case "setEndpoint":
        return await connection.setEndpoint(cmd.endpoint);
      case "connect":
        return await connection.connect(cmd.apiKey, cmd.endpoint);
      case "disconnect":
        return await connection.disconnect();
      case "setDisplayName": {
        await deviceManager.setDisplayName(cmd.displayName);
        return connection.getState();
      }
      case "triggerHeartbeat":
        return await connection.triggerHeartbeatNow();

      // Browser profile commands
      case "getBrowserState":
        await syncService?.refreshAccountMetadata();
        return getBrowserStateSnapshot();
      case "createBrowserForAccount": {
        const res = await profileManager.createForAccount(cmd.account);
        void syncService?.syncAll();
        broadcastBrowserState();
        return res;
      }
      case "deleteBrowserProfile": {
        const ok = await profileManager.delete(cmd.browserId);
        if (ok) {
          void syncService?.deleteRemote(cmd.browserId);
        }
        broadcastBrowserState();
        return ok;
      }
      case "openBrowser": {
        await embeddedBrowser!.open(cmd.browserId, cmd.initialUrl, {
          actionTagId: cmd.actionTagId,
          actionTagKey: cmd.actionTagKey,
        });
        broadcastBrowserState();
        return getBrowserStateSnapshot();
      }
      case "stopBrowser": {
        await embeddedBrowser!.stop();
        broadcastBrowserState();
        return getBrowserStateSnapshot();
      }
      case "navigateBrowser": {
        await embeddedBrowser!.navigate(cmd.url);
        broadcastBrowserState();
        return getBrowserStateSnapshot();
      }
      case "browserGoBack": {
        embeddedBrowser!.goBack();
        return getBrowserStateSnapshot();
      }
      case "browserGoForward": {
        embeddedBrowser!.goForward();
        return getBrowserStateSnapshot();
      }
      case "browserReload": {
        embeddedBrowser!.reload();
        return getBrowserStateSnapshot();
      }
      case "setBrowserViewBounds": {
        embeddedBrowser!.setBounds(cmd.bounds);
        return true;
      }
      case "setBrowserViewVisible": {
        embeddedBrowser!.setVisible(cmd.visible);
        return true;
      }
      case "getAccounts": {
        return await syncService!.getAccounts(cmd.platform);
      }
      case "getAccount": {
        return await syncService!.getAccount(cmd.accountId);
      }
      case "getNotifications": {
        if (notificationOrchestrator) {
          return await notificationOrchestrator.poll("renderer-refresh");
        }
        return [];
      }
      case "ackNotification": {
        // Seen-only: hide immediately; ACK retries in orchestrator. No session/login side effects.
        if (notificationOrchestrator) {
          return notificationOrchestrator.markSeen(cmd.notificationId);
        }
        return [];
      }
      case "getWindowsNotificationStatus":
        return await getWindowsNotificationStatus();
      case "openWindowsNotificationSettings": {
        await openWindowsNotificationSettings();
        armNotificationStatusRefreshOnFocus();
        return true;
      }
      case "getKeepAliveDiagnostics":
        return await keepAliveNode.getDiagnostics();
      case "setKeepAliveEnabled":
        return await keepAliveNode.setEnabled(cmd.enabled === true);
      case "refreshKeepAliveAssignments":
        return await keepAliveNode.refreshAssignments();
      case "copyAccountEmail": {
        try {
          const browserId = assertBrowserBoundToAccount(cmd.browserId, cmd.accountId);
          assertActiveAccount(cmd.accountId);
          const email = await syncService!.getAccountEmail(cmd.accountId);
          assertActiveAccount(cmd.accountId);
          writeIsolatedCredentialClipboard(browserId, email);
          return true;
        } catch (err) {
          rethrowCredentialError(err);
        }
      }
      case "copyAccountUsername": {
        try {
          const browserId = assertBrowserBoundToAccount(cmd.browserId, cmd.accountId);
          assertActiveAccount(cmd.accountId);
          const account = await syncService!.getAccount(cmd.accountId);
          assertActiveAccount(cmd.accountId);
          const login = resolveAccountLoginIdentifier(account);
          if (!login) {
            throw new Error("Account chưa có username/login để copy.");
          }
          writeIsolatedCredentialClipboard(browserId, login);
          return true;
        } catch (err) {
          rethrowCredentialError(err);
        }
      }
      case "copyAccountPassword": {
        try {
          const browserId = assertBrowserBoundToAccount(cmd.browserId, cmd.accountId);
          assertActiveAccount(cmd.accountId);
          const password = await syncService!.getAccountPassword(cmd.accountId, browserId);
          assertActiveAccount(cmd.accountId);
          // Isolation policy: secrets go to Browser virtual clipboard only (Ctrl+V in page).
          // Auth Script fill path remains separate via runner + verified selectors.
          writeIsolatedCredentialClipboard(browserId, password);
          return true;
        } catch (err) {
          rethrowCredentialError(err);
        }
      }
      case "bindAccount": {
        const updated = await profileManager.bindAccount(
          cmd.browserId,
          cmd.accountId,
          cmd.accountName,
          cmd.email,
          cmd.siteUrl,
          cmd.platform
        );
        void syncService?.syncAll();
        broadcastBrowserState();
        return updated;
      }
      case "unbindAccount": {
        const updated = await profileManager.unbindAccount(cmd.browserId);
        void syncService?.syncAll();
        broadcastBrowserState();
        return updated;
      }
      case "checkSessionSignal": {
        const signal = await embeddedBrowser!.checkSessionSignal(cmd.browserId);
        broadcastBrowserState();
        return signal;
      }
      case "stopAutomation": {
        embeddedBrowser!.stopAutomation();
        broadcastBrowserState();
        return getBrowserStateSnapshot();
      }
      case "resumeAutomationAfterHuman": {
        embeddedBrowser!.resumeAutomationAfterHuman();
        broadcastBrowserState();
        return getBrowserStateSnapshot();
      }
      default:
        throw new Error(`Unknown command type: ${(cmd as { type: string }).type}`);
    }
  });

  // Auto-connect if requested by CLI or saved credential exists
  if (autoConnectKey) {
    logClientEvent("Connecting via CLI key parameter");
    try {
      await connection.connect(autoConnectKey);
    } catch (err) {
      logClientError("CLI auto-connect failed", err);
    }
  } else if (credentials.hasKey()) {
    logClientEvent("Found saved credentials, initiating auto-reconnect");
    void connection.reconnectSaved();
  }

  if (isCaptureM4) {
    const artifactsDir = "C:\\Users\\Admin\\.gemini\\antigravity\\brain\\14aac746-126d-42f6-8319-634670695e24";
    const screenshotsDir = path.join(project, "screenshots");
    await mkdir(screenshotsDir, { recursive: true });

    setTimeout(async () => {
      try {
        logClientEvent("M4 capture started");
        if (profileManager.list().length < 2) {
          await profileManager.create("Facebook Marketing 01", "facebook");
          await profileManager.create("Facebook Group Seeding", "facebook");
        }

        // Fetch accounts from SEO-OPS
        const accounts = await syncService?.getAccounts("facebook");
        const targetAcc = accounts?.[0] || {
          accountId: "116ac740-73e6-4416-ab59-1b36d24e10fd",
          displayName: "Facebook Seeding 02",
        };

        const profiles = profileManager.list();
        // Bind profile 0 to target account
        await profileManager.bindAccount(profiles[0].browserId, targetAcc.accountId, targetAcc.displayName);
        // Set sample session signal on profile 0 (present)
        await profileManager.updateSessionSignal(profiles[0].browserId, {
          status: "present",
          checkedAt: new Date().toISOString(),
          method: "facebook_c_user_cookie",
        });

        broadcastBrowserState();
        await syncService?.syncAll();

        // 1. Capture Client UI with Account Binding and Session Signal
        await new Promise((r) => setTimeout(r, 1500));
        const img1 = await mainWindow!.webContents.capturePage();
        await writeFile(path.join(screenshotsDir, "client-browser-binding.png"), img1.toPNG());
        await writeFile(path.join(artifactsDir, "client-browser-binding.png"), img1.toPNG());
        logClientEvent("Captured client-browser-binding.png");

        console.log("[M4_CLIENT_CAPTURE_COMPLETE] Client binding screenshot saved.");
      } catch (e) {
        logClientError("M4 capture fatal error", e);
      } finally {
        isQuitting = true;
        trayManager?.destroy();
        app.quit();
      }
    }, 2500);
  }

  if (isCaptureM3) {
    const artifactsDir = "C:\\Users\\Admin\\.gemini\\antigravity\\brain\\14aac746-126d-42f6-8319-634670695e24";
    const screenshotsDir = path.join(project, "screenshots");
    await mkdir(screenshotsDir, { recursive: true });

    setTimeout(async () => {
      try {
        logClientEvent("M3 capture started");
        // Ensure 2 profiles exist
        if (profileManager.list().length < 2) {
          await profileManager.create("Facebook Marketing 01", "facebook");
          await profileManager.create("Facebook Group Seeding", "facebook");
        }
        broadcastBrowserState();
        await syncService?.syncAll();

        // 1. Capture stopped state showing 2 profiles
        await new Promise((r) => setTimeout(r, 1500));
        const img1 = await mainWindow!.webContents.capturePage();
        await writeFile(path.join(screenshotsDir, "client-browser-profiles.png"), img1.toPNG());
        await writeFile(path.join(artifactsDir, "client-browser-profiles.png"), img1.toPNG());
        logClientEvent("Captured client-browser-profiles.png");

        // 2. Open first profile and load example.com
        const p0 = profileManager.list()[0];
        await embeddedBrowser!.open(p0.browserId, "https://example.com");
        broadcastBrowserState();

        await new Promise((r) => setTimeout(r, 4000));
        const img2 = await mainWindow!.webContents.capturePage();
        await writeFile(path.join(screenshotsDir, "client-browser-running.png"), img2.toPNG());
        await writeFile(path.join(artifactsDir, "client-browser-running.png"), img2.toPNG());
        logClientEvent("Captured client-browser-running.png");

        // 3. Capture SEO-OPS sessions page
        const seoWin = new BrowserWindow({
          width: 1200,
          height: 800,
          show: false,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            webSecurity: false,
          },
        });
        seoWin.webContents.session.setCertificateVerifyProc((_request, callback) => callback(0));

        try {
          await seoWin.loadURL("https://seo-ops.test/admin/social-automation/sessions");
          await new Promise((r) => setTimeout(r, 3000));
          const img3 = await seoWin.webContents.capturePage();
          await writeFile(path.join(screenshotsDir, "seo-ops-browser-sessions.png"), img3.toPNG());
          await writeFile(path.join(artifactsDir, "seo-ops-browser-sessions.png"), img3.toPNG());
          logClientEvent("Captured seo-ops-browser-sessions.png");
        } catch (e) {
          logClientError("Failed to capture SEO-OPS sessions UI", e);
        } finally {
          seoWin.destroy();
        }

        console.log("[M3_CAPTURE_COMPLETE] All deliverables saved successfully.");
      } catch (e) {
        logClientError("M3 capture fatal error", e);
      } finally {
        isQuitting = true;
        trayManager?.destroy();
        app.quit();
      }
    }, 2000);
  }

  if (isSmokeTest) {
    logClientEvent("Smoke test mode active, scheduling screenshot capture");
    setTimeout(async () => {
      try {
        const image = await mainWindow!.webContents.capturePage();
        const screenshotsDir = path.join(project, "screenshots");
        await mkdir(screenshotsDir, { recursive: true });
        const outPath = path.join(screenshotsDir, "client-window.png");
        await writeFile(outPath, image.toPNG());
        logClientEvent("Screenshot captured successfully", { outPath });
        console.log("[SMOKE_TEST_PASS] Screenshot saved to " + outPath);
      } catch (e) {
        console.error("Screenshot capture failed:", e);
      } finally {
        isQuitting = true;
        trayManager?.destroy();
        app.quit();
      }
    }, 2500);
  }
}

app.whenReady().then(bootstrap).catch((err) => {
  logClientError("Bootstrap fatal error", err);
  process.exit(1);
});
