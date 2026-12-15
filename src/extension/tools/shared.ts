import * as vscode from 'vscode';
import path from 'path';

import collectionWatcher from '../app/collection-watcher';
import { getCollectionConfigFile } from '../app/collections';
import { getMessageSender, getWebviewSender, setMessageSender, setWebviewSender } from '../ipc/handlers';
import { globalEnvironmentsStore } from '../store/global-environments';
import UiStateSnapshot from '../store/ui-state-snapshot';
import { generateUidBasedOnHash } from '../utils/common';
import { isSameDir } from '../utils/file';
import { posixifyPath } from '../utils/filesystem';
import { transformBrunoConfigAfterRead } from '../utils/transformBrunoConfig';
import type { CollectionRoot, NativeSidebarViewProvider } from '../views/NativeSidebarViewProvider';

/**
 * Pieces shared by the language model tools: finding a collection the sidebar
 * knows, loading it in the shape the request runtime expects (the same shape
 * the webview's Redux store holds), and watching the runtime's IPC events
 * without a webview.
 */

export interface LoadedItem {
  uid: string;
  type: string;
  name: string;
  filename: string;
  pathname: string;
  seq?: number;
  items?: LoadedItem[];
  root?: unknown;
  request?: Record<string, unknown>;
  settings?: unknown;
  examples?: unknown;
  tags?: string[];
  partial?: boolean;
  error?: { message?: string };
}

export interface EnvironmentVariable {
  name: string;
  value: unknown;
  enabled?: boolean;
  secret?: boolean;
}

export interface LoadedEnvironment {
  uid: string;
  name: string;
  variables: EnvironmentVariable[];
}

export interface LoadedCollection {
  version: '1';
  uid: string;
  name: string;
  pathname: string;
  items: LoadedItem[];
  environments: LoadedEnvironment[];
  runtimeVariables: Record<string, unknown>;
  brunoConfig: Record<string, unknown>;
  root?: unknown;
  globalEnvironmentVariables: Record<string, unknown>;
}

/** Returns true to keep the event from the webviews: an editor only knows how to finish a send it started itself. */
type IpcListener = (channel: string, args: unknown[]) => boolean | void;

const ipcListeners = new Set<IpcListener>();
let ipcListenersInstalled = false;

/**
 * Observes every event the runtime sends to webviews, whichever sender it
 * picks. Both senders are wrapped once and keep forwarding whatever no
 * listener claims.
 */
export function onIpcEvent(listener: IpcListener): vscode.Disposable {
  if (!ipcListenersInstalled) {
    ipcListenersInstalled = true;
    const message = getMessageSender();
    const webview = getWebviewSender();
    const claimed = (channel: string, args: unknown[]) => {
      let result = false;
      for (const entry of ipcListeners) {
        result = entry(channel, args) === true || result;
      }
      return result;
    };
    setMessageSender((channel, ...args) => {
      if (!claimed(channel, args)) {
        message?.(channel, ...args);
      }
    });
    setWebviewSender((target, channel, ...args) => {
      if (!claimed(channel, args)) {
        webview?.(target, channel, ...args);
      }
    });
  }

  ipcListeners.add(listener);
  return new vscode.Disposable(() => ipcListeners.delete(listener));
}

export async function findCollection(sidebar: NativeSidebarViewProvider, nameOrPath: string): Promise<CollectionRoot> {
  const wanted = nameOrPath.trim();
  const collections = (await sidebar.listCollections()).filter((collection) => collection.available);

  const found = (path.isAbsolute(wanted) && collections.find((collection) => isSameDir(collection.uri, vscode.Uri.file(wanted))))
    || collections.find((collection) => collection.name === wanted)
    || collections.find((collection) => collection.name.toLowerCase() === wanted.toLowerCase());

  if (!found) {
    const names = collections.map((collection) => `"${collection.name}"`).join(', ') || 'none';
    throw new Error(`No open Bruno collection matches "${wanted}". Open collections: ${names}. Call bruno_getContext to list them.`);
  }
  if (found.uri.scheme !== 'file') {
    throw new Error(`Collection "${found.name}" is not on the local file system (${found.uri.scheme}), which the request runtime needs.`);
  }
  return found;
}

