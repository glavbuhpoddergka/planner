'use strict';

const legacyStorageKey = 'violet-planner-tasks-v1';
const storageKey = 'violet-planner-data-v1';
const monthFormat = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric' });
const dateFormat = new Intl.DateTimeFormat('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const taskCount = new Intl.PluralRules('ru-RU');
const taskWords = { one: 'задача', few: 'задачи', many: 'задач', other: 'задачи' };

const get = (id) => document.getElementById(id);
const monthHeading = get('month-heading');
const days = get('days');
const taskForm = get('task-form');
const taskName = get('task-name');
const taskTime = get('task-time');
const taskList = get('task-list');
const taskRepeat = get('task-repeat');
const repeatWeekday = get('repeat-weekday');
const editForm = get('edit-form');
const editName = get('edit-name');
const editTime = get('edit-time');
const editDate = get('edit-date');
const deleteDialog = get('delete-dialog');
const restoreButton = get('restore-backup');
const restoreDialog = get('restore-dialog');
const backupFile = get('backup-file');
const backupStatus = get('backup-status');
const progress = get('progress');
const storageWarning = get('storage-warning');
const soundButton = get('sound');

let today = new Date();
let selected = today;
let displayed = monthStart(today);
let unsavedMigration;
let plannerData = loadData();
let editingTask;
let pendingTaskAction;
let pendingRestore;
let audioContext;

function calendarDate(year, month, day) {
  const date = new Date(2000, 0, 1);
  date.setFullYear(year, month, day);
  return date;
}

function monthStart(date, offset = 0) {
  return calendarDate(date.getFullYear(), date.getMonth() + offset, 1);
}

function dateKey(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return String(date.getFullYear()).padStart(4, '0') + '-' + month + '-' + day;
}

function dateFromKey(key) {
  const [year, month, day] = key.split('-').map(Number);
  return calendarDate(year, month - 1, day);
}

function weekday(date) {
  return (date.getDay() + 6) % 7 + 1;
}

function firstRepeatDate() {
  if (taskRepeat.value !== 'weekly') return selected;
  const offset = (Number(repeatWeekday.value) - weekday(selected) + 7) % 7;
  return calendarDate(selected.getFullYear(), selected.getMonth(), selected.getDate() + offset);
}

function renderRepeatFields() {
  get('repeat-fields').hidden = taskRepeat.value === 'once';
  get('repeat-weekday-field').hidden = taskRepeat.value !== 'weekly';
  get('monthly-repeat-note').hidden = taskRepeat.value !== 'monthly';
  const first = firstRepeatDate();
  const preview = get('repeat-start');
  const fits = first.getFullYear() <= 9999;
  preview.dateTime = fits ? dateKey(first) : '';
  preview.textContent = fits ? chosenDateLabel(first) : 'за пределами календаря';
  taskRepeat.setCustomValidity(taskRepeat.value === 'weekly' && !fits ? 'Выберите более ранний день недели.' : '');
}

function resetTaskForm() {
  taskForm.reset();
  repeatWeekday.value = String(weekday(selected));
  renderRepeatFields();
}

function sameMonth(first, second) {
  return first.getFullYear() === second.getFullYear() && first.getMonth() === second.getMonth();
}

function showStorageWarning(message) {
  storageWarning.textContent = message;
  storageWarning.hidden = false;
}

function loadData() {
  const empty = { version: 1, tasks: [], schedules: [], exceptions: [] };
  try {
    const stored = localStorage.getItem(storageKey);
    if (stored !== null) {
      const data = JSON.parse(stored);
      if (data?.version !== 1 || !Array.isArray(data.tasks) ||
          !Array.isArray(data.schedules) || !Array.isArray(data.exceptions)) {
        throw new Error('Неизвестный формат хранилища');
      }
      return data;
    }
    const legacy = localStorage.getItem(legacyStorageKey);
    if (legacy === null) return empty;
    if (unsavedMigration?.legacy === legacy) return unsavedMigration.data;
    const tasks = Object.entries(JSON.parse(legacy)).flatMap(([date, records]) =>
      records.map(({ name, time, done }) => ({ date, name, time: time ?? '', done })));
    const migrated = {
      ...empty,
      tasks: tasks.map((task, order) => ({ ...task, id: crypto.randomUUID(), order })),
    };
    if (!writeData(migrated)) unsavedMigration = { legacy, data: migrated };
    return migrated;
  } catch {
    showStorageWarning('Не удалось прочитать сохранённые задачи. Изменения не сохранены.');
    return null;
  }
}

function tasksFor(date) {
  if (!plannerData || date.getFullYear() < 1 || date.getFullYear() > 9999) return [];
  const key = dateKey(date);
  const tasks = plannerData.tasks.filter((task) => task.date === key);
  for (const schedule of plannerData.schedules) {
    const exceptions = plannerData.exceptions.filter((entry) => entry.scheduleId === schedule.id);
    if (matchesSchedule(schedule, date) && key >= schedule.startDate &&
        !exceptions.some((entry) => entry.originalDate === key)) {
      const occurrence = makeOccurrence(schedule, key);
      if (occurrence) tasks.push(occurrence);
    }
    for (const entry of exceptions) {
      if (entry.date !== key) continue;
      const occurrence = makeOccurrence(schedule, entry.originalDate, entry);
      if (occurrence) tasks.push(occurrence);
    }
  }
  return tasks.sort((first, second) =>
    (first.time || '24:00').localeCompare(second.time || '24:00') ||
    first.order - second.order ||
    (first.originalDate ?? first.date).localeCompare(second.originalDate ?? second.date) ||
    first.id.localeCompare(second.id));
}

function matchesSchedule(schedule, date) {
  if (schedule.frequency !== 'monthly') return weekday(date) === schedule.weekday;
  const monthLength = calendarDate(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  const originalDay = Number(schedule.startDate.slice(-2));
  return date.getDate() === Math.min(originalDay, monthLength);
}

function makeOccurrence(schedule, originalDate, exception) {
  if (exception?.deleted || (schedule.stopDate && originalDate >= schedule.stopDate)) return null;
  const { name, time } = exception ?? schedule;
  return {
    id: schedule.id + ':' + originalDate,
    scheduleId: schedule.id,
    frequency: schedule.frequency,
    originalDate,
    date: exception?.date ?? originalDate,
    name,
    time,
    done: exception?.done ?? false,
    order: schedule.order,
    canStop: !schedule.stopDate,
  };
}

function writeData(data) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(data));
    storageWarning.hidden = true;
    return true;
  } catch (error) {
    showStorageWarning(error.name === 'QuotaExceededError'
      ? 'Хранилище браузера переполнено. Изменения не сохранены.'
      : 'Не удалось записать данные в хранилище браузера. Изменения не сохранены.');
    return false;
  }
}

