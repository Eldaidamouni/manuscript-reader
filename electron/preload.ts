// Runs in the app's window before Reader's screens. It gives them a folder picker and the Go menu, nothing else of the Mac.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

type Direction = 'back' | 'forward'
type By = 'menu' | 'key' | 'swipe'

contextBridge.exposeInMainWorld('readerApp', {
  chooseFolder: (): Promise<string | null> => ipcRenderer.invoke('reader:choose-folder'),
  /** Settings… from the app menu (M86). */
  onOpen: (listener: (screen: 'settings') => void) => {
    const heard = (_event: IpcRendererEvent, screen: unknown) => { if (screen === 'settings') listener(screen) }
    ipcRenderer.on('reader:open', heard)
    return () => { ipcRenderer.removeListener('reader:open', heard) }
  },
  /** Back or Forward from the Go menu, its keys, or a swipe on the trackpad. The page decides whether to move. */
  onGo: (listener: (direction: Direction, by: By) => void) => {
    const heard = (_event: IpcRendererEvent, direction: unknown, by: unknown) => {
      if ((direction === 'back' || direction === 'forward') && (by === 'menu' || by === 'key' || by === 'swipe')) listener(direction, by)
    }
    ipcRenderer.on('reader:go', heard)
    return () => { ipcRenderer.removeListener('reader:go', heard) }
  },
})