export function relativePath(collection: CollectionRoot, uri: vscode.Uri): string {
  return path.posix.relative(posixifyPath(collection.uri.fsPath), posixifyPath(uri.fsPath));
}

/** Resolves a request or folder path given relative to the collection, refusing paths that leave it. */
export async function findInCollection(collection: CollectionRoot, relative: string, kind: 'request' | 'folder'): Promise<vscode.Uri> {
  const segments = relative.trim().replace(/\\/g, '/').split('/').filter((segment) => segment && segment !== '.');
  if (!segments.length || segments.includes('..') || path.isAbsolute(relative.trim())) {
    throw new Error(`"${relative}" is not a path inside the collection`);
  }
  if (kind === 'request') {
    const last = segments[segments.length - 1];
    if (!/\.(bru|yml)$/i.test(last)) {
      segments[segments.length - 1] = `${last}.${collection.format}`;
    }
  }

  const uri = vscode.Uri.joinPath(collection.uri, ...segments);
  let stat: vscode.FileStat;
  try {
    stat = await vscode.workspace.fs.stat(uri);
  } catch {
    throw new Error(`No ${kind} at "${segments.join('/')}" in collection "${collection.name}"`);
  }
  const expected = kind === 'request' ? vscode.FileType.File : vscode.FileType.Directory;
  if (!(stat.type & expected)) {
    throw new Error(`"${segments.join('/')}" in collection "${collection.name}" is not a ${kind}`);
  }
  return uri;
}

function getGlobalEnvironmentVariables(): Record<string, unknown> {
  const activeUid = globalEnvironmentsStore.getActiveGlobalEnvironmentUid();
  const active = globalEnvironmentsStore.getGlobalEnvironments().find((environment) => environment.uid === activeUid);
  const variables: Record<string, unknown> = {};
  for (const variable of active?.variables ?? []) {
    if (variable.name && (variable as { enabled?: boolean }).enabled) {
      variables[variable.name] = variable.value;
    }
  }
  return variables;
}

/** The folder item for `dirname`, created along with its parents; undefined for the collection root. */
function ensureFolder(collection: LoadedCollection, dirname: string): LoadedItem | undefined {
  const relative = path.posix.relative(collection.pathname, dirname);
  if (!relative || relative.startsWith('..')) {
    return undefined;
  }

  let currentPath = collection.pathname;
  let items = collection.items;
  let folder: LoadedItem | undefined;
  for (const segment of relative.split('/')) {
    currentPath = path.posix.join(currentPath, segment);
    folder = items.find((item) => item.type === 'folder' && item.filename === segment);
    if (!folder) {
      folder = { uid: generateUidBasedOnHash(currentPath), type: 'folder', name: segment, filename: segment, pathname: currentPath, items: [] };
      items.push(folder);
    }
    folder.items = folder.items ?? [];
    items = folder.items;
  }
  return folder;
}

interface FileEvent {
  meta: { pathname: string; name: string; collectionRoot?: boolean; folderRoot?: boolean; seq?: number; uid?: string };
  data?: Record<string, unknown> & { meta?: { name?: string; seq?: number } };
  partial?: boolean;
  error?: { message?: string };
}

function addFile(collection: LoadedCollection, file: FileEvent): void {
  const { meta, data } = file;
  if (meta.collectionRoot) {
    collection.root = data;
    return;
  }

  const folder = ensureFolder(collection, path.posix.dirname(meta.pathname));
  if (meta.folderRoot) {
    if (folder) {
      const name = data?.meta?.name;
      if (name && name !== 'Untitled Folder') {
        folder.name = name;
      }
      folder.root = data;
      folder.seq = data?.meta?.seq ?? folder.seq;
    }
    return;
  }

  const items = folder ? folder.items : collection.items;
  const uid = (data?.uid as string) ?? generateUidBasedOnHash(meta.pathname);
  const item: LoadedItem = {
    uid,
    type: data?.type as string,
    name: (data?.name as string) ?? meta.name,
    filename: meta.name,
    pathname: meta.pathname,
    seq: (data?.seq as number) ?? data?.meta?.seq,
    tags: data?.tags as string[],
    request: data?.request as Record<string, unknown>,
    settings: data?.settings,
    examples: data?.examples,
    partial: file.partial,
    error: file.error
  };
  const index = items.findIndex((existing) => existing.uid === uid);
  if (index === -1) {
    items.push(item);
  } else {
    items[index] = item;
  }
}

