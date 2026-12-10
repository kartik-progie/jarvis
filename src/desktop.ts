/**
 * Syncing Rika's phase, conversation turns, and errors with the Electron
 * desktop shell (including the separate compact Rika Terminal window).
 */
import { useStore, type Phase, type Turn } from './store'

type DesktopShell = {
  phase: (phase: Phase) => void
  turns?: (turns: Turn[]) => void
  error?: (error: string | null) => void
}

export function reportPhaseToDesktop() {
  const shell = (window as unknown as { jarvisDesktop?: DesktopShell }).jarvisDesktop
  if (!shell) return

  let lastPhase: Phase | null = null
  let lastTurns: Turn[] | null = null
  let lastError: string | null | undefined = undefined

  const push = (phase: Phase, turns: Turn[], error: string | null) => {
    if (phase !== lastPhase) {
      lastPhase = phase
      shell.phase(phase)
    }
    if (turns !== lastTurns) {
      lastTurns = turns
      shell.turns?.(turns)
    }
    if (error !== lastError) {
      lastError = error
      shell.error?.(error)
    }
  }

  const init = useStore.getState()
  push(init.phase, init.turns, init.error)
  useStore.subscribe((state) => push(state.phase, state.turns, state.error))
}
