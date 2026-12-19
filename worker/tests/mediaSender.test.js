const test = require("node:test")
const assert = require("node:assert/strict")
const { sendMessageWithMedia } = require("../mediaSender")

const JID = "919999999999@s.whatsapp.net"
const pdf = (name) => ({ file_url: `https://x/${name}.pdf`, mimeType: "application/pdf", filename: `${name}.pdf` })

function fakeSock(failOnCall) {
  const sent = []
  let calls = 0
  return {
    sent,
    async sendMessage(jid, message) {
      calls += 1
      if (calls === failOnCall) throw new Error("send failed")
      sent.push(message)
    }
  }
}

const names = (sock) => sock.sent.map((m) => m.fileName || m.text)

test("sends files first, then text", async () => {
  const sock = fakeSock()
  await sendMessageWithMedia(sock, JID, { text: "hi", files: [pdf("a"), pdf("b")] })
  assert.deepEqual(names(sock), ["a.pdf", "b.pdf", "hi"])
})

test("a single image carries the text as its caption", async () => {
  const sock = fakeSock()
  await sendMessageWithMedia(sock, JID, { text: "hi", files: [{ file_url: "https://x/a.jpg", mimeType: "image/jpeg" }] })
  assert.deepEqual(sock.sent, [{ image: { url: "https://x/a.jpg" }, caption: "hi" }])
})

test("a failed part reports how many parts were sent", async () => {
  const sock = fakeSock(2)
  await assert.rejects(
    sendMessageWithMedia(sock, JID, { text: "hi", files: [pdf("a"), pdf("b")] }),
    (err) => err.sentParts === 1
  )
})

test("resumes from sentParts without resending earlier parts", async () => {
  const sock = fakeSock()
  await sendMessageWithMedia(sock, JID, { text: "hi", files: [pdf("a"), pdf("b")], sentParts: 1 })
  assert.deepEqual(names(sock), ["b.pdf", "hi"])
})

test("a failure after resuming reports the running total", async () => {
  const sock = fakeSock(1)
  await assert.rejects(
    sendMessageWithMedia(sock, JID, { text: "hi", files: [pdf("a"), pdf("b")], sentParts: 1 }),
    (err) => err.sentParts === 1
  )
})

test("an invalid file fails before any part is sent", async () => {
  const sock = fakeSock()
  await assert.rejects(
    sendMessageWithMedia(sock, JID, { files: [pdf("a"), { mimeType: "application/pdf" }] }),
    /file_url is required/
  )
  assert.equal(sock.sent.length, 0)
})
