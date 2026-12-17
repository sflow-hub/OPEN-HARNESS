// macOS blocks local pop-ups. Use the dashboard's shared upload form in a
// modal so closing it returns to the same job, draft and selected agent.
(() => {
  if (window !== window.top || !/^\/ui\/jobs(?:\/[\w-]+)?$/.test(location.pathname)) return;

  async function filesPage(url, options = {}) {
    const response = await fetch(url, { ...options, mode: "same-origin", cache: "no-store" });
    if (!response.ok) throw new Error("Files unavailable");
    return new DOMParser().parseFromString(await response.text(), "text/html");
  }

  document.addEventListener("click", async event => {
    const link = event.target.closest('a[href="/ui/files?scope=shared#upload"]');
    if (!link) return;
    event.preventDefault();
    const dialog = document.createElement("dialog");
    dialog.className = "card";
    dialog.setAttribute("aria-label", "Upload shared files");
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    status.textContent = "Loading shared files…";
    const close = document.createElement("button");
    close.className = "subtle";
    close.textContent = "Close";
    close.onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    dialog.append(status, close);
    document.body.append(dialog);
    dialog.showModal();

    try {
      const page = await filesPage(link.href);
      if (!dialog.open) return;
      const form = page.querySelector('form#upload[action="/ui/files/upload"]');
      if (form?.elements.scope?.value !== "shared") throw new Error("Shared upload unavailable");
      form.querySelector("h2").textContent = "Upload shared files";
      status.textContent = "";
      form.addEventListener("submit", async submit => {
        submit.preventDefault();
        const send = form.querySelector('button[type="submit"]');
        if (send.disabled) return;
        send.disabled = true;
        status.textContent = "Uploading…";
        try {
          const result = await filesPage(form.action, { method: "POST", body: new FormData(form) });
          const notice = result.querySelector("main .notice");
          if (!notice) throw new Error("Missing upload confirmation");
          status.textContent = notice.textContent;
          status.className = notice.classList.contains("error") ? "notice error" : "notice ok";
          if (!notice.classList.contains("error")) form.reset();
        } catch {
          status.textContent = "Upload could not be confirmed. Check Files before retrying.";
        } finally {
          send.disabled = false;
        }
      });
      dialog.prepend(form);
      form.querySelector('input[type="file"]').focus();
    } catch {
      status.textContent = "Could not open shared uploads. Open Files and choose Upload.";
    }
  });
})();
