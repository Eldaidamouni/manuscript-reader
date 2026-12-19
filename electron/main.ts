import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, Menu, session, shell, type KeyboardEvent, type MenuItemConstructorOptions } from 'electron'
import electronUpdater from 'electron-updater'

import { LibraryInUseError } from '../src/server/library-lock'
import { contextMenuItems } from './context-menu'
import { startReader } from '../src/server/start'

const repository = 'https://github.com/Eldaidamouni/manuscript-reader'
// A fixed port keeps the window's own storage, such as unsaved notes and places, between launches.
const port = Number(process.env.READER_APP_PORT ?? 4319)
const printSession = 'reader-print'

// Tests give each run a profile of its own, so nothing they store reaches the app's real one.
if (process.env.READER_APP_PROFILE) app.setPath('userData', process.env.READER_APP_PROFILE)

// A second copy only brings the first one forward.
const firstCopy = app.requestSingleInstanceLock()

// Zotero's own API on this Mac is used only when someone imports from Zotero. The browser version turns it on in .env.
process.env.ZOTERO_LOCAL_API ??= 'on'

// Pandoc runs as its own program and cannot read inside the app's archive, so it and its files live beside it.
if (app.isPackaged) {
  const bundled = join(process.resourcesPath, 'pandoc', 'pandoc')
  if (!process.env.PANDOC_PATH && existsSync(bundled)) process.env.PANDOC_PATH = bundled
  process.env.READER_STYLES_DIR = join(process.resourcesPath, 'styles')
}

/** Preferences of the app itself, apart from the library. */
const preferencesFile = () => join(app.getPath('userData'), 'preferences.json')
function readPreferences(): { checkForUpdates: boolean } {
  try {
    const saved = JSON.parse(readFileSync(preferencesFile(), 'utf8')) as { checkForUpdates?: unknown }
    return { checkForUpdates: saved.checkForUpdates !== false }
  } catch {
    return { checkForUpdates: true }
  }
}
function savePreferences(preferences: { checkForUpdates: boolean }) {
  writeFileSync(preferencesFile(), JSON.stringify(preferences, null, 2) + '\n', { mode: 0o600 })
}

/** Print a local page to PDF in a hidden window that can load nothing from the network. */
async function printPage(page: string) {
  const window = new BrowserWindow({
    show: false,
    webPreferences: { partition: printSession, sandbox: true, javascript: false, contextIsolation: true },
  })
  try {
    await window.loadFile(page)
    return await window.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true })
  } finally {
    window.destroy()
  }
}

function openOutside(url: string) {
  if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url)
}

let reader: Awaited<ReturnType<typeof startReader>> | undefined
let mainWindow: BrowserWindow | null = null

function createWindow(url: string) {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 760,
    minHeight: 560,
    title: 'Manuscript Reader',
    show: false,
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true,
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
    },
  })
  const origin = new URL(url).origin
  window.webContents.setWindowOpenHandler(({ url: target }) => {
    openOutside(target)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, target) => {
    if (new URL(target).origin === origin) return
    event.preventDefault()
    openOutside(target)
  })
  window.webContents.on('context-menu', (_event, params) => {
    const items = contextMenuItems(params, (word) => window.webContents.replaceMisspelling(word))
    if (items.length) Menu.buildFromTemplate(items).popup({ window })
  })
  // A three-finger swipe, or two with "Swipe between pages" set to two or three fingers. The page follows two-finger swipes itself.
  // Electron names the direction from AppKit's deltaX, where positive is "left"; Chrome maps positive to Back.
  window.on('swipe', (_event, direction) => {
    if (direction === 'left') window.webContents.send('reader:go', 'back', 'swipe')
    if (direction === 'right') window.webContents.send('reader:go', 'forward', 'swipe')
  })
  window.once('ready-to-show', () => window.show())
  window.on('closed', () => { if (mainWindow === window) mainWindow = null })
  void window.loadURL(url)
  mainWindow = window
  return window
}

function secureSessions(url: string) {
  const origin = new URL(url).origin
  // The archive folder in Settings. Only Reader's own page may ask.
  ipcMain.handle('reader:choose-folder', async (event) => {
    if (!event.senderFrame || new URL(event.senderFrame.url).origin !== origin) return null
    const window = BrowserWindow.fromWebContents(event.sender)
    const options = {
      title: 'Choose a folder for the weekly archive',
      buttonLabel: 'Choose',
      properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
    }
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    return result.canceled ? null : result.filePaths[0] ?? null
  })
  const allowed = new Set(['clipboard-sanitized-write', 'fullscreen'])
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
    callback(allowed.has(permission) && new URL(contents.getURL()).origin === origin)
  })
  session.defaultSession.on('will-download', (_event, item) => {
    // Tests save downloads to a folder without asking. Otherwise the Mac asks where to save.
    const folder = process.env.READER_APP_DOWNLOADS
    if (folder) item.setSavePath(join(folder, item.getFilename()))
  })
  session.fromPartition(printSession).webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !details.url.startsWith('file:') && !details.url.startsWith('data:') })
  })
}

const { autoUpdater } = electronUpdater
let checkingByHand = false

