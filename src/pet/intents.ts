/**
 * Everyday commands understood on this computer, before (or without) any AI model:
 * "帮我打开微信", "十分钟后提醒我喝水", "remind me in 5 minutes to stretch", "取消提醒",
 * "明天北京天气怎么样", "西湖在哪", "附近的咖啡馆", "weather in Tokyo tomorrow".
 * They cost no tokens and work offline; anything else goes to the chat model.
 */

export type Intent =
  | { type: 'open'; name: string }
  | { type: 'timer'; minutes: number; note: string }
  | { type: 'cancelTimers' }
  | { type: 'evening' }
  /** day: 0 today, 1 tomorrow, 2 the day after; city '' = the one in Settings */
  | { type: 'weather'; city: string; day: number }
  | { type: 'place'; query: string; city: string };

const DIGIT: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** "25" / "二十五" / "十" / "一百二十" → number */
export function cnNumber(s: string): number | null {
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  let total = 0, cur = 0, seen = false;
  for (const ch of s) {
    if (ch in DIGIT) { cur = DIGIT[ch]; seen = true; }
    else if (ch === '十') { total += (cur || 1) * 10; cur = 0; seen = true; }
    else if (ch === '百') { total += (cur || 1) * 100; cur = 0; seen = true; }
    else return null;
  }
  return seen ? total + cur : null;
}

const ZH_TIME = /(\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百]+|半)\s*(个)?\s*(半)?\s*(分钟|分|小时|钟头|秒钟|秒)\s*(?:以后|之后|过后|后)?/;
const ZH_WANT = /提醒|叫我|喊我|告诉我|闹钟|计时|定时/;
const ZH_FILLER = /请|麻烦|帮我|帮忙|给我|提醒我|提醒|叫我|喊我|告诉我|一下|记得|定一?个|设一?个|设置|闹钟|计时器?|定时|的时候|吧|哦|呀|啊|哈|呗|[。！!，,、\s]/g;

const EN_TIME = /\b(?:in|after|for)?\s*(\d+(?:\.\d+)?|an?|half an?|one|two|three|five|ten|fifteen|twenty|thirty)\s*(minutes?|mins?|hours?|hrs?|seconds?|secs?)\b/i;
const EN_WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, five: 5, ten: 10, fifteen: 15, twenty: 20, thirty: 30 };

const clampMin = (m: number) => Math.min(720, Math.max(0.1, Math.round(m * 100) / 100));

function zhTimer(s: string): Intent | null {
  if (!ZH_WANT.test(s)) return null;
  const m = s.match(ZH_TIME);
  if (!m) return null;
  let n = m[1] === '半' ? 0.5 : cnNumber(m[1]);
  if (n === null) return null;
  if (m[3]) n += 0.5; // 一个半小时
  const unit = m[4];
  const minutes = unit.startsWith('分') ? n : unit === '小时' || unit === '钟头' ? n * 60 : n / 60;
  const note = s.replace(m[0], '').replace(ZH_FILLER, '').replace(/^(我|要|该|去)+(?=.)/, '');
  return { type: 'timer', minutes: clampMin(minutes), note };
}

function enTimer(s: string): Intent | null {
  if (!/\bremind me\b|\btimer\b|\balarm\b/i.test(s)) return null;
  const m = s.match(EN_TIME);
  if (!m) return null;
  const w = m[1].toLowerCase();
  const n = /^half/.test(w) ? 0.5 : EN_WORDS[w] ?? Number(w);
  if (!Number.isFinite(n)) return null;
  const u = m[2].toLowerCase();
  const minutes = u.startsWith('h') ? n * 60 : u.startsWith('s') ? n / 60 : n;
  const about = s.match(/\b(?:to|about|that)\s+(.+?)[.!?]*$/i);
  let note = about ? about[1].replace(EN_TIME, '').trim() : '';
  note = note.replace(/^(?:remind me\s*)/i, '').trim();
  return { type: 'timer', minutes: clampMin(minutes), note };
}

// ---------------------------------------------------------------- weather

const ZH_WEATHER = /天气|气温|温度|下雨|下雪|降温|冷不冷|热不热|带伞|几度|多少度|刮风|雾霾/;
const ZH_ASKING = /怎么样|如何|吗|嘛|呢|多少|几度|查|看看|说说|告诉|[？?]|冷不冷|热不热|会不会|要不要/;
const ZH_WHEN = /今天|明天|后天|明早|明晚|明儿|今晚|今早|现在|这会儿|早上|晚上|下午|上午|中午|白天|夜里/g;
const NOT_CITY = /^(外面|这边|这里|我们这|咱们这|这儿|我这|我这边|出门|天气|今天|那边|最近)$/;

