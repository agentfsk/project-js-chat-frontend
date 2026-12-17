import type {
  CallActivePayload,
  CallAnsweredPayload,
  CallEndedPayload,
  CallIncomingPayload,
  CallMode,
  CallRejectedPayload,
  CallSignalData,
  CallSignalPayload,
  UserProfile,
  CallKeyPackage,
  E2EEContext,
} from './types'
import { useCallStore } from './store/calls'
import { CallEngine } from './webrtc'
import {
  emitCallAnswer,
  emitCallHangup,
  emitCallOffer,
  emitCallReject,
  emitCallSignal,
} from './socket'
import { generateIdentityKeyPair, generateX25519KeyPair, generateSignedPreKeyPair, generatePreKeyPair, generatePreKeyBundle, createKeyPackage, computeSharedSecret, parseKeyPackage, type IdentityKeyPair, type SignedPreKeyPair, type PreKeyPair } from './crypto/x3dh'
import { DoubleRatchet } from './crypto/doubleRatchet'
import { computeSafetyNumber } from './crypto/safetyNumber'
import { SFrameEncryptor, SFrameDecryptor } from './crypto/sframe'

const RING_TIMEOUT_MS = 30_000
const PRE_KEY_COUNT = 100

function encodeStoredValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { __b64: btoa(String.fromCharCode(...value)) }
  }
  if (Array.isArray(value)) return value.map(encodeStoredValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, nested]) => [
        key,
        encodeStoredValue(nested),
      ]),
    )
  }
  return value
}

function decodeStoredValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeStoredValue)
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (typeof record.__b64 === 'string') {
      const binary = atob(record.__b64)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
      return bytes
    }
    const keys = Object.keys(record)
    if (keys.length > 0 && keys.every((key) => /^\d+$/.test(key))) {
      const sorted = [...keys].sort((a, b) => Number(a) - Number(b))
      return Uint8Array.from(sorted, (key) => Number(record[key]))
    }
    return Object.fromEntries(
      Object.entries(record).map(([key, nested]) => [key, decodeStoredValue(nested)]),
    )
  }
  return value
}

function readStoredJson<T>(key: string): T | null {
  const raw = localStorage.getItem(key)
  if (!raw) return null
  return decodeStoredValue(JSON.parse(raw)) as T
}

function writeStoredJson(key: string, value: unknown): void {
  localStorage.setItem(key, JSON.stringify(encodeStoredValue(value)))
}

let identityKeyPair: IdentityKeyPair | null = null
let signedPreKeyPair: SignedPreKeyPair | null = null
let preKeys: PreKeyPair[] = []

async function initializeIdentityKeys(): Promise<void> {
  const storedIdentity = readStoredJson<IdentityKeyPair>('messenger_identity_key_pair')
  if (storedIdentity) {
    identityKeyPair = storedIdentity
  } else {
    identityKeyPair = generateIdentityKeyPair()
    writeStoredJson('messenger_identity_key_pair', identityKeyPair)
  }

  const storedSignedPreKey = readStoredJson<SignedPreKeyPair>('messenger_signed_pre_key')
  if (storedSignedPreKey) {
    signedPreKeyPair = storedSignedPreKey
  } else if (identityKeyPair) {
    signedPreKeyPair = generateSignedPreKeyPair(identityKeyPair.privateKey, Date.now())
    writeStoredJson('messenger_signed_pre_key', signedPreKeyPair)
  } else {
    throw new Error('Identity key pair not available')
  }

  preKeys = readStoredJson<PreKeyPair[]>('messenger_pre_keys') ?? []

  if (preKeys.length < PRE_KEY_COUNT) {
    const newPreKeys: PreKeyPair[] = []
    for (let i = 0; i < PRE_KEY_COUNT - preKeys.length; i++) {
      newPreKeys.push(generatePreKeyPair(Date.now() + i))
    }
    preKeys = [...preKeys, ...newPreKeys]
    writeStoredJson('messenger_pre_keys', preKeys)
  }
}

function getKeyPackage(): CallKeyPackage | null {
  if (!identityKeyPair || !signedPreKeyPair || preKeys.length === 0) {
    return null
  }
  const ephemeralKeyPair = generateX25519KeyPair()
  const oneTimePreKey = preKeys.shift()!
  const preKeyBundle = generatePreKeyBundle(identityKeyPair, signedPreKeyPair, preKeys)
  const keyPackage = createKeyPackage(preKeyBundle, ephemeralKeyPair, oneTimePreKey)
  writeStoredJson('messenger_pre_keys', preKeys)
  return keyPackage
}

