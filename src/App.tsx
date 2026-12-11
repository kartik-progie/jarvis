import { useEffect, useRef } from 'react'
import { Scene } from './scene/Scene'
import { Hud } from './ui/Hud'
import { Boot } from './ui/Boot'
import { Ignition } from './ui/Ignition'
import { Diagnostics } from './ui/Diagnostics'
import { useStore } from './store'
import { startVoice, diag as voiceDiag, type Voice, type VoiceMode } from './lib/voice'
import { createSpeaker, cycleVoice, currentVoiceName, playInterruptibleClip } from './lib/tts'
import * as sfx from './lib/sfx'
import * as music from './lib/music'
import * as hands from './lib/hands'
import { listenForClap } from './lib/clap'
import * as camera from './lib/camera'
import * as kokoro from './lib/kokoro'
import { TTS_ENGINE } from './config'
import {
  attention,
  bootIntro,
  createFillerSession,
  detectSeriousModeToggle,
  fillerClipUrl,
  soundsStressed,
} from './lib/fillers'
import {
  ask,
  warm,
  interrupt,
  setInputMode,
  watchServers,
  watchPanels,
  watchBlades,
  watchCapture,
  watchUi,
  watchConnection,
  connectedLabels,
  usingBridge,
  type Msg,
} from './lib/brain'
import { startAnalyser, releaseMic, micLevel } from './lib/audio'
import { probeCapabilities } from './lib/capabilities'
import { env } from './config'

/**
 * The conversation.
 *
 * This used to be a sequential loop — greet, await a capture, await an answer,
 * repeat — with the microphone opened and closed around each step. That shape
 * cannot be interrupted: while it is awaiting the answer, nothing is listening,
 * so there is no way for the user to get a word in.
 *
 * It is an event machine now. The voice loop runs continuously and pushes
 * events at us; every one of them is legal in every phase. Saying anything at
 * all stops him talking, and whatever you say next becomes the new turn.
 */

/** How long to wait for someone to start speaking after he wakes. Generous:
 *  people say his name and *then* think about what they wanted. */
const AWAIT_SPEECH_MS = 14000

/** After an answer, how long the mic stays open for a follow-up before he
 *  drops back to standby. Long enough that you don't have to say the name
 *  again to continue a thought. */
const FOLLOW_UP_MS = 11000

/** crypto.randomUUID needs a secure context, which a LAN address over plain
 *  http is not. Not worth failing a whole turn over an id. */
