global.crypto = require("crypto").webcrypto

// Optional: scrub noisy Signal/ratchet logs if any dependency logs them.
if (process.env.SCRUB_SIGNAL_LOGS === "true") {
  const SENSITIVE_TOKENS = [
    "Closing session:",
    "SessionEntry",
    "closing session",
    "signal session",
    "libsignal",
    "chainKey",
    "currentRatchet",
    "ephemeralKeyPair",
    "registrationId",
    "rootKey",
    "baseKey",
    "remoteIdentityKey",
    "messageKeys"
  ]

  const origLog = console.log
  const origWarn = console.warn
  const origError = console.error

  function hasSensitiveShape(value, seen = new Set()) {
    if (!value || typeof value !== "object") return false
    if (seen.has(value)) return false
    seen.add(value)

    if (
      Object.prototype.hasOwnProperty.call(value, "_chains") ||
      Object.prototype.hasOwnProperty.call(value, "currentRatchet") ||
      Object.prototype.hasOwnProperty.call(value, "pendingPreKey") ||
      Object.prototype.hasOwnProperty.call(value, "registrationId")
    ) {
      return true
    }

    for (const nested of Object.values(value)) {
      if (hasSensitiveShape(nested, seen)) return true
    }

    return false
  }

  function isSensitiveArg(arg) {
    if (!arg) return false
    if (typeof arg === "string") {
      return SENSITIVE_TOKENS.some((t) => arg.includes(t))
    }
    if (hasSensitiveShape(arg)) {
      return true
    }
    try {
      const str = JSON.stringify(arg)
      return SENSITIVE_TOKENS.some((t) => str.includes(t))
    } catch {
      return false
    }
  }

  function shouldDrop(args) {
    return args.some(isSensitiveArg)
  }

  console.log = (...args) => {
    if (!shouldDrop(args)) origLog(...args)
  }
  console.warn = (...args) => {
    if (!shouldDrop(args)) origWarn(...args)
  }
  console.error = (...args) => {
    if (!shouldDrop(args)) origError(...args)
  }

  // Intercept process.stdout.write as a safety net for any Baileys code paths
  // that bypass console.* and write signal session data directly to stdout.
  const origStdoutWrite = process.stdout.write.bind(process.stdout)
  process.stdout.write = (chunk, ...rest) => {
    const str = typeof chunk === "string" ? chunk : chunk.toString("utf8")
    if (SENSITIVE_TOKENS.some((t) => str.includes(t))) return true
    return origStdoutWrite(chunk, ...rest)
  }
}

const fs = require("fs")
const { startCommandListener } = require("./commandListener")
const { rehydrateClients } = require("./startupRehydrate")
const { reassertClientStates } = require("./socketManager")
const { writeHeartbeat } = require("./clientState")
const { info, error } = require("./logger")

const HEARTBEAT_FILE = "/tmp/worker-heartbeat"

// A failed promise inside a dependency (e.g. Baileys unable to decrypt one
// client's frame) must not stop every client. Log it and keep running; a
// socket left broken stops receiving and is closed by Baileys' keep-alive.
process.on("unhandledRejection", (reason) => {
  error("❌ Unhandled rejection (worker kept running):", reason && reason.stack ? reason.stack : reason)
})

// Two liveness signals: a file for the Docker HEALTHCHECK and a Redis key
// (wa:health:worker) for the alerter. Neither may ever throw.
function beat() {
  try { fs.writeFileSync(HEARTBEAT_FILE, String(Date.now())) } catch {}
  writeHeartbeat().catch(() => {})
}

async function start() {
  info("🚀 WhatsApp worker starting...")

  await rehydrateClients()

  startCommandListener()

  // Liveness heartbeat: the Docker HEALTHCHECK fails if this file goes stale,
  // so a crash-loop (e.g. a bad node flag aborting start) surfaces as
  // "unhealthy" instead of silently restarting forever.
  beat()

  // Periodically re-assert wa:clients:state so the dashboard self-heals if
  // Redis ever loses that hash without a worker restart. Doubles as keepalive.
  setInterval(() => {
    beat()
    reassertClientStates().catch(() => {})
  }, 30_000)
}

start().catch(err => {
  error("❌ Worker crashed", err && err.message ? err.message : err)
  process.exit(1)
})
