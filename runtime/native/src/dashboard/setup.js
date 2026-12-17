// Keep the editor and focus in place during runtime installation and browser sign-in.
(() => {
  const stage = document.querySelector("[data-setup]");
  const field = document.querySelector("[data-first]");
  const key = "oh-welcome";
  if (!field) return;
  try {
    if (!field.value) field.value = sessionStorage.getItem(key) || "";
    if (stage) field.addEventListener("input", () => sessionStorage.setItem(key,field.value));
    else sessionStorage.removeItem(key);
  } catch { /* The editor still works when storage is unavailable. */ }
  if (stage?.dataset.setup !== "true") return;
  async function refresh() {
    try {
      const response = await fetch("/ui/setup?resume=1", {cache:"no-store",mode:"same-origin"});
      if (response.ok && new URL(response.url).pathname === "/ui/jobs") {
        if (document.activeElement === field) {
          stage.innerHTML = '<h2>Your assistant is ready</h2><a class="primary" href="/ui/jobs?welcome=1">Review message in Chats</a>';
        } else location.replace("/ui/jobs?welcome=1");
        return;
      }
      const update = new DOMParser().parseFromString(await response.text(),"text/html").querySelector("[data-setup]");
      if (update && !stage.isEqualNode(update) && !stage.contains(document.activeElement)) stage.replaceChildren(...update.childNodes);
    } catch { /* Recheck after a temporary outage. */ }
    setTimeout(refresh,3000);
  }
  setTimeout(refresh,2000);
})();