function setUpUpdates() {
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  // Tests point the app at a local server. Updates are checked against the app's signature in either case.
  if (process.env.READER_UPDATE_URL) autoUpdater.setFeedURL({ provider: 'generic', url: process.env.READER_UPDATE_URL })
  autoUpdater.on('update-available', (info) => {
    if (checkingByHand) void dialog.showMessageBox({ message: `Downloading version ${info.version}`, detail: 'Manuscript Reader will ask before it restarts.' })
    checkingByHand = false
  })
  autoUpdater.on('update-not-available', () => {
    if (checkingByHand) void dialog.showMessageBox({ message: 'Manuscript Reader is up to date', detail: `Version ${app.getVersion()}` })
    checkingByHand = false
  })
  autoUpdater.on('error', (error) => {
    if (checkingByHand) dialog.showErrorBox('Could not check for updates', error.message)
    checkingByHand = false
  })
  autoUpdater.on('update-downloaded', async (info) => {
    const { response } = await dialog.showMessageBox({
      message: `Version ${info.version} is ready`,
      detail: 'Restart Manuscript Reader to use it. Your library is not changed by the update.',
      buttons: ['Restart Now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    })
    if (response !== 0) return
    // Stop Reader first, and let the updater's own quit through the quit handler below.
    await stopReader()
    quitting = true
    autoUpdater.quitAndInstall()
  })
}

function checkForUpdates(byHand: boolean) {
  if (!app.isPackaged && !process.env.READER_UPDATE_URL) return
  checkingByHand = byHand
  autoUpdater.checkForUpdates().catch(() => undefined)
}

function goFromMenu(direction: 'back' | 'forward', event: KeyboardEvent) {
  mainWindow?.webContents.send('reader:go', direction, event.triggeredByAccelerator ? 'key' : 'menu')
}

function buildMenu() {
  const preferences = readPreferences()
  const template: MenuItemConstructorOptions[] = [
    {
      role: 'appMenu',
      submenu: [
        { role: 'about' },
        { label: 'Check for Updates…', click: () => checkForUpdates(true) },
        // Shown with ⌘, but the key is left to the page, which opens Settings; clicking the item does the same (M86).
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', registerAccelerator: false, click: () => mainWindow?.webContents.send('reader:open', 'settings') },
        {
          label: 'Check for Updates Automatically',
          type: 'checkbox',
          checked: preferences.checkForUpdates,
          click: (item) => savePreferences({ ...readPreferences(), checkForUpdates: item.checked }),
        },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { label: 'View', submenu: [{ role: 'reload' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
    // Like Finder's Go menu. The menu shows ⌘[ and ⌘] but leaves the keys to the page (registerAccelerator: false), which
    // moves only when the manuscript editor has not used them: a menu shortcut would reach the menu before the editor.
    {
      label: 'Go',
      submenu: [
        { label: 'Back', accelerator: 'CmdOrCtrl+[', registerAccelerator: false, click: (_item, _window, event) => goFromMenu('back', event) },
        { label: 'Forward', accelerator: 'CmdOrCtrl+]', registerAccelerator: false, click: (_item, _window, event) => goFromMenu('forward', event) },
      ],
    },
    { role: 'windowMenu' },
    { role: 'help', submenu: [{ label: 'Manuscript Reader on GitHub', click: () => openOutside(repository) }] },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/** Updates cannot replace an app that runs from Downloads, so offer to move it first. */
async function offerToMove() {
  if (!app.isPackaged || app.isInApplicationsFolder() || process.env.READER_APP_NO_MOVE) return
  const { response } = await dialog.showMessageBox({
    message: 'Move Manuscript Reader to the Applications folder?',
    detail: 'It can then update itself. Your library stays where it is.',
    buttons: ['Move to Applications', 'Not Now'],
    defaultId: 0,
    cancelId: 1,
  })
  if (response !== 0) return
  try {
    app.moveToApplicationsFolder()
  } catch (error) {
    dialog.showErrorBox('Manuscript Reader could not be moved', (error as Error).message)
  }
}

async function start() {
  await app.whenReady()
  await offerToMove()
  buildMenu()
  try {
    reader = await startReader({ port, printPage, dataDirectory: process.env.READER_DATA_DIR || undefined })
  } catch (error) {
    const inUse = (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
    dialog.showErrorBox(
      'Manuscript Reader could not open',
      error instanceof LibraryInUseError ? error.message
        : inUse ? `Another program is using port ${port} on this Mac. Quit it, then open Manuscript Reader again.`
          : String((error as Error).message ?? error),
    )
    app.exit(1)
    return
  }
  secureSessions(reader.url)
  createWindow(reader.url)
  setUpUpdates()
  if (readPreferences().checkForUpdates && !process.env.READER_APP_NO_UPDATES) checkForUpdates(false)
}

app.on('second-instance', () => {
  if (!mainWindow && reader) createWindow(reader.url)
  if (mainWindow?.isMinimized()) mainWindow.restore()
  mainWindow?.focus()
})
// A Mac app stays open without windows. Clicking its Dock icon opens Reader again.
app.on('window-all-closed', () => undefined)
app.on('activate', () => { if (!mainWindow && reader) createWindow(reader.url) })

let stopped: Promise<void> | undefined
/** Stopping waits for answers being written, for 10 seconds at most. The library stays consistent either way. */
function stopReader() {
  stopped ??= reader
    ? Promise.race([reader.stop(), new Promise<void>((resolve) => setTimeout(resolve, 10_000))])
    : Promise.resolve()
  return stopped
}

let quitting = false
app.on('before-quit', (event) => {
  if (quitting) return
  event.preventDefault()
  void stopReader().finally(() => {
    quitting = true
    // Reader can stop before macOS has finished the quit it just refused, and macOS then drops a second one.
    // The window closes but the app keeps running, so quit again on the next turn.
    setTimeout(() => app.quit(), 0)
  })
})

if (firstCopy) void start()
else app.exit(0)
