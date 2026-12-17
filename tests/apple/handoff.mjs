// Run after cargo build. This fixture replaces the Tailscale link, camera and model;
// the two WebKit views, phone socket, scoped grants, coordinator and SQLite are real.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { webkit, devices } from "playwright";

async function main() {
  const state = mkdtempSync("/tmp/oh-onboarding-");
  const child = spawn(resolve(process.env.CARGO_TARGET_DIR || "target", "debug/open-harness"),
    ["serve", "--state-dir", state, "--port", "0"],
    { env: { ...process.env, OPEN_HARNESS_MOCK: "1", OPEN_HARNESS_DISABLE_OS_VAULT: "1" } });
  child.stderr.on("data", b => process.stderr.write(b));
  const stopped = once(child, "exit");
  const credential = randomBytes(32).toString("hex");
  let browser, desktop;

  function phoneCall(message, path = "/phone/request") {
    return new Promise((resolve, reject) => {
      const request = http.request({ socketPath: join(state, "phone.sock"), path, method: "POST",
        headers: { Authorization: "Bearer " + credential, "Content-Type": "application/json" } }, response => {
        let text = "";
        response.setEncoding("utf8").on("data", data => text += data).on("end", () => {
          resolve({ status: response.statusCode, body: text && JSON.parse(text) });
        });
      });
      request.on("error", reject).end(JSON.stringify(message));
    });
  }

  try {
    const base = await Promise.race([
      (async () => {
        let output = "";
        for await (const chunk of child.stdout.iterator({destroyOnReturn:false})) {
          output += chunk;
          const start = output.match(/serving (http:\/\/127\.0\.0\.1:\d+)/);
          if (start) { child.stdout.resume(); return start[1]; }
        }
        throw Error("Coordinator stopped before becoming ready");
      })(),
      stopped.then(() => { throw Error("Coordinator exited"); })
    ]);
    browser = await webkit.launch();
    desktop = await browser.newPage();
    await desktop.goto(base + "/?setup=auto");
    assert.equal(new URL(desktop.url()).pathname, "/ui/setup");
    await desktop.locator("textarea[data-first]").fill("Desktop handoff test");

    // Inject only the external readiness and invitation preconditions in this disposable database.
    const invite = randomBytes(32).toString("hex");
    const db = new DatabaseSync(join(state, "state.db"));
    const now = new Date().toISOString();
    db.prepare("INSERT INTO phone_settings(id,enabled,updated_at) VALUES(1,1,?) ON CONFLICT(id) DO UPDATE SET enabled=1").run(now);
    db.prepare("INSERT INTO phone_invitations(digest,expires_at,created_at) VALUES(?,?,?)")
      .run(createHash("sha256").update(invite).digest("hex"), new Date(Date.now() + 300000).toISOString(), now);
    db.close();
    assert.equal((await phoneCall({action:"agents"})).status, 403);
    assert.equal((await phoneCall({}, "/v1/bootstrap")).status, 404);
    assert.equal((await phoneCall({action:"pair", invite, name:"Acceptance iPhone"})).body.value.state, "pending");
    await desktop.goto(base + "/ui/phone");
    await desktop.getByRole("button", {name:"Confirm",exact:true}).click();
    assert.equal((await phoneCall({action:"session"})).body.value.state, "paired");

    const {token} = await fetch(base + "/v1/bootstrap").then(r => r.json());
    const created = await fetch(base + "/v1/agents", {method:"POST",headers:{
      Authorization:"Bearer "+token, "Content-Type":"application/json"
    }, body: JSON.stringify({id:"scout",name:"Scout",harness:"codex"})});
    assert.ok(created.ok);
    await desktop.goto(base + "/ui/jobs");
    assert.equal(await desktop.getByLabel("New chat", {exact:true}).inputValue(),"Desktop handoff test");
    assert.equal(await desktop.locator(".chats a").count(),0);
    console.log("Passed setup draft recovery without automatic submission.");
    await desktop.getByRole("button", {name:"Send",exact:true}).click();
    await desktop.locator("article").getByText("Codex mock completed the task.", {exact:true}).waitFor({ timeout: 14000 });

    const mobile = await browser.newPage(devices["iPhone 13"]);
    let savedDraft = {};
    const pending = new Map(), attempts = [], acknowledged = [];
    await mobile.exposeFunction("mobileBridge", async message => {
      if (message.action === "received") { acknowledged.push(message.requestId); return {}; }
      if (message.action === "draft") { savedDraft = message.value; return {}; }
      if (message.action === "create") {
        // Like PairedPhone, only reuse an ID for the exact original request.
        const key = JSON.stringify(message);
        if (!pending.has(key)) pending.set(key,randomUUID());
        message.requestId = pending.get(key);
        attempts.push(message);
      }
      const reply = await phoneCall(message);
      assert.equal(reply.status, 200, message.action);
      if (message.action === "create") {
        if (attempts.length===1) throw Error("Delivery is unconfirmed. Retry the same request to check its receipt.");
        return {...reply.body.value,deliveryReceipt:message.requestId};
      }
      return message.action === "session" ? {...reply.body.value, mode:"paired",canFind:true,host:"Acceptance Mac",draft:savedDraft} : reply.body.value;
    });
    await mobile.addInitScript(() => Object.defineProperty(window,"webkit",{value:{
      messageHandlers:{harness:{postMessage:message=>window.mobileBridge(message)}}}}));
    await mobile.goto(pathToFileURL(resolve("iphone/web/index.html")).href);
    await mobile.locator('[data-tab="activity"]').click();
    await mobile.locator("[data-run]").filter({hasText:"Desktop handoff test"}).click();
    await mobile.locator('form[data-form="continue"] textarea').fill("Phone reply test");
    assert.equal(await mobile.getByText("Desktop handoff test",{exact:true}).count(),1);
    assert.equal(await mobile.getByText("Codex mock completed the task.",{exact:true}).count(),1);
    const historyTab = await browser.newPage();
    await historyTab.goto(base + "/");
    await historyTab.goto(base + "/ui/jobs");
    await historyTab.getByLabel("New chat", {exact:true}).fill("A draft on the Mac");
    const original = await historyTab.locator(".chats a").first().getAttribute("href");
    // Simulate a second Mac window that misses the phone update before submitting.
    const stale = await browser.newPage();
    stale.setDefaultTimeout(9000);
    await stale.addInitScript({path:resolve("runtime/native/src/dashboard/conversation.js")});
    await stale.goto(base + "/");
    await stale.goto(base + original);
    await stale.route(base + original, route => route.request().resourceType() === "fetch" ? route.abort() : route.continue());
    await stale.getByLabel("Reply", {exact:true}).fill("Draft from a stale window");
    await mobile.getByRole("button",{name:"Send reply",exact:true}).click();
    await mobile.getByText(/Delivery is unconfirmed/).waitFor();
    await mobile.locator(".hr-timeline").getByText("Phone reply test",{exact:true}).waitFor({ timeout: 14000 });
    await desktop.locator("article").getByText("Phone reply test",{exact:true}).waitFor({ timeout: 14000 });
    assert.equal(await desktop.locator("article").count(),2);
    await mobile.getByRole("button",{name:"Send reply",exact:true}).waitFor({timeout:14000});
    await mobile.reload();
    await mobile.locator(".hr-timeline").getByText("Phone reply test",{exact:true}).waitFor();
    assert.equal(await mobile.locator("textarea").inputValue(),"Phone reply test");
    assert.equal(attempts.length,1,"Reopening must not submit a draft");
    await mobile.getByRole("button",{name:"Send reply",exact:true}).click();
    await mobile.getByRole("button",{name:"Send reply",exact:true}).waitFor({timeout:14000});
    assert.deepEqual(attempts[1],attempts[0],"Retry must keep the original parent and receipt ID across reload");
    assert.deepEqual(acknowledged,[attempts[0].requestId]);
    assert.equal(await mobile.locator("textarea").inputValue(),"");
    assert.equal(await mobile.locator(".hr-me").count(),2);
    const check = new DatabaseSync(join(state,"state.db"), {readOnly:true});
    assert.equal(check.prepare("SELECT count(*) AS n FROM runs WHERE prompt=?").get("Phone reply test").n,1);
    assert.equal(check.prepare("SELECT count(*) AS n FROM phone_receipts WHERE operation='create'").get().n,1);
    check.close();
    console.log("Passed loss of a committed reply receipt, phone reload and explicit retry without a duplicate.");

    await historyTab.waitForFunction(old => document.querySelector(".chats a")?.getAttribute("href") !== old, original, {timeout:9000});
    assert.equal(await historyTab.locator(".chats a").count(),1);
    assert.equal(await historyTab.getByLabel("New chat", {exact:true}).inputValue(),"A draft on the Mac");
    await historyTab.close();
    console.log("Passed automatic chat-list refresh without losing an independent draft.");
    await desktop.getByRole("button", {name:"Send reply", exact:true}).waitFor({timeout:14000});
    const latest = new URL(desktop.url()).pathname.split("/").pop();
    // Hold the new turn open in this disposable workspace until the stale submission is rejected.
    const turns = new DatabaseSync(join(state, "state.db"));
    const setState = turns.prepare("UPDATE runs SET state=? WHERE id=?");
    assert.equal(setState.run("waiting_input",latest).changes,1);
    await stale.getByRole("button", {name:"Send reply", exact:true}).click();
    await stale.getByText(/newer turn exists/).waitFor();
    assert.ok(await stale.getByRole("button",{name:"Waiting for reply…"}).isDisabled());
    setState.run("completed",latest);
    turns.close();
    await stale.getByRole("button",{name:"Send reply",exact:true}).waitFor();
    assert.equal(await stale.locator("textarea").inputValue(),"Draft from a stale window");
    assert.equal(await stale.locator('input[name="replyToRunId"]').inputValue(), latest, "Retry must target the turn shown at the end of the updated conversation");
    assert.equal(await stale.locator("article").count(),2);
    await stale.setViewportSize({width:1000,height:580});
    await stale.getByRole("button",{name:"Send reply",exact:true}).click();
    await stale.locator("article").getByText("Draft from a stale window",{exact:true}).waitFor();
    assert.equal(await stale.locator("article").count(),3);
    await stale.getByRole("button",{name:"Send reply",exact:true}).waitFor({timeout:14000});
    await stale.waitForFunction(() => {
      const thread = document.querySelector(".thread");
      const last = thread.querySelector("article:last-of-type").getBoundingClientRect();
      const form = thread.querySelector("form").getBoundingClientRect();
      const header = document.querySelector(".chat > .row").getBoundingClientRect();
      return header.top >= 0 && last.top >= header.bottom && last.bottom <= form.top && form.bottom <= innerHeight + 1;
    }, null, {timeout:3000});
    await stale.evaluate(() => { scrollTo(0,0); window.dispatchEvent(new Event("focus")); });
    await stale.waitForTimeout(350);
    assert.equal(await stale.evaluate(() => scrollY),0,"Updating a chat must not interrupt reading earlier replies");
    await stale.close();
    console.log("Passed recovery from a simultaneous phone reply and explicit retry of the Mac draft.");

    // New chat never carries over fields from Stop or a previous conversation.
    await desktop.getByRole("link", {name:"New chat", exact:true}).click();
    const draft = desktop.getByLabel("New chat", {exact:true});
    const submit = desktop.locator('form[action="/ui/jobs/submit"]').filter({has:draft});
    assert.equal(await submit.locator('input[name="csrf"]').count(), 1);
    assert.equal(await submit.locator('input[name="runId"], input[name="replyToRunId"]').count(), 0);
    const next = "Independent job after phone reply";
    await draft.fill(next);
    const [files] = await Promise.all([
      desktop.context().waitForEvent("page", {timeout:8000}),
      desktop.getByRole("link", {name:"Upload shared files"}).click()
    ]);
    await files.locator("form#upload").waitFor({timeout:8000});
    assert.equal(new URL(files.url()).hash, "#upload");
    await files.close();
    assert.equal(await draft.inputValue(), next);
    await desktop.getByRole("button", {name:"Send",exact:true}).click();
    await desktop.locator("article").getByText(next, {exact:true}).waitFor({timeout:14000});
    assert.equal(await desktop.locator("article").count(), 1);
    console.log("Passed upload draft preservation and a separate Run from an open conversation.");

    // The Mac shell blocks local pop-ups and injects this script at document start.
    await desktop.addInitScript({path:resolve("desktop/mac/src/shared-upload.js")});
    await desktop.goto(base + "/ui/jobs");
    await draft.fill("Keep this draft while I upload");
    await desktop.getByRole("link", {name:"Upload shared files"}).click();
    const dialog = desktop.getByRole("dialog", {name:"Upload shared files"});
    const input = dialog.locator('input[type="file"]');
    const file = {name:"example.txt", mimeType:"text/plain", buffer:Buffer.from("example")};
    await input.setInputFiles(file, {timeout:7000});
    await dialog.getByRole("button", {name:"Upload files"}).click();
    await dialog.getByText("Uploaded example.txt.", {exact:true}).waitFor({timeout:7000});
    await input.setInputFiles(file);
    await dialog.getByRole("button", {name:"Upload files"}).click();
    await dialog.getByText(/already exists/).waitFor({timeout:7000});
    await dialog.getByRole("button", {name:"Close"}).click();
    assert.equal(await draft.inputValue(), "Keep this draft while I upload");
    assert.equal(desktop.context().pages().length, 1);
    console.log("Passed Mac upload, duplicate rejection and draft preservation without a pop-up.");

    await desktop.goto(base + "/ui/phone");
    await desktop.getByRole("button",{name:"Remove device",exact:true}).click();
    assert.equal((await phoneCall({action:"agents"})).status,403);
    console.log("Passed fresh desktop entry, pending/confirmed/revoked phone, single-copy transcript, phone reply and automatic desktop handoff.");
  } catch (e) {
    console.error(new DatabaseSync(join(state,"state.db")).prepare("select state,prompt,result,error from runs").all());
    if (desktop) console.error((await desktop.locator("main").innerText()).slice(0, 1200));
    throw e;
  } finally {
    await browser?.close();
    child.kill("SIGTERM");
    await stopped;
    rmSync(state, {recursive:true, force:true});
  }
}
main().catch(error => {console.error(error); process.exitCode=1;});
