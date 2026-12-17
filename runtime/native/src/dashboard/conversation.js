// Follow a conversation across devices while keeping any in-progress draft in place.
(() => {
  const jobPath = /^\/ui\/jobs\/[\w-]+$/;
  const browsing = location.pathname === "/ui/jobs";
  if (window !== window.top || (!browsing && !jobPath.test(location.pathname)) || window.openHarnessConversationWatch) return;
  window.openHarnessConversationWatch = true;

  function conversation(doc) {
    return doc.querySelector('main section.panel > section:has(> article)');
  }

  let checking = false;
  async function check() {
    const current = browsing ? document.querySelector("[data-chat-list]") : conversation(document);
    if (checking || document.hidden || !current || document.querySelector('meta[http-equiv="refresh"]')) return;
    checking = true;
    try {
      const number = new URLSearchParams(location.search).get("page");
      const path = browsing && /^\d+$/.test(number) ? location.pathname + "?page=" + number : location.pathname;
      const response = await fetch(path, { cache: "no-store", mode: "same-origin", redirect: "error" });
      if (!response.ok) return;
      const page = new DOMParser().parseFromString(await response.text(), "text/html");
      if (browsing) {
        const updated = page.querySelector("[data-chat-list]");
        if (updated && !updated.isEqualNode(current) && !current.contains(document.activeElement)) {
          current.replaceWith(updated);
        }
        return;
      }
      const updated = conversation(page);
      const latest = updated?.querySelector(':scope > a[href]')?.getAttribute("href");
      if (!latest || !jobPath.test(latest) || latest === location.pathname) return;

      const editing = [...document.querySelectorAll('textarea, select')].some(field =>
        field === document.activeElement || (field.tagName === 'TEXTAREA' ? field.value.length > 0 :
          field.selectedIndex !== Math.max(0, [...field.options].findIndex(option => option.defaultSelected)))
      );
      if (!editing) {
        location.replace(latest);
        return;
      }

      // Keep focus and entered text while showing new turns and their results.
      const old = current.querySelectorAll(':scope > article');
      updated.querySelectorAll(':scope > article').forEach((turn, index) => {
        if (old[index]) {
          if (!old[index].isEqualNode(turn)) old[index].replaceWith(turn);
        } else {
          current.insertBefore(turn, current.querySelector(':scope > form, :scope > a'));
        }
      });
      const form = current.querySelector(':scope > form');
      if (form) {
        // The coordinator rejects a reply while the newest turn is still running.
        form.elements.replyToRunId.value = latest.split('/').pop();
      }
    } catch {
      // A sleeping Mac or an unavailable coordinator is retried on the next check.
    } finally {
      checking = false;
    }
  }

  window.addEventListener('focus', check);
  document.addEventListener('visibilitychange', check);
  window.setInterval(check, 2500);
})();