function updateData(change) {
  const current = loadData();
  if (!current) return false;
  const next = change(current);
  if (!next || !writeData(next)) return false;
  unsavedMigration = null;
  plannerData = next;
  return true;
}

function changeTask(task, fields) {
  return updateData((data) => {
    if (!task.scheduleId) {
      const tasks = fields
        ? data.tasks.map((item) => item.id === task.id ? { ...item, ...fields } : item)
        : data.tasks.filter((item) => item.id !== task.id);
      return { ...data, tasks };
    }
    const { scheduleId, originalDate } = task;
    const schedule = data.schedules.find((item) => item.id === scheduleId);
    if (!schedule) return null;
    const exceptions = data.exceptions.filter((item) => item.scheduleId !== scheduleId || item.originalDate !== originalDate);
    const previous = data.exceptions.find((item) => item.scheduleId === scheduleId && item.originalDate === originalDate);
    const current = makeOccurrence(schedule, originalDate, previous);
    if (!current) return null;
    const { name, time, date, done } = current;
    const exception = fields ? { name, time, date, done, ...fields } : { deleted: true };
    return { ...data, exceptions: [...exceptions, { scheduleId, originalDate, ...exception }] };
  });
}

function icon(symbol, className) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  const use = document.createElementNS(namespace, 'use');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#' + symbol);
  svg.append(use);
  return svg;
}

