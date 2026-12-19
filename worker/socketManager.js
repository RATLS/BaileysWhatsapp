const {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  isJidGroup,
  isJidBroadcast,
  isJidNewsletter,
  isJidStatusBroadcast
} = require("@whiskeysockets/baileys")
const Pino = require("pino")

const { clearSession } = require("./sessionUtils")
const { STATES, setClientState, removeClientState } = require("./clientState")
const Redis = require("ioredis")
const { sendMessageWithMedia } = require("./mediaSender")
const { info, warn, error, clientLog } = require("./logger")
const { toJid } = require("./phone")
const fs = require("fs")
const path = require("path")

const MSGLOGS_DIR = "/logs/msglogs"
let msgLogsDirReady = false
let msgLogsDirInitError = null

function ensureMsgLogsDir() {
  if (msgLogsDirReady || msgLogsDirInitError) return
  try {
    fs.mkdirSync(MSGLOGS_DIR, { recursive: true })
    msgLogsDirReady = true
  } catch (err) {
    msgLogsDirInitError = err
    warn(`⚠️ Could not create msglogs dir: ${err.message}`)
  }
}

const WA_DEVICE_NAME = process.env.WA_DEVICE_NAME || "Admissions - CRM"
const WA_DEVICE_PLATFORM = process.env.WA_DEVICE_PLATFORM || "Linux"
const WA_DEVICE_VERSION = process.env.WA_DEVICE_VERSION || "120.0.0"
const SEND_DELAY_CONFIG_KEY = "wa:config:sendDelay"
const DEFAULT_SEND_DELAY_MIN_MS = 3000
const DEFAULT_SEND_DELAY_MAX_MS = 8000
const MIN_ALLOWED_SEND_DELAY_MS = 500
const MAX_ALLOWED_SEND_DELAY_MS = 120000
const MSGLOG_TTL_MS = 7 * 24 * 60 * 60 * 1000 // 7 days
const WA_VERSION_KEY = "wa:config:waVersion"
const WA_VERSION_TTL_MS = 6 * 60 * 60 * 1000
const WA_VERSION_RETRY_MS = 5 * 60 * 1000

// Separate Redis connections to prevent blocking
const redis = new Redis({
  host: "redis",
  port: 6379,
  password: process.env.REDIS_PASSWORD || undefined,
  enableOfflineQueue: true,
  maxRetriesPerRequest: 3
})

// Separate connection for publishing (non-blocking)
let redisPub = new Redis({
  host: "redis",
  port: 6379,
  password: process.env.REDIS_PASSWORD || undefined,
  enableOfflineQueue: true,
  maxRetriesPerRequest: 3
})

redis.on('error', (err) => error('❌ Redis error:', err.message))
redisPub.on('error', (err) => error('❌ Redis PUB error:', err.message))

// Function to ensure fresh Redis connection for publishing
async function ensurePublishConnection() {
  try {
    await redisPub.ping()
    return redisPub
  } catch (err) {
    warn('⚠️ Redis PUB connection failed, creating new one...')
    redisPub.disconnect()
    redisPub = new Redis({
      host: "redis",
      port: 6379,
      password: process.env.REDIS_PASSWORD || undefined,
      enableOfflineQueue: true,
      maxRetriesPerRequest: 3,
      connectTimeout: 5000,
      commandTimeout: 5000
    })
    await redisPub.ping()
    return redisPub
  }
}

// Bounded FIFO cache satisfying Baileys' CacheStore contract (get/set/del/flushAll).
// Used for msgRetryCounterCache, userDevicesCache, callOfferCache, mediaCache —
// Baileys' defaults are unbounded NodeCache instances which leak per-recipient
// device entries in a long-running send-only worker.
class BoundedCache {
  constructor(maxSize = 500) {
    this._max = maxSize
    this._store = new Map()
  }
  get(key) {
    if (!this._store.has(key)) return undefined
    const value = this._store.get(key)
    this._store.delete(key)
    this._store.set(key, value)
    return value
  }
  set(key, value) {
    if (this._store.has(key)) {
      this._store.delete(key)
    } else if (this._store.size >= this._max) {
      this._store.delete(this._store.keys().next().value)
    }
    this._store.set(key, value)
  }
  del(key) { this._store.delete(key) }
  flushAll() { this._store.clear() }
}

