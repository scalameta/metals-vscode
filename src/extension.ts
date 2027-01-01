import * as crypto from "crypto";
import * as path from "path";
import { ChildProcessPromise } from "promisify-child-process";
import {
  workspace,
  ExtensionContext,
  window,
  env,
  extensions,
  commands,
  CodeLensProvider,
  EventEmitter,
  StatusBarAlignment,
  ProgressLocation,
  IndentAction,
  languages,
  WebviewPanel,
  ViewColumn,
  OutputChannel,
  Uri,
  Range,
  DecorationRangeBehavior,
  DecorationOptions,
  Position,
  TextEditorDecorationType,
  TextEditor,
  TextEditorEdit,
  ConfigurationTarget,
  TextDocumentContentProvider,
  ProviderResult,
  Hover,
  TextDocument,
  tests as vscodeTextExplorer,
  debug,
  DebugSessionCustomEvent,
  ThemeColor,
  LogOutputChannel,
  NotebookDocument,
  NotebookEdit,
  WorkspaceEdit,
} from "vscode";
import {
  LanguageClient,
  LanguageClientOptions,
  RevealOutputChannelOn,
  ExecuteCommandRequest,
  CancellationToken,
} from "vscode-languageclient/node";
import { LazyProgress } from "./lazyProgress";
import * as fs from "fs";
import { startTreeView } from "./treeview";
import { BuildStatusCode, CompileResult } from "./types";
import * as scalaDebugger from "./debugger/scalaDebugger";
import { generateLaunchConfigFromMainClass } from "./debugger/generateLaunchConfig";
import { DecorationsRangesDidChange } from "./decorationProtocol";
import { clearTimeout } from "timers";
import { increaseIndentPattern } from "./indentPattern";
import { gotoLocation, WindowLocation } from "./goToLocation";
import { openSymbolSearch } from "./openSymbolSearch";
import {
  createFindInFilesTreeView,
  executeFindInFiles,
  startFindInFilesProvider,
} from "./findInFiles";
import * as ext from "./hoverExtension";
import { decodeAndShowFile, MetalsFileProvider } from "./metalsContentProvider";
import {
  JarFileSystemProvider,
  translateJarFsToJar,
  translateJarToJarFs,
} from "./jarFileSystemProvider";
import { registerMetalsClassFileCustomEditor } from "./classFileCustomEditor";
import {
  currentWorkspaceFolder,
  getJavaVersionFromConfig,
  getJavaVersionOverride,
  getTextDocumentPositionParams,
  getValueFromConfig,
  isExperimentalJarFileSystemEnabled,
  metalsDir,
} from "./util";
import { createTestManager } from "./testExplorer/testManager";
import { BuildTargetUpdate } from "./testExplorer/types";
import * as workbenchCommands from "./workbenchCommands";
import { getServerVersion } from "./getServerVersion";
import { getCoursierMirrorPath } from "./mirrors";
import { DoctorProvider } from "./doctor";
import { showReleaseNotes } from "./releaseNotesProvider";
import {
  openSettingsAction,
  USER_NOTIFICATION_EVENT,
  SCALA_LANGID,
} from "./consts";
import { ScalaCodeLensesParams } from "./debugger/types";
import { applyHCR, initializeHotCodeReplace } from "./debugger/hotCodeReplace";
import {
  MetalsTreeViewRevealType,
  MetalsTreeViews,
} from "./interfaces/TreeViewProtocol";
import { NotebookKernel } from "./interfaces/NotebookKernel";
import { JavaVersion } from "./getJavaHome";
import { setupCoursier } from "./setupCoursier";
import { getJavaOptions } from "./getJavaOptions";
import { getJavaConfig, JavaConfig } from "./getJavaConfig";
import { fetchMetals } from "./fetchMetals";
import { getCustomServerOptions, getServerOptions } from "./getServerOptions";
import { isSupportedLanguage } from "./isSupportedLanguage";
import { readRequiredVmOptions } from "./readRequiredVmOptions";
import {
  InitializationSettings,
  MetalsInitializationOptions,
} from "./interfaces/MetalsInitializationOptions";
import { ServerOptions } from "./interfaces/ServerOptions";
import { restartServer } from "./commands/restartServer";
import { ServerCommands } from "./interfaces/ServerCommands";
import { ClientCommands } from "./interfaces/ClientCommands";
import {
  ExecuteClientCommandType,
  MetalsDidFocusTypeType as MetalsDidFocusType,
  MetalsOpenWindowParams,
} from "./interfaces/Extensions";
import { TestUIKind } from "./interfaces/TestUI";
import { MetalsStatusType } from "./interfaces/MetalsStatus";
import {
  DebugDiscoveryParams,
  RunType,
} from "./interfaces/DebugDiscoveryParams";
import {
  MetalsInputBoxHandle,
  MetalsInputBoxType,
} from "./interfaces/MetalsInputBox";
import { MetalsQuickPickType } from "./interfaces/MetalsQuickPick";
import { MetalsReadClipboardType } from "./interfaces/MetalsReadClipboard";
import { MetalsSlowTaskType } from "./interfaces/MetalsSlowTask";
import { downloadProgress } from "./downloadProgress";
import { detectLaunchConfigurationChanges } from "./detectLaunchConfigurationChanges";
import { registerCopyPasteHooks } from "./metalsCopyPaste";
import { buildDocumentSelector } from "./documentSelector";
import { jvmOptionPattern } from "./jvmOptionsPattern";

const outputChannel = window.createOutputChannel("Metals", { log: true });

let treeViews: MetalsTreeViews | undefined;
let currentClient: LanguageClient | undefined;

/** Machine-scoped directory for tracking VS Code instances that have Metals (Bloop) running. */
let bloopInstancesDir: string | undefined;
/** This window's instance id; used in deactivate to remove our marker and detect last instance. */
let currentBloopInstanceId: string | undefined;

// Inline needs to be first to be shown always first
const inlineDecorationType: TextEditorDecorationType =
  window.createTextEditorDecorationType({
    rangeBehavior: DecorationRangeBehavior.OpenOpen,
  });

const decorationType: TextEditorDecorationType =
  window.createTextEditorDecorationType({
    isWholeLine: true,
    rangeBehavior: DecorationRangeBehavior.OpenClosed,
  });

const config = workspace.getConfiguration("metals");

export interface MetalsApi {
  currentLanguageClient(): LanguageClient | undefined;
}

const BLOOP_INSTANCES_DIR_NAME = "bloop-instances";

export async function activate(context: ExtensionContext): Promise<MetalsApi> {
  bloopInstancesDir = path.join(
    context.globalStorageUri.fsPath,
    BLOOP_INSTANCES_DIR_NAME,
  );
  // Register copy and paste hooks for Scala files
  registerCopyPasteHooks(context, () => currentClient);
  const serverVersion = getServerVersion(config, context);
  detectConfigurationChanges();
  configureSettingsDefaults();
  registerDebugEventListener(context);
  migrateOldSettings();

  await window.withProgress(
    {
      location: ProgressLocation.Window,
      title: `Starting Metals server...`,
      cancellable: false,
    },
    async () => {
      commands.executeCommand("setContext", "metals:enabled", true);
      try {
        const javaVersion = getJavaVersionFromConfig() || "17";
        const forceCoursierJar =
          config.get<boolean>("forceCoursierJar") ?? false;
        await fetchAndLaunchMetals(
          context,
          serverVersion,
          javaVersion,
          forceCoursierJar,
        );
      } catch (err) {
        outputChannel.appendLine(`${err}`);
        window.showErrorMessage(`${err}`);
      }
    },
  );

  const disableReleaseNotes =
    config.get<boolean>("disableReleaseNotes") ?? false;
  if (!disableReleaseNotes) {
    await showReleaseNotes(
      "onExtensionStart",
      context,
      serverVersion,
      outputChannel,
    );
  }

  return {
    currentLanguageClient: () => currentClient,
  };
}

