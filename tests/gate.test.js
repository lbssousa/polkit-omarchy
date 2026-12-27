// Locking the screen cancels polkit requests (omacom/omarchy#19052). These run
// the functions of the QML files themselves against stand-ins for the shell.
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")

const root = path.join(__dirname, "..")
const read = (...p) => fs.readFileSync(path.join(root, ...p), "utf8")
const agent = read("plugin", "PolkitAgent.qml")
const gateSource = read("plugin", "AuthenticationGate.qml")

function fn(source, name) {
  const match = source.match(new RegExp(`^  function ${name}\\([^]*?^  }$`, "m"))
  assert.ok(match, `function ${name} not found`)
  return match[0]
}

function makeGate(blocked) {
  const gate = vm.createContext({ blocked, flow: null, activeFlow: null, rejections: 0 })
  vm.runInContext(`${fn(gateSource, "pending")}
    ${fn(gateSource, "rejectBlockedRequest")}
    function rejected() { rejections++ }`, gate)
  return gate
}

function request(gate, order = []) {
  return {
    isCompleted: false,
    isCancelled: false,
    cancellations: 0,
    cancelAuthenticationRequest() {
      this.cancellations++
      this.isCancelled = this.isCompleted = true
      order.push(this)
      // Cancelling can clear the agent's flow right away.
      if (gate.flow === this) gate.flow = null
    }
  }
}

test("the gate is Omarchy's own file", () => {
  assert.equal(gateSource, read("upstream", "AuthenticationGate.qml"))
})

test("a locked screen cancels the pending request and new ones, once each", () => {
  const gate = makeGate(false)
  const pending = gate.flow = request(gate)
  assert.equal(gate.rejectBlockedRequest(), false)
  gate.blocked = true
  assert.equal(gate.rejectBlockedRequest(), true)
  const late = gate.flow = request(gate)
  assert.equal(gate.rejectBlockedRequest(), true)
  gate.rejectBlockedRequest()
  assert.deepEqual([pending.cancellations, late.cancellations], [1, 1])

  gate.blocked = false
  const fresh = gate.flow = request(gate)
  assert.equal(gate.rejectBlockedRequest(), false)
  assert.equal(fresh.cancellations, 0)
})

test("overlapping requests are both cancelled, newest first", () => {
  const gate = makeGate(false)
  const order = []
  const first = gate.flow = request(gate, order)
  gate.rejectBlockedRequest()
  const second = gate.flow = request(gate, order)
  assert.equal(gate.rejectBlockedRequest(), true)
  assert.ok(order.length === 2 && order[0] === second && order[1] === first)
})

test("a finished request doesn't reject the next one", () => {
  const gate = makeGate(false)
  const done = gate.flow = request(gate)
  gate.rejectBlockedRequest()
  done.isCompleted = true
  const next = gate.flow = request(gate)
  assert.equal(gate.rejectBlockedRequest(), false)
  assert.deepEqual([done.cancellations, next.cancellations], [0, 0])
})

// The shell looks for this property by name and sets it from the lock.
test("the shell can block the agent", () => {
  assert.match(agent, /property alias authenticationBlocked: authenticationGate\.blocked/)
})

// Shells up to 4.6.3 never set it: starting blocked would reject everything.
test("the agent starts unblocked, for shells that don't know the gate", () => {
  const block = agent.match(/^  AuthenticationGate \{[^]*?^  \}$/m)[0]
  assert.match(block, /^    blocked: false$/m)
  assert.match(block, /^    flow: polkitAgent\.flow$/m)
  assert.match(block, /root\.dismissPolkit\(\)/)
})

test("a blocked agent shows no request and sends no answer", () => {
  assert.match(agent, /dialogVisible: \(polkitAgent\.isActive && !authenticationBlocked && !dismissed\)/)
  assert.match(fn(agent, "beginFlow"), /^.*\n    if \(rejectBlockedRequest\(\)\) return\n/)
  assert.match(fn(agent, "syncFromFlow"), /if \(!flow \|\| authenticationBlocked/)
  const submit = fn(agent, "submitResponse")
  assert.ok(submit.indexOf("if (rejectBlockedRequest()) return") !== -1)
  assert.ok(submit.indexOf("if (rejectBlockedRequest()) return") < submit.indexOf("flow.submit("))
  assert.match(agent, /target: polkitAgent\.flow\n    enabled: !root\.authenticationBlocked/)
})