function chosenDateLabel(date) {
  const label = dateFormat.format(date);
  return label[0].toUpperCase() + label.slice(1);
}

function renderCalendar() {
  monthHeading.textContent = monthFormat.format(displayed);
  const firstWeekday = (displayed.getDay() + 6) % 7;
  const year = displayed.getFullYear();
  const month = displayed.getMonth();
  const monthDays = calendarDate(year, month + 1, 0).getDate();
  const numberOfCells = Math.ceil((firstWeekday + monthDays) / 7) * 7;
  const startOfWeek = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (today.getDay() + 6) % 7);
  const endOfWeek = new Date(startOfWeek.getFullYear(), startOfWeek.getMonth(), startOfWeek.getDate() + 7);
  const selectedKey = dateKey(selected);
  const todayKey = dateKey(today);
  const cells = document.createDocumentFragment();

  for (let index = 0; index < numberOfCells; index++) {
    const date = calendarDate(year, month, index - firstWeekday + 1);
    const key = dateKey(date);
    const tasks = tasksFor(date);
    const button = document.createElement('button');
    const label = chosenDateLabel(date);
    button.type = 'button';
    button.className = 'day';
    button.dataset.date = key;
    button.disabled = date.getFullYear() < 1 || date.getFullYear() > 9999;
    button.textContent = date.getDate();
    button.setAttribute('aria-pressed', String(key === selectedKey));
    button.classList.toggle('day--weekend', index % 7 >= 5);
    button.classList.toggle('day--outside', date.getMonth() !== month);
    button.classList.toggle('day--current-week', date >= startOfWeek && date < endOfWeek);
    if (key === todayKey) {
      button.setAttribute('aria-current', 'date');
      button.append(icon('violet-ring', 'violets'));
    }
    if (tasks.length) {
      const completed = tasks.every((task) => task.done);
      button.dataset.tasks = completed ? 'done' : 'pending';
      if (completed) button.append(icon('icon-check', 'icon day-check'));
      const status = completed ? 'все выполнены' : 'остались дела';
      button.setAttribute('aria-label', label + ', ' + tasks.length + ' ' + taskWords[taskCount.select(tasks.length)] + ', ' + status);
    } else {
      button.setAttribute('aria-label', label);
    }
    button.addEventListener('click', () => selectDate(date, true));
    cells.append(button);
  }

  days.replaceChildren(cells);
  get('previous').disabled = year === 1 && month === 0;
  get('next').disabled = year === 9999 && month === 11;
}

function renderProgress(tasks) {
  const complete = tasks.filter((task) => task.done).length;
  progress.hidden = tasks.length === 0;
  progress.textContent = 'Готово ' + complete + ' из ' + tasks.length;
}

