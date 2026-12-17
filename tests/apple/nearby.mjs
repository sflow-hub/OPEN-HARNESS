// WebKit UI checks with native replies supplied by a paired-device fixture.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { webkit, devices } from "playwright";

async function nearby(browser, device) {
  const page = await browser.newPage(devices[device]);
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const first = {id:"first",agent_id:"a",conversation_id:"one",state:"completed",prompt:"A test chat",result:"Earlier response\n".repeat(40)};
  const second = {...first,id:"second",prompt:"Continue",result:"Two"};
  const turns = [first,second];
  let releaseCreate, releaseEvents, streaming=false;
  const delayCreate = new Promise(resolve=>{releaseCreate=resolve;});
  const delayEvents = new Promise(resolve=>{releaseEvents=resolve;});
  let holdNextSession=false, resumeOldSession;
  const oldSession = new Promise(resolve=>{resumeOldSession=resolve;});
  let state="new", draft={}, handoff="first", opened=0, calls=0;
  let useRelay=false, cellularTest=false, eventsUnavailable=false;
  const creates=[], receipts=[];
  function session() {
    return state==="new" ? {canFind:true,canEnterCode:true,mode:"https"} :
      {canFind:true,mode:"paired",state,nearby:true,host:"Test Mac",fingerprint:"demo",approvals:0,
       relayAvailable:true, useRelay, cellularTest, route:cellularTest?"cellular":"direct",
       connected:state==="paired",comparison:state==="pending"?"1234 5678":"",draft,handoff};
  }
  await page.exposeFunction("nativeReply", async msg => {
    switch(msg.action) {
      case "session": {
        calls++;
        if (holdNextSession) {
          holdNextSession=false;
          await oldSession;
          throw Error("Load failed");
        }
        return session();
      }
      case "relay": useRelay=msg.enabled;return {useRelay};
      case "cellularTest": assert.ok(useRelay); cellularTest=msg.enabled; return {cellularTest};
      case "nearby": state="pending";return session();
      case "cancelPairing": state="new";return session();
      case "agents":return {agents:[{id:"a",name:"Assistant",role:"Assistant"}]};
      case "machines":return {machines:[]};
      case "runs":return {runs:[...turns].reverse()};
      case "create":{
        creates.push(msg);
        if (msg.prompt==="Check refusal") return {rejected:"Please review the latest reply."};
        assert.equal(msg.replyToRunId,"second");
        await delayCreate;
        const queued={...second,id:"third",prompt:msg.prompt,result:"",state:"queued"};
        turns.push(queued);
        return {...queued,deliveryReceipt:"receipt-3"};
      }
      case "received":receipts.push(msg.requestId);return {ok:true};
      case "events":
        if(msg.id==="third") await delayEvents;
        if (eventsUnavailable) throw Error("The desktop is offline or unreachable.");
        const events=[];
        if(streaming && msg.id==="third") {
          if(!msg.after) events.push({type:"message.delta",seq:1,payload:{text:"Thr"}});
          if(msg.after<2 && turns[2].state==="completed") events.push({type:"message.delta",seq:2,payload:{text:"ee"}});
        }
        return {run:turns.find(t=>t.id===msg.id),turns,events};
      case "draft":draft=msg.value;return {};
      case "opened":assert.equal(msg.id,"first");handoff="";opened++;return {};
      case "disconnect":return {cancelled:true};
      default: errors.push(msg.action);throw Error("Unexpected request");
    }
  });
  await page.addInitScript(() => Object.defineProperty(window,"webkit",{value:{
    messageHandlers:{harness:{postMessage:msg=>{
      if (msg.action==="draft") window.lastDraft=msg.value;
      return window.nativeReply(msg);
    }}}}}));
  const button = name => page.getByRole("button",{name,exact:true});
  const input = page.locator("textarea");
  const visibility = value => page.evaluate(state => {
    Object.defineProperty(document,"visibilityState",{value:state,configurable:true});
    document.dispatchEvent(new Event("visibilitychange"));
  },value);
  const nextPoll = async () => {
    const start=calls;
    for(let i=0;i<60 && calls<=start;i++) await page.waitForTimeout(100);
    assert.ok(calls>start);
  };
  await page.goto(pathToFileURL(resolve("iphone/web/index.html")).href);
  await button("Find my Mac").click();
  await page.getByText("1234 5678").waitFor();
  assert.equal(await page.locator("[data-run]").count(),0);
  await button("Cancel pairing").click();
  await button("Find my Mac").click();
  await page.getByText("1234 5678").waitFor();
  state="paired";
  await input.waitFor();
  assert.equal(opened,1);
  assert.equal(await page.locator(".hr-me").count(),2);
  const saved = await input.evaluate(field => {
    field.value="Draft only";
    field.dispatchEvent(new Event("input",{bubbles:true}));
    return window.lastDraft;
  });
  assert.deepEqual(saved,{key:"reply-second",text:"Draft only"},"A lock can suspend WebKit before any timer runs");
  assert.deepEqual(draft, {key:"reply-second",text:"Draft only"});
  await page.reload();
  await input.waitFor();
  assert.equal(await input.inputValue(),"Draft only");
  await input.fill("Slow reply");
  await button("Send reply").click();
  await button("Sending…").waitFor();
  assert.ok(await button("Sending…").isDisabled());
  assert.equal(await input.isEditable(),false,"Edits to text in flight would be lost on receipt");
  const browseWhileSending = device === "iPhone 13";
  if (browseWhileSending) {
    await button("Devices").click();
    await button("Use encrypted relay").click();
    await button("Test cellular").click();
    await page.getByText(/Cellular verified/).waitFor();
  } else {
    await visibility("hidden");
    if (device==="iPhone 13 landscape") {
      await visibility("visible");
      assert.ok(await button("Sending…").isDisabled(),"Resuming must not allow a second send before confirmation");
    }
  }
  releaseCreate();
  if (device==="iPhone SE") {
    for(let i=0;i<60 && !receipts.length;i++) await page.waitForTimeout(100);
    assert.deepEqual(receipts,["receipt-3"],"The backgrounded app must accept a delayed confirmation");
    assert.deepEqual(draft,{});
    await visibility("visible");
  }
  if (browseWhileSending) {
    await nextPoll();
    await page.getByText(/Chats only/).waitFor();
    assert.deepEqual(receipts,["receipt-3"],"A route switch must preserve the in-flight receipt");
    assert.deepEqual(draft,{},"A delivered message must not return as a draft");
    await button("End cellular test").click();
    await button("Turn off relay").click();
    await button("Use encrypted relay").waitFor();
    releaseEvents();
    await page.getByRole("navigation").getByRole("button",{name:"Chats"}).click();
    await page.locator('[data-run="third"]').click();
    await page.getByText("Two",{exact:true}).waitFor();
  }
  await page.getByText("Slow reply",{exact:true}).waitFor();
  assert.equal(await page.locator(".hr-me").count(),3,"Queued reply retains both earlier turns");
  assert.equal(await page.getByText("Two",{exact:true}).count(),1);
  const progress=page.locator(".hr-section").getByRole("status");
  async function inChat(element) {
    await element.waitFor();
    assert.ok(await element.evaluate(el=>{
      const frame=el.closest("main").getBoundingClientRect(), box=el.getBoundingClientRect();
      return box.top>=frame.top && box.bottom<=frame.bottom;
    }),device+" should keep "+await element.textContent()+" in view in a long chat");
  }
  await inChat(progress.filter({hasText:"Waiting to start…"}));
  turns[2].state="running";
  releaseEvents();
  await inChat(progress.filter({hasText:"Working on your reply…"}));
  state="offline";
  await button("Connection, offline").waitFor();
  assert.equal(await progress.count(),0);
  await inChat(button("Retry"));
  await button("Retry").click();
  await nextPoll();
  assert.equal(await button("Retry").count(),1,"Retry must become available again while still offline");
  state="paired";
  await inChat(progress.filter({hasText:"Working on your reply…"}));
  streaming=true;
  await inChat(page.getByText("Thr",{exact:true}));
  assert.equal(await progress.count(),0);
  state="offline";
  await button("Connection, offline").waitFor();
  await nextPoll();
  assert.equal(await page.getByText("Thr",{exact:true}).count(),1);
  Object.assign(turns[2],{state:"completed",result:"Three"});
  // The run list can reconnect before the event stream catches up.
  eventsUnavailable=true;
  state="paired";
  await page.getByText("Three",{exact:true}).waitFor();
  assert.equal(await page.getByText("Thr",{exact:true}).count(),0,"The partial and final answer must not appear together");
  assert.ok(await button("Send reply").isDisabled());
  eventsUnavailable=false;
  await button("Connection, online").waitFor();
  await button("Send reply").waitFor();
  assert.equal(await progress.count(),0);
  assert.equal(await page.getByText("Three",{exact:true}).count(),1);
  assert.equal(await page.locator(".hr-me").count(),3,"The server response replaces the pending reply once");
  holdNextSession=true;
  await nextPoll();
  await input.fill("Kept while locked");
  await visibility("hidden");
  const atLock=calls;
  await page.waitForTimeout(350);
  assert.deepEqual(draft,{key:"reply-third",text:"Kept while locked"});
  await visibility("visible");
  await page.waitForTimeout(500);
  assert.ok(calls>atLock,"Foreground must refresh without waiting for a suspended request");
  resumeOldSession();
  await page.waitForTimeout(200);
  assert.ok(await button("Connection, online").isVisible(),"A stale background error cannot undo recovery");
  assert.equal(await input.inputValue(),"Kept while locked");
  assert.equal(creates.length,1);
  assert.deepEqual(receipts,["receipt-3"]);
  await input.fill("Unsent phone reply");
  await page.getByRole("navigation").getByRole("button",{name:"Chats"}).click();
  assert.equal(await page.locator("[data-run]").count(),1);
  await page.getByText("A test chat",{exact:true}).waitFor();
  turns.push({...second,id:"fourth",prompt:"From the Mac",result:"Four"});
  await page.locator('[data-run="fourth"]').click();
  await page.getByText("Four",{exact:true}).waitFor();
  assert.equal(await input.inputValue(),"Unsent phone reply","The draft should follow a chat updated on the Mac while browsing");
  await page.reload();
  await page.getByText("Four",{exact:true}).waitFor();
  assert.equal(await input.inputValue(),"Unsent phone reply");
  // A Mac turn can arrive while the phone keyboard is still open.
  await input.focus();
  await input.evaluate(el=>el.setSelectionRange(3,7));
  turns.push({...second,id:"fifth",prompt:"Mac update while typing",result:"",state:"running"});
  await page.locator('[data-draft="reply-fifth"]').waitFor();
  await inChat(progress.filter({hasText:"Working on your reply…"}));
  assert.ok(await button("Send reply").isDisabled());
  assert.ok(await input.evaluate(el=>el===document.activeElement));
  Object.assign(turns[4],{state:"completed",result:"Five"});
  await inChat(page.getByText("Five",{exact:true}));
  assert.equal(await page.getByText("Mac update while typing",{exact:true}).count(),1);
  assert.ok(await button("Send reply").isEnabled());
  assert.equal(await input.inputValue(),"Unsent phone reply");
  assert.deepEqual(await input.evaluate(el=>[el===document.activeElement,el.selectionStart,el.selectionEnd]),[true,3,7]);
  assert.deepEqual(draft,{key:"reply-fifth",text:"Unsent phone reply"});
  await input.evaluate(el=>{el.closest("main").scrollTop=120;});
  turns.push({...second,id:"sixth",prompt:"Another Mac update",result:"Six"});
  await page.getByText("Six",{exact:true}).waitFor();
  assert.equal(await page.locator("main").evaluate(el=>el.scrollTop),120,"Keep the reader's place in history");
  await input.fill("Check refusal");
  await button("Send reply").click();
  await page.getByText("Please review the latest reply.").waitFor();
  assert.ok(await input.isEditable());
  assert.equal(await input.inputValue(),"Check refusal");
  assert.deepEqual(draft,{key:"reply-sixth",text:"Check refusal"});
  turns.push({...second,id:"seventh",prompt:"Mac after a refusal",result:"Seven"});
  await page.getByText("Seven",{exact:true}).waitFor();
  assert.equal(await input.inputValue(),"Check refusal");
  assert.equal(creates.length,2,"A refused draft must not be submitted automatically");
  assert.deepEqual(receipts,["receipt-3"]);
  await input.fill("");
  await button("Approvals").click();
  await page.getByText(/Review requests on your Mac/).waitFor();
  await button("Devices").click();
  await page.getByText(/Chats only/).waitFor();
  await button("Use encrypted relay").click();
  await button("Test cellular").click();
  await page.getByText(/Cellular verified/).waitFor();
  await page.getByText(/Connected · Cellular · Encrypted relay/).waitFor();
  await button("Connection, cellular").waitFor();
  state="offline";
  await page.getByText(/Couldn’t reach your Mac over cellular/).waitFor();
  assert.equal(await page.getByText(/Cellular verified/).count(),0);
  await button("End cellular test").click();
  state="paired";
  await page.getByText(/Connected · Direct · Encrypted/).waitFor();
  await button("Test cellular").click();
  await page.getByText(/Cellular verified/).waitFor();
  cellularTest=false;
  await page.getByText(/Connected · Direct · Encrypted/).waitFor();
  await button("Turn off relay").click();
  await button("Use encrypted relay").waitFor();
  await page.locator("summary").click();
  await nextPoll();
  await nextPoll();
  assert.equal(await page.locator("details[open]").count(),1);
  await button("Forget Mac").click();
  await page.getByText(/Chats only/).waitFor();
  await page.getByRole("navigation").getByRole("button",{name:"Chats"}).click();
  await page.locator('[data-act="new"]').click();
  assert.equal(await page.locator("select").count(),0);
  await input.fill("Offline copy");
  state="offline";
  await button("Connection, offline").waitFor();
  assert.equal(await button("Send").isDisabled(),true);
  assert.equal(await input.inputValue(),"Offline copy");
  state="paired";
  await button("Connection, online").waitFor();
  assert.equal(await button("Send").isEnabled(),true);
  state="revoked";
  await page.getByText(/no longer has access/).waitFor();
  assert.equal(await input.count(),0);
  assert.equal(await page.getByText("A test chat").count(),0);
  assert.deepEqual(errors,[]);
  console.log(device, "passed long chat history, Mac updates while typing, visible sending and reply progress, streaming, relay opt-in, cellular routing with a simulated connection, outage, manual and automatic return, nearby comparison, cancellation, handoff, chat grouping, restricted access, draft restore, offline recovery and revocation.");
  await page.close();
}
(async()=>{
  const browser=await webkit.launch();
  try {await Promise.all(["iPhone 13","iPhone SE","iPhone 13 landscape"].map(device=>nearby(browser,device)));}
  finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
