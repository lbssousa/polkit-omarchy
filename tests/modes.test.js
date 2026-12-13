// The security property of this plugin: whatever the PAM stack and the
// dialog state, a password prompt from PAM is never hidden behind the
// fingerprint or security key states. Checked over every combination of
// the dialog's flags and a range of PAM messages.
const test = require("node:test")
const assert = require("node:assert/strict")
const M = require("../plugin/PolkitModel.js")

const FLAGS = [
  "dialogVisible", "responseRequired", "submitted", "errorFlash",
  "securityKeyConfigured", "securityKeyFirst", "fingerprintConfigured", "laptopClosed"
]
const MESSAGES = [
  "", "Please touch the device.", "Touch your security key", "Tap your FIDO2 key",
  "Place your finger on the reader", "Touch the fingerprint sensor", "Swipe your finger",
  "Account locked", "Password:", "Please enter the PIN:", "touch", "FINGER",
  "Please touch the FIDO authenticator.", "Tap the token",
  "Placez votre doigt sur le lecteur d'empreintes digitales"
]
// No cue_prompt, or one the keywords don't recognize.
const CUES = [[], ["Tap the token"]]

function* states() {
  for (let bits = 0; bits < 1 << FLAGS.length; bits++) {
    const s = {}
    FLAGS.forEach((f, i) => { s[f] = !!(bits & (1 << i)) })
    for (const securityKeyCues of CUES) {
      for (const supplementary of MESSAGES) yield { ...s, securityKeyCues, supplementary }
    }
  }
}

// Omarchy's own rule for the fingerprint state, before this plugin.
function upstreamFingerprintMode(s) {
  return s.fingerprintConfigured && !s.laptopClosed && s.dialogVisible
    && !s.responseRequired && !s.submitted && !s.errorFlash
}

test("a password prompt from PAM is never hidden", () => {
  for (const s of states()) {
    if (!s.responseRequired) continue
    assert.equal(M.securityKeyMode(s), false, JSON.stringify(s))
    assert.equal(M.fingerprintMode(s), false, JSON.stringify(s))
  }
})

test("neither state shows after an answer, a failure or when the dialog is closed", () => {
  for (const s of states()) {
    if (s.submitted || s.errorFlash || !s.dialogVisible) {
      assert.equal(M.securityKeyMode(s), false, JSON.stringify(s))
      assert.equal(M.fingerprintMode(s), false, JSON.stringify(s))
    }
  }
})

test("the two states never show together", () => {
  for (const s of states()) {
    assert.ok(!(M.securityKeyMode(s) && M.fingerprintMode(s)), JSON.stringify(s))
  }
})

test("without a security key, the fingerprint state is exactly Omarchy's", () => {
  for (const s of states()) {
    if (s.securityKeyConfigured || M.messageLooksSecurityKey(s.supplementary, s.securityKeyCues)) continue
    assert.equal(M.securityKeyMode(s), false, JSON.stringify(s))
    assert.equal(M.fingerprintMode(s), upstreamFingerprintMode(s), JSON.stringify(s))
  }
})

test("a fingerprint message never turns into the security key state", () => {
  for (const s of states()) {
    if (/finger|fprint|swipe/i.test(s.supplementary)) {
      assert.equal(M.securityKeyMode(s), false, JSON.stringify(s))
    }
  }
})

test("a touch cue shows the security key state while PAM waits", () => {
  for (const s of states()) {
    if (M.waitingOnHardware(s) && M.messageLooksSecurityKey(s.supplementary, s.securityKeyCues)) {
      assert.equal(M.securityKeyMode(s), true, JSON.stringify(s))
    }
  }
})

test("any other message while the reader is reachable is the reader's", () => {
  // pam_fprintd's messages are translated, pam_u2f's cue never is.
  for (const s of states()) {
    if (!M.waitingOnHardware(s) || !s.fingerprintConfigured || s.laptopClosed) continue
    if (!s.supplementary || M.messageLooksSecurityKey(s.supplementary, s.securityKeyCues)) continue
    assert.equal(M.securityKeyMode(s), false, JSON.stringify(s))
    assert.equal(M.fingerprintMode(s), true, JSON.stringify(s))
  }
})

test("missing fields mean 'not set', never a crash or a hidden prompt", () => {
  assert.equal(M.securityKeyMode({}), false)
  assert.equal(M.fingerprintMode({}), false)
  assert.equal(M.securityKeyMode({ dialogVisible: true, supplementary: "Please touch the device." }), true)
  assert.equal(M.securityKeyMode({ dialogVisible: true, responseRequired: true, supplementary: "Please touch the device." }), false)
})

// What PolkitAgent.qml's syncFromFlow() does with `submitted` when PAM's
// flow changes, starting from the dialog's state `s`.
function sync(s, flow) {
  const next = { ...s, ...flow }
  const messageChanged = next.supplementary !== s.supplementary
  next.submitted = M.stillSubmitted({ ...next, messageChanged })
  return next
}

