import {create} from 'zustand'

export type LoudnessMode = 'off' | 'global' | 'local'
export type LoudnessSettings = {enabled: boolean; mode: LoudnessMode; revision: number}
const key = 'bilimusic-loudness-v1'

function read(): LoudnessSettings {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) || 'null')
    const value = (parsed && typeof parsed === 'object' ? parsed : {}) as {mode?: unknown; enabled?: unknown; revision?: unknown}
    const mode = value.mode === 'off' || value.mode === 'global' || value.mode === 'local' ? value.mode : value.enabled === true ? 'global' : 'off'
    return {mode, enabled: mode !== 'off', revision: typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision >= 0 ? value.revision : 0}
  } catch {
    return {mode: 'off', enabled: false, revision: 0}
  }
}

export const useLoudnessSettings = create<LoudnessSettings>(() => read())

export function setLoudnessMode(mode: LoudnessMode) {
  const revision = Math.max(Date.now(), useLoudnessSettings.getState().revision + 1)
  const value = {mode, enabled: mode !== 'off', revision}
  localStorage.setItem(key, JSON.stringify(value))
  useLoudnessSettings.setState(value)
}

export function setLoudnessPreference(enabled: boolean) {
  setLoudnessMode(enabled ? 'global' : 'off')
}
