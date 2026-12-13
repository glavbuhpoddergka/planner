// Запуск: node --test. Нужен Chromium или Edge. Путь можно задать через CHROMIUM_PATH.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

async function until(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error('Истекло время ожидания браузера или страницы');
}

async function openBrowser(t) {
  const executable = [
    process.env.CHROMIUM_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].find((path) => path && existsSync(path));
  assert.ok(executable, 'Укажите путь к Edge или Chromium через CHROMIUM_PATH');
  const profile = await mkdtemp(join(tmpdir(), 'planner-test-'));
  const browser = spawn(executable, [
    '--headless', '--no-first-run', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: 'ignore' });
  const exited = new Promise((resolve) => {
    browser.once('error', resolve);
    browser.once('exit', resolve);
  });
  let socket;
  let send;
  t.after(async () => {
    if (socket?.readyState === WebSocket.OPEN) await send('Browser.close').catch(() => {});
    socket?.close();
    const stopped = () => Promise.race([exited.then(() => true), delay(1500, false, { ref: false })]);
    if (!await stopped()) {
      browser.kill();
      assert.ok(await stopped(), 'Не удалось завершить временный браузер');
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  const endpoint = await until(() => readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null));
  const targets = await fetch('http://127.0.0.1:' + endpoint.split(/\r?\n/)[0] + '/json/list').then((response) => response.json());
  socket = new WebSocket(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  const events = new Map();
  const requests = [];
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Page.fileChooserOpened') events.set(message.method, message.params);
    if (message.method === 'Network.requestWillBeSent') requests.push(message.params.request.url);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  socket.addEventListener('close', () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('Браузер закрыл соединение'));
    }
    pending.clear();
  });
  send = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error('Нет ответа на ' + method));
    }, 5000);
    pending.set(requestId, { resolve, reject, timer });
    socket.send(JSON.stringify({ id: requestId, method, params }));
  });
  send.takeFileChooser = async () => {
    const event = await until(() => events.get('Page.fileChooserOpened'));
    events.delete('Page.fileChooserOpened');
    return event.backendNodeId;
  };
  send.requests = requests;
  return send;
}

