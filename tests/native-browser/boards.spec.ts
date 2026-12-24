import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

let coordinator: ChildProcess;
let root: string;
let base: string;

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'open-harness-native-boards-'));
  const binary = process.env.OPEN_HARNESS_TEST_NATIVE_BINARY || resolve('target/debug/open-harness');
  coordinator = spawn(binary, ['serve', '--port', '0', '--bind', '127.0.0.1', '--state-dir', root], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, OPEN_HARNESS_MOCK: '1', OPEN_HARNESS_DISABLE_OS_VAULT: '1' },
  });
  base = await new Promise<string>((ok, fail) => {
    let output = '';
    coordinator.once('error', fail);
    coordinator.once('exit', code => fail(new Error('Coordinator exited with ' + code + '\n' + output)));
    coordinator.stderr!.on('data', chunk => { output += chunk; });
    coordinator.stdout!.on('data', chunk => {
      output += chunk;
      const match = output.match(/serving (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) ok(match[1]);
    });
  });
});

test.afterAll(async () => {
  if (coordinator?.pid && coordinator.exitCode === null && !coordinator.signalCode) {
    const closed = once(coordinator, 'exit');
    coordinator.kill('SIGTERM');
    await closed;
  }
  if (root) await rm(root, { recursive: true, force: true });
});

async function column(page: Page, name: string) {
  return page.locator('.kanban-column').filter({ has: page.getByRole('heading', { name, exact: true }) });
}

test('show boards as a horizontally scrolling kanban with JavaScript disabled', async ({ page }) => {
  await page.goto(base);
  await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'New agent' }).click();
  const create = page.locator('form[action="/ui/agents/create"]');
  for (const [name, id] of [['Kanban writer', 'kanban-writer'], ['Kanban reviewer', 'kanban-reviewer']]) {
    if (id !== 'kanban-writer') await page.getByRole('link', { name: 'New agent' }).click();
    await create.getByLabel('Name', { exact: true }).fill(name);
    await create.getByLabel('ID', { exact: true }).fill(id);
    await create.getByRole('button', { name: 'Create agent' }).click();
    await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
  }
  await page.getByRole('link', { name: 'Boards', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Boards', exact: true })).toBeVisible();
  const newBoard = page.locator('details.new-board');
  if (!(await newBoard.evaluate(el => (el as HTMLDetailsElement).open))) {
    await newBoard.locator('summary').click();
  }
  await newBoard.getByLabel('Name', { exact: true }).fill('Launch plan');
  await newBoard.getByRole('button', { name: 'Create board' }).click();
  await expect(page.getByText('Board created.', { exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Boards' }).getByRole('link', { name: /Launch plan/ }))
    .toHaveAttribute('aria-current', 'page');

  const board = page.getByRole('region', { name: 'Launch plan board' });
  const stages = ['Backlog', 'Ready', 'In progress', 'Review', 'Done'];
  await expect(board.locator('.kanban-column h2')).toHaveText(stages);
  for (const stage of stages) {
    await expect((await column(page, stage)).locator('.kanban-count')).toHaveText('0');
  }

  for (const title of ['Draft notes', 'Review copy']) {
    const backlog = await column(page, 'Backlog');
    await backlog.locator('details.add-card > summary').click();
    await backlog.getByLabel('Title', { exact: true }).fill(title);
    await backlog.getByRole('button', { name: 'Add card' }).click();
    await expect(page.getByText('Task created.', { exact: true })).toBeVisible();
  }
  const backlog = await column(page, 'Backlog');
  await expect(backlog.locator('.kanban-count')).toHaveText('2');
  await expect(backlog.locator('.kanban-card .card-title')).toHaveText(['Draft notes', 'Review copy']);

  const boardUrl = page.url().split('&k=')[0];
  // Moving an unassigned card does not start anything.
  const card = backlog.locator('.kanban-card').filter({ hasText: 'Draft notes' });
  await card.getByLabel('Stage of Draft notes').selectOption({ label: 'Ready' });
  await card.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Task updated.', { exact: true })).toBeVisible();
  await expect((await column(page, 'Backlog')).locator('.kanban-count')).toHaveText('1');
  const ready = await column(page, 'Ready');
  await expect(ready.locator('.kanban-count')).toHaveText('1');
  await expect(ready.locator('.kanban-card .card-title')).toHaveText(['Draft notes']);

  // Assigning outside the run stage waits for Start, which hands the task to its owner.
  await ready.getByLabel('Owner of Draft notes').selectOption('kanban-writer');
  await ready.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Task updated.', { exact: true })).toBeVisible();
  await expect((await column(page, 'Ready')).getByLabel('Owner of Draft notes')).toHaveValue('kanban-writer');
  await (await column(page, 'Ready')).getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page).toHaveURL(/\/ui\/jobs\/[\da-f-]+/);
  await expect(page.getByText('Task started.', { exact: true })).toBeVisible();

  // Dropping an owned card into In progress starts it straight away.
  await page.goto(boardUrl);
  const review = (await column(page, 'Backlog')).locator('.kanban-card').filter({ hasText: 'Review copy' });
  await review.getByLabel('Stage of Review copy').selectOption({ label: 'In progress' });
  await review.getByLabel('Owner of Review copy').selectOption('kanban-reviewer');
  await review.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Task updated. The owner started on it.', { exact: true })).toBeVisible();

  // Columns sit side by side in one row, and cards stack vertically inside a column.
  const boxes = await board.locator('.kanban-column').evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON()));
  for (let i = 1; i < boxes.length; i++) {
    expect(Math.abs(boxes[i].top - boxes[0].top)).toBeLessThan(1);
    expect(boxes[i].left).toBeGreaterThan(boxes[i - 1].left + boxes[i - 1].width - 1);
  }
  for (const title of ['Check links', 'Proofread']) {
    const target = await column(page, 'Backlog');
    await target.locator('details.add-card > summary').click();
    await target.getByLabel('Title', { exact: true }).fill(title);
    await target.getByRole('button', { name: 'Add card' }).click();
    await expect(page.getByText('Task created.', { exact: true })).toBeVisible();
  }
  const cards = await (await column(page, 'Backlog')).locator('.kanban-card').evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON()));
  expect(cards).toHaveLength(2);
  expect(cards[1].top).toBeGreaterThanOrEqual(cards[0].bottom);
  expect(Math.abs(cards[1].left - cards[0].left)).toBeLessThan(1);

  // On a phone the board scrolls sideways while the page itself does not.
  await page.setViewportSize({ width: 320, height: 720 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  const overflow = await board.evaluate(el => ({ scroll: el.scrollWidth, client: el.clientWidth, style: getComputedStyle(el).overflowX }));
  expect(overflow.style).toBe('auto');
  expect(overflow.scroll).toBeGreaterThan(overflow.client);
});