function renderTasks() {
  const date = selected;
  const tasks = tasksFor(date);
  const selectedDate = get('selected-date');
  selectedDate.dateTime = dateKey(date);
  selectedDate.textContent = chosenDateLabel(date);
  get('empty-tasks').hidden = tasks.length > 0;
  renderProgress(tasks);
  const rows = tasks.map((task, index) => {
    const row = document.createElement('li');
    row.className = 'task';
    row.classList.toggle('task--recurring', Boolean(task.scheduleId));
    row.dataset.taskId = task.id;
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = task.done;
    const text = document.createElement('span');
    text.className = 'task-text';
    text.textContent = task.name;
    const title = document.createElement('span');
    title.className = 'task-title';
    title.append(text);
    if (task.scheduleId) {
      const badge = document.createElement('span');
      badge.className = 'recurrence-label';
      badge.textContent = task.frequency === 'monthly' ? 'Ежемесячно' : 'Еженедельно';
      title.append(badge);
    }
    label.append(checkbox, title);
    if (task.time) {
      const time = document.createElement('time');
      time.dateTime = task.time;
      time.textContent = task.time;
      label.append(time);
    }

    checkbox.addEventListener('change', () => {
      const done = checkbox.checked;
      if (changeTask(task, { done })) {
        renderCalendar();
        renderTasks();
        taskControl(task.id, 'input')?.focus();
      } else {
        checkbox.checked = task.done;
      }
    });

    const actions = document.createElement('div');
    actions.className = 'task-actions';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'edit-task';
    edit.textContent = 'Правка';
    edit.setAttribute('aria-label', 'Редактировать задачу «' + task.name + '»');
    edit.addEventListener('click', () => {
      closeEditor();
      editingTask = task;
      editName.value = task.name;
      editTime.value = task.time;
      editDate.value = task.date;
      get('edit-occurrence-note').hidden = !task.scheduleId;
      editForm.hidden = false;
      editName.focus();
    });

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'delete-task';
    remove.setAttribute('aria-label', 'Удалить задачу «' + task.name + '»');
    remove.append(icon('icon-trash', 'icon'));
    remove.addEventListener('click', () => confirmTaskAction(task, index, false));
    actions.append(edit, remove);
    row.append(label, actions);
    if (task.canStop) {
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'secondary-button stop-repeat';
      stop.textContent = 'Остановить повтор';
      stop.setAttribute('aria-label', 'Остановить повтор задачи «' + task.name + '»');
      stop.addEventListener('click', () => confirmTaskAction(task, index, true));
      row.append(stop);
    }
    return row;
  });
  taskList.replaceChildren(...rows);
}

function selectDate(date, restoreFocus = false) {
  const changed = dateKey(date) !== dateKey(selected);
  selected = date;
  if (changed) {
    resetTaskForm();
    closeEditor();
  }
  displayed = monthStart(date);
  renderCalendar();
  renderTasks();
  if (restoreFocus) {
    const day = days.querySelector('[data-date="' + dateKey(date) + '"]');
    const heading = get('agenda-heading');
    const agenda = heading.closest('header');
    const { top, bottom } = agenda.getBoundingClientRect();
    if (top < 0 || bottom > window.innerHeight) {
      agenda.scrollIntoView({ block: 'start' });
      heading.focus({ preventScroll: true });
    } else if (day) {
      const bounds = day.getBoundingClientRect();
      (bounds.top >= 0 && bounds.bottom <= window.innerHeight ? day : heading).focus({ preventScroll: true });
    }
  }
}

function changeMonth(offset) {
  const nextMonth = monthStart(displayed, offset);
  selectDate(sameMonth(nextMonth, today) ? today : nextMonth);
}

get('previous').addEventListener('click', () => changeMonth(-1));
get('next').addEventListener('click', () => changeMonth(1));
get('today').addEventListener('click', () => {
  today = new Date();
  selectDate(today);
});

function taskControl(id, selector) {
  const row = Array.from(taskList.children).find((element) => element.dataset.taskId === id);
  return row?.querySelector(selector);
}

function closeEditor() {
  editingTask = null;
  editForm.reset();
  editForm.hidden = true;
}

function isOptionalTime(value) {
  return value === '' || (typeof value === 'string' && value.length === 5 &&
    /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value));
}

function readTaskFields(nameField, timeField) {
  const name = nameField.value.trim();
  if (!name || nameField.value.length > 240) {
    nameField.setCustomValidity(name ? 'Введите не больше 240 символов.' : 'Введите название задачи.');
    nameField.reportValidity();
    return null;
  }
  const time = timeField.value;
  if (!isOptionalTime(time)) {
    timeField.setCustomValidity('Введите время в формате ЧЧ:ММ от 00:00 до 23:59 или оставьте поле пустым.');
    timeField.reportValidity();
    return null;
  }
  return { name, time };
}