const newId = () =>
  globalThis.crypto?.randomUUID?.() ??
  `id${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

/** The same mishearings voice.ts accepts for the wake word — otherwise a turn
 *  that woke her as "rica" gets that word sent on to the model as a question. */
const NAME = "(?:rika|rica|reeka|reka|ricka|riqa|reeqa|rhea|riya|rina|rika's)"
/** A bare vocative — "Rika", "hey rika" — with nothing asked. */
const BARE_NAME = new RegExp(`^(?:hey|hi|ok|okay|yo)?\\s*${NAME}[\\s,.!?]*$`, 'i')
/** A leading vocative on a real command: "Rika, what's the weather". */
const LEADING_NAME = new RegExp(`^(?:hey|hi|ok|okay|yo)?\\s*${NAME}\\b[\\s,.:!?-]*`, 'i')

export default function App() {
  const store = useStore
  const phase = useStore((s) => s.phase)
  const history = useRef<Msg[]>([])
  const speaker = useRef<ReturnType<typeof createSpeaker> | null>(null)
  const voice = useRef<Voice | null>(null)

  /**
   * Monotonic turn counter. Every await in a turn checks it on the way out:
   * if it has moved, that turn was superseded by a barge-in and must not touch
   * the phase, the speaker, or the busy state on its way to the floor.
   */
  const turn = useRef(0)
  const booting = useRef(false)
  const autoBooted = useRef(false)
  const seriousMode = useRef(false)
  const stopFillersRef = useRef<(() => void) | null>(null)
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const voicePoll = useRef<ReturnType<typeof setInterval> | null>(null)
  const micSeq = useRef(0)

  // -- helpers --------------------------------------------------------------

  const clearIdle = () => {
    if (idleTimer.current) clearTimeout(idleTimer.current)
    idleTimer.current = null
  }

  const stopFillers = () => {
    stopFillersRef.current?.()
    stopFillersRef.current = null
  }

  const silence = () => {
    stopFillers()
    speaker.current?.cancel()
    speaker.current = null
  }

  const goDormant = () => {
    clearIdle()
    silence()
    turn.current++
    const s = store.getState()
    s.setCaption('')
    s.setActiveTool(null)
    music.working(false)
    music.duck(false)
    sfx.duck(false)
    s.setPhase('dormant')
  }

  /** Open the mic and wait. `window` is how long before he gives up. */
  const listen = (window: number) => {
    clearIdle()
    const s = store.getState()
    s.setCaption('')
    s.setPhase('listening')
    sfx.play('listen')
    idleTimer.current = setTimeout(goDormant, window)
  }

  // -- one turn -------------------------------------------------------------

  const respond = async (said: string): Promise<void> => {
    const mine = ++turn.current
    const stale = () => mine !== turn.current

    clearIdle()
    const s = store.getState()
    s.setError(null)
    // Last turn's panels and blades go now, before the new answer starts
    // putting its own up. Anything the model marked sticky survives.
    s.clearPanels()
    s.clearBlades()
    s.setCaption('')
    s.pushTurn({ id: newId(), role: 'user', text: said })
    s.setPhase('thinking')

    const spk = createSpeaker()
    speaker.current = spk
    sfx.duck(true)
    music.duck(true)

    const turnId = newId()
    let started = false

    // Serious mode persists when explicitly toggled, or activates for one turn if stressed.
    const modeToggle = detectSeriousModeToggle(said)
    if (modeToggle !== null) seriousMode.current = modeToggle
    const calmTurn = seriousMode.current || soundsStressed(said)

    // Staged filler runner: never silent for more than ~3s, soft thinking bed
    // between lines, cuts off immediately when the real answer or an error lands.
    const fillerSession = createFillerSession(calmTurn)
    const turnStartedAt = Date.now()
    let activeToolName: string | null = null
    let fillersPlayed = 0
    let fillerStopped = false
    let fillerTimer: ReturnType<typeof setTimeout> | null = null
    let activeClip: { done: Promise<void>; stop: () => void } | null = null

    const haltFillers = () => {
      if (fillerStopped) return
      fillerStopped = true
      if (fillerTimer) clearTimeout(fillerTimer)
      fillerTimer = null
      activeClip?.stop()
      activeClip = null
      sfx.stopThinkingBed()
    }
    stopFillersRef.current = haltFillers

    const playNextFiller = () => {
      if (fillerStopped || started || stale()) return
      const line = fillerSession.next(Date.now() - turnStartedAt, activeToolName)
      if (!line) return
      fillersPlayed++
      if (fillersPlayed === 1) sfx.startThinkingBed()
      activeClip = playInterruptibleClip(fillerClipUrl(line), line.text)
      void activeClip.done.then(() => {
        activeClip = null
        if (fillerStopped || started || stale()) return
        // Keep gaps under 3 seconds while the soft thinking hum fills the beat.
        fillerTimer = setTimeout(playNextFiller, 2800)
      })
    }

    // Start the first Stage 1 line after 900ms (fast answers bypass it cleanly;
    // any real wait never sits silent for 3 seconds).
    fillerTimer = setTimeout(playNextFiller, 900)

    try {
      const { text } = await ask(said, history.current, {
        onText: (delta) => {
          if (stale()) return
          if (!started) {
            started = true
            const waitedMs = Date.now() - turnStartedAt
            // Immediately cut any playing filler clip & thinking hum.
            haltFillers()
            store.getState().setPhase('speaking')
            // The answer arriving is what ends the tool phase — a timer would
            // clear the readout while a slow tool was still running.
            store.getState().setActiveTool(null)
            music.working(false)
            store.getState().pushTurn({ id: turnId, role: 'jarvis', text: '' })
            // After a noticeable wait (not serious mode), drop a quick Stage 5 wrap-up
            // clip right ahead of the answer.
            if (waitedMs >= 3500 && fillersPlayed > 0) {
              const wrap = fillerSession.wrapUp()
              if (wrap) spk.sayClip(fillerClipUrl(wrap), wrap.text)
            }
          }
          store.getState().appendToLastTurn(delta)
          spk.push(delta)
        },
        onTool: (name) => {
          if (stale()) return
          activeToolName = name
          // Only claim the tooling phase while he has nothing to say yet.
          // Setting it unconditionally pinned the machine in 'tooling' for the
          // rest of any answer that called a tool after it started talking,
          // which also broke the reactor's lip-sync for the remainder.
          if (!started) store.getState().setPhase('tooling')
          store.getState().setActiveTool(name)
          sfx.play('tool')
          music.working(true)
          // Fire the first filler immediately if a tool starts before the 900ms timer.
          if (!started && fillersPlayed === 0 && !fillerStopped) {
            if (fillerTimer) clearTimeout(fillerTimer)
            fillerTimer = null
            playNextFiller()
          }
        },
      })

      if (stale()) return
      haltFillers()

      // The bridge keeps conversation state in its own session, so history is
      // only threaded through on the direct path.
      if (!usingBridge) {
        history.current.push({ role: 'user', content: said })
        history.current.push({ role: 'assistant', content: text || '…' })
        if (history.current.length > 16) {
          history.current = history.current.slice(-16)
        }
      }

      await spk.end()
      if (stale()) return
      sfx.play('done')
    } catch (err) {
      if (stale()) return
      haltFillers()
      console.error(err)
      sfx.play('error')
      store
        .getState()
        .setError(err instanceof Error ? err.message : 'Something went wrong.')
      // Speak a plain failure line immediately instead of leaving silence.
      if (!started) {
        spk.say('That failed. Want me to try again?')
        await spk.end()
      }
    } finally {
      haltFillers()
      if (stopFillersRef.current === haltFillers) stopFillersRef.current = null
      if (!stale()) {
        speaker.current = null
        sfx.duck(false)
        music.duck(false)
        store.getState().setActiveTool(null)
        music.working(false)
        // Stay open when the microphone is on; in text-only mode drop straight
        // back to dormant without chiming or opening the mic.
        if (store.getState().micEnabled) {
          listen(FOLLOW_UP_MS)
        } else {
          store.getState().setCaption('')
          store.getState().setPhase('dormant')
        }
      }
    }
  }

  // -- voice events ---------------------------------------------------------

  /** What the voice loop should do with what it hears, derived from phase. */
  const mode = (): VoiceMode => {
    if (!store.getState().micEnabled) return 'deaf'
    switch (store.getState().phase) {
      case 'offline':
      case 'boot':
        return 'deaf'
      case 'dormant':
        return 'wake'
      case 'waking':
      case 'listening':
        return 'command'
      default:
        return 'guard' // thinking, tooling, speaking
    }
  }

  const onWake = (trailing: string) => {
    const phase = store.getState().phase
    if (phase === 'offline' || phase === 'boot') return

    store.getState().setError(null)
    sfx.play('wake')

    // "Jarvis, what's happening in AI this week" in one breath. Waiting for a
    // greeting he didn't need is the most common way an assistant wastes time.
    if (trailing) {
      void respond(trailing)
      return
    }

    store.getState().setPhase('waking')
    silence()

    // Answer to his name. Deliberately NOT awaited any more: the microphone is
    // already open and the echo filter knows his voice, so the user can talk
    // straight over the greeting instead of waiting it out.
    const greeting = createSpeaker()
    speaker.current = greeting
    greeting.say(attention())
    void greeting.end()

    listen(AWAIT_SPEECH_MS)
  }

  /**
   * Someone started talking. This is the whole point of the rewrite: he stops,
   * immediately, whatever he was doing.
   */
  const onSpeechStart = () => {
    clearIdle()
    const phase = store.getState().phase
    if (phase === 'offline' || phase === 'boot' || phase === 'dormant') return

    const wasBusy =
      phase === 'thinking' || phase === 'tooling' || phase === 'speaking'

    silence()
    if (wasBusy) {
      // Abandon the answer in flight. The turn counter moves in respond()'s
      // replacement; bumping it here covers the case where nothing replaces it.
      turn.current++
      interrupt()
      store.getState().setActiveTool(null)
      music.working(false)
      sfx.duck(false)
      music.duck(false)
    }
    store.getState().setPhase('listening')
    // Always re-arm the idle timer: if a loud echo triggered onSpeechStart and
    // is later dropped by isEcho(), Rika must fall back to dormant instead of
    // staying wedged in 'listening' forever.
    idleTimer.current = setTimeout(goDormant, AWAIT_SPEECH_MS)
  }

  const onUtterance = (text: string) => {
    const phase = store.getState().phase
    if (phase === 'offline' || phase === 'boot' || phase === 'dormant') return

    // People keep using her name as a vocative once they're already talking to
    // her. Strip it rather than sending "rika" to the model as a question.
    if (BARE_NAME.test(text)) {
      listen(AWAIT_SPEECH_MS)
      return
    }
    const said = text.replace(LEADING_NAME, '').trim()
    if (!said) {
      listen(AWAIT_SPEECH_MS)
      return
    }

    void respond(said)
  }

  const onPartial = (text: string) => {
    store.getState().setCaption(text)
  }

  const onVoiceError = (message: string) => {
    store.getState().setError(message)
  }

  const onTextSubmit = (raw: string) => {
    const said = raw.trim()
    if (!said) return
    const phase = store.getState().phase
    if (phase === 'offline' || phase === 'boot') return
    if (phase === 'thinking' || phase === 'tooling' || phase === 'speaking') {
      silence()
      interrupt()
    }
    void respond(said)
  }

  /**
   * Turn the microphone completely OFF or back ON.
   * Turning it off stops the voice loop and releases the underlying
   * MediaStream tracks so zero room audio is captured and the OS mic
   * indicator turns off, and notifies the brain so Rika knows she is
   * receiving text-only input.
   */
  const setMic = async (enabled: boolean) => {
    const seq = ++micSeq.current
    const s = store.getState()
    s.setMicEnabled(enabled)
    setInputMode(enabled)

    if (!enabled) {
      voice.current?.stop()
      voice.current = null
      releaseMic()
      const curPhase = store.getState().phase
      if (curPhase === 'listening' || curPhase === 'waking') {
        clearIdle()
        store.getState().setCaption('')
        store.getState().setPhase('dormant')
      }
      console.log('[jarvis] microphone OFF (text-only mode)')
      return
    }

    console.log('[jarvis] microphone ON (voice + text mode)')
    const curPhase = store.getState().phase
    if (curPhase === 'offline' || curPhase === 'boot') return

    try {
      await startAnalyser()
    } catch {
      console.warn('[jarvis] no microphone stream for analyser on mic re-enable')
    }
    if (seq !== micSeq.current || !store.getState().micEnabled) return

    if (!voice.current) {
      const nextVoice = await startVoice({
        mode,
        onWake,
        onSpeechStart,
        onPartial,
        onUtterance,
        onError: onVoiceError,
      })
      if (seq !== micSeq.current || !store.getState().micEnabled) {
        nextVoice.stop()
        releaseMic()
        return
      }
      voice.current = nextVoice
      voice.current.syncGuard?.()
    }
  }

  // -- power on -------------------------------------------------------------

  const powerOn = async () => {
    // The ignition button and the space bar can both land here, and the phase
    // only moves after the first await — so without this a double press boots
    // twice, arming two voice loops and two download polls.
    if (booting.current) return
    booting.current = true

    try {
      await ignite()
    } catch (err) {
      // The guard must not outlive a failed boot. Audio unlock can be refused,
      // the microphone prompt dismissed, the bridge unreachable at the wrong
      // moment — and with the flag still latched the ignition button was dead
      // for the rest of the page, recoverable only by reloading. Reset it and
      // put the button back so the user can simply press it again.
      booting.current = false
      console.error('[jarvis] power-up failed:', err)
      store.getState().setPhase('offline')
      store
        .getState()
        .setError(
          err instanceof Error
            ? `Power-up failed: ${err.message}`
            : 'Power-up failed. Click to try again.',
        )
    }
  }

  const ignite = async () => {
    const s = store.getState()

    // Must happen inside the click handler — browsers won't start an
    // AudioContext or speech synthesis without a user gesture.
    await sfx.unlockAudio()
    sfx.play('boot')

    s.setPhase('boot')

    watchServers((servers) => store.getState().setConnected(servers))
    watchPanels((panel) => store.getState().pushPanel(panel))
    watchBlades((blade) => store.getState().pushBlade(blade))

    /**
     * JARVIS asking to see something.
     *
     * Announced on screen for as long as it takes, with whatever he said he was
     * looking for. The camera's own light is on too, but a hardware light that
     * appears with no explanation is exactly the thing that makes people
     * distrust an assistant — so the interface says it before they have to ask.
     */
    watchCapture(async (req) => {
      const note =
        req.mode === 'watch'
          ? req.when === 'past'
            ? req.reason || 'reviewing the last few seconds'
            : `${req.reason || 'watching'} · ${req.seconds}s`
          : req.reason || 'taking a look'
      store.getState().setLooking(note)

      // The past is only available if something has been remembering it, and
      // that only happens while the camera is on screen. Answering plainly
      // beats opening the camera and recording the next few seconds instead,
      // which is a different question from the one that was asked.
      if (req.mode === 'watch' && req.when === 'past' && camera.bufferedSeconds() < 1) {
        store.getState().setLooking(null)
        return {
          error:
            'There is no recent footage — the camera has to be open on screen ' +
            'for me to remember what just happened. Ask me to open the camera, ' +
            'and I can watch from then on.',
        }
      }

      // Held for the whole capture. Without this the stream can be torn down by
      // whoever else was using it half way through a six-second watch.
      let held = false
      try {
        await camera.holdCamera()
        held = true
        if (req.mode === 'look') return camera.grabFrame()
        if (req.when === 'past') {
          const grid = camera.recentGrid(req.seconds, 9)
          return grid ?? { error: 'There is not enough recent footage to review.' }
        }
        return await camera.watchAhead(req.seconds, 9)
      } catch (err) {
        return {
          error:
            (err as DOMException)?.name === 'NotAllowedError'
              ? 'The camera is not permitted, so I cannot see anything.'
              : `The camera could not be read: ${(err as Error)?.message ?? err}`,
        }
      } finally {
        if (held) camera.releaseCamera()
        store.getState().setLooking(null)
      }
    })

    // The interface is JARVIS's to drive. These arrive out of band, pushed
    // mid-turn the way panels are, so a command can retint the reactor or put
    // something into orbit while he is still speaking the sentence about it.
    watchUi((op, args) => {
      const s = store.getState()
      const a = (args ?? {}) as Record<string, never>
      switch (op) {
        case 'patch':
          s.applyUi(args)
          break
        case 'orbit':
          if (a.action === 'add') s.addOrbit(args)
          else if (a.action === 'remove') s.removeOrbit(String(a.id))
          else s.clearOrbits()
          break
        case 'effect':
          s.fireEffect(a.kind)
          break
        case 'reset':
          s.resetUi()
          break
        case 'screen':
          s.clearScreen(a.what ?? 'all')
          break
        default:
          console.warn('[jarvis] unknown ui op:', op, args)
      }
    })
    // In bridge mode the conversation lives in the agent session, which is tied
    // to the socket — so a drop silently wipes his memory while the transcript
    // on screen still shows it. Better to say so than to let him quietly forget.
    watchConnection((state) => {
      if (state === 'lost') {
        store.getState().setError('Bridge connection lost — reconnecting.')
      } else if (state === 'reconnected') {
        store
          .getState()
          .setError('Bridge reconnected. The previous conversation was not kept.')
        // Re-probe bridge speech capabilities on reconnect so a slow boot
        // never permanently traps the app on the broken Electron Web Speech API.
        void probeCapabilities().then(async (c) => {
          store.getState().setVoice(currentVoiceName())
          if (c.stt && voiceDiag.engine === 'browser' && voice.current && store.getState().micEnabled) {
            voice.current.stop()
            voice.current = await startVoice({
              mode,
              onWake,
              onSpeechStart,
              onPartial,
              onUtterance,
              onError: onVoiceError,
            })
          }
        })
      }
    })
    const warming = warm().catch((err: Error) => s.setError(err.message))

    if (!usingBridge && !env.anthropicKey) {
      s.setError(
        'No Anthropic API key — copy .env.example to .env.local and set VITE_ANTHROPIC_API_KEY.',
      )
    }

    // Pull the neural voice down during the boot sequence so the first
    // "Hey Jarvis" isn't waiting on an 86MB download. Deliberately not awaited
    // — if it's slow, JARVIS comes up on the system voice and swaps over the
    // moment the model is ready.
    if (TTS_ENGINE === 'kokoro') {
      void kokoro.load()
      voicePoll.current = setInterval(() => {
        const p = kokoro.loadProgress()
        if (kokoro.isReady() || kokoro.isUnavailable()) {
          store.getState().setBootNote('')
          if (voicePoll.current) clearInterval(voicePoll.current)
          voicePoll.current = null
        } else if (p > 0 && p < 1) {
          store.getState().setBootNote(`voice ${Math.round(p * 100)}%`)
        }
      }, 200)
    }

    // Short beat for the boot chime to land before Rika speaks her intro.
    await new Promise((r) => setTimeout(r, 1200))
    await warming
    store.getState().setConnected(connectedLabels())

    // Ask the bridge which speech engines exist before the loop starts, so the
    // first turn uses /stt when a key is present and the browser fallback when
    // it is not — no flag, no reload.
    await probeCapabilities()
    store.getState().setVoice(currentVoiceName())
    setInputMode(store.getState().micEnabled)

    if (store.getState().micEnabled) {
      // The analyser is what makes the reactor pulse with your voice. It needs a
      // getUserMedia stream; speech recognition does not, and gets its own. So a
      // failure here costs the animation and nothing else — saying "voice input
      // is unavailable" was both alarming and untrue.
      try {
        await startAnalyser()
      } catch {
        console.warn(
          '[jarvis] no microphone stream — the reactor will not pulse with your ' +
            'voice. Speech recognition is unaffected.',
        )
      }

      // One voice loop, started once, running until the page closes (or muted).
      const bootedVoice = await startVoice({
        mode,
        onWake,
        onSpeechStart,
        onPartial,
        onUtterance,
        onError: onVoiceError,
      })
      if (store.getState().micEnabled) {
        voice.current = bootedVoice
      } else {
        bootedVoice.stop()
        releaseMic()
      }
    }

    // Speak Rika's boot intro while still in 'boot' (deaf) mode so she never
    // wakes herself up on her own greeting. Cap wait at 5s so a slow TTS never
    // blocks readiness.
    const introLine = bootIntro()
    store.getState().pushTurn({ id: newId(), role: 'jarvis', text: introLine })
    const intro = createSpeaker()
    speaker.current = intro
    intro.say(introLine)
    await Promise.race([
      intro.end(),
      new Promise<void>((r) => setTimeout(r, 5000)),
    ]).finally(() => {
      if (speaker.current === intro) speaker.current = null
      const d = (window as unknown as Record<string, unknown>).__tts
      console.log('[jarvis] intro tts →', JSON.stringify(d))
    })

    store.getState().setPhase('dormant')
  }

  // -- desktop auto-boot & terminal IPC -------------------------------------

  useEffect(() => {
    voice.current?.syncGuard?.()
  }, [phase])

  useEffect(() => {
    const desktop = (
      window as unknown as {
        jarvisDesktop?: {
          onTerminalSend?: (cb: (text: string) => void) => () => void
          onTerminalStop?: (cb: () => void) => () => void
          onTerminalMic?: (cb: (enabled: boolean) => void) => () => void
        }
      }
    ).jarvisDesktop

    const offSend = desktop?.onTerminalSend?.((text) => onTextSubmit(text))
    const offStop = desktop?.onTerminalStop?.(() => {
      if (store.getState().phase !== 'offline') goDormant()
    })
    const offMic = desktop?.onTerminalMic?.((enabled) => {
      void setMic(enabled)
    })

    if (desktop && !autoBooted.current && store.getState().phase === 'offline') {
      autoBooted.current = true
      void powerOn()
    }

    return () => {
      offSend?.()
      offStop?.()
      offMic?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const desktop = (window as unknown as { jarvisDesktop?: unknown }).jarvisDesktop
    let clapLive: { stop: () => void } | null = null
    let clapGone = false
    if (!desktop && phase === 'offline') {
      void listenForClap(() => {
        if (!clapGone) void powerOn()
      }).then((l) => {
        if (clapGone) l.stop()
        else clapLive = l
      })
    }
    return () => {
      clapGone = true
      clapLive?.stop()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase])

  // -- level pump + keys ----------------------------------------------------

  useEffect(() => {
    let raf = 0

    const pump = () => {
      const st = store.getState()
      // While speaking, follow JARVIS's own output rather than the mic, so the
      // orb lip-syncs instead of reacting to room noise.
      const lvl =
        st.phase === 'speaking' && speaker.current
          ? speaker.current.level()
          : micLevel()
      st.setLevel(lvl)
      raf = requestAnimationFrame(pump)
    }
    pump()

    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return

      // V auditions the next British voice installed on this machine. Which
      // ones exist varies per Mac, so hearing them beats trusting a ranking.
      // Bare V only — ⌘V and ⌃V are paste, and swallowing those was rude.
      if (
        e.key === 'v' &&
        !e.repeat &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        e.preventDefault()
        const name = cycleVoice()
        store.getState().setVoice(name)
        silence()
        const demo = createSpeaker()
        speaker.current = demo
        demo.say(`Voice set to ${name.replace(/\(.*?\)/g, '').trim()}. Rika here.`)
        void demo.end()
        return
      }

      // G puts the camera on and starts tracking hands. Off by default and
      // never implicit: a webcam that turns itself on because an interface
      // thought it might be useful is not a trade anyone agreed to.
      if (e.key === 'g' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        const on = store.getState().gestures
        if (on) {
          hands.disableHands()
          store.getState().setGestures(false)
        } else {
          store.getState().setError(null)
          void hands
            .enableHands()
            .then(() => store.getState().setGestures(true))
            .catch((err: Error) => {
              store.getState().setGestures(false)
              store
                .getState()
                .setError(
                  err?.name === 'NotAllowedError'
                    ? 'Camera access denied — gesture control is unavailable.'
                    : `Gesture control failed to start: ${err?.message ?? err}`,
                )
            })
        }
        return
      }

      // T speaks a fixed line, bypassing the wake word, the recogniser and the
      // model entirely. When "I can't hear him" is the report, this is the one
      // keypress that separates a broken voice engine from a broken voice loop
      // — and it prints the verdict rather than making you infer it.
      if (e.key === 't' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        silence()
        const t = createSpeaker()
        speaker.current = t
        t.say("Audio test. If you can hear this, Rika's voice is working.")
        void t.end().then(() => {
          const d = (window as unknown as Record<string, Record<string, unknown>>).__tts
          console.info('[jarvis] audio test →', d)
          if (d && d.started === 0 && d.rescued === 0) {
            store.getState().setError(
              `No sound produced. engine=${d.engine} voice=${d.voice} error=${d.lastError || 'none'}`,
            )
          }
        })
        return
      }

      // M toggles the microphone on/off (text-only mode).
      if (e.key === 'm' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        void setMic(!store.getState().micEnabled)
        return
      }

      // Escape stands the whole thing down — the one thing the old build had
      // no key for at all.
      if (e.key === 'Escape') {
        e.preventDefault()
        if (store.getState().phase !== 'offline') goDormant()
        return
      }

      // Space starts a turn without the wake word. Worth using while filming so
      // a missed wake word doesn't cost a take.
      if (e.code !== 'Space' || e.repeat) return
      e.preventDefault()

      const phase = store.getState().phase
      if (phase === 'offline') {
        void powerOn()
      } else if (phase === 'boot') {
        /* ignore — the boot sequence owns the phase until it finishes */
      } else if (!store.getState().micEnabled) {
        /* mic is off — text-only mode */
      } else if (
        phase === 'thinking' ||
        phase === 'tooling' ||
        phase === 'speaking'
      ) {
        onSpeechStart()
        listen(AWAIT_SPEECH_MS)
      } else {
        onWake('')
      }
    }
    window.addEventListener('keydown', onKey)

    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('keydown', onKey)
      clearIdle()
      if (voicePoll.current) clearInterval(voicePoll.current)
      voice.current?.stop()
      speaker.current?.cancel()
      // The camera must not outlive the page that turned it on.
      hands.disableHands()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <>
      <Scene />
      <Hud />
      <Boot />
      <Diagnostics />
      <Ignition onStart={() => void powerOn()} />
    </>
  )
}