test.describe('with JavaScript', () => {
  test.use({ javaScriptEnabled: true });

  test('drag cards between and within columns and assign them to agents', async ({ page }) => {
    await page.goto(base);
    await page.getByRole('link', { name: 'New agent' }).click();
    const create = page.locator('form[action="/ui/agents/create"]');
    await create.getByLabel('Name', { exact: true }).fill('Drag reviewer');
    await create.getByLabel('ID', { exact: true }).fill('drag-reviewer');
    await create.getByRole('button', { name: 'Create agent' }).click();
    await expect(page.getByText('Drag reviewer', { exact: true }).first()).toBeVisible();
    await page.getByRole('link', { name: 'Boards', exact: true }).click();
    const newBoard = page.locator('details.new-board');
    if (!(await newBoard.evaluate(el => (el as HTMLDetailsElement).open))) await newBoard.locator('summary').click();
    await newBoard.getByLabel('Name', { exact: true }).fill('Drag board');
    await newBoard.getByRole('button', { name: 'Create board' }).click();
    await expect(page.getByRole('region', { name: 'Drag board board' })).toBeVisible();

    for (const title of ['First', 'Second', 'Third']) {
      const backlog = await column(page, 'Backlog');
      await backlog.locator('details.add-card > summary').click();
      await backlog.getByLabel('Title', { exact: true }).fill(title);
      await backlog.getByRole('button', { name: 'Add card' }).click();
      await expect(page.getByText('Task created.', { exact: true })).toBeVisible();
    }
    // With JavaScript the selects save on change, so the Save button is hidden.
    await expect((await column(page, 'Backlog')).getByRole('button', { name: 'Save' }).first()).toBeHidden();

    const third = (await column(page, 'Backlog')).locator('.kanban-card').filter({ hasText: 'Third' });
    await third.dragTo((await column(page, 'Review')).locator('.kanban-cards'));
    await expect(page.getByText('Task updated.', { exact: true })).toBeVisible();
    await expect((await column(page, 'Review')).locator('.card-title')).toHaveText(['Third']);
    await expect((await column(page, 'Review')).locator('.kanban-count')).toHaveText('1');
    await expect((await column(page, 'Backlog')).locator('.kanban-count')).toHaveText('2');

    // Reorder inside a column by dropping on the top half of another card.
    const backlog = await column(page, 'Backlog');
    const first = backlog.locator('.kanban-card').filter({ hasText: 'First' });
    const box = (await first.boundingBox())!;
    await backlog.locator('.kanban-card').filter({ hasText: 'Second' }).dragTo(first, { targetPosition: { x: box.width / 2, y: 4 } });
    await expect((await column(page, 'Backlog')).locator('.card-title')).toHaveText(['Second', 'First']);

    const card = (await column(page, 'Review')).locator('.kanban-card').filter({ hasText: 'Third' });
    await card.getByLabel('Owner of Third').selectOption('drag-reviewer');
    await expect(page.getByText('Task updated.', { exact: true })).toBeVisible();
    await expect((await column(page, 'Review')).getByRole('button', { name: 'Start', exact: true })).toBeVisible();
    await expect((await column(page, 'Review')).getByLabel('Owner of Third')).toHaveValue('drag-reviewer');

    // Dragging an owned card into In progress hands it to the agent.
    await (await column(page, 'Review')).locator('.kanban-card').filter({ hasText: 'Third' })
      .dragTo((await column(page, 'In progress')).locator('.kanban-cards'));
    await expect(page.getByText('Task updated. The owner started on it.', { exact: true })).toBeVisible();
  });
});
