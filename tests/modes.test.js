// The security property of this plugin: whatever the PAM stack and the
// dialog state, a password prompt from PAM is never hidden behind the
// fingerprint or security key states. Checked over every combination of
// the dialog's flags and a range of PAM messages.
const test = require("node:test")
const assert = require("node:assert/strict")
const M = require("../plugin/PolkitModel.js")

const FLAGS = [
  "dialogVisible", "responseRequired", "submitted", "errorFlash",
  "securityKeyConfigured", "fingerprintReady"
]
const CUES = ["Please touch the device.", "Please touch the FIDO authenticator."]
const MESSAGES = [
  "", ...CUES, "Place your finger on the reader", "Touch the fingerprint sensor",
  "Swipe your finger", "Account locked", "Password:", "Please enter the PIN:", "touch", "FINGER",
  "Tap the token", "Placez votre doigt sur le lecteur d'empreintes digitales"
]

function* states() {
  for (let bits = 0; bits < 1 << FLAGS.length; bits++) {
    const s = {}
    FLAGS.forEach((f, i) => { s[f] = !!(bits & (1 << i)) })
    for (const supplementary of MESSAGES) yield { ...s, supplementary }
  }
}

test("a password prompt from PAM is never hidden", () => {
  for (const s of states()) {
    if (s.responseRequired) assert.equal(M.touchMode(s), false, JSON.stringify(s))
  }
})

test("no icon shows after an answer, a failure or when the dialog is closed", () => {
  for (const s of states()) {
    if (s.submitted || s.errorFlash || !s.dialogVisible) assert.equal(M.touchMode(s), false, JSON.stringify(s))
  }
})

test("without a security key, touch mode is exactly Omarchy's fingerprint state", () => {
  for (const s of states()) {
    if (s.securityKeyConfigured || CUES.includes(s.supplementary)) continue
    assert.equal(M.securityKeyMode(s), false, JSON.stringify(s))
    assert.equal(M.touchMode(s), s.fingerprintReady && s.dialogVisible
      && !s.responseRequired && !s.submitted && !s.errorFlash, JSON.stringify(s))
  }
})

test("the key shows on its cue, or from the start without a reader", () => {
  for (const s of states()) {
    const expected = CUES.includes(s.supplementary) || (s.securityKeyConfigured && !s.fingerprintReady)
    assert.equal(M.securityKeyMode(s), expected, JSON.stringify(s))
  }
})

test("missing fields mean 'not set', never a crash or a hidden prompt", () => {
  assert.equal(M.touchMode({}), false)
  assert.equal(M.securityKeyMode({}), false)
  assert.equal(M.touchMode({ dialogVisible: true, supplementary: CUES[0] }), true)
  assert.equal(M.touchMode({ dialogVisible: true, responseRequired: true, supplementary: CUES[0] }), false)
})

// What PolkitAgent.qml does with `submitted` when PAM's flow changes, starting
// from the dialog's state `s`: PAM asking again ends the check of an answer,
// and so does the key's cue. A message that repeats isn't signaled.
function sync(s, flow) {
  const next = { ...s, ...flow }
  if (next.responseRequired) next.submitted = false
  if (next.supplementary !== s.supplementary && M.promptLooksSecurityKey(next.supplementary)) next.submitted = false
  return next
}

// And what it does when an answer is sent.
function answer(s, prompt) {
  return sync({ ...s, submitted: M.submittedByAnswer(prompt, s.supplementary) }, { responseRequired: false })
}

test("the key shows after its PIN, on the first attempt and the next", () => {
  for (const fingerprintReady of [false, true]) {
    let s = { dialogVisible: true, securityKeyConfigured: true, fingerprintReady, supplementary: "" }
    // First attempt: the PIN, the key times out, then a wrong password.
    s = sync(s, { responseRequired: true })
    assert.equal(M.touchMode(s), false)
    s = answer(s, "Please enter the PIN: ")
    assert.equal(s.submitted, true, "no cue yet: the PIN is being checked")
    s = sync(s, { supplementary: CUES[1] })
    assert.ok(M.touchMode(s) && M.securityKeyMode(s))
    s = sync(s, { responseRequired: true })
    s = answer(s, "Password: ")
    assert.equal(s.submitted, true, "the password is being checked")
    // Second attempt: the same cue changes nothing, so no signal comes.
    s = sync({ ...s, submitted: false }, { responseRequired: true })
    assert.equal(M.touchMode(s), false)
    s = answer(s, "Please enter the PIN: ")
    assert.ok(M.touchMode(s) && M.securityKeyMode(s))
  }
})

test("an answer is being checked unless it's a PIN with the key's cue still set", () => {
  for (const prompt of ["", "Password: ", "Please enter the PIN: "]) {
    for (const supplementary of MESSAGES) {
      assert.equal(M.submittedByAnswer(prompt, supplementary),
        !(/PIN/.test(prompt) && CUES.includes(supplementary)), `${prompt} / ${supplementary}`)
    }
  }
  assert.equal(M.submittedByAnswer(), true)
})

// A small deterministic PRNG, so a failure can be reproduced.
function rng(seed) {
  return () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
}

test("the text helpers take any input without throwing", () => {
  const rand = rng(42)
  const alphabet = ["a", "Z", " ", "\n", "\t", "%", ":", "#", "pam_u2f.so", "pam_fprintd.so",
    "auth", "sufficient", "PIN", "touch", "finger", "‮", "\u0000", "é", "🔑", "\\", "\""]
  const text = () => Array.from({ length: Math.floor(rand() * 40) },
    () => alphabet[Math.floor(rand() * alphabet.length)]).join("")
  for (let i = 0; i < 5000; i++) {
    const t = text()
    assert.equal(typeof M.promptLooksSecurityKey(t), "boolean")
    assert.equal(typeof M.promptLooksPin(t), "boolean")
    assert.equal(typeof M.promptLooksFingerprint(t), "boolean")
    assert.equal(typeof M.securityKeyConfiguredFromPamConfig(t), "boolean")
    assert.equal(typeof M.authorizationLabel(t), "string")
  }
  for (const odd of [null, undefined, 0, false, {}, []]) {
    M.promptLooksSecurityKey(odd); M.promptLooksPin(odd); M.securityKeyConfiguredFromPamConfig(odd)
  }
})