function createE2EEContext(
  _callId: string,
  isInitiator: boolean,
  localKeyPackage: CallKeyPackage,
  remoteKeyPackage: CallKeyPackage
): E2EEContext {
  const localIdentityKey = parseKeyPackage(localKeyPackage).identityKey
  const remoteIdentityKey = parseKeyPackage(remoteKeyPackage).identityKey
  const safetyNumber = computeSafetyNumber(localIdentityKey, remoteIdentityKey)

  const preKeyBundle = parseKeyPackage(remoteKeyPackage)
  const ephemeralKeyPair = generateIdentityKeyPair()
  if (!identityKeyPair || !signedPreKeyPair) {
    throw new Error('Identity keys not initialized')
  }
  const sharedSecret = computeSharedSecret(
    identityKeyPair,
    signedPreKeyPair,
    preKeys[0] ?? undefined,
    ephemeralKeyPair,
    remoteKeyPackage
  )

  const ratchet = new DoubleRatchet()
  if (isInitiator) {
    ratchet.initialize(sharedSecret, ephemeralKeyPair, preKeyBundle.ephemeralKey)
  } else {
    ratchet.initializeAsResponder(sharedSecret, preKeyBundle.ephemeralKey)
  }

  const sendingKey = ratchet.ratchetSend().messageKey
  const receivingKey = ratchet.ratchetReceive({ dh: preKeyBundle.ephemeralKey, pn: 0, n: 0 })

  const encryptor = new SFrameEncryptor(sendingKey, 0)
  const decryptor = new SFrameDecryptor(receivingKey, 0)

  return {
    encryptor,
    decryptor,
    ratchet,
    safetyNumber,
    keyId: 0,
    localKeyPackage,
    remoteKeyPackage,
  }
}

let engine: CallEngine | null = null
let e2eeContext: E2EEContext | null = null
const ENDED_DISMISS_MS = 4_000

let pendingOfferSdp: string | null = null
let pendingSignals: CallSignalData[] = []
let ringTimeout: ReturnType<typeof setTimeout> | null = null
let clearTimeoutHandle: ReturnType<typeof setTimeout> | null = null

function cancelRingTimeout(): void {
  if (ringTimeout !== null) {
    clearTimeout(ringTimeout)
    ringTimeout = null
  }
}

function cancelClearTimeout(): void {
  if (clearTimeoutHandle !== null) {
    clearTimeout(clearTimeoutHandle)
    clearTimeoutHandle = null
  }
}

function scheduleClear(): void {
  cancelClearTimeout()
  clearTimeoutHandle = setTimeout(() => {
    const state = useCallStore.getState()
    if (state.phase === 'ended') state.clear()
  }, ENDED_DISMISS_MS)
}

function teardownEngine(): void {
  cancelRingTimeout()
  if (engine) {
    engine.teardown()
    engine = null
  }
  e2eeContext = null
  pendingOfferSdp = null
  pendingSignals = []
}

function endCall(error?: string): void {
  teardownEngine()
  useCallStore.getState().end(error)
  scheduleClear()
}

function createEngine(polite: boolean): CallEngine {
  teardownEngine()
  engine = new CallEngine({
    polite,
    encryptionContext: e2eeContext ?? undefined,
    onSignal: (data) => {
      const state = useCallStore.getState()
      if (state.callId) void emitCallSignal(state.callId, data).catch(() => {})
    },
    onRemoteStream: (stream) => {
      useCallStore.getState().setStreams({
        localStream: engine?.getLocalStream() ?? null,
        remoteStream: stream,
      })
    },
    onRemoteVideo: (active) => {
      useCallStore.getState().setRemoteVideo(active)
    },
    onFailure: (message) => {
      const state = useCallStore.getState()
      if (state.phase === 'idle' || state.phase === 'ended') return
      endCall(message)
    },
  })
  return engine
}

function startRingTimeout(callId: string): void {
  cancelRingTimeout()
  ringTimeout = setTimeout(() => {
    const state = useCallStore.getState()
    if (state.callId !== callId) return
    if (state.phase === 'calling') {
      void emitCallHangup(callId, 'no-answer').catch(() => {})
      endCall('Нет ответа')
      return
    }
    if (state.phase === 'ringing') {
      teardownEngine()
      useCallStore.getState().end()
      scheduleClear()
    }
  }, RING_TIMEOUT_MS)
}

let startingCall = false
let acceptingCall = false