function shouldIgnoreJid(jid) {
  if (!jid) return false
  return (
    isJidGroup(jid) ||
    isJidBroadcast(jid) ||
    isJidNewsletter(jid) ||
    isJidStatusBroadcast(jid)
  )
}

const sockets = new Map()
const connectedClients = new Set()
const senderLoops = new Set()
const senderStopFlags = new Map()
const senderRedisClients = new Map()
const initializingClients = new Set()
const reconnectAttempts = new Map()
const recentNewLoginAt = new Map()
const stoppedClients = new Set()
const reconnectTimers = new Map()
const clientPinoLoggers = new Map()

function getOrCreateClientLogger(clientId) {
  if (!clientPinoLoggers.has(clientId)) {
    clientPinoLoggers.set(
      clientId,
      Pino({ level: "silent" }).child({ level: "silent" })
    )
  }
  return clientPinoLoggers.get(clientId)
}

async function markActive(clientId) {
  try {
    await redis.sadd("wa:clients:active", clientId)
  } catch {}
}

async function markInactive(clientId) {
  try {
    await redis.srem("wa:clients:active", clientId)
  } catch {}
}

// Last state written per client this process lifetime. Used to periodically
// re-assert wa:clients:state into Redis so the dashboard self-heals if that
// hash is ever lost (Redis restart/flush) without a worker restart.
const clientStates = new Map()

async function recordState(clientId, state) {
  clientStates.set(clientId, state)
  await setClientState(clientId, state)
}

async function reassertClientStates() {
  for (const [clientId, state] of clientStates) {
    try {
      await setClientState(clientId, state)
    } catch {}
  }
}

function clearReconnectTimer(clientId) {
  const timer = reconnectTimers.get(clientId)
  if (timer) {
    clearTimeout(timer)
    reconnectTimers.delete(clientId)
  }
}

function scheduleReconnect(clientId, delayMs, task) {
  clearReconnectTimer(clientId)
  const timer = setTimeout(async () => {
    reconnectTimers.delete(clientId)
    try {
      await task()
    } catch (err) {
      clientLog(clientId, "error", `❌ Scheduled reconnect failed: ${err && err.message ? err.message : err}`)
    }
  }, delayMs)
  reconnectTimers.set(clientId, timer)
}

function teardownSocket(clientId) {
  const oldSock = sockets.get(clientId)
  if (oldSock) {
    oldSock.ev.removeAllListeners()
    try { oldSock.end() } catch {}
  }
  sockets.delete(clientId)
  connectedClients.delete(clientId)
}

async function publishEvent(event) {
  let timeoutId
  try {
    const pubClient = await ensurePublishConnection()
    const publishPromise = pubClient.xadd(
      'wa:events:stream',
      'MAXLEN', '~', 10000,
      '*',
      'data', JSON.stringify(event)
    )

    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error(`Publish timeout after 10s`)), 10000)
    })
    const messageId = await Promise.race([publishPromise, timeoutPromise])

    return messageId
  } catch (err) {
    error(`❌ Failed to publish event to stream:`, err.message)
    return null
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId)
    }
  }
}

async function logMessage(clientId, entry) {
  try {
    const key = `wa:msglog:${clientId}`
    await redis.zadd(key, entry.sentAt, JSON.stringify(entry))
    const cutoff = Date.now() - MSGLOG_TTL_MS
    await redis.zremrangebyscore(key, '-inf', cutoff)
    // Rolling key TTL so the whole zset is reclaimable on time and is the
    // eviction victim under Redis volatile-lru (protects wa:clients:state).
    await redis.pexpire(key, MSGLOG_TTL_MS)
  } catch (err) {
    warn(`⚠️ Failed to write message log for ${clientId}: ${err && err.message ? err.message : err}`)
  }

  ensureMsgLogsDir()
  if (msgLogsDirReady) {
    const filePath = path.join(MSGLOGS_DIR, `${clientId}.jsonl`)
    fs.promises.appendFile(filePath, JSON.stringify(entry) + "\n").catch(() => {})
  }
}

