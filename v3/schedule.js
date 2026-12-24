/* global notify */

const schedule = {
  update() {
    return enqueue(reconcile);
  }
};

/* serialize all schedule mutations (alarms, storage changes, idle checks) */
let queue = Promise.resolve();
const enqueue = task => {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
};

const scheduleDays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const END_OF_DAY = 24 * 60;

const parseWindow = (start, end) => {
  if (typeof start !== 'string' || typeof end !== 'string') {
    return null;
  }
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  if ([sh, sm, eh, em].some(Number.isNaN)) {
    return null;
  }
  const from = sh * 60 + sm;
  // "23:59" is the highest value the time input accepts; treat it as
  // end-of-day so the last minute of the day is not left out
  const to = eh === 23 && em === 59 ? END_OF_DAY : eh * 60 + em;
  return [from, to];
};

const filterForRule = rule => rule === 'global' ? '^http.*' : rule;

const isExpectedRule = (r, filter) => {
  return r.priority === 4 &&
    r.action?.type === 'allow' &&
    r.condition?.isUrlFilterCaseSensitive === false &&
    r.condition?.regexFilter === filter &&
    Array.isArray(r.condition?.resourceTypes) &&
    r.condition.resourceTypes.length === 2 &&
    r.condition.resourceTypes.includes('main_frame') &&
    r.condition.resourceTypes.includes('sub_frame');
};

const makeRule = (id, filter) => ({
  id,
  priority: 4,
  action: {
    type: 'allow'
  },
  condition: {
    isUrlFilterCaseSensitive: false,
    regexFilter: filter,
    resourceTypes: ['main_frame', 'sub_frame']
  }
});

/* wall-clock time (ms) of day/time in the schedule-offset-adjusted frame */
const occurrence = (shiftedNow, dayIndex, minutes, offsetMs) => {
  const date = new Date(shiftedNow.getTime());
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + (dayIndex - shiftedNow.getDay()));
  date.setHours(0, minutes, 0, 0);
  return date.getTime() - offsetMs;
};