function zhWeather(s: string): Intent | null {
  if (!ZH_WEATHER.test(s) || !(ZH_ASKING.test(s) || s.length <= 8)) return null;
  const day = /后天/.test(s) ? 2 : /明天|明早|明晚|明儿/.test(s) ? 1 : 0;
  const rest = s
    .replace(ZH_WHEN, '')
    .replace(/^(?:请问?|麻烦)?(?:你)?(?:帮我|给我|帮忙)?(?:查查|查一下|查下|查|看看|看一下|看下|告诉我|问一下|说说)?/, '');
  const m = rest.match(/^([\u4e00-\u9fa5A-Za-z·\s]{2,14}?)(?:市|那边|那儿|那里)?(?:的)?(?:天气|气温|温度|会不会|会下|下雨|下雪|降温|冷不冷|热不热|要不要|几度|多少度|刮风)/);
  let city = m ? m[1].trim() : '';
  if (NOT_CITY.test(city)) city = '';
  return { type: 'weather', city, day };
}

function enWeather(s: string): Intent | null {
  if (!/\b(weather|forecast|temperature|raining|rain|snow|snowing|umbrella|how (?:hot|cold))\b/i.test(s)) return null;
  if (!/[?]|\b(how|what|will|is it|check|tell me|any|do i need|should i)\b|^(?:the\s+)?(?:weather|forecast)\b/i.test(s)) return null;
  const day = /day after tomorrow/i.test(s) ? 2 : /tomorrow/i.test(s) ? 1 : 0;
  const m = s.match(/\b(?:in|for|at)\s+([A-Za-z][\w .'-]{1,30}?)\s*(?:today|tomorrow|tonight|now|right now|this (?:week|evening|morning|afternoon)|the day after tomorrow)?\s*[?.!]*$/i);
  return { type: 'weather', city: m ? m[1].trim() : '', day };
}

// ---------------------------------------------------------------- places

/** "好吃的" etc. → something a map can search for */
const ZH_VAGUE: Record<string, string> = { 好吃的: '美食', 吃的: '美食', 吃饭的地方: '餐厅', 喝咖啡的: '咖啡馆', 喝的: '饮品', 玩的: '景点', 好玩的: '景点', 厕所: '公共厕所', 洗手间: '公共厕所' };
const zhQuery = (q: string) => {
  const x = q.replace(/^(?:一下|下|一个|个|一家|家|最近的|附近的|离我最近的|好的|不错的|哪里有|哪有)+/, '').replace(/(?:吗|呢|啊|呀|吧|[？?。！!])+$/, '').trim();
  return ZH_VAGUE[x] ?? x;
};

function zhPlace(s: string): Intent | null {
  const t = s.replace(/[？?。！!]+$/, '').replace(/^(?:请问|问一下|你知道|麻烦)?(?:你)?(?:帮我|给我)?/, '');
  // "国贸附近的火锅" / "附近有什么好吃的" / "附近哪里有便利店"
  let m = t.match(/^(.{0,12}?)附近(?:有没有|有什么|有啥|有哪些|哪里有|哪儿有|有)?(?:的)?(.{1,16})$/);
  if (m && !/^(吗|呢)$/.test(m[2])) {
    const near = m[1].replace(/^(?:我|我们|这|这儿|这里|查一下|查查|查|找一下|找找|找|搜一下|搜)$/, '').replace(/^(?:查一下|查查|查|找一下|找找|找|搜一下|搜)/, '');
    const q = zhQuery(m[2]);
    if (q) return { type: 'place', query: near ? `${near} ${q}` : q, city: '' };
  }
  // "西湖在哪" / "最近的地铁站在哪里" / "去国贸怎么走" / "故宫的地址"
  m = t.match(/^(?:去|到)?(.{1,20}?)(?:在哪里?|在哪儿|在什么地方|怎么走|怎么去|的位置|的地址|位置|地址)$/);
  if (m) {
    const q = zhQuery(m[1].replace(/^(?:查一下|查查|查|找一下|找|搜一下|搜)/, ''));
    if (q && !/^(我|你|它|他|她|这|那|东西|文件|手机|钥匙)$|^(我|你|他|她|它|我们)的/.test(q)) return { type: 'place', query: q, city: '' };
  }
  // "在地图上找一下 XX" / "搜一下 XX 的位置"
  m = t.match(/^(?:在地图上|地图上|用地图)(?:找|查|搜)(?:一下|找|查)?(.{1,20})$/);
  if (m) return { type: 'place', query: zhQuery(m[1]), city: '' };
  return null;
}

function enPlace(s: string): Intent | null {
  const t = s.replace(/[?.!]+$/, '').trim();
  let m = t.match(/^(?:where(?:'s| is| are)|how do i get to|directions to)\s+(?:the\s+)?(?:nearest\s+|closest\s+)?(.{2,40})$/i);
  if (m && !/^(my|it|that|this|he|she|you)\b/i.test(m[1])) return { type: 'place', query: m[1], city: '' };
  m = t.match(/^(?:(?:can you\s+|please\s+)?(?:find|search for|look up|show me)\s+(?:me\s+)?|are there\s+|is there\s+)?(?:a|an|some|any|the)?\s*(.{2,40}?)\s+(?:near me|nearby|around here|close by|near here|in\s+([A-Z][\w .'-]{1,30}))$/i);
  if (m) return { type: 'place', query: m[1], city: m[2] ?? '' };
  return null;
}

export function parseIntent(input: string): Intent | null {
  const s = input.trim();
  if (!s || s.length > 80) return null;

  if (/(取消|删掉|删除|关掉|不用).{0,6}(提醒|闹钟|计时)|^cancel\b.*\b(reminders?|timers?|alarms?)\b/i.test(s)) {
    return { type: 'cancelTimers' };
  }
  if (/(下班|今晚|晚上|一会儿?下班).{0,4}(去哪|干嘛|干什么|做什么|玩什么|吃什么|去哪儿|有什么安排)|^(what|where).{0,30}\b(tonight|after work|this evening)\b/i.test(s)) {
    return { type: 'evening' };
  }
  const timer = zhTimer(s) ?? enTimer(s);
  if (timer) return timer;
  const weather = zhWeather(s) ?? enWeather(s);
  if (weather) return weather;
  const place = zhPlace(s) ?? enPlace(s);
  if (place) return place;

  const zhOpen = s.match(/^(?:请|麻烦)?(?:你)?(?:帮我|给我)?(?:打开一下|开一下|打开|启动|运行)\s*(.+?)\s*(?:吧|一下|呗|哈|好吗|可以吗)?[。！!？?]*$/);
  if (zhOpen && zhOpen[1].length <= 30) return { type: 'open', name: zhOpen[1] };
  const enOpen = s.match(/^(?:please\s+)?(?:can you\s+|could you\s+)?(?:open|launch)\s+(?:up\s+)?(.+?)(?:\s+for me)?(?:\s+please)?[.!?]*$/i);
  if (enOpen && enOpen[1].length <= 40) return { type: 'open', name: enOpen[1].replace(/^the\s+/i, '') };
  return null;
}

/** Common Chinese names → macOS app names. */
const ALIASES: Record<string, string[]> = {
  微信: ['WeChat', '微信'],
  企业微信: ['企业微信', 'WeCom', 'WeWork'],
  钉钉: ['DingTalk', '钉钉'],
  飞书: ['Lark', 'Feishu', '飞书'],
  qq: ['QQ'],
  网易云音乐: ['NeteaseMusic', '网易云音乐'],
  腾讯会议: ['TencentMeeting', '腾讯会议'],
  浏览器: ['Safari', 'Google Chrome', 'Microsoft Edge', 'Firefox'],
  谷歌浏览器: ['Google Chrome'],
  chrome: ['Google Chrome'],
  日历: ['Calendar'],
  备忘录: ['Notes'],
  提醒事项: ['Reminders'],
  访达: ['Finder'],
  终端: ['Terminal'],
  邮件: ['Mail'],
  音乐: ['Music'],
  计算器: ['Calculator'],
  系统设置: ['System Settings', 'System Preferences'],
  vscode: ['Visual Studio Code'],
  'vs code': ['Visual Studio Code'],
};

export interface Openable { name: string; target: string }

/** Match a spoken app name against the launcher list and installed apps. */
export function resolveOpen(name: string, launcher: Openable[], apps: { name: string; path: string }[]): Openable | null {
  const q = name.trim().toLowerCase().replace(/\.app$/, '');
  if (!q) return null;
  const hit = (n: string) => n.toLowerCase() === q;
  const part = (n: string) => n.toLowerCase().includes(q) || q.includes(n.toLowerCase());
  const own = launcher.find((it) => hit(it.name)) ?? launcher.find((it) => it.name.trim() && part(it.name));
  if (own) return own;
  const wanted = ALIASES[q] ?? [];
  for (const w of wanted) {
    const a = apps.find((x) => x.name.toLowerCase() === w.toLowerCase());
    if (a) return { name: a.name, target: a.path };
  }
  const app = apps.find((a) => hit(a.name)) ?? (q.length >= 3 ? apps.find((a) => part(a.name)) : undefined);
  if (app) return { name: app.name, target: app.path };
  // "baidu.com", "https://…"
  if (/^https?:\/\//.test(q)) return { name, target: name.trim() };
  if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(q)) return { name, target: `https://${q}` };
  return null;
}