// One shared lookup, reused for hours: asking on every reconnect gets us
// rate-limited, and the bundled fallback version goes out of date.
let waVersion = null // { version, checkedAt, ok }
let waVersionLookup = null

async function loadSavedWaVersion() {
  try {
    const saved = JSON.parse(await redis.get(WA_VERSION_KEY))
    return Array.isArray(saved) ? saved : null
  } catch {
    return null
  }
}

async function lookupWaVersion() {
  const web = await fetchLatestWaWebVersion()
  if (web.isLatest) {
    waVersion = { version: web.version, checkedAt: Date.now(), ok: true }
    redis.set(WA_VERSION_KEY, JSON.stringify(web.version)).catch((err) => {
      warn(`⚠️ Failed to save WA version: ${err.message}`)
    })
    return web.version
  }

  let version = waVersion?.version || await loadSavedWaVersion()
  let source = "last good"
  if (!version) {
    const repo = await fetchLatestBaileysVersion()
    version = repo.version
    source = repo.isLatest ? "Baileys repo" : `bundled (repo lookup failed: ${repo.error?.message})`
  }
  warn(`⚠️ WA Web version lookup failed (${web.error?.message}); using ${source} ${version.join(".")}`)
  waVersion = { version, checkedAt: Date.now(), ok: false }
  return version
}

async function getWaVersion() {
  const age = waVersion ? Date.now() - waVersion.checkedAt : Infinity
  if (age < (waVersion?.ok ? WA_VERSION_TTL_MS : WA_VERSION_RETRY_MS)) return waVersion.version
  if (!waVersionLookup) {
    waVersionLookup = lookupWaVersion().finally(() => { waVersionLookup = null })
  }
  return waVersionLookup
}

