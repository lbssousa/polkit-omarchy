// Run with: node --test tests/
const test = require("node:test")
const assert = require("node:assert/strict")
const M = require("../plugin/PolkitModel.js")

const u2fOnly = "auth      sufficient pam_u2f.so cue authfile=/etc/fido2/fido2\nauth      required pam_unix.so\n"
const fprintThenU2f = "auth [success=1 default=ignore] pam_exec.so quiet /usr/bin/lid-closed\nauth sufficient pam_fprintd.so\nauth sufficient pam_u2f.so\nauth required pam_unix.so\n"

test("commented and non-auth lines are ignored", () => {
  assert.equal(M.securityKeyConfiguredFromPamConfig("#auth sufficient pam_u2f.so\nauth required pam_unix.so"), false)
  assert.equal(M.securityKeyConfiguredFromPamConfig("session optional pam_u2f.so"), false)
  assert.equal(M.securityKeyConfiguredFromPamConfig(u2fOnly), true)
  assert.equal(M.securityKeyConfiguredFromPamConfig(fprintThenU2f), true)
  assert.equal(M.securityKeyConfiguredFromPamConfig(""), false)
})

test("an optional -auth line counts like auth", () => {
  assert.equal(M.fingerprintConfiguredFromPamConfig("-auth      sufficient   pam_fprintd.so\nauth required pam_unix.so\n"), true)
  assert.equal(M.securityKeyConfiguredFromPamConfig("-auth sufficient pam_u2f.so cue\nauth required pam_unix.so\n"), true)
  assert.equal(M.fingerprintConfiguredFromPamConfig("#-auth sufficient pam_fprintd.so"), false)
  assert.equal(M.securityKeyConfiguredFromPamConfig("#-auth sufficient pam_u2f.so"), false)
  assert.equal(M.fingerprintConfiguredFromPamConfig("-session optional pam_fprintd.so"), false)
})

test("promptLooksSecurityKey knows pam_u2f's cues and nothing else", () => {
  assert.equal(M.promptLooksSecurityKey("Please touch the device."), true)
  assert.equal(M.promptLooksSecurityKey("Please touch the FIDO authenticator."), true)
  assert.equal(M.promptLooksSecurityKey(""), false)
  assert.equal(M.promptLooksSecurityKey("Place your finger on the reader"), false)
  assert.equal(M.promptLooksSecurityKey("Touch the fingerprint sensor"), false)
})

test("promptLooksPin", () => {
  assert.equal(M.promptLooksPin(""), false)
  assert.equal(M.promptLooksPin("Password: "), false)
  assert.equal(M.promptLooksPin("Senha: "), false)
  assert.equal(M.promptLooksPin("Please enter the PIN: "), true)
})

test("existing helpers still work", () => {
  assert.equal(M.fingerprintConfiguredFromPamConfig(fprintThenU2f), true)
  assert.equal(M.fingerprintConfiguredFromPamConfig(u2fOnly), false)
  const pkexec = "Authentication is needed to run `/usr/bin/true' as the super user"
  // The command goes on the line under the heading, not inside it.
  assert.equal(M.authorizationLabel(pkexec), "Authorize running command")
  assert.equal(M.authorizationLabel(pkexec, undefined, "Claude"), "Authorize Claude to run command")
  assert.equal(M.promptProgram(pkexec), "/usr/bin/true")
  const tr = (key) => ({
    "polkit.authorizeCommand": "Autorizar execução de comando",
    "polkit.authorizeAgentCommand": "Autorizar %1 a executar comando",
  })[key]
  assert.equal(M.authorizationLabel(pkexec, tr), "Autorizar execução de comando")
  // A $ in an agent's name stays as it is.
  assert.equal(M.authorizationLabel(pkexec, tr, "a$&b"), "Autorizar a$&b a executar comando")
})

test("singleLine collapses line breaks and runs of whitespace", () => {
  assert.equal(M.singleLine("a\n  b\tc \r\n"), "a b c")
  assert.equal(M.singleLine(""), "")
  assert.equal(M.singleLine(null), "")
  assert.equal(M.singleLine(undefined), "")
  // Messages that aren't pkexec's come back on one line too.
  assert.equal(M.authorizationLabel("Authentication is required\nto mount the drive"), "Authentication is required to mount the drive")
  assert.equal(M.authorizationLabel("Authentication is required to format\n  Samsung SSD"), "Authorize formatting of Samsung SSD")
  assert.equal(M.authorizationLabel("Authentication is needed to run `/usr/bin/true' as the super user", undefined, "Claude\nCode"), "Authorize Claude Code to run command")
})

test("fingerprintScanFailed: a failed scan while the reader owns the dialog", () => {
  const scan = (over) => M.fingerprintScanFailed({
    fingerprintMode: true, supplementary: "Failed to match fingerprint",
    supplementaryIsError: true, ...over
  })
  assert.equal(scan({}), true)
  // pam_fprintd's messages come translated.
  assert.equal(scan({ supplementary: "Falha ao reconhecer a impressão digital" }), true)
  // A retry is a scan that didn't work too.
  assert.equal(scan({ supplementary: "Swipe was too fast, try again" }), true)
  // The prompt for the next try is an info message, not a failure.
  assert.equal(scan({ supplementary: "Place your finger on the reader", supplementaryIsError: false }), false)
  // Outside the fingerprint state, wrong passwords have their own feedback.
  assert.equal(scan({ fingerprintMode: false }), false)
  assert.equal(scan({ supplementary: "" }), false)
  assert.equal(scan({ supplementary: "   " }), false)
  // A security key cue is never taken for a failed scan.
  assert.equal(scan({ supplementary: "Please touch the device." }), false)
})

// omacom/omarchy#20972: the fingerprint setup policy's message, and a pkexec
// prompt cut inside the executable's name.
test("the fingerprint setup policy message is translated and hides the command", () => {
  const tr = key => key === "fingerprint.authorize" ? "Opsæt fingeraftryksgodkendelse" : key
  assert.equal(M.authorizationLabel("Set up fingerprint authentication", tr), "Opsæt fingeraftryksgodkendelse")
  assert.equal(M.promptProgram("Set up fingerprint authentication"), "")
})

// omacom/omarchy#24523: the Disk Lock policy's message.
test("the Disk Lock policy message is translated", () => {
  const tr = key => key === "disklock.authorize" ? "Mudar como seu disco é trancado" : key
  assert.equal(M.authorizationLabel("Change how your disk is locked", tr), "Mudar como seu disco é trancado")
  assert.equal(M.authorizationLabel("Change how your disk is locked"), "Change how your disk is locked")
})

test("a bare program name matches a prompt cut inside the executable name", () => {
  const cut = exe => "Authentication is needed to run `" + exe.slice(0, 38) + " ... " + exe.slice(-37) + "' as the super user"
  const want = { program: "omarchy-setup-security-fingerprint-enroll enroll right-index-finger", label: "Set up fingerprint authentication", until: 1000 }
  assert.equal(M.expectedLabel(cut("/usr/share/omarchy/bin/omarchy-setup-security-fingerprint-enroll enroll right-index-finger"), want, 500), "Set up fingerprint authentication")
  assert.equal(M.expectedLabel(cut("/usr/share/omarchy/bin/unomarchy-setup-security-fingerprint-enroll enroll right-index-finger"), want, 500), "")
})
