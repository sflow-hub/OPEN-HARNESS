// Progressive enhancement for /ui/credentials: choosing a type opens its card right away.
// Without JavaScript the picker's Continue button submits the same GET form.
(() => {
  const form = document.querySelector('.credential-picker');
  const select = form?.querySelector('select[name="type"]');
  if (!select) return;
  select.addEventListener('change', () => { if (select.value) form.requestSubmit(); });
})();