async function initClient(clientId) {

  if (initializingClients.has(clientId)) {
    return
  }

  if (sockets.has(clientId)) {
    return sockets.get(clientId)
  }

  stoppedClients.delete(clientId)
  initializingClients.add(clientId)

  try{
  // bootingClients.add(clientId)
    await recordState(clientId, STATES.CONNECTING)

    const sessionPath = `/sessions/${clientId}`

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath)

    const version = await getWaVersion()

    const sock = makeWASocket({
      auth: state,
      logger: getOrCreateClientLogger(clientId),
      msgRetryCounterCache: new BoundedCache(500),
      userDevicesCache: new BoundedCache(200),
      callOfferCache: new BoundedCache(50),
      mediaCache: new BoundedCache(50),
      markOnlineOnConnect: false,
      emitOwnEvents: false,
      fireInitQueries: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      shouldIgnoreJid,
      getMessage: async () => undefined,
      version,
      browser: [WA_DEVICE_NAME, WA_DEVICE_PLATFORM, WA_DEVICE_VERSION]
    })

    sockets.set(clientId, sock)
    await markActive(clientId)

    // Start the sender loop immediately so queued messages are consumed as
    // soon as the client connects, even if the worker restarted while the
    // client was in QR_REQUIRED or DISCONNECTED state. The loop safely sleeps
    // until connectedClients includes this clientId.
    startSenderLoop(clientId)

    sock.ev.on("creds.update", saveCreds)

    sock.ev.on("connection.update", async (update) => {
      try {
        const { connection, qr, lastDisconnect, isNewLogin } = update

      if (isNewLogin) {
        recentNewLoginAt.set(clientId, Date.now())
      }

      if (qr) {
        await recordState(clientId, STATES.QR_REQUIRED)
        await redis.set(`wa:qr:${clientId}`, qr, "EX", 120)
        
        // Try to publish, retry once if fails
        let published = await publishEvent({ type: "qr", clientId, qr })
        if (!published) {
          await sleep(500)
          published = await publishEvent({ type: "qr", clientId, qr })
        }

        if (!published) {
          clientLog(clientId, "error", "   ❌ QR publish failed after retry")
        }
      }

      if (connection === "open") {
        clearReconnectTimer(clientId)
        reconnectAttempts.delete(clientId)
        recentNewLoginAt.delete(clientId)

        await recordState(clientId, STATES.CONNECTED)

        await redis.del(`wa:qr:${clientId}`)

        await publishEvent({
          type: "status",
          clientId,
          state: "CONNECTED"
        })

        connectedClients.add(clientId)

        setTimeout(() => {
          startSenderLoop(clientId)
        }, 2000)

        return
      }

      if (connection === "close") {
        connectedClients.delete(clientId)

        if (stoppedClients.has(clientId)) {
          await recordState(clientId, STATES.STOPPED)
          await publishEvent({
            type: "status",
            clientId,
            state: "STOPPED"
          })

          clearReconnectTimer(clientId)
          teardownSocket(clientId)
          await markInactive(clientId)
          return
        }
        const statusCode =
          lastDisconnect?.error?.output?.statusCode ??
          lastDisconnect?.error?.output?.payload?.statusCode
        const sawRecentNewLogin =
          Date.now() - (recentNewLoginAt.get(clientId) || 0) < 60_000

        clientLog(clientId, "warn", `❌ disconnected (${statusCode})`)

        // 🚪 Logged out / Unauthorized
        if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
          reconnectAttempts.delete(clientId)
          recentNewLoginAt.delete(clientId)
          await recordState(clientId, STATES.LOGGED_OUT)

          // Publish LOGGED_OUT event (won't throw on failure)
          const publishResult = await publishEvent({
            type: "status",
            clientId,
            state: "LOGGED_OUT"
          })

          if (!publishResult) {
            clientLog(clientId, "error", "⚠️ LOGGED_OUT event failed to publish - continuing anyway")
          }

          clearReconnectTimer(clientId)
          teardownSocket(clientId)
          await markInactive(clientId)
          clearSession(clientId)

          // Auto reinitialize so the same client gets a fresh QR.
          scheduleReconnect(clientId, 1500, async () => {
            await initClient(clientId)
          })

          return
        }

        // Baileys often emits 515 ("restart required") right after QR scan/new login.
        // Treat this as an expected handover, not a hard disconnect.
        if (statusCode === 515 && sawRecentNewLogin) {
          await recordState(clientId, STATES.CONNECTING)
          await publishEvent({
            type: "status",
            clientId,
            state: "CONNECTING"
          })

          clearReconnectTimer(clientId)
          teardownSocket(clientId)

          scheduleReconnect(clientId, 1500, async () => {
            initClient(clientId)
          })
          return
        }

        // 🌐 Disconnected: retry with backoff.
        // For recoverable transport failures, preserve session to avoid forced QR churn.
        await recordState(clientId, STATES.DISCONNECTED)
        await publishEvent({
          type: "status",
          clientId,
          state: "DISCONNECTED"
        })

        teardownSocket(clientId)
        await markInactive(clientId)

        const attempt = (reconnectAttempts.get(clientId) || 0) + 1
        reconnectAttempts.set(clientId, attempt)

        const isKnownRecoverableTransportDisconnect =
          statusCode === 405 ||
          statusCode === 408 ||
          statusCode === 428

        // Preserve the existing auth session for all reconnect attempts unless we
        // have explicit evidence of logout (handled above) or we hit the retry cap.
        // Clearing auth on ordinary disconnects causes unnecessary QR churn.
        if (attempt === 1) {
          if (isKnownRecoverableTransportDisconnect) {
            clientLog(
              clientId,
              "warn",
              `⚠️ got ${statusCode}; preserving session and retrying`
            )
          } else {
            clientLog(
              clientId,
              "warn",
              `⚠️ got ${statusCode}; retrying with existing session`
            )
          }
        }

        const delayMs = isKnownRecoverableTransportDisconnect
          ? Math.min(15000 * attempt, 120000)
          : Math.min(3000 * attempt, 30000)

        scheduleReconnect(clientId, delayMs, async () => {
          initClient(clientId)
        })
      }
      } catch (connUpdateErr) {
        clientLog(clientId, "error", `❌ Error in connection.update handler: ${connUpdateErr.message}`)
      }
    })

    // console.log('sockets after update: ',sockets)
    return sock
  }finally {
      initializingClients.delete(clientId)
    }
}

