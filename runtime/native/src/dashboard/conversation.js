// Follow a conversation across devices while keeping any in-progress draft in place.
(() => {
  const jobPath = /^\/ui\/jobs\/[\w-]+$/;
  const browsing = location.pathname === "/ui/jobs";
  if (window !== window.top || (!browsing && !jobPath.test(location.pathname)) || window.openHarnessConversationWatch) return;
  window.openHarnessConversationWatch = true;

  function conversation(doc) {
    return doc.querySelector('main .chat > .thread:has(> article)');
  }

  // Leave space for the sticky composer. Start at the prompt if a single answer fills the window.
  function revealLatest(thread) {
    const turn = thread?.querySelector(':scope > article:last-of-type');
    if (!turn || document.querySelector('.approval, .notice') || location.hash) return;
    const header = thread.parentElement.querySelector(':scope > .row');
    const top = header && getComputedStyle(header).position === "sticky" ? header.offsetHeight : 0;
    const bottom = thread.querySelector(':scope > form')?.getBoundingClientRect().top ?? innerHeight;
    const rect = turn.getBoundingClientRect();
    const offset = Math.min(rect.top - top - 12, rect.bottom - bottom + 16);
    if (offset > 0) window.scrollBy(0, Math.ceil(offset));
  }

  // WebKit restores the previous scroll position when a running turn refreshes into a reply form.
  window.addEventListener("pageshow", event => {
    if (browsing || event.persisted || performance.getEntriesByType("navigation")[0]?.type === "back_forward") return;
    requestAnimationFrame(() => revealLatest(conversation(document)));
  });

  let checking = false;
  async function check() {
    const current = browsing ? document.querySelector("[data-chat-list]") : conversation(document);
    if (checking || document.hidden || !current || document.querySelector('meta[http-equiv="refresh"]')) return;
    checking = true;
    try {
      const number = new URLSearchParams(location.search).get("page");
      // Rejected replies are rendered at the POST-only submit URL.
      const path = browsing ? location.pathname + (/^\d+$/.test(number) ? "?page=" + number : "") :
        current.dataset.latest || location.pathname;
      if (!browsing && !jobPath.test(path)) return;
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
      // The native window also injects this watcher on older dashboards.
      const latest = updated?.dataset.latest || updated?.querySelector(':scope > a[href]')?.getAttribute("href");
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
      const form = current.querySelector(':scope > form');
      const following = form && old.length && old[old.length-1].getBoundingClientRect().bottom <= form.getBoundingClientRect().top;
      updated.querySelectorAll(':scope > article').forEach((turn, index) => {
        if (old[index]) {
          if (!old[index].isEqualNode(turn)) old[index].replaceWith(turn);
        } else {
          current.insertBefore(turn, current.querySelector(':scope > form, :scope > a'));
        }
      });
      if (form) {
        const busy = updated.dataset.busy === "true";
        form.elements.replyToRunId.value = latest.split('/').pop();
        const submit = form.querySelector("button");
        if (submit.disabled !== busy) {
          submit.disabled = busy;
          submit.textContent = busy ? "Waiting for reply…" : "Send reply";
        }
        current.dataset.latest = latest;
        current.dataset.busy = updated.dataset.busy;
        if (following) revealLatest(current);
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
