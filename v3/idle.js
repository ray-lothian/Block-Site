/* make sure timers are synced */

/* global schedule */

{
  const validate = async () => {
    const now = Date.now();
    for (const o of await chrome.alarms.getAll()) {
      if (o.scheduledTime < now) {
        console.info('outdated timer', o);
        // schedule alarms are reconciled from wall-clock time instead of
        // being recreated with "when: now" (which would shift their phase)
        if (o.name.startsWith('schedule.')) {
          continue;
        }
        chrome.alarms.create(o.name, {
          when: now + Math.round(Math.random() * 1000),
          periodInMinutes: o.periodInMinutes
        });
      }
    }
    // recompute rules and alarms on wake; catches windows that passed
    // while asleep and alarms that were re-phased or dropped
    await schedule.update();
  };

  chrome.idle.onStateChanged.addListener(state => {
    if (state === 'active') {
      validate();
    }
  });
  // Firefox does not reliably fire "locked -> active" state so we check whenever possible
  // https://github.com/ray-lothian/Block-Site/pull/165
  if (navigator.userAgent.includes('Firefox')) {
    validate();
  }
}