function sleep(ms) {
  return new Promise((res) => setTimeout(res, ms))
}

function randomBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min
}

function normalizeSendDelayConfig(value) {
  const minMs = Number(value && value.minMs)
  const maxMs = Number(value && value.maxMs)

  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) {
    return null
  }

  const normalizedMin = Math.max(MIN_ALLOWED_SEND_DELAY_MS, Math.floor(minMs))
  const normalizedMax = Math.min(MAX_ALLOWED_SEND_DELAY_MS, Math.floor(maxMs))

  if (normalizedMax < normalizedMin) {
    return null
  }

  return {
    minMs: normalizedMin,
    maxMs: normalizedMax
  }
}

async function getSendDelayConfig() {
  try {
    const raw = await redis.get(SEND_DELAY_CONFIG_KEY)
    if (!raw) {
      return {
        minMs: DEFAULT_SEND_DELAY_MIN_MS,
        maxMs: DEFAULT_SEND_DELAY_MAX_MS
      }
    }

    const parsed = JSON.parse(raw)
    const normalized = normalizeSendDelayConfig(parsed)
    if (normalized) {
      return normalized
    }
  } catch (err) {
    warn(`⚠️ Failed to load send delay config, using defaults: ${err.message}`)
  }

  return {
    minMs: DEFAULT_SEND_DELAY_MIN_MS,
    maxMs: DEFAULT_SEND_DELAY_MAX_MS
  }
}

async function startSenderLoop(clientId) {
  if (senderLoops.has(clientId)) return

  senderLoops.add(clientId)
  senderStopFlags.set(clientId, false)

  // Dedicated Redis connection per sender loop.
  // BRPOP is a blocking command and must not share one connection across client loops.
  const queueRedis = new Redis({
    host: "redis",
    port: 6379,
    password: process.env.REDIS_PASSWORD || undefined,
    enableOfflineQueue: true,
    maxRetriesPerRequest: null
  })
  senderRedisClients.set(clientId, queueRedis)
  queueRedis.on("error", (err) => {
    clientLog(clientId, "error", `❌ Queue Redis error: ${err.message}`)
  })

  while (true) {
    try {
      if (senderStopFlags.get(clientId)) {
        break
      }
      const sock = sockets.get(clientId)
      if (!sock || !connectedClients.has(clientId)) {
        // Do not dequeue while client is disconnected/uninitialized.
        await sleep(2000)
        continue
      }

      // 🔑 BLOCK until a message arrives (one-at-a-time processing)
      const res = await queueRedis.brpop(`wa:pending:${clientId}`, 0)
      const raw = res[1]
      const payload = JSON.parse(raw)

      const jidResult = toJid(payload.phoneNumber)
      if (!jidResult.ok) {
        await logMessage(clientId, {
          phoneNumber: String(payload.phoneNumber ?? ""),
          sentAt: Date.now(),
          status: "failed",
          text: payload.text || null,
          fileCount: Array.isArray(payload.files) ? payload.files.length : 0,
          failReason: jidResult.error
        })
        clientLog(clientId, "error", `❌ Invalid phoneNumber, dropping: ${jidResult.error} (${payload.phoneNumber})`)
        continue
      }
      const jid = jidResult.jid
      const loggedNumber = jidResult.e164 || String(payload.phoneNumber)

      try {
        await sendMessageWithMedia(sock, jid, payload)
        clientLog(clientId, "info", `sent -> ${loggedNumber}`)
        await logMessage(clientId, {
          phoneNumber: loggedNumber,
          sentAt: Date.now(),
          status: "sent",
          text: payload.text || null,
          fileCount: Array.isArray(payload.files) ? payload.files.length : 0
        })
      } catch (sendErr) {
        const sentParts = sendErr && sendErr.sentParts
        const reason = (sendErr && sendErr.message ? sendErr.message : String(sendErr)) +
          (sentParts ? ` (${sentParts} parts sent)` : "")
        await logMessage(clientId, {
          phoneNumber: loggedNumber,
          sentAt: Date.now(),
          status: "failed",
          text: payload.text || null,
          fileCount: Array.isArray(payload.files) ? payload.files.length : 0,
          failReason: reason
        })
        clientLog(clientId, "error", `❌ Send failed, re-queueing: ${reason}`)
        // Push back to the right so it stays the next item to retry (FIFO-safe retry).
        await queueRedis.rpush(`wa:pending:${clientId}`, sentParts ? JSON.stringify({ ...payload, sentParts }) : raw)
        await sleep(3000)
        continue
      }

      const sendDelay = await getSendDelayConfig()
      await sleep(randomBetween(sendDelay.minMs, sendDelay.maxMs))
    } catch (err) {
      if (senderStopFlags.get(clientId)) {
        break
      }
      clientLog(clientId, "error", `❌ Sender loop error: ${err && err.message ? err.message : err}`)
      await sleep(5000)
    }
  }

  senderLoops.delete(clientId)
  senderStopFlags.delete(clientId)
  senderRedisClients.delete(clientId)
}