function migrateOldSettings(): void {
  const inferredTypeSetting = "showInferredType";
  const oldStringProperty =
    config.inspect<string>(inferredTypeSetting)?.workspaceValue;
  const inferredType =
    oldStringProperty === "true" || oldStringProperty === "minimal";
  const typeParameters = oldStringProperty === "true";
  const implicitArgsSetting = "showImplicitArguments";
  const implicitArgs = config.get<boolean>(implicitArgsSetting) ?? false;
  const implicitConvSetting = "showImplicitConversionsAndClasses";
  const implicitConversions = config.get<boolean>(implicitConvSetting) ?? false;
  [inferredTypeSetting, implicitArgsSetting, implicitConvSetting].forEach(
    (setting) =>
      config.update(setting, undefined, ConfigurationTarget.Workspace),
  );
  type SettingTuple = [string, boolean];
  const settings: SettingTuple[] = [
    ["inferredTypes", inferredType],
    ["typeParameters", typeParameters],
    ["implicitArguments", implicitArgs],
    ["implicitConversions", implicitConversions],
  ];
  settings.forEach(([key, enabled]: SettingTuple) => {
    const newKey = `inlayHints.${key}.enable`;
    if (enabled) {
      config.update(newKey, true, ConfigurationTarget.Workspace);
    }
  });
}
const BLOOP_DISCONNECT_TIMEOUT_MS = 5000;

/**
 * Register this window as an instance that has Metals (and possibly Bloop) running.
 * Call once when the language client is set (machine-scoped: one Bloop per user).
 */
function registerBloopInstance(): void {
  const shutdownBloop =
    workspace
      .getConfiguration("metals")
      .get<boolean>("shutdownBloopOnEditorClose") ?? false;
  if (!shutdownBloop || !bloopInstancesDir || currentBloopInstanceId) {
    return;
  }
  pruneStaleBloopInstances();
  try {
    if (!fs.existsSync(bloopInstancesDir)) {
      fs.mkdirSync(bloopInstancesDir, { recursive: true });
    }
    currentBloopInstanceId = crypto.randomBytes(16).toString("hex");
    const markerPath = path.join(bloopInstancesDir, currentBloopInstanceId);
    fs.writeFileSync(markerPath, process.pid.toString(), "utf8");
  } catch {
    currentBloopInstanceId = undefined;
  }
}

/**
 * Prune stale marker files from crashed VS Code instances.
 * @returns the number of remaining instance markers.
 */
function pruneStaleBloopInstances(): number {
  if (!bloopInstancesDir || !fs.existsSync(bloopInstancesDir)) {
    return 0;
  }
  try {
    const files = fs.readdirSync(bloopInstancesDir);
    for (const file of files) {
      const markerPath = path.join(bloopInstancesDir, file);
      if (file === currentBloopInstanceId) {
        continue;
      }
      let pidStr = "unknown";
      try {
        pidStr = fs.readFileSync(markerPath, "utf8").trim();
        const pid = Number(pidStr);
        if (isNaN(pid) || pid <= 0) {
          fs.unlinkSync(markerPath);
        } else {
          // process.kill(pid, 0) tests the existence of the process and throws an error if it does not exist
          process.kill(pid, 0);
        }
      } catch (err: unknown) {
        const code =
          err instanceof Error
            ? (err as NodeJS.ErrnoException).code
            : undefined;
        // ESRCH means the process does not exist
        // EACCES or EPERM means the process exists but we lack permission to query it (e.g., system process on Windows)
        if (
          code === "ESRCH" ||
          code === "ENOENT" ||
          code === "EACCES" ||
          code === "EPERM"
        ) {
          try {
            if (fs.existsSync(markerPath)) {
              fs.unlinkSync(markerPath);
            }
          } catch (unlinkErr) {
            outputChannel.appendLine(
              `Metals: Failed to remove stale Bloop instance marker ${markerPath}: ${unlinkErr}`,
            );
          }
        } else {
          outputChannel.appendLine(
            `Metals: Error checking Bloop instance process ${pidStr}: ${err}`,
          );
        }
      }
    }
    return fs.readdirSync(bloopInstancesDir).length;
  } catch (err) {
    outputChannel.appendLine(
      `Metals: Failed to prune stale Bloop instances: ${err}`,
    );
    return 0;
  }
}

/**
 * Remove this window's instance marker and return true if no other instances remain.
 * Only then should we shut down Bloop (last editor closed).
 */
function unregisterBloopInstanceAndCheckIfLast(): boolean {
  if (!bloopInstancesDir || !currentBloopInstanceId) {
    return false;
  }
  const markerPath = path.join(bloopInstancesDir, currentBloopInstanceId);
  try {
    if (fs.existsSync(markerPath)) {
      fs.unlinkSync(markerPath);
    }
    currentBloopInstanceId = undefined;
    const remainingCount = pruneStaleBloopInstances();
    return remainingCount === 0;
  } catch {
    currentBloopInstanceId = undefined;
    return false;
  }
}

export function deactivate(): Thenable<void> | undefined {
  const client = currentClient;
  if (!client) {
    return undefined;
  }
  const shutdownBloop =
    workspace
      .getConfiguration("metals")
      .get<boolean>("shutdownBloopOnEditorClose") ?? false;

  const isLastInstance = unregisterBloopInstanceAndCheckIfLast();

  if (!shutdownBloop || !isLastInstance) {
    return client.stop();
  }

  let timerId: NodeJS.Timeout | undefined;
  const timeout = (ms: number) =>
    new Promise<never>((_, reject) => {
      timerId = setTimeout(() => reject(new Error("timeout")), ms);
    });

  const disconnectAndShutdown = client.sendRequest(ExecuteCommandRequest.type, {
    command: ServerCommands.BuildDisconnectAndShutdown,
  });

  return Promise.race([
    disconnectAndShutdown,
    timeout(BLOOP_DISCONNECT_TIMEOUT_MS),
  ])
    .catch(() => {
      outputChannel.appendLine(
        "Metals: build-disconnect-and-shutdown timed out or failed during shutdown.",
      );
    })
    .finally(() => {
      if (timerId) {
        clearTimeout(timerId);
      }
      return client.stop();
    });
}

function debugInformation(
  serverVersion: string,
  serverProperties: string[],
  javaConfig: JavaConfig,
) {
  return `  Metals version: ${serverVersion}  
  Server properties: ${serverProperties} 
  Java configuration: 
    - coursier: ${javaConfig.coursier}
    - coursier mirror: ${javaConfig.coursierMirrorFilePath}
    - extra environment: ${JSON.stringify(javaConfig.extraEnv ?? {})}
    - java options: ${javaConfig.javaOptions}
    - java path: ${javaConfig.javaPath}
    `;
}

function getConfiguredServerOptions(): ServerOptions | undefined {
  const command = config.get<string>("customServerLauncher")?.trim();
  if (!command) {
    return undefined;
  }

  return getCustomServerOptions(command);
}