test("a touch cue after the PIN shows the security key state", () => {
  // pam_u2f with pinverification and cue: PIN prompt, PIN sent, then the cue.
  let s = { dialogVisible: true, securityKeyConfigured: true, fingerprintConfigured: true,
    supplementary: "" }
  s = sync(s, { responseRequired: true, supplementary: "" })
  assert.equal(M.securityKeyMode(s), false)
  s = { ...s, submitted: true }
  s = sync(s, { responseRequired: false, supplementary: "" })
  assert.equal(s.submitted, true, "the PIN is being checked")
  assert.equal(M.securityKeyMode(s), false)
  s = sync(s, { responseRequired: false, supplementary: "Please touch the device." })
  assert.equal(s.submitted, false)
  assert.equal(M.securityKeyMode(s), true)
  assert.equal(M.fingerprintMode(s), false)
})

test("a configured cue_prompt after the PIN shows the security key state", () => {
  let s = { dialogVisible: true, securityKeyConfigured: true, securityKeyFirst: true,
    fingerprintConfigured: true, securityKeyCues: ["Tap the token"], supplementary: "" }
  s = sync({ ...s, submitted: true }, { responseRequired: false, supplementary: "" })
  assert.equal(s.submitted, true)
  s = sync(s, { responseRequired: false, supplementary: "Tap the token" })
  assert.equal(s.submitted, false)
  assert.equal(M.securityKeyMode(s), true)
  assert.equal(M.fingerprintMode(s), false)
})

// What submitResponse() does with `submitted` when an answer is sent.
function answer(s, prompt) {
  return { ...s, submitted: M.submittedByAnswer({ ...s, prompt }) }
}

test("the same cue after the PIN of a second attempt shows the security key state", () => {
  for (const [cue, securityKeyCues] of [["Please touch the FIDO authenticator.", []], ["Tap the token", ["Tap the token"]]]) {
    let s = { dialogVisible: true, securityKeyConfigured: true, securityKeyCues, supplementary: "" }
    // First attempt: the PIN, the key times out, then a wrong password.
    s = sync(s, { responseRequired: true })
    s = sync(answer(s, "Please enter the PIN: "), { responseRequired: false })
    assert.equal(s.submitted, true, "no cue yet: the PIN is being checked")
    s = sync(s, { supplementary: cue })
    assert.equal(M.securityKeyMode(s), true)
    s = sync(s, { responseRequired: true })
    s = sync(answer(s, "Password: "), { responseRequired: false })
    assert.equal(s.submitted, true, "the password is being checked")
    // Second attempt: the message is still the old cue, so the new one
    // changes nothing and no signal comes after the PIN.
    s = sync({ ...s, submitted: false }, { responseRequired: true })
    assert.equal(M.securityKeyMode(s), false)
    s = sync(answer(s, "Please enter the PIN: "), { responseRequired: false })
    assert.equal(M.securityKeyMode(s), true)
  }
})

test("an answer is being checked unless it's a PIN with the key's cue still set", () => {
  for (const prompt of ["", "Password: ", "Please enter the PIN: "]) {
    for (const securityKeyCues of CUES) {
      for (const supplementary of MESSAGES) {
        const s = { prompt, securityKeyCues, supplementary }
        const toKey = /PIN/.test(prompt) && M.messageLooksSecurityKey(supplementary, securityKeyCues)
        assert.equal(M.submittedByAnswer(s), !toKey, JSON.stringify(s))
      }
    }
  }
  assert.equal(M.submittedByAnswer({}), true)
})

test("only a new touch cue ends the check of an answer", () => {
  for (const submitted of [false, true]) {
    for (const responseRequired of [false, true]) {
      for (const messageChanged of [false, true]) {
        for (const securityKeyCues of CUES) {
          for (const supplementary of MESSAGES) {
            const s = { submitted, responseRequired, messageChanged, securityKeyCues, supplementary }
            const expected = submitted && !responseRequired
              && !(messageChanged && M.messageLooksSecurityKey(supplementary, securityKeyCues))
            assert.equal(M.stillSubmitted(s), expected, JSON.stringify(s))
          }
        }
      }
    }
  }
  // A cue left over from before the password was sent (pam_u2f gave up,
  // pam_unix asked) keeps "Checking...".
  assert.equal(M.stillSubmitted({ submitted: true, supplementary: "Please touch the device." }), true)
  assert.equal(M.stillSubmitted({}), false)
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
    assert.equal(typeof M.messageLooksSecurityKey(t), "boolean")
    assert.equal(typeof M.promptLooksFingerprint(t), "boolean")
    const modules = M.passiveAuthModules(t)
    assert.ok(modules.every((m) => m === "fingerprint" || m === "security-key"))
    assert.equal(new Set(modules).size, modules.length, "no duplicates")
    assert.ok(M.securityKeyCuesFromPamConfig(t).every((c) => typeof c === "string" && c.length > 0))
    assert.equal(typeof M.promptAsksPin(t), "boolean")
    assert.equal(typeof M.authorizationLabel(t), "string")
  }
  for (const odd of [null, undefined, 0, false, {}, []]) {
    M.messageLooksSecurityKey(odd); M.passiveAuthModules(odd); M.promptAsksPin(odd)
    M.securityKeyCuesFromPamConfig(odd); M.messageLooksSecurityKey("Tap", odd)
  }
})
