// Keep focus on the comparison controls until the invitation actually changes.
(() => {
  const label = document.querySelector("[data-until]");
  if (!label) return;
  const until = Number(label.dataset.until);
  const current = doc => [...doc.querySelectorAll(".pairing")].map(el => el.textContent).join("");
  const initial = current(document);
  let checking = false;
  async function tick() {
    const left = Math.max(0, until - Math.floor(Date.now() / 1000));
    label.textContent = "Invitation expires in " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2,"0");
    if (!left) { location.replace("/ui/phone?pairing=1"); return; }
    if (checking || document.hidden || left % 2) return;
    checking = true;
    try {
      const response = await fetch("/ui/phone",{cache:"no-store",mode:"same-origin",redirect:"error"});
      if (!response.ok) return;
      const next = new DOMParser().parseFromString(await response.text(),"text/html");
      if (current(next) !== initial) location.reload();
    } catch { /* The countdown continues through a network interruption. */ }
    finally { checking = false; }
  }
  tick();
  setInterval(tick,1000);
})();
