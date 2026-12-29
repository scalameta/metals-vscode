import {
  FileSystemProvider,
  FileType,
  FileStat,
  Uri,
  Event,
  EventEmitter,
  Disposable,
  FileChangeEvent,
  FileSystemError,
} from "vscode";
import * as yauzl from "yauzl";
import * as fs from "fs";

/**
 * Entry in a JAR directory listing
 */
interface JarEntry {
  name: string;
  type: FileType;
  size: number;
}

/**
 * Parsed components of a jar: URI
 */
interface JarUriComponents {
  jarPath: string;
  internalPath: string;
}

/**
 * Global registry mapping jar-fs URIs back to original jar: URIs.
 * This is populated by translateJarToJarFs and used by JarFileSystemProvider.
 *
 * Keys are the full document jar-fs URI (exact round-trip) and a query-free
 * JAR-root URI (`jar-fs:/name.jar` → `jar:file://...jar!/`) used to resolve
 * parent and sibling paths.
 */
const jarFsToJarUri = new Map<string, string>();

/**
 * Reconstruct a jar: URI from a filesystem JAR path and internal entry path.
 * Uses the Uri API so spaces and other encoded archive-path characters survive.
 */
function toJarUriString(jarPath: string, internalPath: string): string {
  return Uri.from({
    scheme: "jar",
    path: `${Uri.file(jarPath).toString()}!/${internalPath}`,
  }).toString(true);
}

/**
 * Query-free jar-fs root key, e.g. jar-fs:/scala-library-2.13.12.jar
 */
function toJarFsRootKey(jarName: string): string {
  return Uri.from({
    scheme: "jar-fs",
    path: `/${jarName}`,
  }).toString();
}

/**
 * Look up the registered JAR root for a jar-fs URI and the internal path
 * relative to that root. Works for query-free parent and sibling URIs.
 */
function lookupJarFsRoot(
  uri: Uri,
): { jarRootUri: string; internalPath: string } | undefined {
  const pathParts = uri.path.split("/").filter((p) => p);
  if (pathParts.length < 1) {
    return undefined;
  }
  const jarRootUri = jarFsToJarUri.get(toJarFsRootKey(pathParts[0]));
  if (!jarRootUri) {
    return undefined;
  }
  return {
    jarRootUri,
    internalPath: pathParts.slice(1).join("/"),
  };
}

/**
 * Translates a jar-fs: URI back to the original jar: URI for sending to Metals.
 * Returns the original URI string if no translation is found or if not a jar-fs URI.
 */
export function translateJarFsToJar(uri: Uri): string {
  if (uri.scheme !== "jar-fs") {
    return uri.toString();
  }

  const uriString = uri.toString();

  // Direct lookup in the registry preserves the original serialized jar URI
  const directMatch = jarFsToJarUri.get(uriString);
  if (directMatch) {
    return directMatch;
  }

  // Reconstruct from query parameter (self-contained URI, e.g. after restart)
  if (uri.query) {
    const params = new URLSearchParams(uri.query);
    const jarPath = params.get("jarPath");
    if (jarPath) {
      // Path format: /jarName.jar/internal/path
      const pathParts = uri.path.split("/").filter((p) => p);
      const internalPath = pathParts.slice(1).join("/");
      return toJarUriString(jarPath, internalPath);
    }
  }

  // Query-free parent/sibling: resolve internalPath relative to the JAR root
  const fromRoot = lookupJarFsRoot(uri);
  if (fromRoot) {
    const separatorIndex = fromRoot.jarRootUri.indexOf("!/");
    if (separatorIndex !== -1) {
      return (
        fromRoot.jarRootUri.substring(0, separatorIndex + 2) +
        fromRoot.internalPath
      );
    }
  }

  return uriString;
}

/**
 * FileSystemProvider implementation for browsing JAR dependency sources.
 *
 * This provider enables proper file path breadcrumbs and enhanced navigation
 * for dependency sources by implementing VS Code's FileSystemProvider interface.
 *
 * URI scheme: jar-fs:/artifact-name-1.0.0.jar/com/example/MyClass.scala
 *
 * The provider reads JAR files directly using the yauzl library, without
 * requiring server-side support.
 *
 * Caching is implemented for all operations since JAR contents don't change.
 */
export class JarFileSystemProvider implements FileSystemProvider {
  private _onDidChangeFile = new EventEmitter<FileChangeEvent[]>();
  readonly onDidChangeFile: Event<FileChangeEvent[]> =
    this._onDidChangeFile.event;

  private statCache = new Map<string, FileStat>();
  private dirCache = new Map<string, [string, FileType][]>();
  private contentCache = new Map<string, Uint8Array>();
  private jarEntriesCache = new Map<string, Map<string, JarEntry>>();

