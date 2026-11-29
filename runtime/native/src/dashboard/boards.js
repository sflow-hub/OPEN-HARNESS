// Progressive enhancement for /ui/boards: drag cards between columns and save owner or
// stage changes immediately. Every action still posts the card's server-rendered form.
(() => {
  const board = document.querySelector('.kanban');
  if (!board) return;
  board.classList.add('dnd');
  const key = 'open-harness:board-scroll:' + location.search;
  try {
    const left = Number(sessionStorage.getItem(key));
    if (left) board.scrollLeft = left;
  } catch {}
  const remember = () => { try { sessionStorage.setItem(key, String(board.scrollLeft)); } catch {} };
  const submit = form => { remember(); form.requestSubmit(); };

  for (const select of board.querySelectorAll('.card-edit select')) {
    select.addEventListener('change', () => submit(select.form));
  }

  let dragged = null;
  let origin = null;
  board.addEventListener('dragstart', event => {
    const card = event.target.closest?.('.kanban-card[draggable="true"]');
    if (!card) return;
    dragged = card;
    origin = { list: card.parentElement, next: card.nextElementSibling };
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', card.dataset.task || '');
    requestAnimationFrame(() => card.classList.add('dragging'));
  });
  board.addEventListener('dragover', event => {
    const column = event.target.closest?.('.kanban-column');
    if (!dragged || !column) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const list = column.querySelector('.kanban-cards');
    const after = [...list.querySelectorAll('.kanban-card:not(.dragging)')]
      .find(card => { const box = card.getBoundingClientRect(); return event.clientY < box.top + box.height / 2; });
    if (after) { if (after.previousElementSibling !== dragged) list.insertBefore(dragged, after); }
    else if (list.lastElementChild !== dragged) list.appendChild(dragged);
    for (const c of board.querySelectorAll('.kanban-column.drop-target')) if (c !== column) c.classList.remove('drop-target');
    column.classList.add('drop-target');
  });
  board.addEventListener('drop', event => {
    const column = event.target.closest?.('.kanban-column');
    if (!dragged || !column) return;
    event.preventDefault();
    const card = dragged;
    dragged = null;
    const form = card.querySelector('.card-edit');
    const next = card.nextElementSibling?.closest('.kanban-card');
    const moved = card.parentElement !== origin.list || card.nextElementSibling !== origin.next;
    if (!form || !moved) return cleanup(card);
    form.elements.stageId.value = column.dataset.stage;
    form.elements.beforeId.value = next ? next.dataset.task : '';
    card.classList.add('saving');
    submit(form);
  });
  board.addEventListener('dragend', event => {
    const card = event.target.closest?.('.kanban-card');
    // Dropped outside a column: put the card back where it was.
    if (dragged && card === dragged && origin) origin.list.insertBefore(card, origin.next);
    dragged = null;
    if (card) cleanup(card);
  });
  function cleanup(card) {
    card.classList.remove('dragging');
    for (const c of board.querySelectorAll('.drop-target')) c.classList.remove('drop-target');
  }
})();