export async function startCall(params: {
  channelId: number
  mode: CallMode
  peer: UserProfile
}): Promise<void> {
  const state = useCallStore.getState()
  if (state.phase !== 'idle' && state.phase !== 'ended') return
  if (startingCall) return
  startingCall = true
  cancelClearTimeout()

  try {
    let localKeyPackage: CallKeyPackage | null = null
    try {
      await initializeIdentityKeys()
      localKeyPackage = getKeyPackage()
    } catch {
      endCall('Не удалось подготовить ключи для звонка')
      return
    }
    if (!localKeyPackage) {
      endCall('E2EE keys not available')
      return
    }

    const callId = crypto.randomUUID()
    state.beginOutgoing({ callId, channelId: params.channelId, mode: params.mode, peer: params.peer, localKeyPackage })

    const localEngine = createEngine(false)
    try {
      await localEngine.startLocalMedia(params.mode)
    } catch {
      endCall('Не удалось получить доступ к микрофону или камере')
      return
    }
    state.setStreams({ localStream: localEngine.getLocalStream(), remoteStream: null })

    let offer: string
    try {
      offer = await localEngine.createOffer()
    } catch {
      endCall('Не удалось установить соединение')
      return
    }

    try {
      const result = await emitCallOffer({ callId, channelId: params.channelId, mode: params.mode, sdp: offer, keyPackage: localKeyPackage })
      if (result.outcome === 'offline') {
        endCall('Пользователь не в сети')
        return
      }
      if (result.outcome === 'busy') {
        endCall('Пользователь сейчас занят')
        return
      }
      startRingTimeout(callId)
    } catch (err) {
      endCall(err instanceof Error ? err.message : 'Не удалось вызвать абонента')
    }
  } finally {
    startingCall = false
  }
}

export async function accept(): Promise<void> {
  const state = useCallStore.getState()
  if (state.phase !== 'ringing' || state.direction !== 'incoming' || !state.peer) return
  if (acceptingCall) return
  acceptingCall = true
  cancelClearTimeout()
  cancelRingTimeout()

  const callId = state.callId
  const mode = state.mode
  const offerSdp = pendingOfferSdp
  if (!callId || !offerSdp) {
    acceptingCall = false
    return
  }

  try {
    try {
      await initializeIdentityKeys()
    } catch {
      endCall('Не удалось подготовить ключи для звонка')
      return
    }

    const current = useCallStore.getState()
    if (current.phase !== 'ringing' || current.callId !== callId) return

    let localKeyPackage: CallKeyPackage | null = null
    try {
      localKeyPackage = getKeyPackage()
    } catch {
      endCall('Не удалось подготовить ключи для звонка')
      return
    }
    if (!localKeyPackage) {
      endCall('E2EE keys not available')
      return
    }

    const remoteKeyPackage = state.remoteKeyPackage
    if (remoteKeyPackage) {
      try {
        e2eeContext = createE2EEContext(callId, false, localKeyPackage, remoteKeyPackage)
        useCallStore.getState().setSafetyNumber(e2eeContext.safetyNumber)
      } catch {
        e2eeContext = null
      }
    }

    const queuedSignals = [...pendingSignals]
    pendingSignals = []
    const localEngine = createEngine(true)
    try {
      await localEngine.startLocalMedia(mode)
    } catch {
      endCall('Не удалось получить доступ к микрофону или камере')
      return
    }

    const afterMedia = useCallStore.getState()
    if (afterMedia.phase !== 'ringing' || afterMedia.callId !== callId) {
      localEngine.teardown()
      if (engine === localEngine) engine = null
      return
    }
    state.setStreams({ localStream: localEngine.getLocalStream(), remoteStream: null })

    for (const data of queuedSignals) {
      void localEngine.handleSignal(data).catch(() => {})
    }
    pendingSignals = []

    let answer: string
    try {
      answer = await localEngine.acceptIncoming(offerSdp)
    } catch {
      endCall('Не удалось установить соединение')
      return
    }
    state.activate()
    pendingOfferSdp = null
    void emitCallAnswer(callId, answer, localKeyPackage).catch((err: unknown) => {
      endCall(err instanceof Error ? err.message : 'Не удалось ответить на звонок')
    })
  } finally {
    acceptingCall = false
  }
}

export function decline(): void {
  const state = useCallStore.getState()
  if (state.phase !== 'ringing' || state.direction !== 'incoming') return
  const callId = state.callId
  teardownEngine()
  state.end()
  scheduleClear()
  if (callId) void emitCallReject(callId).catch(() => {})
}

