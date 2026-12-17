// Exercise the bundled phone page with deterministic native session callbacks.
const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { webkit, devices } = require("playwright");

async function test(browser, device) {
  const page = await browser.newPage(devices[device]);
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  const empty = { mode: "https", connected: false, canEnterCode: true };
  const paired = { mode: "paired", host: "Test desktop", fingerprint: "test fingerprint" };
  let state = "new", submissions = 0, manual = false;
  const run = { id: "second", agent_id: "willow", prompt: "Double it", state: "completed", result: "26" };
  const history = [{ id: "first", prompt: "7+6", result: "13\nThirteen." }];
  let current = run;
  const button = name => page.getByRole("button", { name, exact: true });
  const field = page.locator("textarea");
  const signal = status => button("Connection, " + status);
  const draft = "An unsent draft";
  await page.exposeFunction("testBridge", async message => {
    switch (message.action) {
      case "session":
        if (state === "new") return empty;
        if (state === "error") throw Error("Load failed");
        return { ...paired, state, connected: state === "paired" };
      case "pair":
        manual = message.manual === true;
        state = "paired";
        return { ...paired, state, connected: true };
      case "disconnect":
        state = "new";
        return empty;
      case "agents":
        return { agents: [{ id: "willow", name: "Willow" }] };
      case "machines":
        return { machines: [{ id: "test", name: "Mac", status: "online", lastSeenAt: "2026-12-12T12:23:45.678Z" }] };
      case "runs": return { runs: [current] };
      case "events": {
        const events = current.id === "third" && current.result && !message.after ? [
          { seq: 1, type: "message.delta", payload: { text: "Finishing up.\n\n" } },
          { seq: 2, type: "message.delta", payload: { text: current.result } },
          { seq: 3, type: "run.completed", payload: { result: current.result } },
        ] : [];
        return { run: current, events, turns: [...history, current] };
      }
      case "create":
        assert.equal(message.replyToRunId, run.id);
        submissions++;
        history.push(run);
        current = { id: "third", agent_id: "willow", prompt: message.prompt, state: "running" };
        return current;
      default: submissions++; throw Error("Unexpected mutation");
    }
  });
  await page.addInitScript(() => Object.defineProperty(window, "webkit", { value: {
    messageHandlers: { harness: { postMessage: message => window.testBridge(message) } },
  } }));
  await page.goto(pathToFileURL(resolve("iphone/web/index.html")).href);
  await button("Enter pairing code").waitFor();
  const visibleActions = () => page.locator(".hr-connect button").evaluateAll(buttons => {
    const visible = buttons.filter(button => {
      const rect = button.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth && rect.height >= 44;
    });
    return visible.map(button => button.textContent.trim());
  });
  assert.deepEqual(await visibleActions(), ["Pair with desktop", "Enter pairing code", "Connect with HTTPS"], device);
  await button("Enter pairing code").click();
  await button("New run").click();
  assert.ok(manual);
  await field.fill(draft);
  state = "offline";
  await button("Retry").waitFor();
  assert.ok(await button("Queue run").isDisabled());
  assert.equal(await field.inputValue(), draft);
  assert.ok(await field.evaluate(el => el === document.activeElement));
  await signal("offline").click();
  await page.getByText(/Status unavailable/).waitFor();
  assert.ok(!(await page.locator("main").innerText()).includes("T12:23"));
  await button("New run").click();
  assert.equal(await field.inputValue(), draft);
  state = "paired";
  await button("Retry").click();
  await signal("online").waitFor();
  assert.ok(await button("Queue run").isEnabled());
  assert.equal(await field.inputValue(), draft);
  await button("Activity").click();
  await page.locator("[data-run]").click();
  await field.fill("A follow-up");
  const timeline = page.locator(".hr-timeline");
  assert.deepEqual(await timeline.locator("b").allTextContents(), ["You", "Willow", "You", "Willow"]);
  assert.deepEqual(await timeline.locator("p").allTextContents(), ["7+6", "13\nThirteen.", "Double it", "26"]);
  state = "error";
  await button("Retry").waitFor();
  assert.ok(await button("Send reply").isDisabled());
  assert.ok(!(await page.locator("main").innerText()).includes("Load failed"));
  state = "paired";
  await signal("online").waitFor();
  assert.equal(await field.inputValue(), "A follow-up");
  assert.ok(await button("Send reply").isEnabled());
  assert.ok(await page.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth));
  state = "revoked";
  await page.getByText(/access was revoked/).waitFor();
  assert.equal(await timeline.count(), 0);
  await button("Forget desktop").click();
  await button("Enter pairing code").click();
  await button("New run").click();
  assert.equal(await field.inputValue(), "");
  await button("Activity").click();
  await page.locator("[data-run]").click();
  assert.equal(await field.inputValue(), "");
  assert.equal(submissions, 0);
  const main = page.locator("main");
  const visibleMessage = text => timeline.getByText(text, { exact: true }).evaluate(el => {
    const screen = el.closest("main").getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    return rect.top >= screen.top && rect.bottom <= screen.bottom;
  });
  history[0].result = "Long conversation history.\n".repeat(60);
  await field.fill("Subtract four");
  await button("Send reply").click();
  await timeline.getByText("26", { exact: true }).waitFor();
  assert.equal(submissions, 1);
  assert.ok(await visibleMessage("Subtract four"), device + " hid the sent reply");
  Object.assign(current, { state: "completed", result: "22" });
  const answer = "Finishing up.\n\n22";
  await timeline.getByText(answer, { exact: true }).waitFor();
  assert.equal(await timeline.locator("p").filter({ hasText: "22" }).count(), 1, device + " repeated the final answer");
  assert.ok(await visibleMessage(answer), device + " hid the new answer");
  await main.evaluate(el => { el.scrollTop = 120; });
  history[0].result += "End of history.";
  await timeline.getByText(/End of history/).waitFor();
  assert.equal(await main.evaluate(el => el.scrollTop), 120, device + " interrupted reading history");
  await page.locator('[data-tab="activity"]').click();
  await page.locator("[data-run]").click();
  await timeline.getByText(answer, { exact: true }).waitFor();
  assert.ok(await visibleMessage(answer), device + " reopened the wrong turn");
  // iOS can finish resizing the conversation after the keyboard's viewport event.
  await field.fill("Draft above the keyboard");
  const visibleComposer = await main.evaluate(async el => {
    el.scrollTop = el.scrollHeight;
    const nav = document.querySelector(".hr-nav");
    nav.style.minHeight = (nav.offsetHeight + 36) + "px";
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const form = el.querySelector('form[data-form="continue"]').getBoundingClientRect();
    const area = el.getBoundingClientRect();
    return form.top >= area.top - 1 && form.bottom <= area.bottom + 1 && window.scrollY === 0;
  });
  assert.ok(visibleComposer, device + " clipped the focused reply or Send button after resize");
  assert.equal(await field.inputValue(), "Draft above the keyboard");
  assert.deepEqual(errors, []);
  await page.close();
  console.log(device, "passed manual pairing, offline drafts, retry, recovery, history, revocation, long replies and keyboard resizing.");
}

async function main() {
  const browser = await webkit.launch();
  try {
    await Promise.all(["iPhone 13", "iPhone SE", "iPhone 13 landscape"].map(device => test(browser, device)));
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
