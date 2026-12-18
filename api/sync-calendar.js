// Vercel Serverless Function: iCal (.ics) URL から今後28日間の「予定がある日（YYYY-MM-DD）」のみを抽出
// ※ プライバシー保護のため、予定のタイトルや詳細は返却・保存しません

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const RANGE_DAYS = 28; // 今後4週間

function toJstDateStr(utcMs) {
  const d = new Date(utcMs + JST_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function jstDateStrToUtcMidnight(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Date.UTC(y, m - 1, d) - JST_OFFSET_MS;
}

function addDaysToDateStr(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function getDayOfWeekFromDateStr(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
}

function parseIcalDate(rawVal, paramsStr) {
  if (!rawVal) return null;
  const val = rawVal.trim();
  const isDateOnly = /VALUE=DATE\b/i.test(paramsStr || '') || /^\d{8}$/.test(val);

  if (isDateOnly) {
    const m = val.match(/^(\d{4})(\d{2})(\d{2})/);
    if (!m) return null;
    const dateStr = `${m[1]}-${m[2]}-${m[3]}`;
    return {
      isDateOnly: true,
      dateStr,
      utcMs: jstDateStrToUtcMidnight(dateStr)
    };
  }

  const m = val.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?/);
  if (!m) return null;
  const [, yr, mo, dy, hr, mi, sc, isUtc] = m;
  let utcMs;
  if (isUtc) {
    utcMs = Date.UTC(+yr, +mo - 1, +dy, +hr, +mi, +sc);
  } else {
    // TZID=Asia/Tokyo やローカル時刻はJSTとして解釈
    utcMs = Date.UTC(+yr, +mo - 1, +dy, +hr, +mi, +sc) - JST_OFFSET_MS;
  }
  return {
    isDateOnly: false,
    dateStr: toJstDateStr(utcMs),
    utcMs
  };
}

function parseRRule(rruleStr) {
  const rule = {};
  if (!rruleStr) return rule;
  rruleStr.split(';').forEach((part) => {
    const [k, v] = part.split('=');
    if (k && v) rule[k.toUpperCase()] = v.trim();
  });
  return rule;
}

const BYDAY_MAP = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

function markSpanBusy(startUtcMs, endUtcMs, isDateOnly, windowStartStr, windowEndStr, busySet) {
  let startStr = toJstDateStr(startUtcMs);
  let endStr;

  if (isDateOnly) {
    // RFC 5545: 終日イベントのDTENDは排他的（翌日0時）
    const endDateStr = toJstDateStr(endUtcMs);
    endStr = endUtcMs > startUtcMs ? addDaysToDateStr(endDateStr, -1) : startStr;
  } else {
    // 終了時刻がちょうどJST 00:00:00なら前日までとする
    const effectiveEndMs = endUtcMs > startUtcMs ? endUtcMs - 1 : startUtcMs;
    endStr = toJstDateStr(effectiveEndMs);
  }

  if (endStr < windowStartStr || startStr > windowEndStr) return;
  const clampedStart = startStr < windowStartStr ? windowStartStr : startStr;
  const clampedEnd = endStr > windowEndStr ? windowEndStr : endStr;

  let cur = clampedStart;
  let guard = 0;
  while (cur <= clampedEnd && guard < 60) {
    busySet.add(cur);
    cur = addDaysToDateStr(cur, 1);
    guard++;
  }
}

function expandEvent(ev, windowStartStr, windowEndStr, busySet) {
  const start = ev.dtstart;
  if (!start) return;
  const durationMs = ev.dtend ? Math.max(0, ev.dtend.utcMs - start.utcMs) : (start.isDateOnly ? DAY_MS : 0);
  const exdates = new Set(ev.exdates || []);

  if (!ev.rrule) {
    if (!exdates.has(start.dateStr)) {
      markSpanBusy(start.utcMs, start.utcMs + durationMs, start.isDateOnly, windowStartStr, windowEndStr, busySet);
    }
    return;
  }

  const rule = parseRRule(ev.rrule);
  const freq = rule.FREQ;
  const interval = Math.max(1, parseInt(rule.INTERVAL || '1', 10));
  const maxCount = rule.COUNT ? parseInt(rule.COUNT, 10) : Infinity;
  let untilMs = Infinity;
  if (rule.UNTIL) {
    const parsedUntil = parseIcalDate(rule.UNTIL, '');
    if (parsedUntil) {
      untilMs = parsedUntil.isDateOnly ? parsedUntil.utcMs + DAY_MS - 1 : parsedUntil.utcMs;
    }
  }

  const windowEndUtcMs = jstDateStrToUtcMidnight(windowEndStr) + DAY_MS - 1;
  const limitMs = Math.min(untilMs, windowEndUtcMs);
  const windowStartUtcMs = jstDateStrToUtcMidnight(windowStartStr);

  if (start.utcMs > limitMs) return;

  const byDays = rule.BYDAY
    ? rule.BYDAY.split(',')
        .map((d) => BYDAY_MAP[d.replace(/^[+-]?\d+/, '')])
        .filter((d) => d !== undefined)
    : null;

  let count = 0;
  let curUtcMs = start.utcMs;
  const maxIterations = 2000;

  if (freq === 'DAILY') {
    if (curUtcMs + durationMs < windowStartUtcMs && maxCount === Infinity) {
      const skipSteps = Math.floor((windowStartUtcMs - (curUtcMs + durationMs)) / (interval * DAY_MS));
      if (skipSteps > 0) curUtcMs += skipSteps * interval * DAY_MS;
    }
    for (let i = 0; i < maxIterations && curUtcMs <= limitMs && count < maxCount; i++) {
      const ds = toJstDateStr(curUtcMs);
      if (!exdates.has(ds)) {
        markSpanBusy(curUtcMs, curUtcMs + durationMs, start.isDateOnly, windowStartStr, windowEndStr, busySet);
      }
      count++;
      curUtcMs += interval * DAY_MS;
    }
  } else if (freq === 'WEEKLY') {
    const startDow = getDayOfWeekFromDateStr(start.dateStr);
    const targetDows = byDays && byDays.length > 0 ? byDays.sort((a, b) => a - b) : [startDow];
    const weekStartMs = start.utcMs - startDow * DAY_MS;

    let weekIdx = 0;
    if (maxCount === Infinity && weekStartMs + 7 * DAY_MS + durationMs < windowStartUtcMs) {
      weekIdx = Math.floor((windowStartUtcMs - (weekStartMs + 7 * DAY_MS + durationMs)) / (interval * 7 * DAY_MS));
    }

    for (let w = 0; w < maxIterations && count < maxCount; w++) {
      const baseWeekMs = weekStartMs + (weekIdx + w) * interval * 7 * DAY_MS;
      if (baseWeekMs > limitMs) break;
      for (const dow of targetDows) {
        const occMs = baseWeekMs + dow * DAY_MS;
        if (occMs < start.utcMs) continue;
        if (occMs > limitMs || count >= maxCount) break;
        const ds = toJstDateStr(occMs);
        if (!exdates.has(ds)) {
          markSpanBusy(occMs, occMs + durationMs, start.isDateOnly, windowStartStr, windowEndStr, busySet);
        }
        count++;
      }
    }
  } else if (freq === 'MONTHLY' || freq === 'YEARLY') {
    const baseJst = new Date(start.utcMs + JST_OFFSET_MS);
    const baseY = baseJst.getUTCFullYear();
    const baseM = baseJst.getUTCMonth();
    const baseD = baseJst.getUTCDate();
    const timeOfDayMs = (start.utcMs + JST_OFFSET_MS) - Date.UTC(baseY, baseM, baseD);

    for (let i = 0; i < maxIterations && count < maxCount; i++) {
      const targetY = freq === 'YEARLY' ? baseY + i * interval : baseY;
      const targetM = freq === 'MONTHLY' ? baseM + i * interval : baseM;
      const cand = new Date(Date.UTC(targetY, targetM, baseD));
      // 月末の繰り上がり防止（例: 1月31日 -> 2月31日になる場合）
      const expectedMonth = ((targetM % 12) + 12) % 12;
      if (cand.getUTCMonth() === expectedMonth) {
        const occMs = cand.getTime() + timeOfDayMs - JST_OFFSET_MS;
        if (occMs > limitMs) break;
        const ds = toJstDateStr(occMs);
        if (!exdates.has(ds)) {
          markSpanBusy(occMs, occMs + durationMs, start.isDateOnly, windowStartStr, windowEndStr, busySet);
        }
        count++;
      }
    }
  } else {
    if (!exdates.has(start.dateStr)) {
      markSpanBusy(start.utcMs, start.utcMs + durationMs, start.isDateOnly, windowStartStr, windowEndStr, busySet);
    }
  }
}

function parseIcsBusyDates(icsText, windowStartStr, windowEndStr) {
  // RFC 5545 折り返し行の結合
  const unfolded = icsText.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);

  const busySet = new Set();
  let inEvent = false;
  let ev = null;
  let eventCount = 0;

  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') {
      inEvent = true;
      ev = { exdates: [] };
      continue;
    }
    if (line === 'END:VEVENT') {
      if (inEvent && ev && ev.status !== 'CANCELLED' && ev.dtstart) {
        eventCount++;
        expandEvent(ev, windowStartStr, windowEndStr, busySet);
      }
      inEvent = false;
      ev = null;
      continue;
    }
    if (!inEvent || !ev) continue;

    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const left = line.slice(0, colonIdx);
    const val = line.slice(colonIdx + 1);
    const semiIdx = left.indexOf(';');
    const propName = (semiIdx === -1 ? left : left.slice(0, semiIdx)).toUpperCase();
    const paramsStr = semiIdx === -1 ? '' : left.slice(semiIdx + 1);

    if (propName === 'DTSTART') {
      ev.dtstart = parseIcalDate(val, paramsStr);
    } else if (propName === 'DTEND') {
      ev.dtend = parseIcalDate(val, paramsStr);
    } else if (propName === 'RRULE') {
      ev.rrule = val.trim();
    } else if (propName === 'STATUS') {
      ev.status = val.trim().toUpperCase();
    } else if (propName === 'EXDATE') {
      val.split(',').forEach((v) => {
        const parsed = parseIcalDate(v, paramsStr);
        if (parsed) ev.exdates.push(parsed.dateStr);
      });
    }
  }

  return {
    busy_dates: Array.from(busySet).sort(),
    event_count: eventCount
  };
}

function isSafeExternalUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host.endsWith('.local')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function fetchAndParseOneUrl(rawUrl, index, todayStr, endStr) {
  const url = rawUrl.trim().replace(/^webcal:\/\//i, 'https://');
  if (!isSafeExternalUrl(url)) {
    throw new Error(`カレンダー${index + 1}: 有効な外部の http(s) / webcal URL を入力してください`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  let response;
  try {
    response = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'ImahimaCalendarSync/1.0' }
    });
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(`カレンダー${index + 1}: 取得がタイムアウトしました`);
    }
    throw new Error(`カレンダー${index + 1}: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new Error(`カレンダー${index + 1}: 取得に失敗しました (HTTP ${response.status})`);
  }

  const icsText = await response.text();
  if (!icsText.includes('BEGIN:VCALENDAR')) {
    throw new Error(`カレンダー${index + 1}: iCal (.ics) 形式のURLではありません`);
  }

  return parseIcsBusyDates(icsText, todayStr, endStr);
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const body = req.body || {};
    let rawUrls = [];
    if (Array.isArray(body.urls)) {
      rawUrls = body.urls.filter((u) => typeof u === 'string' && u.trim().length > 0);
    } else if (typeof body.url === 'string' && body.url.trim().length > 0) {
      rawUrls = [body.url];
    }

    if (rawUrls.length === 0) {
      return res.status(400).json({ error: 'iCal URLを1つ以上入力してください' });
    }
    if (rawUrls.length > 10) {
      return res.status(400).json({ error: '登録できるカレンダーは最大10件までです' });
    }

    const todayStr = toJstDateStr(Date.now());
    const endStr = addDaysToDateStr(todayStr, RANGE_DAYS - 1);

    const parsedList = await Promise.all(
      rawUrls.map((u, idx) => fetchAndParseOneUrl(u, idx, todayStr, endStr))
    );

    const mergedBusy = new Set();
    let totalEvents = 0;
    parsedList.forEach(({ busy_dates, event_count }) => {
      busy_dates.forEach((d) => mergedBusy.add(d));
      totalEvents += event_count;
    });

    return res.status(200).json({
      busy_dates: Array.from(mergedBusy).sort(),
      range_start: todayStr,
      range_end: endStr,
      days: RANGE_DAYS,
      calendar_count: rawUrls.length,
      event_count: totalEvents
    });
  } catch (err) {
    console.error('Calendar sync error:', err);
    return res.status(400).json({ error: err.message });
  }
};