async function fetchAndLaunchMetals(
  context: ExtensionContext,
  serverVersion: string,
  javaVersion: JavaVersion,
  forceCoursierJar = false,
) {
  const configuredServerOptions = getConfiguredServerOptions();
  if (configuredServerOptions) {
    outputChannel.appendLine("Using custom Metals server launcher.");
    return launchMetalsWithServerOptions(
      outputChannel,
      context,
      configuredServerOptions,
      serverVersion,
    );
  }

  outputChannel.appendLine(`Metals version: ${serverVersion}`);

  /* eslint-disable @typescript-eslint/no-non-null-assertion */
  const serverProperties = config.get<string[]>("serverProperties")!;
  const customRepositories = config.get<string[]>("customRepositories")!;
  /* eslint-enable @typescript-eslint/no-non-null-assertion */

  const coursierMirror = getCoursierMirrorPath(config);

  const metalsDirPath = metalsDir(ConfigurationTarget.Global);
  const workspaceRoot = workspace.workspaceFolders
    ? workspace.workspaceFolders[0]?.uri.fsPath
    : undefined;
  if (!fs.existsSync(metalsDirPath)) {
    fs.mkdirSync(metalsDirPath);
  }

  const { coursier, javaHome } = await setupCoursier(
    javaVersion,
    getJavaVersionOverride(),
    metalsDirPath,
    context.extensionPath,
    outputChannel,
    forceCoursierJar,
    serverProperties.concat(getJavaOptions(workspaceRoot)),
  );

  const canRetryWithJar =
    javaHome && !coursier.endsWith(".jar") && !forceCoursierJar;

  function retry(error: any): Promise<any> {
    if (canRetryWithJar) {
      outputChannel.appendLine(
        "Trying again with the embedded coursier. This might take longer.",
      );
      return fetchAndLaunchMetals(context, serverVersion, javaVersion, true);
    } else {
      return Promise.reject(error);
    }
  }

  const javaConfig = getJavaConfig({
    workspaceRoot,
    javaHome,
    coursier,
    customRepositories,
    coursierMirrorFilePath: coursierMirror,
  });

  /**
   * GraalVM for JDK 17-20 prints additional warnings that breaks things.
   * Looks like JDK on Window is also affected.
   */
  const skipZGC =
    (+javaConfig.javaHome.version < 21 &&
      (javaConfig.javaHome.description.indexOf("GraalVM") > -1 ||
        process.platform == "win32")) ||
    process.platform.endsWith("bsd");

  const jvmPattern = jvmOptionPattern;

  let filteredServerProperties = serverProperties
    .map((arg) => arg.trim())
    .filter((arg) => arg !== "" && jvmPattern.test(arg));
  if (skipZGC) {
    filteredServerProperties = serverProperties.filter(function (prop) {
      return prop.indexOf("UseZGC") === -1;
    });
  }

  const fetchProcess = fetchMetals({
    serverVersion,
    serverProperties: filteredServerProperties,
    javaConfig,
    outputChannel,
  });

  const title = `Downloading Metals v${serverVersion}`;
  return fetchProcess
    .then((childProcess) => {
      return trackDownloadProgress(title, outputChannel, childProcess.promise);
    })
    .then(
      (classpath) => {
        return launchMetals(
          outputChannel,
          context,
          classpath,
          filteredServerProperties,
          javaConfig,
          serverVersion,
        ).catch((reason): Promise<any> => {
          outputChannel.appendLine(
            "Launching Metals failed with the following:",
          );
          outputChannel.appendLine(reason.message);
          outputChannel.appendLine(
            debugInformation(
              serverVersion,
              filteredServerProperties,
              javaConfig,
            ),
          );
          return retry(reason);
        });
      },
      (reason) => {
        if (reason instanceof Error) {
          outputChannel.appendLine(
            "Downloading Metals failed with the following:",
          );
          outputChannel.appendLine(reason.message);
          outputChannel.appendLine(
            debugInformation(
              serverVersion,
              filteredServerProperties,
              javaConfig,
            ),
          );
        }
        if (canRetryWithJar) {
          return retry(reason);
        } else {
          const msg = (() => {
            const proxy =
              `See https://scalameta.org/metals/docs/editors/vscode/#http-proxy for instructions ` +
              `if you are using an HTTP proxy.`;
            if (process.env.FLATPAK_SANDBOX_DIR) {
              return (
                `Failed to download Metals. It seems you are running Visual Studio Code inside the ` +
                `Flatpak sandbox, which is known to interfere with the download of Metals. ` +
                `Please, try running Visual Studio Code without Flatpak.`
              );
            } else {
              return (
                `Failed to download Metals, make sure you have an internet connection, ` +
                `the Metals version '${serverVersion}'. ` +
                proxy
              );
            }
          })();
          outputChannel.show();
          window.showErrorMessage(msg, openSettingsAction).then((choice) => {
            if (choice === openSettingsAction) {
              commands.executeCommand(workbenchCommands.openSettings);
            }
          });
        }
      },
    );
}

async function launchMetals(
  outputChannel: OutputChannel,
  context: ExtensionContext,
  metalsClasspath: string,
  serverProperties: string[],
  javaConfig: JavaConfig,
  serverVersion: string,
) {
  // Read required VM options from the Metals JAR (META-INF/metals-required-vm-options.txt)
  const requiredVmOptions = await readRequiredVmOptions(metalsClasspath);
  if (requiredVmOptions.length > 0) {
    outputChannel.appendLine(
      `Using required VM options from Metals JAR: ${requiredVmOptions.join(" ")}`,
    );
  }

  const allClientExtensions = new Set<string>(["kilocode.kilo-code"]);

  const activeClientExtensions = extensions.all
    .map((e) => e.id)
    .filter((e) => allClientExtensions.has(e));

  const serverOptions = getServerOptions(
    metalsClasspath,
    serverProperties,
    "vscode",
    javaConfig,
    requiredVmOptions,
    activeClientExtensions,
  );

  return launchMetalsWithServerOptions(
    outputChannel,
    context,
    serverOptions,
    serverVersion,
  );
}