const reconcile = async () => {
  const prefs = await chrome.storage.local.get({
    'schedule': {},
    'schedules': {},
    'schedule-offset': 0 // in minutes
  });
  const offsetMs = (Number(prefs['schedule-offset']) || 0) * 60 * 1000;

  const schedules = Object.assign({}, prefs.schedules);
  if (prefs.schedule && Object.keys(prefs.schedule).length) {
    schedules.global = prefs.schedule;
  }

  const now = Date.now();
  const shiftedNow = new Date(now + offsetMs);
  const currentMinute = shiftedNow.getHours() * 60 + shiftedNow.getMinutes() +
    shiftedNow.getSeconds() / 60 + shiftedNow.getMilliseconds() / 60000;
  const currentDay = shiftedNow.getDay();

  const windows = [];
  const notified = new Set();
  for (const [rule, value] of Object.entries(schedules)) {
    const times = value?.times || {};
    for (const [day, arr] of Object.entries(times)) {
      const dayIndex = scheduleDays.indexOf(day);
      if (dayIndex === -1 || Array.isArray(arr) === false) {
        continue;
      }
      for (const o of arr) {
        const range = parseWindow(o?.start, o?.end);
        if (range === null) {
          continue;
        }
        const [start, end] = range;
        if (start >= end) {
          const key = rule + '|' + day;
          if (notified.has(key) === false) {
            notified.add(key);
            notify(`Schedule time for "${day}" - "${rule}" rule is ignored!

"From" must be less than "To"`);
          }
          continue;
        }
        windows.push({ rule, day: dayIndex, start, end });
      }
    }
  }

  // which allow rules should exist right now (union of active windows)
  const desiredFilters = new Set();
  for (const w of windows) {
    if (w.day === currentDay && w.start <= currentMinute && currentMinute < w.end) {
      desiredFilters.add(filterForRule(w.rule));
    }
  }

  // diff dynamic rules (id >= 1000 are owned by schedules)
  const rules = await chrome.declarativeNetRequest.getDynamicRules();
  const usedIds = new Set(rules.filter(r => r.id < 1000).map(r => r.id));
  const existing = new Map(); // filter -> rules with that filter
  const removeRuleIds = [];
  for (const r of rules.filter(r => r.id >= 1000)) {
    const filter = r.condition?.regexFilter;
    if (desiredFilters.has(filter) && existing.has(filter) === false &&
      isExpectedRule(r, filter)) {
      existing.set(filter, r);
      usedIds.add(r.id);
    }
    else {
      removeRuleIds.push(r.id);
    }
  }
  const addRules = [];
  const failedRules = [];
  for (const filter of desiredFilters) {
    if (existing.has(filter)) {
      continue;
    }
    let id = 1000;
    while (usedIds.has(id)) {
      id += 1;
    }
    usedIds.add(id);
    addRules.push(makeRule(id, filter));
    failedRules.push(filter);
  }
  if (addRules.length || removeRuleIds.length) {
    try {
      await chrome.declarativeNetRequest.updateDynamicRules({
        addRules,
        removeRuleIds
      });
    }
    catch (e) {
      notify(`Cannot apply schedule rule${failedRules.length > 1 ? 's' : ''}:
${failedRules.join(', ')}

Error: ${e.message}`);
    }
  }

  // schedule one-shot alarms at the next boundary of every rule
  const nextBoundary = new Map(); // rule -> when
  for (const w of windows) {
    for (const week of [-1, 0, 1]) {
      for (const minutes of [w.start, w.end]) {
        const base = occurrence(shiftedNow, w.day, minutes, offsetMs);
        // shift by whole weeks in wall-clock terms (DST-safe)
        const date = new Date(base + offsetMs);
        date.setDate(date.getDate() + week * 7);
        const when = date.getTime() - offsetMs;
        if (when > now) {
          const prev = nextBoundary.get(w.rule);
          if (prev === undefined || when < prev) {
            nextBoundary.set(w.rule, when);
          }
        }
      }
    }
  }

  const alarmNames = new Map(); // name -> when
  let index = 0;
  for (const [rule, when] of nextBoundary) {
    alarmNames.set('schedule.next.' + index + '.' + rule, when);
    index += 1;
  }

  const alarms = await chrome.alarms.getAll();
  const currentScheduleAlarms = new Map();
  for (const a of alarms) {
    if (a.name.startsWith('schedule.')) {
      currentScheduleAlarms.set(a.name, a);
    }
  }
  for (const [name, when] of alarmNames) {
    const a = currentScheduleAlarms.get(name);
    if (a && Math.abs(a.scheduledTime - when) < 1000 &&
      a.periodInMinutes === undefined) {
      currentScheduleAlarms.delete(name);
      continue;
    }
    await chrome.alarms.create(name, { when });
    currentScheduleAlarms.delete(name);
  }
  for (const name of currentScheduleAlarms.keys()) {
    await chrome.alarms.clear(name);
  }
};

chrome.storage.onChanged.addListener(prefs => {
  if (prefs.schedule || prefs.schedules || prefs.reverse ||
    prefs['schedule-offset']) {
    schedule.update();
  }
});
{
  const once = () => {
    if (once.done) {
      return;
    }
    once.done = true;
    schedule.update();
  };
  chrome.runtime.onStartup.addListener(once);
  chrome.runtime.onInstalled.addListener(once);
}

/* daily reconcile at midnight (also catches timezone offset changes) */
{
  const ALARM = 'timezone-offset-check';
  const KEY = 'schedule-last-timezone-offset';

  const nextMidnight = () => {
    const date = new Date();
    date.setHours(24, 0, 0, 0);
    return date.getTime();
  };
  const arm = () => chrome.alarms.create(ALARM, {
    when: nextMidnight()
  });

  const check = async () => {
    try {
      const offset = new Date().getTimezoneOffset();
      // daily safety net: also repairs lost/mis-phased alarms and missed windows
      await schedule.update();
      await chrome.storage.local.set({
        [KEY]: offset
      });
    }
    catch (e) {
      console.warn('Cannot check the timezone offset', e);
    }
    finally {
      arm();
    }
  };

  chrome.alarms.onAlarm.addListener(o => {
    if (o.name === ALARM) {
      check();
    }
  });

  {
    const once = async () => {
      if (once.done) {
        return;
      }
      once.done = true;
      try {
        await chrome.storage.local.set({
          [KEY]: new Date().getTimezoneOffset()
        });
      }
      catch (e) {
        console.warn('Cannot store the timezone offset', e);
      }
      finally {
        arm();
      }
    };
    chrome.runtime.onStartup.addListener(once);
    chrome.runtime.onInstalled.addListener(once);
  }
}

/* alarms only trigger a reconcile; the current wall-clock time decides the state */
chrome.alarms.onAlarm.addListener(o => {
  if (o.name.startsWith('schedule.')) {
    schedule.update();
  }
});