for (const [form, name, time] of [[taskForm, taskName, taskTime], [editForm, editName, editTime]]) {
  name.addEventListener('input', () => name.setCustomValidity(''));
  time.addEventListener('input', (event) => {
    time.setCustomValidity('');
    const value = time.value;
    if (event.inputType?.startsWith('insert') && time.selectionEnd === value.length && /^\d{3,4}$/.test(value)) {
      time.value = value.slice(0, 2) + ':' + value.slice(2);
    }
  });
  form.addEventListener('reset', () => {
    name.setCustomValidity('');
    time.setCustomValidity('');
  });
}

taskForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const fields = readTaskFields(taskName, taskTime);
  if (!fields) return;
  const frequency = taskRepeat.value;
  const first = firstRepeatDate();
  const id = crypto.randomUUID();
  if (!updateData((data) => {
    const order = [...data.tasks, ...data.schedules].reduce((max, item) => Math.max(max, item.order), -1) + 1;
    const record = { ...fields, id, order };
    if (frequency === 'once') {
      return { ...data, tasks: [...data.tasks, { ...record, date: dateKey(first), done: false }] };
    }
    const pattern = frequency === 'monthly' ? { frequency } : { weekday: weekday(first) };
    const schedule = { ...record, ...pattern, startDate: dateKey(first), stopDate: '' };
    return { ...data, schedules: [...data.schedules, schedule] };
  })) return;
  if (dateKey(first) === dateKey(selected)) resetTaskForm();
  selectDate(first);
  taskName.focus();
});

get('cancel-edit').addEventListener('click', () => {
  const id = editingTask.id;
  closeEditor();
  (taskControl(id, '.edit-task') ?? taskName).focus();
});

editForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const fields = readTaskFields(editName, editTime);
  if (!fields || !editingTask) return;
  const task = editingTask;
  const date = editDate.value;
  if (!changeTask(task, { ...fields, date })) return;
  closeEditor();
  selectDate(dateFromKey(date));
  (taskControl(task.id, '.edit-task') ?? taskName).focus();
});

function confirmTaskAction(task, index, stopping) {
  pendingTaskAction = { task, index, stopping };
  get('delete-heading').textContent = stopping ? 'Остановить повтор?' : 'Удалить задачу?';
  get('delete-name').textContent = task.name;
  get('stop-from').hidden = !stopping;
  if (stopping) {
    const date = get('stop-date');
    date.dateTime = task.originalDate;
    date.textContent = chosenDateLabel(dateFromKey(task.originalDate));
  }
  const confirm = get('confirm-task-action');
  confirm.textContent = stopping ? 'Остановить' : 'Удалить';
  confirm.value = stopping ? 'stop' : 'delete';
  deleteDialog.showModal();
}

function stopSchedule(task) {
  return updateData((data) => {
    const schedule = data.schedules.find((item) => item.id === task.scheduleId);
    if (!schedule || schedule.stopDate) return null;
    return {
      ...data,
      schedules: data.schedules.map((item) => item.id === schedule.id
        ? { ...item, stopDate: task.originalDate }
        : item),
    };
  });
}

function finishTaskAction(confirmed) {
  const { task, index, stopping } = pendingTaskAction;
  pendingTaskAction = null;
  deleteDialog.close();
  if (!confirmed || !(stopping ? stopSchedule(task) : changeTask(task, null))) {
    (taskControl(task.id, stopping ? '.stop-repeat' : '.delete-task') ?? taskName).focus();
    return;
  }
  if (editingTask?.id === task.id || (stopping && editingTask?.scheduleId === task.scheduleId &&
      editingTask.originalDate >= task.originalDate)) closeEditor();
  renderCalendar();
  renderTasks();
  const remaining = taskList.querySelectorAll('.delete-task');
  (remaining[index] ?? taskName).focus();
}