  /**
   * Get file/directory metadata.
   * Results are cached since JAR contents don't change.
   */
  async stat(uri: Uri): Promise<FileStat> {
    const key = uri.toString();

    const cached = this.statCache.get(key);
    if (cached) {
      return cached;
    }

    const components = this.resolveJarComponents(uri);
    if (!components) {
      throw FileSystemError.FileNotFound(uri);
    }

    const entries = await this.getJarEntries(components.jarPath);
    const entry = entries.get(components.internalPath);

    if (!entry) {
      if (components.internalPath === "" || components.internalPath === "/") {
        const stat: FileStat = {
          type: FileType.Directory,
          ctime: 0,
          mtime: 0,
          size: 0,
        };
        this.statCache.set(key, stat);
        return stat;
      }
      throw FileSystemError.FileNotFound(uri);
    }

    const stat: FileStat = {
      type: entry.type,
      ctime: 0,
      mtime: 0,
      size: entry.size,
    };

    this.statCache.set(key, stat);
    return stat;
  }

  /**
   * List directory contents.
   * This enables breadcrumb dropdowns for navigating package hierarchies.
   * Results are cached since JAR contents don't change.
   */
  async readDirectory(uri: Uri): Promise<[string, FileType][]> {
    const key = uri.toString();

    const cached = this.dirCache.get(key);
    if (cached) {
      return cached;
    }

    const components = this.resolveJarComponents(uri);
    if (!components) {
      throw FileSystemError.FileNotFound(uri);
    }

    const entries = await this.getJarEntries(components.jarPath);
    const dirPath = components.internalPath.endsWith("/")
      ? components.internalPath
      : components.internalPath + "/";
    const normalizedDirPath = dirPath === "/" ? "" : dirPath;

    const result: [string, FileType][] = [];
    const seen = new Set<string>();

    for (const [entryPath, entry] of entries) {
      if (!entryPath.startsWith(normalizedDirPath)) {
        continue;
      }

      const relativePath = entryPath.substring(normalizedDirPath.length);
      if (!relativePath || relativePath.startsWith("/")) {
        continue;
      }

      const slashIndex = relativePath.indexOf("/");
      if (slashIndex === -1) {
        if (!seen.has(relativePath)) {
          seen.add(relativePath);
          result.push([relativePath, entry.type]);
        }
      } else {
        const dirName = relativePath.substring(0, slashIndex);
        if (!seen.has(dirName)) {
          seen.add(dirName);
          result.push([dirName, FileType.Directory]);
        }
      }
    }

    this.dirCache.set(key, result);
    return result;
  }

  /**
   * Read file content directly from the JAR.
   * Results are cached since JAR contents don't change.
   */
  async readFile(uri: Uri): Promise<Uint8Array> {
    const key = uri.toString();

    const cached = this.contentCache.get(key);
    if (cached) {
      return cached;
    }

    const components = this.resolveJarComponents(uri);
    if (!components) {
      throw FileSystemError.FileNotFound(uri);
    }

    const jarUri = translateJarFsToJar(uri);
    const content = await this.readJarEntry(
      components.jarPath,
      components.internalPath,
    );
    this.contentCache.set(key, content);
    jarFsToJarUri.set(key, jarUri);
    return content;
  }

  /**
   * Watch for file changes - no-op since JAR contents are read-only.
   */
  watch(): Disposable {
    return { dispose: () => {} };
  }

  /**
   * Clear all caches. Call when JARs may have changed (e.g., after build import).
   */
  clearCache(): void {
    this.statCache.clear();
    this.dirCache.clear();
    this.contentCache.clear();
    this.jarEntriesCache.clear();
  }

  createDirectory(): void {
    throw FileSystemError.NoPermissions("JAR filesystem is read-only");
  }

  writeFile(): void {
    throw FileSystemError.NoPermissions("JAR filesystem is read-only");
  }

  delete(): void {
    throw FileSystemError.NoPermissions("JAR filesystem is read-only");
  }

  rename(): void {
    throw FileSystemError.NoPermissions("JAR filesystem is read-only");
  }

  /**
   * Resolve a jar-fs URI to its JAR file path and internal path components.
   */
  private resolveJarComponents(uri: Uri): JarUriComponents | undefined {
    const components = this.resolveRawJarComponents(uri);
    return (
      components && {
        jarPath: toFileSystemPath(components.jarPath),
        internalPath: components.internalPath,
      }
    );
  }