test('Личный планировщик', { timeout: 45000 }, async (t) => {
  let send = await openBrowser(t);
  await send('Page.enable');
  async function evaluate(fn, argument) {
    const response = await send('Runtime.evaluate', {
      expression: '(' + fn + ')(' + (JSON.stringify(argument) ?? '') + ')',
      returnByValue: true,
    });
    assert.ok(!response.exceptionDetails, response.exceptionDetails?.exception?.description);
    return response.result.value;
  }

  async function openDate(year, month, day) {
    const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `{
        const RealDate = Date;
        Date = class extends RealDate {
          constructor(...args) { super(...(args.length ? args : [${year}, ${month - 1}, ${day}, 12])); }
        };
      }`,
    });
    const { errorText } = await send('Page.navigate', { url: new URL('./index.html', import.meta.url).href });
    assert.equal(errorText, undefined);
    const expected = [year, month, day].map((value) => String(value).padStart(2, '0')).join('-');
    await until(() => evaluate(() => document.readyState === 'complete' && document.querySelector('#days') !== null));
    assert.equal(await evaluate(() => ({
      date: document.querySelector('[aria-current="date"]')?.dataset.date,
      clock: new Date().toISOString(),
    })).then(({ date, clock }) => date ?? clock), expected);
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }

  async function click(selector, touch = false) {
    const point = await evaluate((target) => {
      const element = document.querySelector(target);
      element.scrollIntoView({ block: 'nearest' });
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    }, selector);
    if (touch) {
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
      }
    }
  }

  async function key(key, code, windowsVirtualKeyCode) {
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode });
    }
  }

  async function assertSelected(expected, focused = false) {
    const state = await evaluate(() => ({
      selected: document.querySelector('.day[aria-pressed="true"]')?.dataset.date,
      agenda: document.querySelector('#selected-date').dateTime,
      focused: document.activeElement.dataset.date,
    }));
    assert.equal(state.selected, expected);
    assert.equal(state.agenda, expected);
    if (focused) assert.equal(state.focused, expected);
  }

  await t.test('Открытие, перелистывание через Новый год, соседняя дата и возврат к сегодня', async () => {
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await openDate(2025, 12, 31);
    await assertSelected('2025-12-31');
    assert.equal(await evaluate(() => document.querySelector('.day').dataset.date), '2025-12-01');
    assert.deepEqual(await evaluate(() => Array.from(
      document.querySelectorAll('.day--current-week'), (day) => day.dataset.date,
    )), ['2025-12-29', '2025-12-30', '2025-12-31', '2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04']);
    await click('#next');
    await assertSelected('2026-01-01');
    await click('#previous');
    await assertSelected('2025-12-31');
    await click('[data-date="2026-01-04"]');
    await assertSelected('2026-01-04', true);
    assert.equal(await evaluate(() => document.querySelector('.day').dataset.date), '2025-12-29');
    await click('#today');
    await assertSelected('2025-12-31');
  });

  await t.test('Клавиатура и касание при 320 пикселях, фокус и прокрутка к плану', async () => {
    await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 350, deviceScaleFactor: 1, mobile: true });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await openDate(2024, 2, 29);
    await assertSelected('2024-02-29');
    await evaluate(() => document.querySelector('#next').focus());
    await key('Tab', 'Tab', 9);
    assert.equal(await evaluate(() => document.activeElement.dataset.date), '2024-01-29');
    await key(' ', 'Space', 32);
    await assertSelected('2024-01-29');
    const view = await evaluate(() => {
      const focused = document.activeElement;
      const { top, bottom } = focused.getBoundingClientRect();
      return { id: focused.id, top, bottom, height: innerHeight, scroll: scrollY };
    });
    assert.equal(view.id, 'agenda-heading');
    assert.ok(view.top >= 0 && view.bottom <= view.height && view.scroll > 0, JSON.stringify(view));
    await key('Tab', 'Tab', 9);
    assert.equal(await evaluate(() => document.activeElement.id), 'task-name');
    await click('[data-date="2024-02-02"]', true);
    await assertSelected('2024-02-02');
    assert.deepEqual(await evaluate(() => {
      const cells = Array.from(document.querySelectorAll('.day')).slice(0, 7);
      return {
        columns: new Set(cells.map((cell) => cell.getBoundingClientRect().left)).size,
        width: document.documentElement.scrollWidth,
        agendaBelow: document.querySelector('.agenda').getBoundingClientRect().top >=
          document.querySelector('.calendar').getBoundingClientRect().bottom,
      };
    }), { columns: 7, width: 320, agendaBelow: true });
  });

  async function fill(values) {
    await evaluate((fields) => {
      for (const [id, value] of Object.entries(fields)) {
        const field = document.getElementById(id);
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }, values);
  }

  async function add(name, time = '') {
    await fill({ 'task-name': name, 'task-time': time });
    await click('#task-form button');
  }

  async function taskState() {
    return evaluate(() => Array.from(document.querySelectorAll('.task'), (row) => ({
      id: row.dataset.taskId,
      name: row.querySelector('.task-text').textContent,
      time: row.querySelector('time')?.dateTime ?? '',
      done: row.querySelector('input').checked,
    })));
  }

  async function indicator(date) {
    return evaluate((key) => document.querySelector('[data-date="' + key + '"]').dataset.tasks, date);
  }

  await t.test('Добавление, ограничения ввода, порядок, выполнение и автосохранение', async () => {
    await openDate(2024, 2, 29);
    const checkmarkShown = () => evaluate(() => Boolean(document.querySelector('[data-date="2024-02-29"] .day-check')));
    for (const invalid of ['', '   ', 'а'.repeat(241)]) await add(invalid);
    assert.deepEqual(await taskState(), []);
    await add('  Повтор  ', '14:00');
    const firstDuplicate = (await taskState())[0].id;
    await add('Без времени');
    await add('Рано', '08:05');
    await add('Повтор', '14:00');
    await add('а'.repeat(240));
    const tasks = await taskState();
    assert.deepEqual(tasks.map(({ name, time }) => [name, time]), [
      ['Рано', '08:05'], ['Повтор', '14:00'], ['Повтор', '14:00'], ['Без времени', ''], ['а'.repeat(240), ''],
    ]);
    assert.equal(new Set(tasks.map(({ id }) => id)).size, 5);
    assert.equal(tasks[1].id, firstDuplicate);
    assert.deepEqual(await evaluate(() => [
      document.querySelector('#task-name').value, document.querySelector('#task-time').value, document.activeElement.id,
    ]), ['', '', 'task-name']);
    assert.equal(await indicator('2024-02-29'), 'pending');
    assert.equal(await checkmarkShown(), false);
    for (const row of tasks) await click('[data-task-id="' + row.id + '"] input');
    assert.deepEqual(await evaluate(() => document.querySelector('#progress').textContent.match(/\d+/g).map(Number)), [5, 5]);
    assert.equal(await indicator('2024-02-29'), 'done');
    assert.equal(await checkmarkShown(), true);
    await click('.task input');
    assert.equal(await indicator('2024-02-29'), 'pending');
    assert.equal(await checkmarkShown(), false);
    const persisted = await taskState();
    await openDate(2024, 2, 29);
    assert.deepEqual(await taskState(), persisted);
  });

  await t.test('Редактирование, перенос с сохранением статуса, отмена и подтверждение удаления', async () => {
    await click('.task:nth-child(2) .edit-task');
    assert.deepEqual(await evaluate(() => ['edit-name', 'edit-time', 'edit-date'].map((id) => document.getElementById(id).value)),
      ['Повтор', '14:00', '2024-02-29']);
    await fill({ 'edit-name': 'Черновик' });
    await click('#cancel-edit');
    assert.equal((await taskState())[1].name, 'Повтор');
    await click('.task:nth-child(2) .edit-task');
    await fill({ 'edit-name': 'Другой черновик' });
    await click('[data-date="2024-02-28"]');
    assert.ok(await evaluate(() => document.querySelector('#edit-form').hidden));
    await click('[data-date="2024-02-29"]');

    const original = (await taskState())[1];
    await click('.task:nth-child(2) .edit-task');
    await fill({ 'edit-name': ' Перенесено ', 'edit-time': '', 'edit-date': '2024-03-02' });
    assert.ok(await evaluate(() => document.documentElement.scrollWidth === 320 &&
      Array.from(document.querySelectorAll('#edit-form input, #edit-form button')).every((control) =>
        control.getBoundingClientRect().right <= document.querySelector('.planner').getBoundingClientRect().right)));
    await click('#edit-form button[type="submit"]');
    await assertSelected('2024-03-02');
    assert.deepEqual(await taskState(), [{ ...original, name: 'Перенесено', time: '', done: true }]);
    assert.equal(await indicator('2024-03-02'), 'done');
    await click('[data-date="2024-02-29"]');
    assert.ok(!(await taskState()).some(({ id }) => id === original.id));
    await click('[data-date="2024-03-02"]');

    await click('.delete-task');
    await key('Escape', 'Escape', 27);
    await until(() => evaluate(() => !document.querySelector('#delete-dialog').open &&
      document.activeElement.matches('.delete-task')));
    assert.equal((await taskState()).length, 1);
    await click('.delete-task');
    await click('#delete-dialog [value="cancel"]');
    await until(() => evaluate(() => document.activeElement.matches('.delete-task')));
    assert.equal((await taskState()).length, 1);
    await click('.delete-task');
    await click('#delete-dialog [value="delete"]');
    await until(() => evaluate(() => document.activeElement.id === 'task-name'));
    assert.deepEqual(await taskState(), []);
    assert.equal(await indicator('2024-03-02'), undefined);
    await add('Первая');
    await add('Средняя');
    await add('Последняя');
    const [first, , last] = await taskState();
    const focusedDelete = () => evaluate(() => document.activeElement.closest('.task')?.dataset.taskId);
    await click('.task:nth-child(2) .delete-task');
    await click('#delete-dialog [value="delete"]');
    assert.equal(await focusedDelete(), last.id);
    await click('.task:last-child .delete-task');
    await click('#delete-dialog [value="delete"]');
    assert.equal(await evaluate(() => document.activeElement.id), 'task-name');
    assert.deepEqual(await taskState(), [first]);
  });

  await t.test('Миграция старых данных и сохранение формы и записей при отказе хранилища', async () => {
    const legacy = { '2024-02-29': [
      { name: 'Старая задача', time: '09:00', done: true },
      { name: 'Старая задача', time: '09:00', done: false },
    ] };
    await evaluate((records) => {
      localStorage.removeItem('violet-planner-data-v1');
      localStorage.setItem('violet-planner-tasks-v1', JSON.stringify(records));
    }, legacy);
    await openDate(2024, 2, 29);
    const migrated = await taskState();
    assert.deepEqual(migrated.map(({ id, ...fields }) => fields), legacy['2024-02-29']);
    assert.equal(new Set(migrated.map(({ id }) => id)).size, 2);
    const data = await evaluate(() => JSON.parse(localStorage.getItem('violet-planner-data-v1')));
    assert.deepEqual(data, {
      version: 1, tasks: migrated.map((item, order) => ({ ...item, date: '2024-02-29', order })),
      schedules: [], exceptions: [],
    });
    await openDate(2024, 2, 29);
    assert.deepEqual(await taskState(), migrated);
    assert.deepEqual(await evaluate(() => JSON.parse(localStorage.getItem('violet-planner-tasks-v1'))), legacy);
    await evaluate(() => {
      window.originalSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = () => { throw new DOMException('Test quota', 'QuotaExceededError'); };
    });
    await add('Несохранённая задача', '10:15');
    assert.deepEqual(await evaluate(() => [
      document.querySelector('#storage-warning').hidden, document.querySelector('#task-name').value,
      document.querySelector('#task-time').value,
    ]), [false, 'Несохранённая задача', '10:15']);
    await click('.task input');
    await click('.delete-task');
    await click('#delete-dialog [value="delete"]');
    await until(() => evaluate(() => document.activeElement.matches('.delete-task')));
    await click('.edit-task');
    await fill({ 'edit-name': 'Несохранённая правка', 'edit-date': '2024-03-01' });
    await click('#edit-form button[type="submit"]');
    await assertSelected('2024-02-29');
    assert.deepEqual(await evaluate(() => [
      document.querySelector('#edit-form').hidden, document.querySelector('#edit-name').value,
    ]), [false, 'Несохранённая правка']);
    assert.deepEqual(await taskState(), migrated);
    assert.deepEqual(await evaluate(() => JSON.parse(localStorage.getItem('violet-planner-data-v1'))), data);
    await evaluate(() => { Storage.prototype.setItem = window.originalSetItem; });
    await click('#edit-form button[type="submit"]');
    await assertSelected('2024-03-01');
    assert.deepEqual(await taskState(), [{ ...migrated[0], name: 'Несохранённая правка' }]);
    assert.ok(await evaluate(() => document.querySelector('#storage-warning').hidden));
  });

  await t.test('Необязательное время в 24-часовом формате при добавлении и правке', async () => {
    await openDate(2024, 1, 10);
    for (const invalid of ['24:00', '12:60', '9:05', '12:05:00', ' ']) {
      await add('Граница суток', invalid);
      assert.deepEqual(await taskState(), []);
      assert.deepEqual(await evaluate(() => [
        document.activeElement.id,
        document.querySelector('#task-time').value,
        document.querySelector('#task-name').value,
      ]), ['task-time', invalid, 'Граница суток']);
    }
    await fill({ 'task-time': '' });
    for (const digit of '0000') await send('Input.insertText', { text: digit });
    assert.equal(await evaluate(() => document.querySelector('#task-time').value), '00:00');
    await click('#task-form button');
    await add('Без времени');
    assert.deepEqual((await taskState()).map(({ time }) => time), ['00:00', '']);
    await click('.task:first-child .edit-task');
    await fill({ 'edit-time': '12:99' });
    await click('#edit-form button[type="submit"]');
    assert.deepEqual(await evaluate(() => [
      document.querySelector('#edit-form').hidden, document.activeElement.id,
    ]), [false, 'edit-time']);
    assert.equal((await taskState())[0].time, '00:00');
    await fill({ 'edit-time': '' });
    await send('Input.insertText', { text: '2359' });
    assert.equal(await evaluate(() => document.querySelector('#edit-time').value), '23:59');
    await click('#edit-form button[type="submit"]');
    await openDate(2024, 1, 10);
    assert.deepEqual((await taskState()).map(({ time }) => time), ['23:59', '']);
    await click('.task:first-child .edit-task');
    await fill({ 'edit-time': '' });
    await click('#edit-form button[type="submit"]');
    assert.deepEqual((await taskState()).map(({ time }) => time), ['', '']);
  });

  await t.test('Еженедельные задачи: ближайшая дата, исключения и остановка по дате серии', async () => {
    await openDate(2026, 12, 8);
    const selectDay = (date) => click('[data-date="' + date + '"]');
    const preview = () => evaluate(() => document.querySelector('#repeat-start').dateTime);
    const checkDay = async (date, tasks, status) => {
      await selectDay(date);
      assert.deepEqual((await taskState()).map(({ name, done }) => [name, done]), tasks);
      assert.equal(await indicator(date), status);
    };

    assert.deepEqual(await evaluate(() => [
      document.querySelector('#task-repeat').value, document.querySelector('#repeat-fields').hidden,
    ]), ['once', true]);
    await fill({ 'task-repeat': 'weekly' });
    assert.equal(await evaluate(() => document.querySelector('#repeat-weekday').value), '2');
    assert.equal(await preview(), '2026-12-08');
    assert.ok(await evaluate(() => document.documentElement.scrollWidth === 320 &&
      Array.from(document.querySelectorAll('#task-form select, #task-form button')).every((control) =>
        control.getBoundingClientRect().right <= document.querySelector('.planner').getBoundingClientRect().right)));
    await fill({ 'repeat-weekday': '5' });
    assert.equal(await preview(), '2026-12-11');
    await add('Сверка', '09:00');
    await assertSelected('2026-12-11');
    assert.deepEqual((await taskState()).map(({ name, time, done }) => [name, time, done]), [['Сверка', '09:00', false]]);
    assert.equal(await indicator('2026-12-08'), undefined);
    assert.equal(await indicator('2026-12-18'), 'pending');
    await click('.task input');
    assert.equal(await indicator('2026-12-11'), 'done');
    await click('.edit-task');
    assert.equal(await evaluate(() => document.querySelector('#edit-occurrence-note').hidden), false);
    await fill({ 'edit-name': 'Первая сверка', 'edit-date': '2027-01-02' });
    await click('#edit-form button[type="submit"]');
    await assertSelected('2027-01-02');
    assert.deepEqual((await taskState()).map(({ name, done }) => [name, done]), [['Первая сверка', true]]);
    assert.equal(await indicator('2027-01-02'), 'done');
    await click('#previous');
    await checkDay('2026-12-11', [], undefined);
    await checkDay('2026-12-18', [['Сверка', false]], 'pending');
    await click('.edit-task');
    await fill({ 'edit-name': 'Вторая сверка', 'edit-time': '10:30' });
    await click('#edit-form button[type="submit"]');
    assert.deepEqual((await taskState()).map(({ name, time }) => [name, time]), [['Вторая сверка', '10:30']]);
    await checkDay('2026-12-25', [['Сверка', false]], 'pending');
    await click('.delete-task');
    await click('#delete-dialog [value="delete"]');
    assert.deepEqual(await taskState(), []);
    assert.equal(await indicator('2026-12-25'), undefined);
    await checkDay('2027-01-01', [['Сверка', false]], 'pending');
    assert.equal(await indicator('2027-01-08'), 'pending');
    await click('.edit-task');
    await fill({ 'edit-date': '2026-12-30' });
    await click('#edit-form button[type="submit"]');
    await assertSelected('2026-12-30');
    await click('.stop-repeat');
    assert.equal(await evaluate(() => document.querySelector('#stop-date').dateTime), '2027-01-01');
    await click('#delete-dialog [value="cancel"]');
    assert.equal((await taskState()).length, 1);
    assert.ok(await evaluate(() => document.activeElement.matches('.stop-repeat')));
    await click('.stop-repeat');
    await click('#delete-dialog [value="stop"]');
    assert.deepEqual(await taskState(), []);
    assert.equal(await indicator('2026-12-30'), undefined);
    await openDate(2026, 12, 8);
    await checkDay('2026-12-18', [['Вторая сверка', false]], 'pending');
    assert.equal(await evaluate(() => document.querySelector('.stop-repeat')), null);
    await checkDay('2026-12-25', [], undefined);
    await checkDay('2026-12-30', [], undefined);
    await checkDay('2027-01-02', [['Первая сверка', true]], 'done');
    await checkDay('2027-01-08', [], undefined);
  });

  await t.test('Два появления одной серии на одной дате сохраняют собственные статусы', async () => {
    await openDate(2026, 12, 8);
    await fill({ 'task-repeat': 'weekly' });
    await add('Проверка');
    await assertSelected('2026-12-08');
    await add('Разовая задача');
    assert.deepEqual((await taskState()).map(({ name }) => name), ['Проверка', 'Разовая задача']);
    await click('.task:first-child input');
    await click('.task:first-child .edit-task');
    await fill({ 'edit-date': '2026-12-15' });
    await click('#edit-form button[type="submit"]');
    await assertSelected('2026-12-15');
    const tasks = await taskState();
    assert.deepEqual(tasks.map(({ name, done }) => [name, done]), [['Проверка', true], ['Проверка', false]]);
    assert.notEqual(tasks[0].id, tasks[1].id);
    await click('.task:first-child .delete-task');
    await click('#delete-dialog [value="delete"]');
    assert.deepEqual(await taskState(), [tasks[1]]);
    await click('[data-date="2026-12-08"]');
    assert.deepEqual((await taskState()).map(({ name }) => name), ['Разовая задача']);
  });

  await t.test('Ежемесячный повтор использует последнее число короткого месяца и возвращается к исходному числу', async () => {
    await openDate(2024, 1, 31);
    await fill({ 'task-repeat': 'monthly' });
    assert.deepEqual(await evaluate(() => [
      document.querySelector('#repeat-fields').hidden,
      document.querySelector('#repeat-weekday-field').hidden,
      document.querySelector('#repeat-start').dateTime,
    ]), [false, true, '2024-01-31']);
    await add('Оплата', '09:15');
    await assertSelected('2024-01-31');
    await click('#next');
    assert.equal(await indicator('2024-02-28'), undefined);
    assert.equal(await indicator('2024-02-29'), 'pending');
    await click('[data-date="2024-02-29"]');
    const monthly = (await taskState()).find(({ name }) => name === 'Оплата');
    const row = '[data-task-id="' + monthly.id + '"]';
    await click(row + ' input');
    await click('#next');
    assert.equal(await indicator('2024-03-30'), undefined);
    assert.equal(await indicator('2024-03-31'), 'pending');
    await click('[data-date="2024-03-31"]');
    await click('.edit-task');
    await fill({ 'edit-date': '2024-04-02' });
    await click('#edit-form button[type="submit"]');
    await assertSelected('2024-04-02');
    assert.equal(await indicator('2024-04-30'), 'pending');
    await click('.stop-repeat');
    assert.equal(await evaluate(() => document.querySelector('#stop-date').dateTime), '2024-03-31');
    await click('#delete-dialog [value="stop"]');
    assert.deepEqual(await taskState(), []);
    assert.equal(await indicator('2024-04-30'), undefined);
    await openDate(2024, 2, 29);
    assert.deepEqual((await taskState()).find(({ id }) => id === monthly.id), { ...monthly, done: true });
    await click('#next');
    assert.equal(await indicator('2024-03-31'), undefined);
  });

  await t.test('Скачивание полной и пустой копии и восстановление в чистом профиле', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'planner-backups-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const fullPath = join(directory, 'planner-backup-2026-12-18.json');
    const emptyPath = join(directory, 'planner-backup-2026-12-19.json');
    const empty = { version: 1, tasks: [], schedules: [], exceptions: [] };
    const stored = () => evaluate(() => JSON.parse(localStorage.getItem('violet-planner-data-v1')));
    const readDownload = (path) => until(() => readFile(path, 'utf8').catch(() => null)).then(JSON.parse);
    async function upload(path) {
      await click('#restore-backup');
      const backendNodeId = await send.takeFileChooser();
      assert.ok(backendNodeId, 'Кнопка восстановления должна открыть выбор файла');
      await send('DOM.setFileInputFiles', { files: [path], backendNodeId });
      return until(() => evaluate(() => {
        if (document.querySelector('#restore-dialog').open) return 'confirm';
        if (document.querySelector('#backup-status').hasAttribute('data-error')) return 'error';
        return null;
      }));
    }

    await openDate(2026, 12, 18);
    const full = await stored();
    const currentPlan = await taskState();
    assert.ok(full.tasks.length && full.schedules.some(({ frequency }) => frequency === 'monthly'));
    assert.ok(full.schedules.some(({ stopDate }) => stopDate));
    assert.ok(full.exceptions.some(({ deleted }) => deleted));
    assert.ok(full.exceptions.some(({ originalDate, date, done }) => done && date !== originalDate));
    await click('[data-date="2027-01-02"]');
    const movedPlan = await taskState();
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: directory });
    assert.equal(await evaluate(() => document.querySelector('#download-backup').getBoundingClientRect().height), 0);
    await click('#backup-toggle');
    assert.ok(await evaluate(() => document.querySelector('#download-backup').getBoundingClientRect().height > 0));
    await key(' ', 'Space', 32);
    assert.ok(await evaluate(() => !document.querySelector('#backup').open));
    await key(' ', 'Space', 32);
    assert.ok(await evaluate(() => document.querySelector('#backup').open));
    await click('#download-backup');
    assert.deepEqual(await readDownload(fullPath), full);

    send = await openBrowser(t);
    await send('Page.enable');
    await send('Page.setInterceptFileChooserDialog', { enabled: true });
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: directory });
    await openDate(2026, 12, 19);
    assert.deepEqual(await taskState(), []);
    assert.equal(await stored(), null);
    await click('#backup-toggle');
    await click('#download-backup');
    assert.deepEqual(await readDownload(emptyPath), empty);

    assert.equal(await upload(fullPath), 'confirm');
    assert.equal(await stored(), null);
    await evaluate(() => {
      const set = Storage.prototype.setItem;
      window.restoreWrites = 0;
      Storage.prototype.setItem = function (...args) {
        window.restoreWrites++;
        return set.apply(this, args);
      };
    });
    await click('#restore-dialog [value="replace"]');
    assert.equal(await evaluate(() => window.restoreWrites), 1);
    assert.deepEqual(await stored(), full);
    await click('[data-date="2026-12-18"]');
    assert.deepEqual(await taskState(), currentPlan);
    await click('[data-date="2027-01-02"]');
    assert.deepEqual(await taskState(), movedPlan);
    assert.equal(await indicator('2027-01-02'), 'done');
    assert.equal(await indicator('2027-01-08'), undefined);
    await openDate(2027, 1, 2);
    assert.deepEqual(await taskState(), movedPlan);
    assert.ok(await evaluate(() => !document.querySelector('#backup').open));
    await click('#backup-toggle');

    assert.equal(await upload(emptyPath), 'confirm');
    assert.ok(await evaluate(() => !document.querySelector('#restore-empty').hidden));
    await key('Escape', 'Escape', 27);
    assert.ok(await evaluate(() => !document.querySelector('#restore-dialog').open &&
      document.activeElement.id === 'restore-backup'));
    assert.deepEqual(await stored(), full);

    const invalidPath = join(directory, 'invalid.json');
    const invalidFiles = [
      '{битый файл',
      { ...full, version: 2 },
      { ...full, tasks: {} },
      { ...full, tasks: [{ ...full.tasks[0], date: '2026-02-30' }] },
      { ...full, tasks: [{ ...full.tasks[0], time: '24:00' }] },
      { ...full, tasks: [{ ...full.tasks[0], done: 1 }] },
      { ...full, tasks: [{ ...full.tasks[0], name: 'а'.repeat(241) }] },
      { ...full, tasks: [...full.tasks, full.tasks[0]] },
      { ...full, exceptions: [...full.exceptions, full.exceptions[0]] },
      { ...full, exceptions: [{ ...full.exceptions[0], scheduleId: 'missing' }] },
      { ...full, exceptions: [{ ...full.exceptions[0], originalDate: '2026-12-16' }] },
      { ...full, schedules: full.schedules.map((schedule) => ({ ...schedule, stopDate: '2024-01-01' })) },
    ];
    for (const candidate of invalidFiles) {
      await writeFile(invalidPath, typeof candidate === 'string' ? candidate : JSON.stringify(candidate));
      assert.equal(await upload(invalidPath), 'error');
      assert.deepEqual(await stored(), full);
      assert.deepEqual(await taskState(), movedPlan);
    }

    await evaluate(() => {
      window.readBackupFile = File.prototype.text;
      File.prototype.text = () => Promise.reject(new DOMException('Test read failure', 'NotReadableError'));
    });
    assert.equal(await upload(emptyPath), 'error');
    assert.deepEqual(await stored(), full);
    await evaluate(() => {
      File.prototype.text = window.readBackupFile;
      window.writeBackupData = Storage.prototype.setItem;
      Storage.prototype.setItem = () => { throw new DOMException('Test quota', 'QuotaExceededError'); };
    });
    assert.equal(await upload(emptyPath), 'confirm');
    await click('#restore-dialog [value="replace"]');
    assert.ok(await evaluate(() => document.querySelector('#backup-status').hasAttribute('data-error')));
    assert.deepEqual(await stored(), full);
    assert.deepEqual(await taskState(), movedPlan);
    await evaluate(() => { Storage.prototype.setItem = window.writeBackupData; });
    assert.equal(await upload(emptyPath), 'confirm');
    await click('#restore-dialog [value="replace"]');
    assert.deepEqual(await stored(), empty);
    assert.deepEqual(await taskState(), []);
    assert.equal(await indicator('2027-01-02'), undefined);
  });

  await t.test('Локальный планировщик без сети, уменьшение движения и управление звуком', async () => {
    await send('Network.enable');
    await send('Network.emulateNetworkConditions', {
      offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
    });
    const setViewport = (width, height, mobile) => send('Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile });
    const motion = (value) => send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value }],
    });
    const animationTime = () => evaluate(() =>
      document.querySelector('.waterfall').getAnimations()[0]?.currentTime);
    const sound = () => evaluate(() => ({
      pressed: document.querySelector('#sound').getAttribute('aria-pressed'),
      state: audioContext?.state,
      busy: document.querySelector('#sound').hasAttribute('aria-busy'),
      error: !document.querySelector('#sound-error').hidden,
    }));

    await setViewport(1440, 900, false);
    await motion('no-preference');
    await openDate(2026, 12, 12);
    assert.equal(await evaluate(() => navigator.onLine), false);
    await assertSelected('2026-12-12');
    const firstFrame = await until(async () => (await animationTime()) || false);
    await until(async () => (await animationTime()) > firstFrame);
    await motion('reduce');
    assert.equal(await evaluate(() => document.querySelector('.waterfall').getAnimations().length), 0);
    await motion('no-preference');
    await until(async () => (await animationTime()) || false);

    assert.deepEqual(await sound(), { pressed: 'false', busy: false, error: false });
    await click('#sound');
    await until(async () => (await sound()).pressed === 'true');
    assert.deepEqual(await sound(), { pressed: 'true', state: 'running', busy: false, error: false });
    await click('#sound');
    await until(async () => (await sound()).pressed === 'false');
    assert.deepEqual(await sound(), { pressed: 'false', state: 'suspended', busy: false, error: false });
    await click('#sound');
    await until(async () => (await sound()).pressed === 'true');

    await setViewport(320, 740, true);
    await openDate(2026, 12, 12);
    assert.deepEqual(await sound(), { pressed: 'false', busy: false, error: false });
    await key('Tab', 'Tab', 9);
    assert.deepEqual(await evaluate(() => {
      const focused = document.activeElement;
      const style = getComputedStyle(focused);
      return [focused.id, focused.matches(':focus-visible'), style.outlineStyle, document.documentElement.scrollWidth];
    }), ['sound', true, 'solid', 320]);
    await evaluate(() => { window.AudioContext = undefined; });
    await click('#sound');
    await until(async () => (await sound()).error);
    assert.deepEqual(await sound(), { pressed: 'false', busy: false, error: true });
    await add('Задача без интернета');
    assert.deepEqual((await taskState()).map(({ name }) => name), ['Задача без интернета']);
    assert.deepEqual(send.requests.filter((url) => /^https?:/i.test(url)), []);
    assert.deepEqual(send.requests.filter((url) => url.startsWith('file:')).map((url) => url.split('/').at(-1))
      .filter((name, index, names) => names.indexOf(name) === index).sort(), ['index.html', 'script.js', 'style.css']);
  });
});