deleteDialog.querySelector('form').addEventListener('submit', (event) => {
  event.preventDefault();
  finishTaskAction(event.submitter === get('confirm-task-action'));
});

deleteDialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  finishTaskAction(false);
});

taskRepeat.addEventListener('change', renderRepeatFields);
repeatWeekday.addEventListener('change', renderRepeatFields);

function isBackupDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const utc = new Date(value + 'T00:00:00Z');
  return Number.isFinite(utc.getTime()) && utc.toISOString().slice(0, 10) === value;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasTaskFields(record) {
  return typeof record.name === 'string' && record.name.trim().length > 0 && record.name.length <= 240 &&
    isOptionalTime(record.time);
}

function validateBackup(data) {
  if (!isRecord(data) || !Object.hasOwn(data, 'version')) return 'В файле нет номера версии копии.';
  if (data.version !== 1) return 'Версия резервной копии не поддерживается.';
  if (![data.tasks, data.schedules, data.exceptions].every(Array.isArray)) {
    return 'В копии должны быть списки задач, расписаний и исключений.';
  }
  const identifiers = new Set();
  for (const record of [...data.tasks, ...data.schedules]) {
    if (!isRecord(record) || typeof record.id !== 'string' || !record.id.trim() ||
        identifiers.has(record.id) || !Number.isSafeInteger(record.order) || record.order < 0 ||
        !hasTaskFields(record)) {
      return 'В копии есть неверная запись задачи или расписания.';
    }
    identifiers.add(record.id);
  }
  if (data.tasks.some((task) => !isBackupDate(task.date) || typeof task.done !== 'boolean')) {
    return 'В копии есть задача с неверной датой или статусом.';
  }
  const schedules = new Map();
  for (const schedule of data.schedules) {
    const validPattern = schedule.frequency === 'monthly' ||
      (schedule.frequency === undefined && Number.isInteger(schedule.weekday) &&
        schedule.weekday >= 1 && schedule.weekday <= 7);
    if (!validPattern || !isBackupDate(schedule.startDate) ||
        !matchesSchedule(schedule, dateFromKey(schedule.startDate)) ||
        (schedule.stopDate !== '' && !isScheduledDate(schedule, schedule.stopDate))) {
      return 'В копии есть неверное расписание или дата остановки.';
    }
    schedules.set(schedule.id, schedule);
  }
  const exceptionKeys = new Map();
  for (const entry of data.exceptions) {
    if (!isRecord(entry)) return 'В копии есть неверное исключение.';
    const schedule = schedules.get(entry.scheduleId);
    if (!schedule || !isScheduledDate(schedule, entry.originalDate)) {
      return 'Исключение не соответствует своему расписанию.';
    }
    if (!exceptionKeys.has(entry.scheduleId)) exceptionKeys.set(entry.scheduleId, new Set());
    const dates = exceptionKeys.get(entry.scheduleId);
    if (dates.has(entry.originalDate)) return 'В копии есть повторяющиеся исключения.';
    dates.add(entry.originalDate);
    if (entry.deleted !== true && ((entry.deleted !== undefined && entry.deleted !== false) ||
        !isBackupDate(entry.date) || !hasTaskFields(entry) || typeof entry.done !== 'boolean')) {
      return 'В копии есть неверная запись об изменении повтора.';
    }
  }
  return '';
}

function isScheduledDate(schedule, key) {
  return isBackupDate(key) && key >= schedule.startDate && matchesSchedule(schedule, dateFromKey(key));
}

function showBackupStatus(message, error = false) {
  backupStatus.toggleAttribute('data-error', error);
  backupStatus.textContent = message;
}

