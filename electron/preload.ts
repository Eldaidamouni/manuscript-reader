// Runs in the app's window before Reader's screens. It gives them only a folder picker, nothing else of the Mac.
import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('readerApp', {
  chooseFolder: (): Promise<string | null> => ipcRenderer.invoke('reader:choose-folder'),
})