  private resolveRawJarComponents(uri: Uri): JarUriComponents | undefined {
    // First, try to extract from query parameter (self-contained URI)
    const fromQuery = this.parseJarFsUriFromQuery(uri);
    if (fromQuery) {
      return fromQuery;
    }

    // Fall back to registry lookup
    const originalJarUri = jarFsToJarUri.get(uri.toString());
    if (originalJarUri) {
      return parseJarUri(originalJarUri);
    }

    // Try to find from path matching
    return this.parseJarFsUriFromPath(uri);
  }

  /**
   * Parse jar-fs URI components from the query parameter.
   * URI format: jar-fs:/jarName.jar/internal/path?jarPath=%2Fpath%2Fto%2FjarName.jar
   */
  private parseJarFsUriFromQuery(uri: Uri): JarUriComponents | undefined {
    if (!uri.query) {
      return undefined;
    }

    const params = new URLSearchParams(uri.query);
    const jarPath = params.get("jarPath");
    if (!jarPath) {
      return undefined;
    }

    // Path format: /jarName.jar/internal/path
    // We need to extract the internal path (everything after the JAR name)
    const pathParts = uri.path.split("/").filter((p) => p);
    if (pathParts.length < 1) {
      return undefined;
    }

    // First part is the JAR name, rest is the internal path
    const internalPath = pathParts.slice(1).join("/");

    return { jarPath, internalPath };
  }

  /**
   * Resolve a query-free jar-fs URI from the registered JAR-root mapping.
   * internalPath is the remainder after the JAR name, so parent and sibling
   * paths resolve correctly.
   */
  private parseJarFsUriFromPath(uri: Uri): JarUriComponents | undefined {
    const fromRoot = lookupJarFsRoot(uri);
    if (!fromRoot) {
      return undefined;
    }

    const components = parseJarUri(fromRoot.jarRootUri);
    if (!components) {
      return undefined;
    }

    return {
      jarPath: components.jarPath,
      internalPath: fromRoot.internalPath,
    };
  }

  /**
   * Get all entries from a JAR file, cached for performance.
   */
  private async getJarEntries(jarPath: string): Promise<Map<string, JarEntry>> {
    const cached = this.jarEntriesCache.get(jarPath);
    if (cached) {
      return cached;
    }

    const entries = new Map<string, JarEntry>();

    await new Promise<void>((resolve, reject) => {
      yauzl.open(jarPath, { lazyEntries: true }, (err, zipfile) => {
        if (err || !zipfile) {
          reject(err || new Error("Failed to open JAR"));
          return;
        }

        zipfile.readEntry();
        zipfile.on("entry", (entry: yauzl.Entry) => {
          const isDirectory = entry.fileName.endsWith("/");
          const name = isDirectory
            ? entry.fileName.slice(0, -1)
            : entry.fileName;

          entries.set(name, {
            name: name.split("/").pop() || name,
            type: isDirectory ? FileType.Directory : FileType.File,
            size: entry.uncompressedSize,
          });
          addMissingParentDirectories(entries, name);

          zipfile.readEntry();
        });

        zipfile.on("end", () => resolve());
        zipfile.on("error", reject);
      });
    });

    this.jarEntriesCache.set(jarPath, entries);
    return entries;
  }

  /**
   * Read a specific entry from a JAR file.
   */
  private async readJarEntry(
    jarPath: string,
    internalPath: string,
  ): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      yauzl.open(jarPath, { lazyEntries: true }, (err, zipfile) => {
        if (err || !zipfile) {
          reject(err || new Error("Failed to open JAR"));
          return;
        }

        zipfile.readEntry();
        zipfile.on("entry", (entry: yauzl.Entry) => {
          const entryName = entry.fileName.endsWith("/")
            ? entry.fileName.slice(0, -1)
            : entry.fileName;

          if (entryName === internalPath) {
            zipfile.openReadStream(entry, (err, readStream) => {
              if (err || !readStream) {
                reject(err || new Error("Failed to read entry"));
                return;
              }

              const chunks: Buffer[] = [];
              readStream.on("data", (chunk: Buffer) => chunks.push(chunk));
              readStream.on("end", () => {
                resolve(new Uint8Array(Buffer.concat(chunks)));
                zipfile.close();
              });
              readStream.on("error", reject);
            });
          } else {
            zipfile.readEntry();
          }
        });

        zipfile.on("end", () => {
          reject(FileSystemError.FileNotFound(internalPath));
        });
        zipfile.on("error", reject);
      });
    });
  }
}

/** Index implicit package directories without replacing explicit archive entries. */
function addMissingParentDirectories(
  entries: Map<string, JarEntry>,
  entryPath: string,
): void {
  let slashIndex = entryPath.lastIndexOf("/");
  while (slashIndex > 0) {
    const parentPath = entryPath.substring(0, slashIndex);
    if (!entries.has(parentPath)) {
      entries.set(parentPath, {
        name: parentPath.split("/").pop() || parentPath,
        type: FileType.Directory,
        size: 0,
      });
    }
    slashIndex = parentPath.lastIndexOf("/");
  }
}

