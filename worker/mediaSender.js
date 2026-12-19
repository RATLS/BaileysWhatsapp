async function sendMessageWithMedia(sock, jid, payload) {
  const parts = buildParts(payload)
  let sent = payload.sentParts || 0
  try {
    for (; sent < parts.length; sent++) {
      await sock.sendMessage(jid, parts[sent])
    }
  } catch (err) {
    err.sentParts = sent
    throw err
  }
}

function buildParts({ text, files = [] }) {
  if (!files.length) return text ? [{ text }] : []
  if (files.length === 1 && canUseCaption(files[0].mimeType)) {
    return [buildMediaMessage(files[0], text)]
  }
  const parts = files.map((m) => buildMediaMessage(m))
  if (text) parts.push({ text })
  return parts
}

function canUseCaption(mimeType = "") {
  return (
    mimeType.startsWith("image/") ||
    mimeType.startsWith("video/")
  )
}

function buildMediaMessage(file, caption) {
  const { file_url, mimeType, filename } = file || {}
  if (!file_url || typeof file_url !== "string") {
    throw new Error("Invalid media payload: file_url is required")
  }
  const mimetype = typeof mimeType === "string" ? mimeType.toLowerCase() : "application/octet-stream"

  if (mimetype.startsWith("image/")) {
    return {
      image: { url: file_url },
      ...(caption && { caption })
    }
  }

  if (mimetype.startsWith("video/")) {
    return {
      video: { url: file_url },
      ...(caption && { caption })
    }
  }

  if (mimetype.startsWith("audio/")) {
    return {
      audio: { url: file_url },
      mimetype
    }
  }

  return {
    document: { url: file_url },
    mimetype,
    fileName: filename || "file"
  }
}

module.exports = { sendMessageWithMedia }