async function launchMetalsWithServerOptions(
  outputChannel: OutputChannel,
  context: ExtensionContext,
  serverOptions: ServerOptions,
  serverVersion: string,
) {
  // Make editing Scala docstrings slightly nicer.
  enableScaladocIndentation();

  const commandArgs = [
    serverOptions.run.command,
    ...(serverOptions.run.args || []),
  ];
  const isDebugLogging = (serverOptions.run.args || []).some((arg) =>
    arg.includes("-Dmetals.loglevel=debug"),
  );

  if (isDebugLogging) {
    outputChannel.appendLine(
      `Launching Metals with command: ${commandArgs.join(" ")}`,
    );
  }

  const initializationSettings =
    config.get<InitializationSettings>("initializationSettings") ?? {};

  const initializationOptions: MetalsInitializationOptions = {
    compilerOptions: {
      completionCommand: "editor.action.triggerSuggest",
      overrideDefFormat: "unicode",
      parameterHintsCommand: "editor.action.triggerParameterHints",
    },
    copyWorksheetOutputProvider: true,
    decorationProvider: true,
    inlineDecorationProvider: true,
    debuggingProvider: true,
    runProvider: true,
    doctorProvider: "html",
    didFocusProvider: true,
    executeClientCommandProvider: true,
    globSyntax: "vscode",
    icons: "vscode",
    inputBoxProvider: true,
    isVirtualDocumentSupported: true,
    openFilesOnRenameProvider: true,
    openNewWindowProvider: true,
    quickPickProvider: true,
    readClipboardProvider: true,
    slowTaskProvider: true,
    statusBarProvider: "on",
    treeViewProvider: true,
    testExplorerProvider: true,
    commandInHtmlFormat: "vscode",
    doctorVisibilityProvider: true,
    bspStatusBarProvider: "on",
    moduleStatusBarProvider: "on",
    ...initializationSettings,
  };

  const protobufLsp = config.get<boolean>("protobufLsp") ?? true;
  const jarFileSystemEnabled = isExperimentalJarFileSystemEnabled();

  const clientOptions: LanguageClientOptions = {
    documentSelector: buildDocumentSelector({
      protobuf: protobufLsp,
      prototext: protobufLsp,
      jarFileSystem: jarFileSystemEnabled,
    }),
    synchronize: {
      configurationSection: "metals",
    },
    revealOutputChannelOn: RevealOutputChannelOn.Never,
    outputChannel: outputChannel as LogOutputChannel,
    initializationOptions,
    middleware: {
      provideHover: hoverLinksMiddlewareHook,
    },
    markdown: {
      isTrusted: true,
    },
    diagnosticCollectionName: "Metals",
  };

  if (jarFileSystemEnabled) {
    clientOptions.uriConverters = {
      code2Protocol: (uri: Uri) => translateJarFsToJar(uri),
      protocol2Code: (uriString: string) => {
        const uri = Uri.parse(uriString);
        if (uri.scheme === "jar") {
          return translateJarToJarFs(uri, uriString);
        }
        return uri;
      },
    };
  }

  function hoverLinksMiddlewareHook(
    document: TextDocument,
    position: Position,
    token: CancellationToken,
  ): ProviderResult<Hover> {
    const editor = window.activeTextEditor;
    const pos = client.code2ProtocolConverter.asPosition(position);
    const range = editor?.selection?.contains(position)
      ? client.code2ProtocolConverter.asRange(editor.selection)
      : undefined;
    return client
      .sendRequest(
        ext.hover,
        {
          textDocument:
            client.code2ProtocolConverter.asTextDocumentIdentifier(document),
          position: pos,
          range: range,
        },
        token,
      )
      .then(
        (result) => {
          return client.protocol2CodeConverter.asHover(result);
        },
        () => {
          return Promise.resolve(null);
        },
      );
  }

  const client = new LanguageClient(
    "metals",
    "Metals",
    serverOptions,
    clientOptions,
  );

  currentClient = client;
  function registerCommand(
    command: string,
    callback: (...args: any[]) => unknown,
  ) {
    context.subscriptions.push(commands.registerCommand(command, callback));
  }

  function registerTextEditorCommand(
    command: string,
    callback: (
      textEditor: TextEditor,
      edit: TextEditorEdit,
      ...args: any[]
    ) => unknown,
  ) {
    context.subscriptions.push(
      commands.registerTextEditorCommand(command, callback),
    );
  }

  function registerTextDocumentContentProvider(
    scheme: string,
    provider: TextDocumentContentProvider,
  ) {
    context.subscriptions.push(
      workspace.registerTextDocumentContentProvider(scheme, provider),
    );
  }

  const metalsFileProvider = new MetalsFileProvider(client);

  registerTextDocumentContentProvider("metalsDecode", metalsFileProvider);
  registerTextDocumentContentProvider("jar", metalsFileProvider);

  if (jarFileSystemEnabled) {
    const jarFsProvider = new JarFileSystemProvider();
    context.subscriptions.push(
      workspace.registerFileSystemProvider("jar-fs", jarFsProvider, {
        isReadonly: true,
        isCaseSensitive: true,
      }),
    );
  }

  registerMetalsClassFileCustomEditor(context, client, metalsFileProvider);

  registerCommand("metals.show-cfr", async (uri: Uri) => {
    await decodeAndShowFile(client, metalsFileProvider, uri, "cfr");
  });

  registerCommand("metals.show-javap-verbose", async (uri: Uri) => {
    await decodeAndShowFile(client, metalsFileProvider, uri, "javap-verbose");
  });

  registerCommand("metals.show-javap", async (uri: Uri) => {
    await decodeAndShowFile(client, metalsFileProvider, uri, "javap");
  });

  registerCommand("metals.show-semanticdb-compact", async (uri: Uri) => {
    await decodeAndShowFile(
      client,
      metalsFileProvider,
      uri,
      "semanticdb-compact",
    );
  });

  registerCommand("metals.show-semanticdb-detailed", async (uri: Uri) => {
    await decodeAndShowFile(
      client,
      metalsFileProvider,
      uri,
      "semanticdb-detailed",
    );
  });

  registerCommand("metals.show-semanticdb-proto", async (uri: Uri) => {
    await decodeAndShowFile(
      client,
      metalsFileProvider,
      uri,
      "semanticdb-proto",
    );
  });

  registerCommand("metals.show-tasty", async (uri: Uri) => {
    await decodeAndShowFile(client, metalsFileProvider, uri, "tasty-decoded");
  });

  registerCommand(
    "metals.restart-server",
    restartServer(
      // NOTE(gabro): this is due to mismatching versions of vscode-languageserver-protocol
      // which are not trivial to fix, currently
      client,
      window,
    ),
  );

  registerCommand(
    "metals.show-release-notes",
    async () =>
      await showReleaseNotes(
        "onUserDemand",
        context,
        serverVersion,
        outputChannel,
      ),
  );

  return client.start().then(
    () => {
      registerBloopInstance();
      const doctorProvider = new DoctorProvider(client, context);
      let stacktrace: WebviewPanel | undefined;

      function getStacktracePanel(): WebviewPanel {
        if (!stacktrace) {
          stacktrace = window.createWebviewPanel(
            "metals-stacktrace",
            "Analyze Stacktrace",
            ViewColumn.Beside,
            { enableCommandUris: true },
          );
          stacktrace.iconPath = {
            light: Uri.file(
              path.join(context.extensionPath, "icons", "exception-light.svg"),
            ),
            dark: Uri.file(
              path.join(context.extensionPath, "icons", "exception-dark.svg"),
            ),
          };
          context.subscriptions.push(stacktrace);
          stacktrace.onDidDispose(() => {
            stacktrace = undefined;
          });
        }
        stacktrace.reveal();
        return stacktrace;
      }

      [
        ServerCommands.BuildImport,
        ServerCommands.BuildRestart,
        ServerCommands.BuildConnect,
        ServerCommands.BuildDisconnect,
        ServerCommands.GenerateBspConfig,
        ServerCommands.BspSwitch,
        ServerCommands.SourcesScan,
        ServerCommands.CascadeCompile,
        ServerCommands.CleanCompile,
        ServerCommands.CompileTarget,
        ServerCommands.CancelCompilation,
        ServerCommands.ScalaCliStart,
        ServerCommands.ScalaCliStop,
        ServerCommands.ZipReports,
        ServerCommands.ResetWorkspace,
        "open-new-github-issue",
      ].forEach((command) => {
        registerCommand("metals." + command, async () =>
          client.sendRequest(ExecuteCommandRequest.type, {
            command: command,
          }),
        );
      });

      registerCommand(`metals.${ServerCommands.DoctorRun}`, async () => {
        await doctorProvider.runDoctor();
      });

      function displayBuildTarget(target: string): void {
        const workspaceRoots = workspace.workspaceFolders;
        if (workspaceRoots && workspaceRoots.length > 0) {
          const uriStr = `metalsDecode:file:///${workspaceRoots[0].name}/${target}.metals-buildtarget`;
          const uri = Uri.parse(uriStr);
          workspace
            .openTextDocument(uri)
            .then((textDocument) => window.showTextDocument(textDocument));
        }
      }

      registerCommand(`metals.target-info-display`, async (...args: any[]) => {
        if (args.length > 0) {
          // get build target name from treeview uri of the form "projects:file:/root/metals/.mtags/?id=mtags3!/_root_/"
          const treeViewUri = args[0] as string;
          const query = treeViewUri.split("/?id=");
          if (query.length > 1) {
            const buildTarget = query[1].split("!");
            if (buildTarget.length > 0) {
              displayBuildTarget(buildTarget[0]);
            }
          }
        } else {
          // pick from list of targets
          const targets = await client.sendRequest(ExecuteCommandRequest.type, {
            command: ServerCommands.ListBuildTargets,
          });
          const picked = await window.showQuickPick(targets);
          if (picked) {
            displayBuildTarget(picked);
          }
        }
      });

      const isJupyterFile = (notebook: NotebookDocument) =>
        notebook.notebookType === "jupyter-notebook" &&
        notebook.uri.scheme === "file";

      // The Jupyter extension only creates a controller for a local
      // kernelspec once the user picks it, so it can't be selected
      // programmatically. Its kernelspec picker does recommend the one named
      // in the notebook's `metadata.kernelspec`, though, so set that and open
      // the picker.
      const proposeKernel = async (
        notebook: NotebookDocument,
        kernel: NotebookKernel,
      ) => {
        const selectManually = () =>
          window.showInformationMessage(
            `Select the '${kernel.displayName}' kernel with "Select Kernel" in the notebook toolbar to run this notebook.`,
          );
        const metadata = notebook.metadata.metadata ?? {};
        if (metadata.kernelspec?.name !== kernel.kernelId) {
          const edit = new WorkspaceEdit();
          edit.set(notebook.uri, [
            NotebookEdit.updateNotebookMetadata({
              ...notebook.metadata,
              metadata: {
                ...metadata,
                kernelspec: {
                  name: kernel.kernelId,
                  display_name: kernel.displayName,
                  language: "scala",
                },
              },
            }),
          ]);
          if (!(await workspace.applyEdit(edit))) {
            selectManually();
            return;
          }
        }
        try {
          await commands.executeCommand(
            "jupyter.kernel.selectLocalKernelSpec",
            notebook,
          );
        } catch (e) {
          outputChannel.appendLine(
            `Could not open the Jupyter kernel picker: ${e}`,
          );
          selectManually();
        }
      };

      // Jupyter only scans kernelspecs on startup, so a freshly installed
      // kernel can't be picked until the window reloads. Notebooks waiting
      // for that are kept in workspace state, which survives the reload.
      const pendingPickKey = "metals.notebookKernelPickPending";
      const pendingPicks = () =>
        context.workspaceState.get<string[]>(pendingPickKey, []);
      const setPickPending = (notebook: NotebookDocument, pending: boolean) => {
        const uri = notebook.uri.toString();
        const others = pendingPicks().filter((u) => u !== uri);
        return context.workspaceState.update(
          pendingPickKey,
          pending ? [...others, uri] : others,
        );
      };
      context.workspaceState.update(
        pendingPickKey,
        pendingPicks().filter((u) => fs.existsSync(Uri.parse(u).fsPath)),
      );
      // Installed in this window, so not visible to Jupyter before a reload.
      const installedThisWindow = new Set<string>();

      const offerReload = async (kernel: NotebookKernel) => {
        const reload = "Reload Window";
        const choice = await window.showInformationMessage(
          `Installed or updated Jupyter kernel '${kernel.displayName}'. Reload the window so Jupyter can find it.`,
          reload,
        );
        if (choice === reload) {
          await commands.executeCommand("workbench.action.reloadWindow");
        }
      };

      // Resolves to the installed kernel, or null if there is none.
      const ensureKernel = async (
        notebook: NotebookDocument,
        fromCommand: boolean,
      ): Promise<NotebookKernel | null> => {
        const uri = notebook.uri.toString();
        const kernel: NotebookKernel | null = await client.sendRequest(
          ExecuteCommandRequest.type,
          {
            command: ServerCommands.NotebookInstallKernel,
            arguments: [{ uri, askBeforeInstall: !fromCommand }],
          },
        );
        if (!kernel) {
          await setPickPending(notebook, false);
        } else if (kernel.newlyInstalled) {
          installedThisWindow.add(uri);
          await setPickPending(notebook, true);
          await offerReload(kernel);
        } else if (installedThisWindow.has(uri)) {
          if (fromCommand) {
            await offerReload(kernel);
          }
        } else if (fromCommand || pendingPicks().includes(uri)) {
          await setPickPending(notebook, false);
          await proposeKernel(notebook, kernel);
        }
        return kernel;
      };

      registerCommand(
        `metals.${ServerCommands.NotebookInstallKernel}`,
        async () => {
          const notebook = window.activeNotebookEditor?.notebook;
          if (!notebook || !isJupyterFile(notebook)) {
            window.showErrorMessage(
              "Open a Jupyter notebook (.ipynb) to install a kernel for it.",
            );
            return;
          }
          await ensureKernel(notebook, true);
        },
      );

      // Declined or failed in this session, so reopening doesn't ask again.
      const declinedNotebooks = new Set<string>();
      const inProgressNotebooks = new Set<string>();
      // Checked in this window, so editing their cells doesn't check again.
      const checkedNotebooks = new Set<string>();
      const maybeProposeKernelInstall = async (notebook: NotebookDocument) => {
        const uri = notebook.uri.toString();
        if (
          !isJupyterFile(notebook) ||
          declinedNotebooks.has(uri) ||
          inProgressNotebooks.has(uri) ||
          !notebook
            .getCells()
            .some((cell) => cell.document.languageId === "scala")
        ) {
          return;
        }
        checkedNotebooks.add(uri);
        inProgressNotebooks.add(uri);
        try {
          if (!(await ensureKernel(notebook, false))) {
            declinedNotebooks.add(uri);
          }
        } catch (e) {
          outputChannel.appendLine(
            `Could not install a Jupyter kernel for ${uri}: ${e}`,
          );
          declinedNotebooks.add(uri);
        } finally {
          inProgressNotebooks.delete(uri);
        }
      };
      // Notebooks restored with the window open before this listener exists.
      workspace.notebookDocuments.forEach(maybeProposeKernelInstall);
      context.subscriptions.push(
        workspace.onDidOpenNotebookDocument(maybeProposeKernelInstall),
        // A notebook opened without Scala cells may gain one later.
        workspace.onDidChangeNotebookDocument(({ notebook }) => {
          if (!checkedNotebooks.has(notebook.uri.toString())) {
            maybeProposeKernelInstall(notebook);
          }
        }),
      );

      let channelOpen = false;

      registerCommand(ClientCommands.FocusDiagnostics, () =>
        commands.executeCommand(workbenchCommands.focusDiagnostics),
      );

      registerCommand(ClientCommands.RunDoctor, async () => {
        await doctorProvider.runDoctor();
      });

      registerCommand(ClientCommands.BuildConnect, () => {
        commands.executeCommand(ServerCommands.BuildConnect);
      });

      registerCommand(ClientCommands.ToggleLogs, () => {
        if (channelOpen) {
          client.outputChannel.hide();
          channelOpen = false;
        } else {
          client.outputChannel.show(true);
          channelOpen = true;
        }
      });

      registerCommand(
        ClientCommands.StartDebugSession,
        (param: ScalaCodeLensesParams) => {
          generateLaunchConfigFromMainClass(param);
          scalaDebugger.start(false, param).then(
            (wasStarted) => {
              if (!wasStarted) {
                window.showErrorMessage("Debug session not started");
              }
            },
            (reason) => {
              if (reason instanceof Error) {
                window.showErrorMessage(reason.message);
              }
            },
          );
        },
      );

      registerCommand(
        ClientCommands.StartRunSession,
        async (param: ScalaCodeLensesParams) => {
          generateLaunchConfigFromMainClass(param);
          await commands.executeCommand("workbench.action.files.save");
          const compileResult: CompileResult | null | undefined =
            await commands.executeCommand(
              ServerCommands.CompileTarget,
              param.targets[0],
            );
          switch (compileResult?.statusCode) {
            case BuildStatusCode.Ok:
              scalaDebugger.start(true, param).then(
                (wasStarted) => {
                  if (!wasStarted) {
                    window.showErrorMessage("Run session not started");
                  }
                },
                (reason) => {
                  if (reason instanceof Error) {
                    window.showErrorMessage(reason.message);
                  }
                },
              );
              break;
            case BuildStatusCode.Error:
              window
                .showErrorMessage(
                  "Cannot execute code lens due to compilation errors.",
                  { modal: true },
                  "View Problems",
                )
                .then((action) => {
                  if (action === "View Problems") {
                    commands.executeCommand("workbench.action.problems.focus");
                  }
                });
              break;
            case BuildStatusCode.Cancelled:
              window.showErrorMessage(
                "Cannot run code lens. Build was cancelled.",
                { modal: true },
              );
              break;
            default:
            // server emits error in this case
          }
        },
      );

      registerCommand(`metals.open-metals-log`, async () => {
        commands.executeCommand(ServerCommands.GotoLog);
      });

      // should be the compilation of a currently opened file
      // but some race conditions may apply
      const compilationDoneEmitter = new EventEmitter<void>();

      const codeLensRefresher: CodeLensProvider = {
        onDidChangeCodeLenses: compilationDoneEmitter.event,
        provideCodeLenses: () => undefined,
      };

      languages.registerCodeLensProvider(
        { scheme: "file", language: "scala" },
        codeLensRefresher,
      );
      languages.registerCodeLensProvider(
        { scheme: "jar", language: "scala" },
        codeLensRefresher,
      );
      if (jarFileSystemEnabled) {
        languages.registerCodeLensProvider(
          { scheme: "jar-fs", language: "scala" },
          codeLensRefresher,
        );
      }

      const getTestUI = () =>
        getValueFromConfig<TestUIKind>(
          config,
          "testUserInterface",
          "Test Explorer",
        );

      const getTestEnvVars = () => {
        const envVars = getValueFromConfig<Record<string, string>>(
          config,
          "testEnvironmentVariables",
          {},
        );
        return envVars;
      };

      // vscodeTextExplorer can be undefined e.g. for eclipse theia,
      // see https://github.com/scalameta/metals-vscode/discussions/1244
      const istTestManagerDisabled =
        !vscodeTextExplorer || getTestUI() === "Code Lenses";
      const testManager = createTestManager(
        client,
        istTestManagerDisabled,
        getTestEnvVars,
      );

      const disableTestExplorer = workspace.onDidChangeConfiguration(() => {
        const testUI = getTestUI();
        if (testUI === "Code Lenses") {
          testManager.disable();
        } else {
          testManager.enable();
        }
      });

      context.subscriptions.push(disableTestExplorer);
      context.subscriptions.push(testManager.testController);

      // Handle the metals/executeClientCommand extension notification.
      const executeClientCommandDisposable = client.onNotification(
        ExecuteClientCommandType,
        (params) => {
          switch (params.command) {
            case ClientCommands.GotoLocation: {
              const location = params.arguments?.[0] as WindowLocation;
              commands.executeCommand(
                `metals.${ClientCommands.GotoLocation}`,
                location,
                metalsFileProvider,
              );
              break;
            }
            case ClientCommands.RefreshModel:
              compilationDoneEmitter.fire();
              break;
            case ClientCommands.OpenFolder: {
              const openWindowParams = params
                .arguments?.[0] as MetalsOpenWindowParams;
              if (openWindowParams) {
                commands.executeCommand(
                  "vscode.openFolder",
                  Uri.parse(openWindowParams.uri),
                  openWindowParams.openNewWindow,
                );
              }
              break;
            }
            case "metals-show-stacktrace": {
              const html = params.arguments && params.arguments[0];
              if (typeof html === "string") {
                const panel = getStacktracePanel();
                panel.webview.html = html;
              }
              break;
            }
            case ClientCommands.RunDoctor:
            case ClientCommands.ReloadDoctor:
              doctorProvider.reloadOrRefreshDoctor(params);
              break;
            case ClientCommands.FocusDiagnostics:
              commands.executeCommand(ClientCommands.FocusDiagnostics);
              break;
            case "metals-update-test-explorer": {
              const updates: BuildTargetUpdate[] = params.arguments || [];
              testManager.updateTestExplorer(updates);
              break;
            }
            case ClientCommands.BuildConnect: {
              commands.executeCommand(ServerCommands.BuildConnect);
              break;
            }
            default:
              outputChannel.appendLine(`unknown command: ${params.command}`);
          }
        },
      );

      context.subscriptions.push(executeClientCommandDisposable);
      // The server updates the client with a brief text message about what
      // it is currently doing, for example "Compiling..".
      const metalsItem = window.createStatusBarItem(
        StatusBarAlignment.Right,
        100,
      );
      const bspItem = window.createStatusBarItem(StatusBarAlignment.Right, 100);
      const moduleItem = window.createStatusBarItem(
        StatusBarAlignment.Right,
        100,
      );
      metalsItem.command = ClientCommands.ToggleLogs;
      metalsItem.hide();
      bspItem.hide();
      const metalsStatusDisposable = client.onNotification(
        MetalsStatusType,
        (params) => {
          const item =
            params.statusType === "bsp"
              ? bspItem
              : params.statusType === "module"
                ? moduleItem
                : metalsItem;
          item.text = params.text;
          if (params.show) {
            item.show();
          } else if (params.hide) {
            item.hide();
          }

          const commandTooltip = params.commandTooltip
            ? "\nPress to " + params.commandTooltip.toLowerCase()
            : "";

          item.tooltip = params.tooltip
            ? params.tooltip + commandTooltip
            : undefined;

          if (params.level == "error") {
            item.backgroundColor = new ThemeColor(
              "statusBarItem.errorBackground",
            );
          } else if (params.level == "warn") {
            item.backgroundColor = new ThemeColor(
              "statusBarItem.warningBackground",
            );
          } else {
            item.backgroundColor = undefined;
          }

          item.command = params.metalsCommand || params.command;
        },
      );
      context.subscriptions.push(metalsStatusDisposable);

      registerTextEditorCommand(`metals.run-current-file`, (editor) => {
        const args: DebugDiscoveryParams = {
          path: editor.document.uri.toString(true),
          runType: RunType.RunOrTestFile,
          buildTarget: undefined,
          mainClass: undefined,
          args: undefined,
          jvmOptions: undefined,
          env: undefined,
          envFile: undefined,
        };
        scalaDebugger.startDiscovery(true, args).then((wasStarted) => {
          if (!wasStarted) {
            window.showErrorMessage("Debug session not started");
          }
        });
      });

      registerTextEditorCommand(`metals.test-current-target`, (editor) => {
        const args: DebugDiscoveryParams = {
          path: editor.document.uri.toString(true),
          runType: RunType.TestTarget,
          buildTarget: undefined,
          mainClass: undefined,
          args: undefined,
          jvmOptions: undefined,
          env: undefined,
          envFile: undefined,
        };
        scalaDebugger.startDiscovery(true, args).then((wasStarted) => {
          if (!wasStarted) {
            window.showErrorMessage("Debug session not started");
          }
        });
      });

      registerTextEditorCommand(`metals.run-closest`, (editor) => {
        const position = editor.selection.active;
        const args: DebugDiscoveryParams = {
          path: editor.document.uri.toString(true),
          runType: RunType.RunClosest,
          buildTarget: undefined,
          mainClass: undefined,
          args: undefined,
          jvmOptions: undefined,
          env: undefined,
          envFile: undefined,
          position: { line: position.line, character: position.character },
        };
        scalaDebugger.startDiscovery(true, args).then((wasStarted) => {
          if (!wasStarted) {
            window.showErrorMessage("Debug session not started");
          }
        });
      });

      registerTextEditorCommand(
        `metals.${ServerCommands.GotoSuperMethod}`,
        (editor) => {
          client.sendRequest(ExecuteCommandRequest.type, {
            command: ServerCommands.GotoSuperMethod,
            arguments: [getTextDocumentPositionParams(editor)],
          });
        },
      );

      registerTextEditorCommand(`metals.scalafix-run`, (editor) => {
        client.sendRequest(ExecuteCommandRequest.type, {
          command: "scalafix-run",
          arguments: [getTextDocumentPositionParams(editor)],
        });
      });

      registerTextEditorCommand(`metals.scalafix-run-only`, (editor) => {
        client.sendRequest(ExecuteCommandRequest.type, {
          command: "scalafix-run-only",
          arguments: [
            {
              textDocumentPositionParams: getTextDocumentPositionParams(editor),
            },
          ],
        });
      });

      registerTextEditorCommand(
        `metals.${ServerCommands.SuperMethodHierarchy}`,
        (editor) => {
          client.sendRequest(ExecuteCommandRequest.type, {
            command: ServerCommands.SuperMethodHierarchy,
            arguments: [getTextDocumentPositionParams(editor)],
          });
        },
      );

      registerCommand(`metals.${ServerCommands.AnalyzeStacktrace}`, () => {
        env.clipboard.readText().then((clip) => {
          if (clip.trim().length < 1) {
            window.showInformationMessage(
              "Clipboard appears to be empty, copy stacktrace to clipboard and retry this command",
            );
          } else {
            client.sendRequest(ExecuteCommandRequest.type, {
              command: "analyze-stacktrace",
              arguments: [clip],
            });
          }
        });
      });

      registerTextEditorCommand(
        `metals.${ServerCommands.CopyWorksheetOutput}`,
        (editor) => {
          const uri = editor.document.uri;
          if (uri.toString().endsWith("worksheet.sc")) {
            client
              .sendRequest(ExecuteCommandRequest.type, {
                command: ServerCommands.CopyWorksheetOutput,
                arguments: [uri.toString()],
              })
              .then((result) => {
                window.showInformationMessage(result);
                if (result.value) {
                  env.clipboard.writeText(result.value);
                  window.showInformationMessage(
                    "Copied worksheet evaluation to clipboard.",
                  );
                }
              });
          } else {
            window.showWarningMessage(
              "You must be in a worksheet to use this feature.",
            );
          }
        },
      );

      registerTextEditorCommand(
        `metals.${ServerCommands.CopyFQN}`,
        (editor) => {
          client
            .sendRequest(ExecuteCommandRequest.type, {
              command: ServerCommands.CopyFQN,
              arguments: [getTextDocumentPositionParams(editor)],
            })
            .then((result) => {
              if (result.value) {
                env.clipboard.writeText(result.value);
                window.showInformationMessage(
                  `Copied fully qualified name of the symbol to clipboard: ${result.value}`,
                );
              }
            });
        },
      );

      registerCommand(`metals.${ServerCommands.ResetChoice}`, (args = []) => {
        client.sendRequest(ExecuteCommandRequest.type, {
          command: ServerCommands.ResetChoice,
          arguments: args,
        });
      });

      registerCommand(`metals.reset-notifications`, (args = []) => {
        client.sendRequest(ExecuteCommandRequest.type, {
          command: "reset-notifications",
          arguments: args,
        });
      });

      registerCommand(`metals.${ServerCommands.Goto}`, (args) => {
        client.sendRequest(ExecuteCommandRequest.type, {
          command: ServerCommands.Goto,
          arguments: args,
        });
      });

      registerCommand(
        `metals.${ClientCommands.GotoLocation}`,
        (location: WindowLocation) => {
          if (location) {
            gotoLocation(location, metalsFileProvider);
          }
        },
      );

      registerCommand("metals.reveal-active-file", () => {
        if (treeViews) {
          const editor = window.visibleTextEditors.find((e) =>
            isSupportedLanguage(e.document.languageId),
          );
          if (editor) {
            const params = getTextDocumentPositionParams(editor);
            return window.withProgress(
              {
                location: ProgressLocation.Window,
                title: "Metals: Reveal Active File in Side Bar",
              },
              (progress) => {
                return client
                  .sendRequest(MetalsTreeViewRevealType, params)
                  .then((result) => {
                    progress.report({ increment: 100 });
                    if (treeViews) {
                      treeViews.reveal(result);
                    }
                  });
              },
            );
          }
        } else {
          window.showErrorMessage(
            "This version of Metals does not support tree views.",
          );
        }
      });

      registerCommand(ClientCommands.EchoCommand, (arg: string) => {
        client.sendRequest(ExecuteCommandRequest.type, {
          command: arg,
        });
      });

      registerCommand("metals.toggle-implicit-parameters", () => {
        toggleInlayHintsSetting("implicitArguments");
      });

      registerCommand("metals.toggle-implicit-conversions-and-classes", () => {
        toggleInlayHintsSetting("implicitConversions");
      });

      registerCommand("metals.toggle-x-ray-mode", () => {
        toggleInlayHintsSetting("hintsXRayMode");
      });

      registerCommand("metals.toggle-show-inferred-type", () => {
        toggleInlayHintsSetting("inferredTypes");
      });

      registerCommand("metals.toggle-type-parameters", () => {
        toggleInlayHintsSetting("typeParameters");
      });

      registerCommand("metals.toggle-hints-in-pattern-match", () => {
        toggleInlayHintsSetting("hintsInPatternMatch");
      });

      registerCommand("metals.toggle-named-parameters", () => {
        toggleInlayHintsSetting("namedParameters");
      });

      registerCommand("metals.toggle-by-name-parameters", () => {
        toggleInlayHintsSetting("byNameParameters");
      });

      registerCommand(
        `metals.${ServerCommands.NewScalaFile}`,
        async (directory: Uri) => {
          return client.sendRequest(ExecuteCommandRequest.type, {
            command: ServerCommands.NewScalaFile,
            arguments: [directory?.toString()],
          });
        },
      );

      registerCommand(
        `metals.${ServerCommands.NewJavaFile}`,
        async (directory: Uri) => {
          return client.sendRequest(ExecuteCommandRequest.type, {
            command: ServerCommands.NewJavaFile,
            arguments: [directory?.toString()],
          });
        },
      );

      const findInFilesProvider = startFindInFilesProvider(context);
      const findInFilesView = createFindInFilesTreeView(
        findInFilesProvider,
        context,
      );

      registerCommand(`metals.find-text-in-dependency-jars`, async () =>
        executeFindInFiles(
          client,
          findInFilesProvider,
          findInFilesView,
          metalsFileProvider,
          outputChannel,
        ),
      );

      registerCommand(`metals.new-scala-worksheet`, async () => {
        const sendRequest = (args: Array<string | undefined>) => {
          return client.sendRequest(ExecuteCommandRequest.type, {
            command: ServerCommands.NewScalaFile,
            arguments: args,
          });
        };
        const currentUri = window.activeTextEditor?.document.uri;
        if (currentUri != null) {
          const parentUri = path.dirname(currentUri.toString());
          const name = path.basename(parentUri);
          const parentPath = Uri.parse(parentUri).fsPath;
          const fullPath = path.join(parentPath, `${name}.worksheet.sc`);
          if (fs.existsSync(fullPath)) {
            window.showWarningMessage(
              `A worksheet ${name}.worksheet.sc already exists, opening it instead`,
            );
            return workspace
              .openTextDocument(fullPath)
              .then((textDocument) => window.showTextDocument(textDocument));
          } else {
            return sendRequest([parentUri, name, "scala-worksheet"]);
          }
        } else {
          return sendRequest([undefined, undefined, "scala-worksheet"]);
        }
      });

      registerCommand(`metals.${ServerCommands.NewScalaProject}`, async () => {
        return client.sendRequest(ExecuteCommandRequest.type, {
          command: ServerCommands.NewScalaProject,
        });
      });

      const workspaceUri = currentWorkspaceFolder()?.uri;
      // NOTE: we offer a custom symbol search command to work around the limitations of the built-in one, see https://github.com/microsoft/vscode/issues/98125 for more details.
      registerCommand(`metals.symbol-search`, () =>
        openSymbolSearch(client, metalsFileProvider, workspaceUri),
      );

      window.onDidChangeActiveTextEditor((editor) => {
        if (editor && isSupportedLanguage(editor.document.languageId)) {
          client.sendNotification(
            MetalsDidFocusType,
            // The server doesn't know the client-only jar-fs scheme
            translateJarFsToJar(editor.document.uri),
          );
        }
      });

      client.onRequest(MetalsInputBoxType, (options, requestToken) => {
        return window
          .showInputBox(options, requestToken)
          .then(MetalsInputBoxHandle);
      });

      client.onRequest(MetalsQuickPickType, (params, requestToken) => {
        return window
          .showQuickPick(params.items, params, requestToken)
          .then((result) => {
            if (result === undefined) {
              return { cancelled: true };
            } else {
              return { itemId: result.id };
            }
          });
      });

      client.onRequest(MetalsReadClipboardType, async () => {
        try {
          const text = await env.clipboard.readText();
          return { value: text ?? null };
        } catch {
          return { value: null };
        }
      });

      // Long running tasks such as "import project" trigger start a progress
      // bar with a "cancel" button.
      client.onRequest(MetalsSlowTaskType, (params, requestToken) => {
        return new Promise((requestResolve) => {
          const showLogs = ` ([show logs](command:${ClientCommands.ToggleLogs} "Show Metals logs"))`;

          // Wait a bit before showing the progress notification
          const waitTime = 2;
          const delay = Math.max(0, waitTime - (params.secondsElapsed || 0));
          const timeout = setTimeout(() => {
            window.withProgress(
              {
                location: ProgressLocation.Notification,
                title: params.message + showLogs,
                cancellable: true,
              },
              (progress, progressToken) => {
                // Update total running time every second.
                let seconds = params.secondsElapsed || waitTime;
                progress.report({
                  message: readableSeconds(seconds),
                });
                const interval = setInterval(() => {
                  seconds += 1;
                  progress.report({
                    message: readableSeconds(seconds),
                  });
                }, 1000);

                // Hide logs and clean up resources on completion.
                function onComplete() {
                  clearInterval(interval);
                }

                // Client triggered cancelation from the progress notification.
                progressToken.onCancellationRequested(() => {
                  onComplete();
                  requestResolve({ cancel: true });
                });

                return new Promise((progressResolve) => {
                  // Server completed long running task.
                  requestToken.onCancellationRequested(() => {
                    onComplete();
                    progress.report({ increment: 100 });
                    setTimeout(() => progressResolve(undefined), 1000);
                  });
                });
              },
            );
          }, delay * 1000);

          // do not show the notification at all if the task already completed
          requestToken.onCancellationRequested(() => {
            clearTimeout(timeout);
          });
        });
      });
      // NOTE(olafur): `require("./package.json")` should work in theory but it
      // seems to read a stale version of package.json when I try it.
      const packageJson = JSON.parse(
        fs.readFileSync(
          path.join(context.extensionPath, "package.json"),
          "utf8",
        ),
      );
      const viewIds = packageJson.contributes.views["metals-explorer"].map(
        (view: { id: string }) => view.id,
      );
      treeViews = startTreeView(client, outputChannel, context, viewIds);
      context.subscriptions.concat(treeViews.disposables);
      scalaDebugger.initialize(outputChannel).forEach((disposable) => {
        context.subscriptions.push(disposable);
      });
      const decorationsRangesDidChangeDispoasable = client.onNotification(
        DecorationsRangesDidChange.type,
        (params) => {
          const editors = window.visibleTextEditors;
          const path = Uri.parse(params.uri).toString();
          const workheetEditors = editors.filter(
            (editor) => editor.document.uri.toString() == path,
          );
          if (workheetEditors.length > 0) {
            const options = params.options.map<DecorationOptions>((o) => {
              return {
                range: new Range(
                  new Position(o.range.start.line, o.range.start.character),
                  new Position(o.range.end.line, o.range.end.character),
                ),
                hoverMessage: o.hoverMessage?.value,
                renderOptions: o.renderOptions,
              };
            });
            workheetEditors.forEach((editor) => {
              if (params.isInline) {
                editor.setDecorations(inlineDecorationType, options);
              } else {
                editor.setDecorations(decorationType, options);
              }
            });
          } else {
            outputChannel.appendLine(
              `Ignoring decorations for non-active document '${params.uri}'.`,
            );
          }
        },
      );
      context.subscriptions.push(decorationsRangesDidChangeDispoasable);
      registerCommand("metals.debug.hotCodeReplace", () => {
        applyHCR();
      });
      initializeHotCodeReplace();
    },
    (reason) => {
      if (reason instanceof Error) {
        outputChannel.appendLine("Could not launch Metals Language Server:");
        outputChannel.appendLine(reason.message);
      }
    },
  );
}