get('download-backup').addEventListener('click', () => {
  const data = loadData();
  if (!data) {
    showBackupStatus('Не удалось прочитать задачи для резервной копии.', true);
    return;
  }
  const error = validateBackup(data);
  if (error) {
    showBackupStatus(error, true);
    return;
  }
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'planner-backup-' + dateKey(new Date()) + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showBackupStatus('');
});

restoreButton.addEventListener('click', () => {
  showBackupStatus('');
  backupFile.click();
});

backupFile.addEventListener('change', async () => {
  const file = backupFile.files[0];
  backupFile.value = '';
  if (!file) return;
  restoreButton.disabled = true;
  let content;
  try {
    content = await file.text();
  } catch {
    showBackupStatus('Не удалось прочитать файл резервной копии.', true);
    return;
  } finally {
    restoreButton.disabled = false;
    restoreButton.focus();
  }
  let data;
  try {
    data = JSON.parse(content);
  } catch {
    showBackupStatus('Файл не содержит корректный JSON.', true);
    return;
  }
  const error = validateBackup(data);
  if (error) {
    showBackupStatus(error, true);
    return;
  }
  pendingRestore = data;
  get('restore-empty').hidden = data.tasks.length > 0 || data.schedules.length > 0;
  get('backup').open = true;
  restoreDialog.showModal();
});

function finishRestore(confirmed) {
  const data = pendingRestore;
  pendingRestore = null;
  restoreDialog.close();
  if (confirmed) {
    if (writeData(data)) {
      plannerData = data;
      unsavedMigration = null;
      resetTaskForm();
      closeEditor();
      renderCalendar();
      renderTasks();
      showBackupStatus('Копия восстановлена.');
    } else {
      showBackupStatus(storageWarning.textContent, true);
    }
  }
  restoreButton.focus();
}

restoreDialog.querySelector('form').addEventListener('submit', (event) => {
  event.preventDefault();
  finishRestore(event.submitter?.value === 'replace');
});

restoreDialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  finishRestore(false);
});

function createWaterSound(context) {
  const buffer = context.createBuffer(2, context.sampleRate * 4, context.sampleRate);
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const samples = buffer.getChannelData(channel);
    for (let index = 0; index < samples.length; index++) samples[index] = 2 * Math.random() - 1;
  }

  const source = context.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  const lowPass = context.createBiquadFilter();
  lowPass.type = 'lowpass';
  lowPass.frequency.value = 1250;
  const highPass = context.createBiquadFilter();
  highPass.type = 'highpass';
  highPass.frequency.value = 110;
  const volume = context.createGain();
  volume.gain.value = 0.15;
  const swells = context.createOscillator();
  swells.frequency.value = 0.19;
  const depth = context.createGain();
  depth.gain.value = 0.023;
  swells.connect(depth).connect(volume.gain);
  source.connect(lowPass).connect(highPass).connect(volume).connect(context.destination);
  source.start();
  swells.start();
}

soundButton.addEventListener('click', async () => {
  if (soundButton.getAttribute('aria-busy') === 'true') return;
  const error = get('sound-error');
  error.hidden = true;
  soundButton.setAttribute('aria-busy', 'true');
  try {
    if (!audioContext) {
      const context = new AudioContext();
      try {
        createWaterSound(context);
      } catch (failure) {
        context.close().catch(() => {});
        throw failure;
      }
      audioContext = context;
    }
    const enable = soundButton.getAttribute('aria-pressed') !== 'true';
    if (enable) await audioContext.resume();
    else await audioContext.suspend();
    soundButton.setAttribute('aria-pressed', String(enable));
    get('sound-state').textContent = enable ? 'Вкл.' : 'Выкл.';
  } catch {
    error.hidden = false;
  } finally {
    soundButton.removeAttribute('aria-busy');
  }
});

window.addEventListener('focus', () => {
  const now = new Date();
  if (dateKey(now) !== dateKey(today)) {
    today = now;
    renderCalendar();
  }
});

resetTaskForm();
renderCalendar();
renderTasks();
