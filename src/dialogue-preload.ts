import { contextBridge, ipcRenderer } from 'electron';

// This bridge deliberately exposes no avatar, filesystem or desktop operations.
contextBridge.exposeInMainWorld('dialogue', {
  getState: () => ipcRenderer.invoke('dialogue:state'),
  setLayout: (view: 'compact' | 'full', contentHeight: number) => ipcRenderer.invoke('dialogue:layout', view, contentHeight),
  send: (text: string) => ipcRenderer.invoke('dialogue:send', text),
  setProvider: (provider: 'local-demo' | 'openai' | 'adaptive-core') => ipcRenderer.invoke('dialogue:provider', provider),
  listSharedMemories: () => ipcRenderer.invoke('dialogue:memory-list'),
  saveSharedMemory: (text: string, id: string | null, revision: number | null) => ipcRenderer.invoke('dialogue:memory-save', text, id, revision),
  setSharedMemoryEnabled: (id: string, revision: number, content: string, enabled: boolean) => ipcRenderer.invoke('dialogue:memory-use', id, revision, content, enabled),
  openSharedMemorySettings: () => ipcRenderer.invoke('dialogue:memory-manage'),
  setVoice: (enabled: boolean) => ipcRenderer.invoke('dialogue:voice', enabled),
  stopVoice: () => ipcRenderer.invoke('dialogue:voice-stop'),
  manualActivity: () => ipcRenderer.invoke('dialogue:manual-activity'),
  composerActivity: (active: boolean) => ipcRenderer.invoke('dialogue:composer', active),
  setInitiative: (kind: 'display' | 'speak' | 'model', enabled: boolean) => ipcRenderer.invoke('dialogue:initiative', kind, enabled),
  voicePermit: (id: number) => ipcRenderer.invoke('dialogue:voice-permit', id),
  voiceSilent: (id: number) => ipcRenderer.invoke('dialogue:voice-silent', id),
  reportVoice: (id: number, state: string) => ipcRenderer.invoke('dialogue:voice-state', id, state),
  mouth: (id: number, vowel: string | null, weight: number) => ipcRenderer.invoke('dialogue:mouth', id, vowel, weight),
  onSpeech: (callback: (packet: unknown) => void) => {
    const listener = (_event: unknown, packet: unknown) => callback(packet);
    ipcRenderer.on('dialogue:speech', listener);
    return () => ipcRenderer.removeListener('dialogue:speech', listener);
  },
  onSpeechStop: (callback: (id: number, confirm: boolean) => void) => {
    const listener = (_event: unknown, id: number, confirm: boolean) => callback(id, confirm);
    ipcRenderer.on('dialogue:speech-stop', listener);
    return () => ipcRenderer.removeListener('dialogue:speech-stop', listener);
  },
  cancel: () => ipcRenderer.invoke('dialogue:cancel'),
  clear: () => ipcRenderer.invoke('dialogue:clear'),
  close: () => ipcRenderer.invoke('dialogue:close'),
  onChanged: (callback: (snapshot: unknown) => void) => {
    const listener = (_event: unknown, snapshot: unknown) => callback(snapshot);
    ipcRenderer.on('dialogue:changed', listener);
    return () => ipcRenderer.removeListener('dialogue:changed', listener);
  },
});