function stopSenderLoop(clientId) {
  senderStopFlags.set(clientId, true)
  const queueRedis = senderRedisClients.get(clientId)
  if (queueRedis) {
    try { queueRedis.disconnect() } catch {}
  }
}

async function restartClient(clientId, { resetSession = false } = {}) {
  clearReconnectTimer(clientId)
  connectedClients.delete(clientId)
  reconnectAttempts.delete(clientId)
  recentNewLoginAt.delete(clientId)
  stoppedClients.delete(clientId)
  stopSenderLoop(clientId)

  teardownSocket(clientId)
  await markInactive(clientId)

  if (resetSession) {
    clearSession(clientId)
  }

  await recordState(clientId, STATES.CONNECTING)
  await publishEvent({
    type: "status",
    clientId,
    state: "CONNECTING"
  })

  await initClient(clientId)
}

async function stopClient(clientId, { resetSession = false } = {}) {
  clearReconnectTimer(clientId)
  stoppedClients.add(clientId)
  connectedClients.delete(clientId)
  reconnectAttempts.delete(clientId)
  recentNewLoginAt.delete(clientId)
  stopSenderLoop(clientId)

  teardownSocket(clientId)
  await markInactive(clientId)

  if (resetSession) {
    clearSession(clientId)
  }

  await recordState(clientId, STATES.STOPPED)
  await publishEvent({
    type: "status",
    clientId,
    state: "STOPPED"
  })
}

async function deleteClient(clientId) {
  clearReconnectTimer(clientId)
  stoppedClients.add(clientId)
  connectedClients.delete(clientId)
  reconnectAttempts.delete(clientId)
  recentNewLoginAt.delete(clientId)
  stopSenderLoop(clientId)

  teardownSocket(clientId)
  await markInactive(clientId)

  try {
    await redis.del(`wa:qr:${clientId}`)
    await redis.del(`wa:pending:${clientId}`)
    await removeClientState(clientId)
  } catch {}

  clientStates.delete(clientId)

  clearSession(clientId)
  clientPinoLoggers.delete(clientId)

  await publishEvent({
    type: "status",
    clientId,
    state: "DELETED"
  })

  clientLog(clientId, "warn", "🧨 deleted client state + session")
}

module.exports = {
  initClient,
  startSenderLoop,
  restartClient,
  stopClient,
  deleteClient,
  reassertClientStates,
  _test: {
    getWaVersion,
    resetState() {
      sockets.clear()
      connectedClients.clear()
      senderLoops.clear()
      senderStopFlags.clear()
      senderRedisClients.forEach((client) => {
        try { client.disconnect() } catch {}
      })
      senderRedisClients.clear()
      initializingClients.clear()
      reconnectAttempts.clear()
      recentNewLoginAt.clear()
      stoppedClients.clear()
      reconnectTimers.forEach((timer) => clearTimeout(timer))
      reconnectTimers.clear()
      clientPinoLoggers.clear()
      clientStates.clear()
    },
    setConnectedSocket(clientId, sock) {
      sockets.set(clientId, sock)
      connectedClients.add(clientId)
    },
    stopSenderLoop
  }
}