function trackDownloadProgress(
  title: string,
  output: OutputChannel,
  download: ChildProcessPromise,
): Promise<string> {
  const progress = new LazyProgress();
  return downloadProgress({
    download,
    onError: (stdout) =>
      stdout.forEach((buffer) => output.append(buffer.toString())),
    onProgress: (msg) => {
      output.appendLine(msg);
      progress.startOrContinue(title, output, download);
    },
  });
}

function readableSeconds(totalSeconds: number): string {
  const minutes = (totalSeconds / 60) | 0;
  const seconds = totalSeconds % 60;
  if (minutes > 0) {
    if (seconds === 0) {
      return `${minutes}m`;
    } else {
      return `${minutes}m${seconds}s`;
    }
  } else {
    return `${seconds}s`;
  }
}

function enableScaladocIndentation() {
  // Adapted from:
  // https://github.com/Microsoft/vscode/blob/9d611d4dfd5a4a101b5201b8c9e21af97f06e7a7/extensions/typescript/src/typescriptMain.ts#L186
  languages.setLanguageConfiguration("scala", {
    indentationRules: {
      // ^(.*\*/)?\s*\}.*$
      decreaseIndentPattern: /^(.*\*\/)?\s*\}.*$/,
      // ^.*\{[^}"']*$
      increaseIndentPattern: /^.*\{[^}"']*$/,
    },
    wordPattern:
      /(-?\d*\.\d\w*)|([^\`\~\!\@\#\%\^\&\*\(\)\-\=\+\[\{\]\}\\\|\;\:\'\"\,\.\<\>\/\?\s]+)/g,
    onEnterRules: [
      {
        // e.g. /** | */
        beforeText: /^\s*\/\*\*(?!\/)([^\*]|\*(?!\/))*$/,
        afterText: /^\s*\*\/$/,
        action: {
          indentAction: IndentAction.IndentOutdent,
          appendText: " * ",
        },
      },
      {
        // indent in places with optional braces
        beforeText: increaseIndentPattern(),
        action: { indentAction: IndentAction.Indent },
      },
      {
        // e.g. /** ...|
        beforeText: /^\s*\/\*\*(?!\/)([^\*]|\*(?!\/))*$/,
        action: { indentAction: IndentAction.None, appendText: " * " },
      },
      {
        // e.g.  * ...| Javadoc style
        beforeText: /^(\t|(\ \ ))*\ \*(\ ([^\*]|\*(?!\/))*)?$/,
        action: { indentAction: IndentAction.None, appendText: "* " },
      },
      {
        // e.g.  * ...| Scaladoc style
        beforeText: /^(\t|(\ \ ))*\*(\ ([^\*]|\*(?!\/))*)?$/,
        action: { indentAction: IndentAction.None, appendText: "* " },
      },
      {
        // e.g.  */|
        beforeText: /^(\t|(\ \ ))*\ \*\/\s*$/,
        action: { indentAction: IndentAction.None, removeText: 1 },
      },
      {
        // e.g.  *-----*/|
        beforeText: /^(\t|(\ \ ))*\ \*[^/]*\*\/\s*$/,
        action: { indentAction: IndentAction.None, removeText: 1 },
      },
      {
        // stop vscode from indenting automatically to last known indentation
        beforeText: /^\s*$/,
        /* we still want {} to be nicely split with two new lines into
         *{
         *  |
         *}
         */
        afterText: /[^\]\}\)]+/,
        action: { indentAction: IndentAction.None },
      },
    ],
  });
}

function detectConfigurationChanges() {
  detectLaunchConfigurationChanges(
    workspace,
    ({ message, reloadWindowChoice, dismissChoice }) =>
      window
        .showInformationMessage(message, reloadWindowChoice, dismissChoice)
        .then((choice) => {
          if (choice === reloadWindowChoice) {
            commands.executeCommand(workbenchCommands.reloadWindow);
          }
        }),
  );
}

// NOTE(gabro): we would normally use the `configurationDefaults` contribution point in the
// extension manifest but that's currently limited to language-scoped settings in VSCode.
// We use this method to set global configuration settings such as `files.watcherExclude`.
function configureSettingsDefaults() {
  function updateFileConfig(
    configKey: string,
    propertyKey: string,
    newValues: Record<string, boolean>,
    configurationTarget:
      ConfigurationTarget.Global | ConfigurationTarget.Workspace,
  ) {
    const config = workspace.getConfiguration(configKey);
    const configProperty = config.inspect<Record<string, boolean>>(propertyKey);
    const currentValues = ((): Record<string, boolean> => {
      switch (configurationTarget) {
        case ConfigurationTarget.Global:
          return configProperty?.globalValue ?? {};
        case ConfigurationTarget.Workspace:
          return configProperty?.workspaceValue ?? {};
      }
    })();
    delete currentValues["**/.bloop"];
    delete currentValues["**/.metals"];
    delete currentValues["**/.metals/**"];
    delete currentValues["**/target"];
    config.update(
      propertyKey,
      { ...currentValues, ...newValues },
      configurationTarget,
    );
  }
  updateFileConfig(
    "files",
    "watcherExclude",
    {
      "**/.bloop/**": true,
      "**/.metals/**/*.{java,scala}": true,
    },
    ConfigurationTarget.Global,
  );
  updateFileConfig(
    "files",
    "watcherExclude",
    {
      "**/target/**": true,
    },
    ConfigurationTarget.Workspace,
  );
}

function toggleInlayHintsSetting(setting: string) {
  const config = workspace.getConfiguration("metals.inlayHints");
  const configProperty = config.inspect<boolean>(`${setting}.enable`);
  const currentValues = configProperty?.workspaceValue ?? false;
  config.update(
    `${setting}.enable`,
    !currentValues,
    ConfigurationTarget.Workspace,
  );
}

function registerDebugEventListener(context: ExtensionContext) {
  context.subscriptions.push(
    debug.onDidReceiveDebugSessionCustomEvent((customEvent) => {
      if (
        customEvent.session.type !== SCALA_LANGID &&
        customEvent.event === USER_NOTIFICATION_EVENT
      ) {
        handleUserNotification(customEvent);
      }
    }),
  );
}

function handleUserNotification(customEvent: DebugSessionCustomEvent) {
  if (customEvent.body.notificationType === "ERROR") {
    window.showErrorMessage(customEvent.body.message);
  } else if (customEvent.body.notificationType === "WARNING") {
    window.showWarningMessage(customEvent.body.message);
  } else {
    window.showInformationMessage(customEvent.body.message);
  }
}