/**
 * Parse a jar: URI into its components.
 *
 * Input: jar:file:///path/to/scala-library-2.13.12.jar!/scala/Option.scala
 * Output: { jarPath: "/path/to/scala-library-2.13.12.jar", internalPath: "scala/Option.scala" }
 */
export function parseJarUri(uriString: string): JarUriComponents | undefined {
  const decoded = decodeURIComponent(uriString);

  const jarSeparatorIndex = decoded.indexOf("!/");
  if (jarSeparatorIndex === -1) {
    return undefined;
  }

  let jarPath = decoded.substring(0, jarSeparatorIndex);
  const internalPath = decoded.substring(jarSeparatorIndex + 2);

  if (jarPath.startsWith("jar:file://")) {
    jarPath = jarPath.substring("jar:file://".length);
  } else if (jarPath.startsWith("jar:file:")) {
    jarPath = jarPath.substring("jar:file:".length);
  }

  if (jarPath.startsWith("//")) {
    jarPath = jarPath.substring(1);
  }

  return { jarPath, internalPath };
}

/**
 * Translates a jar: URI to a jar-fs: URI for use with the FileSystemProvider.
 *
 * Input format:  jar:file:///path/to/scala-library-2.13.12.jar!/scala/Option.scala
 * Output format: jar-fs:/scala-library-2.13.12.jar/scala/Option.scala?jarPath=%2Fpath%2Fto%2Fscala-library-2.13.12.jar
 *
 * The full JAR path is encoded in the query parameter so the URI is self-contained
 * and can be resolved without needing a registry (survives extension restarts).
 *
 * @param uri Parsed jar URI
 * @param originalJarUri Original serialized jar URI from Metals. Prefer this over
 *   `uri.toString()` so percent-encoded archive paths are preserved when translating back.
 */
export function translateJarToJarFs(
  uri: Uri,
  originalJarUri: string = uri.toString(true),
): Uri {
  if (uri.scheme !== "jar") {
    return uri;
  }

  const decoded = decodeURIComponent(uri.toString());

  const jarSeparatorIndex = decoded.indexOf("!/");
  if (jarSeparatorIndex === -1) {
    return uri;
  }

  let fullJarPath = decoded.substring(0, jarSeparatorIndex);
  const internalPath = decoded.substring(jarSeparatorIndex + 2);

  // Extract the actual filesystem path from jar:file:// prefix
  if (fullJarPath.startsWith("jar:file://")) {
    fullJarPath = fullJarPath.substring("jar:file://".length);
  } else if (fullJarPath.startsWith("jar:file:")) {
    fullJarPath = fullJarPath.substring("jar:file:".length);
  }
  if (fullJarPath.startsWith("//")) {
    fullJarPath = fullJarPath.substring(1);
  }

  const lastSlash = fullJarPath.lastIndexOf("/");
  const jarName =
    lastSlash !== -1 ? fullJarPath.substring(lastSlash + 1) : fullJarPath;

  // Build via the Uri API so archive path and query encoding stay consistent
  const jarFsUri = Uri.from({
    scheme: "jar-fs",
    path: `/${jarName}/${internalPath}`,
    query: new URLSearchParams({ jarPath: fullJarPath }).toString(),
  });

  // Full document URI preserves Metals encoding on exact round-trip.
  // Query-free JAR root lets parent/sibling paths resolve relative to the archive.
  const separatorIndex = originalJarUri.indexOf("!/");
  const jarRootUri =
    separatorIndex === -1
      ? originalJarUri
      : originalJarUri.substring(0, separatorIndex + 2);
  jarFsToJarUri.set(toJarFsRootKey(jarName), jarRootUri);
  jarFsToJarUri.set(jarFsUri.toString(), originalJarUri);

  return jarFsUri;
}

/**
 * Convert a JAR path taken from a URI into a path usable by Node's fs APIs.
 *
 * jar: URIs on Windows carry paths like `/C:/Users/...`. Node resolves such a
 * path against the current drive root, producing `C:\C:\Users\...`, so the
 * leading slash before the drive letter has to be dropped.
 */
export function toFileSystemPath(
  jarPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32" && /^\/[A-Za-z]:/.test(jarPath)) {
    return jarPath.substring(1);
  }
  return jarPath;
}

/**
 * Check if a JAR file exists on the filesystem.
 */
export function jarExists(jarPath: string): boolean {
  try {
    return fs.existsSync(toFileSystemPath(jarPath));
  } catch {
    return false;
  }
}