export function hangup(reason = 'hangup'): void {
  const state = useCallStore.getState()
  if (state.phase !== 'calling' && state.phase !== 'ringing' && state.phase !== 'active') return
  const callId = state.callId
  teardownEngine()
  state.end()
  scheduleClear()
  if (callId) void emitCallHangup(callId, reason).catch(() => {})
}

export async function toggleMic(): Promise<void> {
  const state = useCallStore.getState()
  if (state.phase !== 'active' || !engine) return
  const next = !state.micOn
  engine.setMicEnabled(next)
  state.setMic(next)
  state.setError(null)
}

export async function toggleCam(): Promise<void> {
  const state = useCallStore.getState()
  if (state.phase !== 'active' || !engine) return
  const next = !state.camOn
  if (next) state.setError(null)
  try {
    await engine.setCamEnabled(next)
  } catch (err) {
    const name = err instanceof DOMException ? err.name : ''
    const message =
      name === 'NotAllowedError'
        ? 'Доступ к камере запрещён — разрешите его в настройках браузера'
        : name === 'NotReadableError'
          ? 'Камера сейчас недоступна — она может быть занята другим приложением'
          : name === 'NotFoundError'
            ? 'Камера не найдена на этом устройстве'
            : 'Не удалось включить камеру'
    state.setError(message)
    return
  }
  state.setCam(next)
}

export async function startShare(): Promise<void> {
  const state = useCallStore.getState()
  if (state.phase !== 'active' || !engine) return
  try {
    await engine.startScreenShare()
  } catch {
    state.setError('Не удалось начать демонстрацию экрана')
    return
  }
  state.setError(null)
  state.setScreen(true)
}

export async function stopShare(): Promise<void> {
  const state = useCallStore.getState()
  if (!engine || !state.screenOn) return
  try {
    await engine.stopScreenShare()
  } catch {
    return
  }
  state.setError(null)
  state.setScreen(false)
}

export function onCallIncoming(payload: CallIncomingPayload & { keyPackage?: CallKeyPackage }): void {
  const state = useCallStore.getState()
  if (state.phase === 'calling' || state.phase === 'ringing' || state.phase === 'active') return
  cancelClearTimeout()
  pendingOfferSdp = payload.sdp
  pendingSignals = []
  state.beginIncoming(payload)
  startRingTimeout(payload.callId)
}

export async function onCallAnswered(payload: CallAnsweredPayload & { keyPackage?: CallKeyPackage }): Promise<void> {
  const state = useCallStore.getState()
  if (state.phase !== 'calling' || state.callId !== payload.callId) return
  cancelRingTimeout()
  if (!engine) return
  try {
    await engine.handleSignal({ type: 'answer', sdp: payload.sdp })
  } catch {
    endCall('Не удалось установить соединение')
    return
  }
  const latest = useCallStore.getState()
  if (latest.phase !== 'calling' || latest.callId !== payload.callId) return

  if (payload.keyPackage && e2eeContext) {
    const localKeyPackage = latest.localKeyPackage
    if (localKeyPackage) {
      try {
        e2eeContext = createE2EEContext(payload.callId, true, localKeyPackage, payload.keyPackage)
        useCallStore.getState().setSafetyNumber(e2eeContext.safetyNumber)
      } catch {
        e2eeContext = null
      }
    }
  }

  latest.activate()
}

export function onCallSignal(payload: CallSignalPayload): void {
  const state = useCallStore.getState()
  if (state.callId !== payload.callId) return
  if (state.phase === 'idle' || state.phase === 'ended') return
  if (!engine) {
    pendingSignals.push(payload.data)
    return
  }
  engine.handleSignal(payload.data).catch(() => {})
}

export function onCallRejected(payload: CallRejectedPayload): void {
  const state = useCallStore.getState()
  if (state.callId !== payload.callId || state.phase !== 'calling') return
  endCall('Собеседник отклонил вызов')
}

export function onCallEnded(payload: CallEndedPayload): void {
  const state = useCallStore.getState()
  if (state.callId !== payload.callId) return
  if (payload.reason === 'no-answer' && state.direction === 'incoming') {
    endCall()
    return
  }
  endCall(payload.reason === 'disconnected' ? 'Собеседник отключился' : undefined)
}

export function onCallActive(payload: CallActivePayload): void {
  const state = useCallStore.getState()
  if (state.callId !== payload.callId || state.phase !== 'ringing') return
  state.activate()
}

export function onSocketClosed(): void {
  teardownEngine()
  const state = useCallStore.getState()
  if (state.phase !== 'idle' && state.phase !== 'ended') {
    state.end()
    scheduleClear()
  }
}