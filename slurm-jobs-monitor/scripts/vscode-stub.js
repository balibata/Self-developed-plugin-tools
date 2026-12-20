'use strict';
/**
 * Minimal fake of the `vscode` module, enough to load and drive extension.js
 * from plain Node (tests / smoke script). Call install() before requiring
 * extension.js. Not shipped in the VSIX.
 */
const Module = require('module');
const path = require('path');

function makeEvent() {
  const listeners = new Set();
  const event = (cb) => {
    listeners.add(cb);
    return { dispose: () => listeners.delete(cb) };
  };
  event.fire = (v) => { for (const l of [...listeners]) l(v); };
  return event;
}

class Uri {
  constructor(fsPath) { this.fsPath = fsPath; this.path = fsPath; this.scheme = 'file'; }
  static file(p) { return new Uri(p); }
  static parse(str) {
    const m = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(str);
    const u = new Uri(m ? m[2] : str);
    u.scheme = m ? m[1] : 'file';
    u.path = m ? m[2] : str;
    return u;
  }
  static joinPath(base, ...parts) { return new Uri(path.join(base.fsPath, ...parts)); }
  toString() { return `file://${this.fsPath}`; }
}

class MarkdownString {
  constructor(v) { this.value = v || ''; this.supportThemeIcons = false; }
  appendMarkdown(s) { this.value += s; return this; }
  appendText(s) { this.value += s; return this; }
}

class ThemeColor { constructor(id) { this.id = id; } }

function makeWebview() {
  const onMsg = makeEvent();
  return {
    options: {},
    html: '',
    cspSource: 'https://fake.vscode-cdn.net',
    posted: [],
    asWebviewUri(uri) { return { toString: () => `https://fake.vscode-cdn.net${uri.fsPath}` }; },
    postMessage(m) { this.posted.push(JSON.parse(JSON.stringify(m))); return Promise.resolve(true); },
    onDidReceiveMessage: onMsg,
    _send(m) { onMsg.fire(m); },
  };
}

function makeWebviewView() {
  const vis = makeEvent();
  const disp = makeEvent();
  return {
    webview: makeWebview(),
    visible: true,
    onDidChangeVisibility: vis,
    onDidDispose: disp,
    _setVisible(v) { this.visible = v; vis.fire(); },
    _dispose() { disp.fire(); },
  };
}

function createApi() {
  const config = {};
  const commands = new Map();
  const executed = [];
  const statusItems = [];
  const providers = new Map();
  const panels = [];
  const messages = [];
  const clipboard = { text: '' };
  const onConfig = makeEvent();
  const contentProviders = new Map();
  const documents = [];

  const api = {
    Uri,
    MarkdownString,
    ThemeColor,
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Active: -1, Beside: -2, One: 1 },
    window: {
      createStatusBarItem(alignment, priority) {
        const item = {
          alignment, priority, text: '', tooltip: '', command: undefined, name: '', backgroundColor: undefined, visible: false,
          show() { this.visible = true; }, hide() { this.visible = false; }, dispose() { this.visible = false; this.disposed = true; },
        };
        statusItems.push(item);
        return item;
      },
      registerWebviewViewProvider(id, provider) {
        providers.set(id, provider);
        return { dispose: () => providers.delete(id) };
      },
      createWebviewPanel(viewType, title, column, options) {
        const vs = makeEvent();
        const disp = makeEvent();
        const panel = {
          viewType, title, column, options, webview: makeWebview(), visible: true, iconPath: undefined,
          onDidChangeViewState: vs, onDidDispose: disp,
          reveal() { this.visible = true; vs.fire({ webviewPanel: this }); },
          dispose() { disp.fire(); },
        };
        panels.push(panel);
        return panel;
      },
      showTextDocument: async (uriOrDoc) => {
        if (uriOrDoc && uriOrDoc.uri) messages.push(['openDoc', uriOrDoc.uri.scheme + ':' + uriOrDoc.uri.path]);
        else messages.push(['open', uriOrDoc.fsPath]);
      },
      showWarningMessage: (m) => { messages.push(['warn', m]); return Promise.resolve(); },
      showInformationMessage: (m) => { messages.push(['info', m]); return Promise.resolve(); },
      setStatusBarMessage: (m) => { messages.push(['status', m]); return { dispose() {} }; },
    },
    commands: {
      registerCommand(id, fn) { commands.set(id, fn); return { dispose: () => commands.delete(id) }; },
      async executeCommand(id, ...args) {
        executed.push(id);
        if (commands.has(id)) return commands.get(id)(...args);
        return undefined;
      },
    },
    workspace: {
      getConfiguration(section) {
        return { get: (k, d) => (Object.prototype.hasOwnProperty.call(config, `${section}.${k}`) ? config[`${section}.${k}`] : d) };
      },
      onDidChangeConfiguration: onConfig,
      registerTextDocumentContentProvider(scheme, provider) {
        contentProviders.set(scheme, provider);
        return { dispose: () => contentProviders.delete(scheme) };
      },
      async openTextDocument(uri) {
        const p = contentProviders.get(uri.scheme);
        if (!p) throw new Error(`no provider for ${uri.scheme}`);
        const doc = { uri, getText: () => p.provideTextDocumentContent(uri), languageId: 'plaintext' };
        documents.push(doc);
        return doc;
      },
    },
    languages: { setTextDocumentLanguage: async (doc, lang) => { doc.languageId = lang; return doc; } },
    env: { clipboard: { writeText: async (t) => { clipboard.text = t; } } },
  };

  api._test = {
    config, commands, executed, statusItems, providers, panels, messages, clipboard, contentProviders, documents,
    setConfig(k, v) { config[k] = v; onConfig.fire({ affectsConfiguration: (s) => k.startsWith(s) }); },
    makeWebviewView,
    makeContext(extRoot, initialState) {
      const store = Object.assign({}, initialState || {});
      const globalState = {
        _store: store,
        get: (k, d) => (Object.prototype.hasOwnProperty.call(store, k) ? JSON.parse(JSON.stringify(store[k])) : d),
        update: async (k, v) => { store[k] = v === undefined ? undefined : JSON.parse(JSON.stringify(v)); },
        keys: () => Object.keys(store),
      };
      return { subscriptions: [], extensionUri: Uri.file(extRoot), extensionPath: extRoot, globalState };
    },
  };
  return api;
}

let installed = null;
function install() {
  if (installed) return installed;
  installed = createApi();
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return installed;
    return origLoad.call(this, request, parent, isMain);
  };
  return installed;
}

module.exports = { install };