function applyEvent(collection: LoadedCollection, channel: string, args: unknown[]): void {
  if (channel === 'main:bruno-config-update') {
    const { brunoConfig } = args[0] as { brunoConfig?: Record<string, unknown> };
    if (brunoConfig) {
      collection.brunoConfig = brunoConfig;
    }
    return;
  }
  if (channel !== 'main:collection-tree-updated') {
    return;
  }

  const [action, payload] = args as [string, unknown];
  switch (action) {
    case 'addDir': {
      const { meta } = payload as { meta: { pathname: string; name?: string; seq?: number; uid?: string } };
      const folder = ensureFolder(collection, meta.pathname);
      if (folder) {
        if (meta.name && meta.name !== 'Untitled Folder') {
          folder.name = meta.name;
        }
        folder.seq = meta.seq ?? folder.seq;
        folder.uid = meta.uid ?? folder.uid;
      }
      break;
    }
    case 'addFile':
      addFile(collection, payload as FileEvent);
      break;
    case 'addFiles':
      for (const file of payload as FileEvent[]) {
        addFile(collection, file);
      }
      break;
    case 'addEnvironmentFile': {
      const environment = (payload as { data?: LoadedEnvironment }).data;
      if (environment) {
        collection.environments = collection.environments.filter((existing) => existing.uid !== environment.uid);
        collection.environments.push(environment);
      }
      break;
    }
  }
}

/**
 * Loads the collection through the watcher's own loaders, capturing the events
 * a webview would receive. With `request` only that request's ancestry and the
 * environments are read; otherwise the whole tree.
 */
export async function loadCollection(collection: CollectionRoot, request?: vscode.Uri): Promise<LoadedCollection> {
  const collectionPath = collection.uri.fsPath;
  const loaded: LoadedCollection = {
    version: '1',
    uid: generateUidBasedOnHash(collectionPath),
    name: collection.name,
    pathname: posixifyPath(collectionPath),
    items: [],
    environments: [],
    runtimeVariables: {},
    brunoConfig: {},
    globalEnvironmentVariables: getGlobalEnvironmentVariables()
  };
  const capture = (channel: string, ...args: unknown[]) => applyEvent(loaded, channel, args);

  if (request) {
    await collectionWatcher.loadSingleRequest(request.fsPath, loaded.uid, collectionPath, capture);
  } else {
    await collectionWatcher.loadFullCollection(collectionPath, loaded.uid, capture);
  }

  // YAML collections carry their config in opencollection.yml, which the loaders do not announce.
  if (!Object.keys(loaded.brunoConfig).length) {
    const config = await getCollectionConfigFile(collectionPath);
    loaded.brunoConfig = await transformBrunoConfigAfterRead(config as never, collectionPath) as unknown as Record<string, unknown>;
  }
  return loaded;
}

export function getActiveEnvironmentName(collection: CollectionRoot): string | undefined {
  return new UiStateSnapshot().findByPathname(collection.uri.fsPath)?.selectedEnvironment || undefined;
}

/** The named environment, else the one selected in the editor, else null (no variables). */
export function pickEnvironment(collection: CollectionRoot, loaded: LoadedCollection, name?: string): LoadedEnvironment | null {
  const wanted = name?.trim() || getActiveEnvironmentName(collection);
  if (!wanted) {
    return null;
  }
  const environment = loaded.environments.find((candidate) => candidate.name === wanted)
    ?? loaded.environments.find((candidate) => candidate.name.toLowerCase() === wanted.toLowerCase());
  if (!environment && name) {
    const names = loaded.environments.map((candidate) => `"${candidate.name}"`).join(', ') || 'none';
    throw new Error(`Collection "${collection.name}" has no environment "${name}". Environments: ${names}`);
  }
  return environment ?? null;
}

export function textResult(value: unknown): vscode.LanguageModelToolResult {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
  return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)]);
}

/** Errors go back to the model as text, so it can correct its call instead of failing the turn. */
export async function runTool(body: () => Promise<unknown>): Promise<vscode.LanguageModelToolResult> {
  try {
    return textResult(await body());
  } catch (error) {
    return textResult(`Error: ${error instanceof Error ? error.message : String(error)}`);
  }
}
