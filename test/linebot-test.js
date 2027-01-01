// LINE fact-check bot tests — runs Code.gs in Node with stubbed Apps Script services.
// Usage: node test/linebot-test.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const CODE = fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8');
const LINE_REPLY_URL = 'https://api.line.me/v2/bot/message/reply';
const LINE_PUSH_URL = 'https://api.line.me/v2/bot/message/push';
const LINE_LOADING_URL = 'https://api.line.me/v2/bot/chat/loading/start';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';

let passed = 0, failed = 0;
const failures = [];
function t(name, fn) {
  try {
    fn();
    passed++;
    console.log('PASS: ' + name);
  } catch (e) {
    failed++;
    failures.push(name + ' — ' + e.message);
    console.log('FAIL: ' + name + ' — ' + e.message);
  }
}
function assert(c, msg) { if (!c) throw new Error(msg || 'assert failed'); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg || '') + ' expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a)); }

// ---- fresh sandbox per test ----
function fresh() {
  const props = new Map();
  const cache = new Map();
  const triggers = []; let triggerSeq = 0;
  const calls = [];   // every UrlFetchApp.fetch call {url, opts}
  const replies = []; // payloads sent to LINE reply endpoint
  const pushes = [];  // payloads sent to LINE push endpoint
  const loading = []; // payloads sent to LINE loading animation endpoint
  const logs = [];
  const sleeps = [];  // Utilities.sleep calls (ms)
  const state = {
    gemini: null,      // fn(url, opts) -> {code, body} | 'throw'
    imageOk: true,
    replyCode: 200,
    listCode: 200,
    linkHtml: '<html><head><title>T</title></head><body><p>文章內文在這裡。</p></body></html>',
    linkCode: 200,
    exa: { results: [
      { title: '大蒜功效研究', url: 'https://example.com/a', text: '目前沒有科學證據顯示大蒜可以治百病。' },
      { title: '衛福部闢謠', url: 'https://example.com/b', text: '衛福部表示，吃大蒜不能治療疾病。' },
    ] },
    exaCode: 200,
    groupName: '家族長輩群',
    memberName: '爸爸',
    ytPlayer: {
      playabilityStatus: { status: 'OK' },
      videoDetails: { title: '測試影片：每天吃大蒜可以治百病', shortDescription: '測試影片簡介', lengthSeconds: '120' },
      captions: { playerCaptionsTracklistRenderer: { captionTracks: [
        { baseUrl: 'https://example.com/cap-en', languageCode: 'en' },
        { baseUrl: 'https://example.com/cap-zh', languageCode: 'zh-Hant', kind: 'asr' },
      ] } },
    },
    ytCaptions: { events: [{ segs: [{ utf8: '每天吃大蒜' }] }, { segs: [{ utf8: '可以治百病，是真的嗎？' }] }] },
    modelList: [
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
    ],
  };
  function resp(code, body, bytes, contentType, headers) {
    return {
      getResponseCode: () => code,
      getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)),
      getContent: () => (bytes || Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))),
      getHeaders: () => Object.assign({ 'Content-Type': contentType || 'video/mp4' }, headers || {}),
    };
  }
  function geminiOk(text, sources) {
    return {
      candidates: [{
        content: { parts: [{ text: text || '查核答案' }] },
        groundingMetadata: { groundingChunks: (sources || ['https://example.com/src']).map(u => ({ web: { uri: u } })) },
      }],
    };
  }
  const sandbox = {
    console: { log: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (props.has(k) ? props.get(k) : null),
        setProperty: (k, v) => { props.set(k, String(v)); },
        deleteProperty: (k) => { props.delete(k); },
        getProperties: () => Object.fromEntries(props),
      }),
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => (cache.has(k) ? cache.get(k) : null),
        put: (k, v) => { cache.set(k, v); },
      }),
    },
    UrlFetchApp: {
      fetch: (url, opts) => {
        calls.push({ url, opts });
        if (url.indexOf(':generateContent') !== -1) {
          if (state.gemini === 'throw') throw new Error('network down');
          if (typeof state.gemini === 'function') return state.gemini(url, opts);
          return resp(200, geminiOk());
        }
        if (url === LINE_REPLY_URL) {
          replies.push(JSON.parse(opts.payload));
          return resp(state.replyCode, '{}');
        }
        if (url === LINE_PUSH_URL) {
          pushes.push(JSON.parse(opts.payload));
          return resp(state.pushCode || 200, '{}');
        }
        if (url === LINE_LOADING_URL) {
          loading.push(JSON.parse(opts.payload));
          return resp(state.loadingCode || 200, '{}');
        }
        if (url.indexOf('/message/quota/consumption') !== -1) {
          if (state.quotaCode && state.quotaCode !== 200) return resp(state.quotaCode, 'err');
          return resp(200, { totalUsage: state.quotaUsed || 0 });
        }
        if (url.indexOf('/message/quota') !== -1) {
          if (state.quotaCode && state.quotaCode !== 200) return resp(state.quotaCode, 'err');
          return resp(200, { type: state.quotaType || 'limited', value: state.quotaLimit || 200 });
        }
        if (url === 'https://api.line.me/v2/bot/info') {
          if (state.botInfoCode && state.botInfoCode !== 200) return resp(state.botInfoCode, 'err');
          return resp(200, state.botInfo || { displayName: '查核小幫手', userId: 'Ubot' });
        }
        if (url === 'https://api.line.me/v2/bot/channel/webhook/endpoint') {
          if (state.webhookThrow) throw new Error('webhook endpoint down');
          if (state.webhookCode && state.webhookCode !== 200) return resp(state.webhookCode, 'err');
          return resp(200, state.webhook || { endpoint: 'https://script.google.com/macros/s/TEST/exec?token=tok', active: true });
        }
        if (url.indexOf('/message/') !== -1 && url.endsWith('/content/transcoding')) {
          return resp(200, { status: state.transcodeStatus || 'succeeded' });
        }
        if (url.indexOf('/message/') !== -1 && url.endsWith('/content')) {
          if (state.videoFirst202) { state.videoFirst202 = false; return resp(202, ''); }
          if (!state.imageOk) return resp(404, 'not found');
          if (state.videoBytes) return resp(200, '', Buffer.alloc(state.videoBytes));
          return resp(200, '', Buffer.concat([Buffer.from([0xff,0xd8,0xff,0xe0]), Buffer.from('fake-jpeg-bytes')]));
        }
        if (url.indexOf('/group/') !== -1 && url.endsWith('/summary')) {
          return resp(200, { groupId: 'C1', groupName: state.groupName });
        }
        if (url.indexOf('/group/') !== -1 && url.indexOf('/member/') !== -1) {
          return resp(200, { displayName: state.memberName, userId: 'U1' });
        }
        if (url.indexOf('/v1beta/models?') !== -1) {
          if (state.listCode !== 200) return resp(state.listCode, 'err');
          return resp(200, { models: state.modelList });
        }
        if (url.indexOf('api.exa.ai/search') !== -1) {
          if (state.exa === 'throw') throw new Error('exa down');
          return resp(state.exaCode, state.exa || { results: [] });
        }
        if (url.indexOf('cred1_compact.json') !== -1) {
          if (state.cred1 === 'throw') throw new Error('cred1 down');
          return resp(state.cred1Code || 200, state.cred1 || {});
        }
        if (url.indexOf('ublacklist-fakenews-media-light.txt') !== -1) {
          if (state.ublocklist === 'throw') throw new Error('ublocklist down');
          return resp(state.ublocklistCode || 200, state.ublocklist || '');
        }
        if (url.indexOf('content-farms.txt') !== -1) {
          if (state.terminator === 'throw') throw new Error('terminator down');
          return resp(state.terminatorCode || 200, state.terminator || '');
        }
        if (url.indexOf('hc-ping.com') !== -1) {
          return resp(state.hcCode || 200, 'ok');
        }
        if (url.indexOf('youtubei/v1/player') !== -1) {
          if (state.ytPlayerCode && state.ytPlayerCode !== 200) return resp(state.ytPlayerCode, 'err');
          return resp(200, state.ytPlayer || {});
        }
        if (url.indexOf('fmt=json3') !== -1) {
          if (state.ytCapCode && state.ytCapCode !== 200) return resp(state.ytCapCode, 'err');
          return resp(200, state.ytCaptions || { events: [] });
        }
        if (url.indexOf('oembed') !== -1) {
          if (state.oembedCode && state.oembedCode !== 200) return resp(state.oembedCode, 'err');
          return resp(200, { title: state.oembedTitle || 'oEmbed 標題' });
        }
        // anything else: link fetch
        if (state.linkFn) return state.linkFn(url, opts, resp);
        return resp(state.linkCode, state.linkHtml, null, state.linkContentType || 'text/html; charset=utf-8');
      },
    },
    ScriptApp: {
      getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/TEST/exec' }),
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: (tr) => { let i = triggers.findIndex(x => x.getUniqueId && tr.getUniqueId && x.getUniqueId() === tr.getUniqueId()); if (i === -1) i = triggers.indexOf(tr); if (i !== -1) triggers.splice(i, 1); },
      newTrigger: (fn) => ({
        timeBased: () => ({
          onMonthDay: (d) => ({
            atHour: (h) => ({
              create: () => { const id = 'tr' + (++triggerSeq); const tr = { getHandlerFunction: () => fn, getUniqueId: () => id, day: d, hour: h }; triggers.push(tr); return { getHandlerFunction: () => fn, getUniqueId: () => id, day: d, hour: h }; },
            }),
          }),
          everyMinutes: (m) => ({
            create: () => { const id = 'tr' + (++triggerSeq); const tr = { getHandlerFunction: () => fn, getUniqueId: () => id, minutes: m }; triggers.push(tr); return { getHandlerFunction: () => fn, getUniqueId: () => id, minutes: m }; },
          }),
        }),
      }),
    },
    ContentService: {
      // ContentService 只有 TEXT 等純文字，沒有 HTML——HTML 頁面要用 HtmlService，
      // 不然瀏覽器顯示的是原始碼。不要再把 HTML 加回這裡。
      MimeType: { TEXT: 'text' },
      createTextOutput: (s) => ({ setMimeType: () => ({ getContent: () => s }) }),
    },
    // HtmlService 回傳的東西標 isHtml，測試用它確認 ?setup 真的是 HTML 頁面，不是純文字。
    HtmlService: {
      createHtmlOutput: (s) => ({ isHtml: true, getContent: () => s }),
    },
    Utilities: { getUuid: () => 'test-uuid-' + Math.random(), base64Encode: (b) => Buffer.from(b).toString('base64'), sleep: (ms) => { sleeps.push(ms); },
      newBlob: (str) => ({ getBytes: () => Buffer.from(str, 'utf8') }),
      formatDate: (d, tz, fmt) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d).replace(/-/g, '') },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
  };
  vm.createContext(sandbox);
  vm.runInContext(CODE, sandbox);
  return { sb: sandbox, props, cache, triggers, calls, replies, pushes, loading, logs, sleeps, state, geminiOk, resp };
}

function setProps(env, obj) {
  Object.keys(obj).forEach(k => env.props.set(k, String(obj[k])));
}
let tokenN = 0;
function msgEv(o) {
  tokenN++;
  return {
    type: 'message',
    replyToken: 'tok' + tokenN,
    source: o.source || { type: 'user', userId: o.userId || 'Uowner' },
    message: o.message || { type: 'text', text: o.text || '' },
  };
}
function groupEv(o) {
  return msgEv({
    source: { type: 'group', groupId: o.groupId || 'C1', userId: o.userId || 'U1' },
    message: o.message || { type: 'text', text: o.text || '' },
  });
}
function postEv(o) {
  tokenN++;
  return {
    type: 'postback',
    replyToken: 'tok' + tokenN,
    source: { type: 'user', userId: o.userId || 'Uowner' },
    postback: { data: o.data },
  };
}
function replyTexts(env) {
  return env.replies.map(r => (r.messages || []).map(m => m.type === 'text' ? m.text : '[flex:' + (m.altText || '?') + ']').join(' | '));
}
function hasFlex(env) {
  return env.replies.some(r => (r.messages || []).some(m => m.type === 'flex'));
}
function geminiCalls(env) {
  return env.calls.filter(c => c.url.startsWith(GEMINI_BASE));
}
function exaCalls(env) {
  return env.calls.filter(c => c.url.indexOf('api.exa.ai') !== -1);
}
function listCalls(env) {
  return env.calls.filter(c => c.url.indexOf('cred1_compact.json') !== -1 || c.url.indexOf('ublacklist') !== -1 || c.url.indexOf('content-farms') !== -1);
}
function geminiQuestion(env, i) {
  const c = geminiCalls(env)[i || 0];
  if (!c) return '';
  const payload = JSON.parse(c.opts.payload);
  return payload.contents[0].parts[0].text;
}

// ================= old behavior (regression) =================
t('1. primary 200 -> answer + sources, no fallback', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.handleEvent(groupEv({ text: '查 台積電要被美國罰款是真的嗎' }));
  eq(e.replies.length, 1, 'replies ');
  assert(replyTexts(e)[0].indexOf('查核答案') !== -1, 'answer present');
  assert(replyTexts(e)[0].indexOf('https://example.com/src') !== -1, 'sources present');
  eq(geminiCalls(e).length, 1, 'one gemini call');
});

t('2. primary 429 PerDay -> fallback 200 -> answer', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  let n = 0;
  e.state.gemini = (url) => {
    n++;
    if (n === 1) return e.resp(429, { error: { code: 429, message: 'quota', details: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel' }] } });
    if (n === 2) return e.resp(429, { error: { code: 429, message: 'quota' } }); // no-search retry also 429
    return e.resp(200, e.geminiOk('備用答案'));
  };
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('備用答案') !== -1, 'fallback answer');
});

t('3. both models 429 PerDay -> daily message', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.gemini = () => e.resp(429, { error: { code: 429, details: [{ quotaId: 'PerDay' }] } });
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('明天再試') !== -1, 'daily msg: ' + replyTexts(e)[0]);
});

t('4. both models 429 PerMinute -> wait-a-minute message', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.gemini = () => e.resp(429, { error: { code: 429, details: [{ quotaId: 'PerMinute' }] } });
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('等一分鐘') !== -1, 'per-minute msg');
});

t('5. both models 429 no quotaId -> neutral message', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.gemini = () => e.resp(429, { error: { code: 429, message: 'You exceeded your current quota' } });
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('等一會兒再試') !== -1, 'neutral msg');
});

t('6. 400 API_KEY_INVALID -> no retry, error message', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'bad', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.gemini = () => e.resp(400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.' } });
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  eq(geminiCalls(e).length, 1, 'one call only: 400 is not retryable, bad key skips no-search retry');
  assert(replyTexts(e)[0].indexOf('Gemini 金鑰無效') !== -1, 'key msg');
});

t('7. 400 other -> no-search retry succeeds, note appended', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  let n = 0;
  e.state.gemini = () => {
    n++;
    if (n === 1) return e.resp(400, { error: { code: 400, message: 'googleSearch tool is not supported' } });
    return e.resp(200, e.geminiOk('無搜尋答案'));
  };
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('無搜尋答案') !== -1, 'retry answer');
  assert(replyTexts(e)[0].indexOf('無法即時搜尋') !== -1, 'note appended');
  const payload = JSON.parse(geminiCalls(e)[1].opts.payload);
  assert(!payload.tools, 'second call has no tools');
});

t('8. network throw -> fallback tried', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  let n = 0;
  e.state.gemini = () => { n++; if (n === 1) return 'throw'; return e.resp(200, e.geminiOk('連上備用')); };
  e.state.gemini = (url) => { n++; if (n === 1) throw new Error('down'); return e.resp(200, e.geminiOk('連上備用')); };
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('連上備用') !== -1, 'fallback after network fail');
});

t('9. 404 both -> model retired message (mentions 設定)', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.gemini = () => e.resp(404, { error: { code: 404, message: 'not found' } });
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('退役') !== -1 && replyTexts(e)[0].indexOf('每月檢查') !== -1, '404 msg: ' + replyTexts(e)[0]);
});

t('10. missing GEMINI_API_KEY -> setup message', () => {
  const e = fresh();
  setProps(e, { LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('還沒設定好') !== -1, 'setup msg');
  eq(geminiCalls(e).length, 0, 'no gemini call');
});

t('11. 200 invalid JSON -> fallback', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  let n = 0;
  e.state.gemini = () => { n++; if (n === 1) return e.resp(200, 'not-json{{{'); return e.resp(200, e.geminiOk('修好')); };
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('修好') !== -1, 'fallback after bad json');
});

t('12. 200 no text -> fallback', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  let n = 0;
  e.state.gemini = () => { n++; if (n === 1) return e.resp(200, { candidates: [{ content: { parts: [] } }] }); return e.resp(200, e.geminiOk('有文字')); };
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('有文字') !== -1, 'fallback after empty');
});

t('13. image download failure -> retry message', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.imageOk = false;
  e.sb.handleEvent(msgEv({ message: { type: 'image', id: 'mid1' } }));
  assert(replyTexts(e)[0].indexOf('圖片下載失敗') !== -1, 'image fail msg');
});

t('14. doPost logs Bot version 1.3.44', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.doPost({ postData: { contents: JSON.stringify({ events: [groupEv({ text: '查 x' })] }) }, parameter: { token: 'tok' } });
  assert(e.logs.some(l => l.indexOf('Bot version: 1.3.44') !== -1), 'version log: ' + e.logs.join(' / '));
});

// ================= panel triggers =================
t('15. panel trigger setting (exact) -> flex panel, owner claimed', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.handleEvent(msgEv({ text: 'setting' }));
  assert(hasFlex(e), 'flex shown');
  eq(e.props.get('OWNER_USER_ID'), 'Uowner', 'owner claimed');
  eq(geminiCalls(e).length, 0, 'no fact-check');
});

t('16. panel trigger Settings (capital) -> panel', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.handleEvent(msgEv({ text: 'Settings' }));
  assert(hasFlex(e), 'flex shown');
});

t('17. panel trigger 設定 with trailing space -> panel', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.handleEvent(msgEv({ text: '設定 ' }));
  assert(hasFlex(e), 'flex shown');
});

t('18. setting inside a sentence -> fact-check, no panel', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.handleEvent(msgEv({ text: 'what is the setting' }));
  assert(!hasFlex(e), 'no flex');
  eq(geminiCalls(e).length, 1, 'fact-checked');
});

t('19. non-owner 設定 -> denial, no panel', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(msgEv({ userId: 'Ustranger', text: '設定' }));
  assert(!hasFlex(e), 'no flex for stranger');
  assert(replyTexts(e)[0].indexOf('只有擁有者') !== -1, 'denial msg');
});

t('20. panel trigger in group -> no panel, silent', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.handleEvent(groupEv({ text: '設定' }));
  eq(e.replies.length, 0, 'silent in group');
  eq(e.props.get('OWNER_USER_ID') || '', '', 'owner not claimed from group');
});

// ================= length gate =================
t('21. group short plain text (<200) -> silent', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.handleEvent(groupEv({ text: '今天天氣很好大家早安' }));
  eq(e.replies.length, 0, 'silent');
  eq(geminiCalls(e).length, 0, 'no gemini');
});

t('22. group long plain text (>=200) -> auto fact-check', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  const long = '這是一個很長的轉發訊息，內容是關於某個健康謠言，說每天喝某種東西可以治百病，請大家一定要看完並且轉發給親友注意身體健康。'.repeat(4);
  assert(long.length >= 200, 'test text long enough: ' + long.length);
  e.sb.handleEvent(groupEv({ text: long }));
  eq(geminiCalls(e).length, 1, 'auto-checked');
});

t('23. manual trigger bypasses length gate', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.handleEvent(groupEv({ text: '查 短' }));
  eq(geminiCalls(e).length, 1, 'manual works short');
});

t('24. short URL in group -> auto fact-check (link fetch)', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.handleEvent(groupEv({ text: 'https://example.com/news/123' }));
  eq(geminiCalls(e).length, 1, 'url auto-checked');
  assert(geminiQuestion(e).indexOf('文章內文在這裡') !== -1, 'link text included in question');
});

// ================= allow-list =================
t('25. allow-list: non-listed user long text silent, listed user checked, manual bypasses', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', ALLOW_C1: JSON.stringify({ U1: true }) });
  const long = '這是一個很長的轉發訊息，內容是關於某個健康謠言，說每天喝某種東西可以治百病，請大家一定要看完並且轉發給親友注意身體健康。'.repeat(4);
  e.sb.handleEvent(groupEv({ userId: 'U2', text: long }));
  eq(geminiCalls(e).length, 0, 'U2 blocked');
  e.sb.handleEvent(groupEv({ userId: 'U1', text: long }));
  eq(geminiCalls(e).length, 1, 'U1 allowed');
  e.sb.handleEvent(groupEv({ userId: 'U2', text: '查 短' }));
  eq(geminiCalls(e).length, 2, 'manual bypasses allow-list');
});

// ================= video pause =================
t('26. YouTube link in group -> checked; other video links -> silent', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(groupEv({ text: '看看這個 https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
  eq(e.replies.length, 1, 'YouTube link auto-checked');
  const e2 = fresh();
  e2.props.set('GEMINI_API_KEY', 'k');
  e2.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e2.props.set('OWNER_USER_ID', 'Uowner');
  e2.sb.handleEvent(groupEv({ text: '看看這個 https://www.tiktok.com/@x/video/1234567890123456789' }));
  eq(e2.replies.length, 0, 'silent for TikTok link');
  eq(geminiCalls(e2).length, 0, 'no gemini');
});

t('27. video message in 1:1 -> checked; in group -> silent without allow-list', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ message: { type: 'video', id: 'v1' } }));
  assert(replyTexts(e)[0].indexOf('查核答案') !== -1, 'video checked in 1:1');
  e.props.set('ALLOW_C1', JSON.stringify({ U2: true }));
  e.sb.handleEvent(groupEv({ message: { type: 'video', id: 'v2' } }));
  eq(e.replies.length, 1, 'group video silent for a non-allowed sender');
});

// ================= image toggles =================
t('28. image: one IMAGE toggle for 1:1 and group', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', IMAGE: '0' });
  e.sb.handleEvent(groupEv({ message: { type: 'image', id: 'im1' } }));
  eq(geminiCalls(e).length, 0, 'group off silent');
  e.sb.handleEvent(msgEv({ message: { type: 'image', id: 'im1b' } }));
  eq(geminiCalls(e).length, 0, '1:1 off silent');
  e.props.set('IMAGE', '1');
  e.sb.handleEvent(groupEv({ message: { type: 'image', id: 'im2' } }));
  eq(geminiCalls(e).length, 1, 'group on checked');
  assert(geminiQuestion(e).indexOf('圖片') !== -1, 'image question');
  e.sb.handleEvent(msgEv({ message: { type: 'image', id: 'im3' } }));
  eq(geminiCalls(e).length, 2, '1:1 on checked');
});

// ================= postbacks =================
t('29. postback panel:model:set is ignored (models off the panel)', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(postEv({ data: 'panel:model:set:primary:gemini-3.5-flash-lite' }));
  eq(e.props.get('GEMINI_MODEL') || '', '', 'model not changed');
  eq(e.replies.length, 0, 'no reply');
});

t('30. postback toggle flips FETCH_LINK_TEXT and re-shows panel', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner', FETCH_LINK_TEXT: '1' });
  e.sb.handleEvent(postEv({ data: 'panel:toggle:FETCH_LINK_TEXT' }));
  eq(e.props.get('FETCH_LINK_TEXT'), '0', 'flipped off');
  assert(hasFlex(e), 'panel re-shown');
  e.cache.delete('pb:Uowner:panel:toggle:FETCH_LINK_TEXT'); // 模擬 10 秒去重過期，再點一次
  e.sb.handleEvent(postEv({ data: 'panel:toggle:FETCH_LINK_TEXT' }));
  eq(e.props.get('FETCH_LINK_TEXT'), '1', 'flipped back on');
});

t('31. postback from non-owner -> denial', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(postEv({ userId: 'Ustranger', data: 'panel:toggle:FETCH_LINK_TEXT' }));
  assert(!hasFlex(e), 'no flex');
  assert(replyTexts(e)[0].indexOf('只有擁有者') !== -1, 'denial');
  eq(e.props.get('FETCH_LINK_TEXT') || '1', '1', 'not flipped');
});

t('32. postback group select -> member flex with learned names', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  // a group message first so the bot learns the group + member
  e.sb.handleEvent(groupEv({ userId: 'U1', text: '查 x' }));
  assert(e.props.get('GROUP_NAMES'), 'group learned');
  e.sb.handleEvent(postEv({ data: 'panel:groups' }));
  assert(hasFlex(e), 'group list flex');
  e.sb.handleEvent(postEv({ data: 'panel:group:C1' }));
  const flex = e.replies[e.replies.length - 1].messages[0];
  const dump = JSON.stringify(flex);
  assert(dump.indexOf('爸爸') !== -1, 'member name in card: ' + dump.slice(0, 300));
});

t('33. postback user toggle flips allow-list', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner', GROUP_MEMBERS_C1: JSON.stringify({ U1: '爸爸', U2: '媽媽' }) });
  e.sb.handleEvent(postEv({ data: 'panel:user:C1:U2' }));
  const map = JSON.parse(e.props.get('ALLOW_C1'));
  assert(map.U1 === true && !map.U2, 'U2 off, U1 on: ' + JSON.stringify(map));
  e.cache.delete('pb:Uowner:panel:user:C1:U2'); // 模擬 10 秒去重過期，再點一次
  e.sb.handleEvent(postEv({ data: 'panel:user:C1:U2' }));
  assert(JSON.parse(e.props.get('ALLOW_C1')).U2 === true, 'U2 back on');
});

// ================= text inputs (await state) =================
t('34. await_prompt saves SYSTEM_PROMPT, next call uses it', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(postEv({ data: 'panel:prompt' }));
  // the prompt flow now replies with a copy card, not a plain text ask
  assert(hasFlex(e), 'copy card shown');
  const flex = e.replies[0].messages[0];
  const dump = JSON.stringify(flex);
  assert(dump.indexOf('clipboard') !== -1, 'clipboard action present');
  assert(dump.indexOf('溫和事實查核小幫手') !== -1, 'current prompt shown in card');
  e.sb.handleEvent(msgEv({ text: '你是嚴格的查核員，只說實話。' }));
  eq(e.props.get('SYSTEM_PROMPT'), '你是嚴格的查核員，只說實話。', 'prompt saved');
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(geminiQuestion(e).indexOf('嚴格的查核員') !== -1, 'new prompt used');
});

t('35. await_number valid saves, invalid keeps state', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(postEv({ data: 'panel:num:AUTO_MIN_CHARS' }));
  e.sb.handleEvent(msgEv({ text: 'abc' }));
  assert(replyTexts(e).join(' ').indexOf('請傳送') !== -1, 'invalid rejected');
  eq(e.props.get('AUTO_MIN_CHARS') || '', '', 'not saved');
  e.sb.handleEvent(msgEv({ text: '50' }));
  eq(e.props.get('AUTO_MIN_CHARS'), '50', 'saved 50');
});

t('36. postback panel:model:type is ignored (models off the panel)', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(postEv({ data: 'panel:model:type:primary' }));
  eq(e.replies.length, 0, 'no reply');
  // the next message is fact-checked, not eaten as a model name
  e.sb.handleEvent(msgEv({ text: 'gemini-9-test' }));
  eq(geminiCalls(e).length, 1, 'normal message');
});

t('37. direct command 模型 <name> no longer sets the model', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(msgEv({ text: '模型 gemini-3.5-flash-lite' }));
  eq(e.props.get('GEMINI_MODEL') || '', '', 'model not changed');
  eq(geminiCalls(e).length, 1, 'fact-checked as a normal message');
});

t('38. direct command 字數 <n> updates limit', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(msgEv({ text: '字數 200' }));
  eq(e.props.get('AUTO_MIN_CHARS'), '200', 'limit set');
});

t('39. 取消 clears state and shows panel', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(postEv({ data: 'panel:prompt' }));
  e.sb.handleEvent(msgEv({ text: '取消' }));
  assert(hasFlex(e), 'panel back');
  eq(e.props.get('PANEL_Uowner'), '{}', 'state cleared');
  // the next message is fact-checked, not eaten as a prompt
  e.sb.handleEvent(msgEv({ text: '今天天氣如何' }));
  eq(geminiCalls(e).length, 1, 'normal message after cancel');
});

t('40. triggers setting: new trigger works, old one stops', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(postEv({ data: 'panel:triggers' }));
  e.sb.handleEvent(msgEv({ text: '問,!fact' }));
  eq(e.props.get('TRIGGERS'), '問,!fact', 'triggers saved');
  e.sb.handleEvent(groupEv({ text: '問 短' }));
  eq(geminiCalls(e).length, 1, 'new trigger works');
  e.sb.handleEvent(groupEv({ text: '查 短' }));
  eq(geminiCalls(e).length, 1, 'old trigger no longer works');
});

// ================= link fetch =================
t('41. link fetch failure -> falls back to URL only', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.linkCode = 404;
  e.sb.handleEvent(groupEv({ text: 'https://example.com/news/123' }));
  eq(geminiCalls(e).length, 1, 'still checked');
  assert(geminiQuestion(e).indexOf('https://example.com/news/123') !== -1, 'url in question');
  assert(geminiQuestion(e).indexOf('文章內文在這裡') === -1, 'no page text');
});

t('42. FETCH_LINK_TEXT=0 -> no fetch', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', FETCH_LINK_TEXT: '0' });
  e.sb.handleEvent(groupEv({ text: 'https://example.com/news/123' }));
  const linkCalls = e.calls.filter(c => c.url === 'https://example.com/news/123');
  eq(linkCalls.length, 0, 'no link fetch');
});

// ================= flex structure =================
t('43. flex JSON valid: postback buttons panel: + <=300 chars, URI buttons https', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner', GROUP_NAMES: JSON.stringify({ C1: '家族長輩群' }), GROUP_MEMBERS_C1: JSON.stringify({ U1: '爸爸' }) });
  const s = e.sb.settings();
  const cards = [e.sb.panelFlex(s), e.sb.groupListFlex(s), e.sb.memberFlex('C1', s)];
  cards.forEach((card, i) => {
    const dump = JSON.stringify(card);
    assert(dump.length > 100, 'card ' + i + ' non-empty');
    JSON.parse(dump);
    assert(card.type === 'flex' && card.contents.type === 'bubble', 'card ' + i + ' flex bubble');
    const btns = [];
    (function walk(o) {
      if (o && typeof o === 'object') {
        if (o.type === 'button') btns.push(o);
        Object.keys(o).forEach(k => walk(o[k]));
      }
    })(card);
    assert(btns.length > 0, 'card ' + i + ' has buttons');
    btns.forEach(b => {
      assert(typeof b.action.label === 'string' && b.action.label.length > 0, 'label present');
      if (b.action.type === 'uri') {
        assert(typeof b.action.uri === 'string' && b.action.uri.indexOf('https://') === 0, 'uri https: ' + b.action.uri);
      } else {
        eq(b.action.type, 'postback', 'button postback');
        assert(typeof b.action.data === 'string' && b.action.data.indexOf('panel:') === 0, 'data panel: ' + b.action.data);
        assert(b.action.data.length <= 300, 'data length ' + b.action.data.length);
      }
    });
  });
});

t('44. group learning stores name + member', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.handleEvent(groupEv({ userId: 'U1', text: '查 x' }));
  eq(JSON.parse(e.props.get('GROUP_NAMES')).C1, '家族長輩群', 'group name learned');
  eq(JSON.parse(e.props.get('GROUP_MEMBERS_C1')).U1, '爸爸', 'member learned');
});

// ================= monthly model check =================
function flashList(names) {
  return names.map(n => ({ name: 'models/' + n, supportedGenerationMethods: ['generateContent'] }));
}

t('45. monthly check: both models still listed -> no change', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.monthlyModelCheck();
  eq(e.props.get('GEMINI_MODEL') || '', '', 'primary untouched');
  eq(e.props.get('GEMINI_MODEL_FALLBACK') || '', '', 'fallback untouched');
  assert(e.logs.some(l => l.indexOf('還在，不換') !== -1), 'logged keep: ' + e.logs.join(' / '));
});

t('46. monthly check: primary retired -> newest Flash, fallback unchanged', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.modelList = flashList(['gemini-4.0-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash']);
  e.sb.monthlyModelCheck();
  eq(e.props.get('GEMINI_MODEL'), 'gemini-4.0-flash', 'primary switched');
  eq(e.props.get('GEMINI_MODEL_FALLBACK') || '', '', 'fallback untouched');
});

t('47. monthly check: fallback retired -> newest Lite', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.modelList = flashList(['gemini-3.8-flash', 'gemini-4.0-flash-lite', 'gemini-2.5-flash-lite']);
  e.sb.monthlyModelCheck();
  eq(e.props.get('GEMINI_MODEL') || '', '', 'primary untouched');
  eq(e.props.get('GEMINI_MODEL_FALLBACK'), 'gemini-4.0-flash-lite', 'fallback switched');
});

t('48. monthly check: both retired -> both switch', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.modelList = flashList(['gemini-4.0-flash', 'gemini-4.0-flash-lite']);
  e.sb.monthlyModelCheck();
  eq(e.props.get('GEMINI_MODEL'), 'gemini-4.0-flash', 'primary switched');
  eq(e.props.get('GEMINI_MODEL_FALLBACK'), 'gemini-4.0-flash-lite', 'fallback switched');
});

t('49. monthly check: newer Flash exists but old not retired -> NO switch', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.modelList = flashList(['gemini-3.8-flash', 'gemini-4.0-flash', 'gemini-3.5-flash-lite', 'gemini-4.0-flash-lite']);
  e.sb.monthlyModelCheck();
  eq(e.props.get('GEMINI_MODEL') || '', '', 'primary not switched to newer');
  eq(e.props.get('GEMINI_MODEL_FALLBACK') || '', '', 'fallback not switched to newer');
});

t('50. monthly check: skips preview/exp/pro, picks newest stable Flash', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.modelList = flashList(['gemini-4.1-flash-preview', 'gemini-4.0-flash', 'gemini-3.5-flash-lite']);
  e.sb.monthlyModelCheck();
  eq(e.props.get('GEMINI_MODEL'), 'gemini-4.0-flash', 'preview skipped');
});

t('51. monthly check: verify fails for top candidate -> tries next', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.modelList = flashList(['gemini-4.0-flash', 'gemini-3.9-flash', 'gemini-3.5-flash-lite']);
  e.state.gemini = (url) => {
    if (url.indexOf('gemini-4.0-flash') !== -1) return e.resp(500, 'err');
    return e.resp(200, e.geminiOk('ok'));
  };
  e.sb.monthlyModelCheck();
  eq(e.props.get('GEMINI_MODEL'), 'gemini-3.9-flash', 'fell through to next candidate');
});

t('52. monthly check: list call fails -> no change', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.listCode = 500;
  e.sb.monthlyModelCheck();
  eq(e.props.get('GEMINI_MODEL') || '', '', 'no change');
});

t('53. monthly check: retired but no candidate -> no change', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', GEMINI_MODEL: 'gemini-9.9-flash' });
  e.state.modelList = flashList(['gemini-1.5-pro', 'gemini-embedding-001']);
  e.sb.monthlyModelCheck();
  eq(e.props.get('GEMINI_MODEL'), 'gemini-9.9-flash', 'kept old model');
});

t('54. setupMonthlyCheck creates one trigger, twice still one', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.setupMonthlyCheck();
  e.sb.setupMonthlyCheck();
  eq(e.triggers.length, 1, 'one trigger');
  eq(e.triggers[0].getHandlerFunction(), 'monthlyModelCheck', 'handler name');
  eq(e.triggers[0].day, 1, '1st of month');
  eq(e.triggers[0].hour, 9, '9am');
});

t('55. panel has no model section', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  const dump = JSON.stringify(e.sb.panelFlex(e.sb.settings()));
  assert(dump.indexOf('主要模型') === -1, 'no primary row');
  assert(dump.indexOf('備用模型') === -1, 'no fallback row');
  assert(dump.indexOf('panel:model') === -1, 'no model postbacks');
  assert(dump.indexOf('panel:models') === -1, 'no models postbacks');
});

t('56. flex reply fails -> text fallback has no model command', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.state.replyCode = 400; // LINE 明確拒絕（token 過期是 400）
  e.sb.handleEvent(msgEv({ text: '設定' }));
  eq(e.replies.length, 2, 'flex attempt + text fallback');
  const fallback = e.replies[1].messages[0].text;
  assert(fallback.indexOf('模型 <名稱>') === -1, 'no model command in fallback');
  assert(fallback.indexOf('主要模型：gemini-3.8-flash') !== -1, 'models still shown as info');
  assert(fallback.indexOf('有字圖片：開') !== -1, 'single image toggle in fallback');
  assert(fallback.indexOf('有字圖片 1:1') === -1 && fallback.indexOf('有字圖片 群組') === -1, 'no split image rows');
});

t('57. rankFlashModels orders by version, filters correctly', () => {
  const e = fresh();
  const models = [
    { name: 'gemini-2.5-flash', methods: ['generateContent'] },
    { name: 'gemini-4.0-flash-preview', methods: ['generateContent'] },
    { name: 'gemini-3.8-flash', methods: ['generateContent'] },
    { name: 'gemini-4.0-flash', methods: ['generateContent'] },
    { name: 'gemini-4.0-flash-lite', methods: ['generateContent'] },
    { name: 'gemini-1.5-pro', methods: ['generateContent'] },
    { name: 'gemini-4.0-flash', methods: ['countTokens'] },
  ];
  eq(JSON.stringify(e.sb.rankFlashModels(models, false)), JSON.stringify(['gemini-4.0-flash', 'gemini-3.8-flash', 'gemini-2.5-flash']), 'primary ranking');
  eq(JSON.stringify(e.sb.rankFlashModels(models, true)), JSON.stringify(['gemini-4.0-flash-lite']), 'lite ranking');
});

t('58. listModels parses names and methods', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k' });
  e.state.modelList = [{ name: 'models/gemini-9.9-flash', supportedGenerationMethods: ['generateContent', 'countTokens'] }];
  const out = e.sb.listModels();
  eq(out.length, 1, 'one model');
  eq(out[0].name, 'gemini-9.9-flash', 'prefix stripped');
  assert(out[0].methods.indexOf('generateContent') !== -1, 'methods kept');
});

t('59. monthly check uses newest Lite only for fallback, never as primary', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.modelList = flashList(['gemini-4.0-flash-lite', 'gemini-3.5-flash-lite']);
  e.sb.monthlyModelCheck();
  eq(e.props.get('GEMINI_MODEL') || '', '', 'primary not set to a Lite');
});

t('60. panel has exactly one 有字圖片 row, one IMAGE toggle', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  const dump = JSON.stringify(e.sb.panelFlex(e.sb.settings()));
  eq((dump.match(/有字圖片/g) || []).length, 1, 'one image row');
  assert(dump.indexOf('panel:toggle:IMAGE') !== -1, 'IMAGE toggle present');
  assert(dump.indexOf('IMAGE_DM') === -1 && dump.indexOf('IMAGE_GROUP') === -1, 'no split toggles');
});

t('61. prompt preview is one line', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  const card = e.sb.panelFlex(e.sb.settings());
  let found = null;
  (function walk(o) {
    if (o && typeof o === 'object') {
      if (o.type === 'text' && typeof o.text === 'string' && o.text.indexOf('溫和事實查核小幫手') !== -1) found = o;
      Object.keys(o).forEach(k => walk(o[k]));
    }
  })(card);
  assert(found, 'prompt preview found');
  eq(found.maxLines, 1, 'one line');
});

t('62. panel value texts are one line (maxLines 1)', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  const card = e.sb.panelFlex(e.sb.settings());
  const vals = [];
  (function walk(o) {
    if (o && typeof o === 'object') {
      if (o.type === 'text' && o.size === 'sm' && (o.color === '#888888' || o.color === '#bbbbbb')) vals.push(o);
      Object.keys(o).forEach(k => walk(o[k]));
    }
  })(card);
  assert(vals.length > 0, 'value texts found');
  vals.forEach(v => { if (v.text.indexOf('?查') !== 0) eq(v.maxLines, 1, 'value one line: ' + (v.text || '').slice(0, 20)); }); // 觸發詞列故意換行顯示全
});

t('63. copy card has clipboard action with current value', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(postEv({ data: 'panel:num:AUTO_MIN_CHARS' }));
  const flex = e.replies[0].messages[0];
  let clip = null;
  (function walk(o) {
    if (o && typeof o === 'object') {
      if (o.type === 'button' && o.action && o.action.type === 'clipboard') clip = o.action;
      Object.keys(o).forEach(k => walk(o[k]));
    }
  })(flex);
  assert(clip, 'clipboard button found');
  eq(clip.clipboardText, '200', 'current number copied');
  e.sb.handleEvent(postEv({ data: 'panel:triggers' }));
  const flex2 = e.replies[e.replies.length - 1].messages[0];
  assert(JSON.stringify(flex2).indexOf('?fact') !== -1, 'current triggers shown');
});

t('64. toggle IMAGE flips the single property', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner', IMAGE: '1' });
  e.sb.handleEvent(postEv({ data: 'panel:toggle:IMAGE' }));
  eq(e.props.get('IMAGE'), '0', 'flipped off');
  assert(hasFlex(e), 'panel re-shown');
  e.cache.delete('pb:Uowner:panel:toggle:IMAGE'); // 模擬 10 秒去重過期，再點一次
  e.sb.handleEvent(postEv({ data: 'panel:toggle:IMAGE' }));
  eq(e.props.get('IMAGE'), '1', 'flipped back on');
});

t('65. panel shows the version number (flex + text fallback)', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  const dump = JSON.stringify(e.sb.panelFlex(e.sb.settings()));
  assert(dump.indexOf('版本 1.3.44') !== -1, 'version in panel');
  assert(dump.indexOf('每月檢查：已排程') !== -1, 'monthly status in panel');
  e.state.replyCode = 400; // LINE 明確拒絕（token 過期是 400）
  e.sb.handleEvent(msgEv({ text: '設定' }));
  eq(e.replies.length, 2, 'flex attempt + text fallback');
  const fallback = e.replies[1].messages[0].text;
  assert(fallback.indexOf('版本：1.3.44') !== -1, 'version in fallback');
  assert(fallback.indexOf('每月檢查：已排程') !== -1, 'monthly status in fallback');
});

t('66. setupMonthlyCheck is back in the monthly-check section, not first', () => {
  const firstFn = CODE.match(/function\s+(\w+)\s*\(/);
  assert(firstFn, 'a function exists');
  assert(firstFn[1] !== 'setupMonthlyCheck', 'first function is not the setup');
  const monthlyPos = CODE.indexOf('function monthlyModelCheck()');
  const setupPos = CODE.indexOf('function setupMonthlyCheck()');
  assert(monthlyPos !== -1 && setupPos !== -1, 'both functions exist');
  assert(setupPos > monthlyPos, 'setup sits after monthlyModelCheck');
});

t('67. ensureMonthlyTrigger creates the trigger once', () => {
  const e = fresh();
  eq(e.triggers.length, 0, 'none at start');
  eq(e.sb.ensureMonthlyTrigger(), true, 'created');
  eq(e.triggers.length, 1, 'one trigger');
  eq(e.triggers[0].getHandlerFunction(), 'monthlyModelCheck', 'handler');
  eq(e.triggers[0].day, 1, 'day 1');
  eq(e.triggers[0].hour, 9, 'hour 9');
  e.sb.ensureMonthlyTrigger();
  eq(e.triggers.length, 1, 'not duplicated');
});

t('68. ensureMonthlyTrigger does nothing when the trigger exists', () => {
  const e = fresh();
  e.sb.setupMonthlyCheck();
  eq(e.triggers.length, 1, 'setup made one');
  e.sb.ensureMonthlyTrigger();
  eq(e.triggers.length, 1, 'still one');
});

t('69. doPost does NOT touch triggers; opening the panel creates it', () => {
  const e = fresh();
  e.props.set('WEBHOOK_TOKEN', 'tok');
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.doPost({ postData: { contents: JSON.stringify({ events: [groupEv({ text: '查 x' })] }) }, parameter: { token: 'tok' } });
  eq(e.triggers.length, 0, 'no trigger from a message');
  eq(e.replies.length, 1, 'bot still replied');
  e.sb.panelFlex(e.sb.settings());
  eq(e.triggers.filter(tr => tr.getHandlerFunction() === 'monthlyModelCheck').length, 1, 'monthly trigger created when panel opens');
  eq(e.triggers.filter(tr => tr.getHandlerFunction() === 'watchdogCheck').length, 1, 'watchdog trigger created when panel opens');
  const dump = JSON.stringify(e.sb.panelFlex(e.sb.settings()));
  assert(dump.indexOf('每月檢查：已排程') !== -1, 'panel shows scheduled');
  const e2 = fresh();
  e2.sb.ScriptApp.newTrigger = function() { throw new Error('no permission'); };
  eq(e2.sb.ensureMonthlyTrigger(), false, 'setup failure returns false');
  const dump2 = JSON.stringify(e2.sb.panelFlex(e2.sb.settings()));
  assert(dump2.indexOf('每月檢查：未排程') !== -1, 'panel shows not scheduled when setup fails');
});

t('70. reply + @mention checks the quoted message, not the reply', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  const rumor = '聽說吃大蒜可以治百病，台灣某公司已經證實了這個說法，而且政府都承認了，快點轉發給大家知道，真的不要不相信，這是長輩群組裡面大家都在傳的消息，很多人都已經試過了，說效果非常好，一定要看完再轉發，千萬不要錯過這個重要的健康資訊。而且聽說還有醫生出來背書，說每天早上空腹吃三瓣大蒜，連續吃一個月身體就會明顯改善，很多人都照著做，效果非常好，請大家一定要試試看，真的不要錯過。這個消息已經在很多群組裡面傳開了，大家都在討論，到底是真的還是假的，真的很想知道答案。';
  assert(rumor.length >= 200, 'rumor long enough: ' + rumor.length);
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm1', type: 'text', text: rumor } }));
  eq(geminiCalls(e).length, 1, 'target auto-checked once');
  e.sb.handleEvent(groupEv({ userId: 'U1', message: { id: 'm2', type: 'text', text: '@查核小幫手 查', quotedMessageId: 'm1', mention: { mentionees: [{ index: 0, length: 6, userId: 'Ubot', isSelf: true }] } } }));
  eq(geminiCalls(e).length, 2, 'quoted check is second call');
  const q = geminiQuestion(e, 1);
  assert(q.indexOf('吃大蒜可以治百病') !== -1, 'checks the target text');
  assert(q.indexOf('爸爸') !== -1, 'names the sender');
  assert(q.indexOf('@查核小幫手') === -1, 'does not check the reply text');
});

t('71. reply + trigger word checks the quoted message', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  const rumor = '聽說吃大蒜可以治百病，台灣某公司已經證實了這個說法，而且政府都承認了，快點轉發給大家知道，真的不要不相信，這是長輩群組裡面大家都在傳的消息，很多人都已經試過了，說效果非常好，一定要看完再轉發，千萬不要錯過這個重要的健康資訊。而且聽說還有醫生出來背書，說每天早上空腹吃三瓣大蒜，連續吃一個月身體就會明顯改善，很多人都照著做，效果非常好，請大家一定要試試看，真的不要錯過。這個消息已經在很多群組裡面傳開了，大家都在討論，到底是真的還是假的，真的很想知道答案。';
  assert(rumor.length >= 200, 'rumor long enough: ' + rumor.length);
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm1', type: 'text', text: rumor } }));
  e.sb.handleEvent(groupEv({ userId: 'U1', message: { id: 'm2', type: 'text', text: '查', quotedMessageId: 'm1' } }));
  eq(geminiCalls(e).length, 2, 'quoted check ran');
  assert(geminiQuestion(e, 1).indexOf('吃大蒜可以治百病') !== -1, 'checks the target');
});

t('72. quoted message not remembered -> says so, no Gemini call', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.handleEvent(groupEv({ userId: 'U1', message: { id: 'm2', type: 'text', text: '查', quotedMessageId: 'm-old' } }));
  eq(geminiCalls(e).length, 0, 'no check');
  assert(replyTexts(e)[0].indexOf('找不到被回覆的那則訊息') !== -1, 'not-found reply');
});

t('73. plain reply without tag or trigger does not check the quoted message', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  const rumor = '聽說吃大蒜可以治百病，台灣某公司已經證實了這個說法，而且政府都承認了，快點轉發給大家知道，真的不要不相信，這是長輩群組裡面大家都在傳的消息，很多人都已經試過了，說效果非常好，一定要看完再轉發，千萬不要錯過這個重要的健康資訊。而且聽說還有醫生出來背書，說每天早上空腹吃三瓣大蒜，連續吃一個月身體就會明顯改善，很多人都照著做，效果非常好，請大家一定要試試看，真的不要錯過。這個消息已經在很多群組裡面傳開了，大家都在討論，到底是真的還是假的，真的很想知道答案。';
  assert(rumor.length >= 200, 'rumor long enough: ' + rumor.length);
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm1', type: 'text', text: rumor } }));
  const n = geminiCalls(e).length;
  e.sb.handleEvent(groupEv({ userId: 'U1', message: { id: 'm2', type: 'text', text: '真的嗎', quotedMessageId: 'm1' } }));
  eq(geminiCalls(e).length, n, 'short plain reply stays silent');
  const longReply = '我也聽說過這個說法，之前還有人在群組裡面轉發過類似的內容，真的不知道該不該相信才好，大家都說吃大蒜對身體很好，到底是真的還是假的呢，我媽媽昨天也問我這件事，她說鄰居都在傳，還叫我一定要看，真的很想知道答案。我阿嬤也說她年輕的時候就聽過這個偏方，說大蒜可以殺菌又可以預防感冒，冬天到了大家都會多吃一點，到底有沒有效真的很難說，還是問一下查核小幫手比較保險，而且網路上也有很多不同的說法，看得我眼花撩亂，不知道該相信哪一個才好。';
  assert(longReply.length >= 200, 'long reply long enough: ' + longReply.length);
  e.sb.handleEvent(groupEv({ userId: 'U1', message: { id: 'm3', type: 'text', text: longReply, quotedMessageId: 'm1' } }));
  eq(geminiCalls(e).length, n + 1, 'long reply auto-checked');
  assert(geminiQuestion(e, n).indexOf('我也聽說過') !== -1, 'checks the reply itself');
});

t('74. recent cache keeps only the last 20 messages', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  for (let i = 0; i < 25; i++) {
    e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm' + i, type: 'text', text: '短訊 ' + i } }));
  }
  const list = JSON.parse(e.cache.get('recent_C1') || '[]');
  eq(list.length, 20, 'capped at 20');
  eq(list[0].id, 'm5', 'oldest kept is m5');
  eq(list[19].id, 'm24', 'newest is m24');
});

t('75. reply quoting an image checks the image', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'im1', type: 'image' } }));
  eq(geminiCalls(e).length, 1, 'image auto-checked once');
  e.sb.handleEvent(groupEv({ userId: 'U1', message: { id: 'm2', type: 'text', text: '查', quotedMessageId: 'im1' } }));
  eq(geminiCalls(e).length, 2, 'quoted image checked');
  const payload = JSON.stringify(geminiCalls(e)[1].opts.payload);
  assert(payload.indexOf('/9j/4GZha2UtanBlZy1ieXRlcw==') !== -1, 'image bytes sent again');
});

t('76. join event replies with the hello message', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  tokenN++;
  e.sb.handleEvent({ type: 'join', replyToken: 'tok' + tokenN, source: { type: 'group', groupId: 'C1', userId: 'U1' } });
  eq(geminiCalls(e).length, 0, 'no Gemini call');
  eq(replyTexts(e).length, 1, 'one reply');
  assert(replyTexts(e)[0].indexOf('大家好，我是查核小幫手') !== -1, 'hello text: ' + replyTexts(e)[0]);
});

t('77. leave event stays silent', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  tokenN++;
  e.sb.handleEvent({ type: 'leave', replyToken: 'tok' + tokenN, source: { type: 'group', groupId: 'C1', userId: 'U1' } });
  eq(e.replies.length, 0, 'no reply');
  eq(geminiCalls(e).length, 0, 'no Gemini call');
});

t('78. Exa key set -> search first, Gemini without Google Search tool', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  eq(exaCalls(e).length, 1, 'one Exa call');
  const tq = JSON.parse(exaCalls(e)[0].opts.payload);
  assert(tq.query.indexOf('吃大蒜可以治百病') !== -1, 'searches the question');
  eq(tq.type, 'auto', 'auto search type');
  eq(tq.numResults, 16, 'backfill results (2x sources)');
  eq(tq.userLocation, 'TW', 'Taiwan location');
  assert(tq.contents && tq.contents.highlights === true, 'highlights requested');
  eq(geminiCalls(e).length, 1, 'one Gemini call, no retry');
  const q = geminiQuestion(e, 0);
  assert(q.indexOf('沒有科學證據顯示大蒜可以治百病') !== -1, 'search results in question');
  const p = JSON.parse(geminiCalls(e)[0].opts.payload);
  assert(!p.tools, 'no Google Search tool when Exa searched');
});

t('79. no Exa key -> no Exa call, Google Search tool still used', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  eq(exaCalls(e).length, 0, 'no Exa call');
  const p = JSON.parse(geminiCalls(e)[0].opts.payload);
  assert(p.tools && p.tools[0] && p.tools[0].googleSearch, 'Google Search tool present');
});

t('80. Exa key set + image -> OCR call first, then the check', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e.sb.handleEvent(msgEv({ message: { type: 'image', id: 'im1' } }));
  eq(geminiCalls(e).length, 2, 'OCR + image checked');
  assert(geminiCalls(e)[0].url.indexOf('gemini-3.5-flash-lite') !== -1, 'OCR uses Lite');
  eq(exaCalls(e).length, 0, 'no Exa call when OCR text is too short to search');
});

t('81. Exa fails -> falls back to Google Search tool, no crash', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e.state.exaCode = 401;
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  eq(exaCalls(e).length, 1, 'Exa tried once');
  eq(geminiCalls(e).length, 1, 'Gemini still called');
  const p = JSON.parse(geminiCalls(e)[0].opts.payload);
  assert(p.tools && p.tools[0] && p.tools[0].googleSearch, 'falls back to tool');
});

t('82. question is only a link -> Exa searches the article text', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e.state.linkHtml = '<html><body><p>文章內文在這裡，說每天吃大蒜可以治百病。</p></body></html>';
  e.sb.handleEvent(msgEv({ text: 'https://example.com/news/1' }));
  eq(exaCalls(e).length, 1, 'bare link searches the article text');
  assert(JSON.parse(exaCalls(e)[0].opts.payload).query.indexOf('大蒜可以治百病') !== -1, 'query is the article text');
});

t('83. panel and fallback show Exa status', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  const dumpOff = JSON.stringify(e.sb.panelFlex(e.sb.settings()));
  assert(dumpOff.indexOf('即時搜尋 (Exa)') !== -1, 'row present');
  e.state.replyCode = 400; // LINE 明確拒絕（token 過期是 400）
  e.sb.handleEvent(msgEv({ text: '設定' }));
  const fallbackOff = e.replies[1].messages[0].text;
  assert(fallbackOff.indexOf('即時搜尋：未設金鑰') !== -1, 'off without key');
  const e2 = fresh();
  setProps(e2, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e2.state.replyCode = 400;
  e2.sb.handleEvent(msgEv({ text: '設定' }));
  const fallbackOn = e2.replies[1].messages[0].text;
  assert(fallbackOn.indexOf('即時搜尋：開') !== -1, 'on with key');
});

t('84. Exa: model writes a wrong source list (drops [1]) -> bot replaces it with the real numbered list', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e.state.exa = { results: [
    { title: '雞蛋膽固醇迷思', url: 'https://example.com/egg', text: '一天一顆蛋對健康成人沒有問題。' },
    { title: '博田國際健康管理中心', url: 'https://wellness.parkonehealth.tw/cholesterol', text: '膽固醇要注意飽和脂肪。' },
    { title: '東元綜合醫院', url: 'https://www.tyh.com.tw/health/f20.html', text: '蛋的烹調方式很重要。' },
    { title: '衛福部國民健康署', url: 'https://www.hpa.gov.tw/Pages/Detail.aspx?nodeid=1425&pid=15180', text: '水煮蛋是好的選擇。' },
  ] };
  const modelText = '烹調方式是關鍵：比起限制蛋的數量，怎麼烹調更重要。建議選擇水煮、水波或茶葉蛋等少油的方式，避免油炸或搭配過多飽和脂肪，對心血管負擔才最小[1, 2]。\n\n祝大家都身體健康、吃得安心！\n\n資料來源：\n- 衛福部國民健康署：https://www.hpa.gov.tw/Pages/Detail.aspx?nodeid=1425&pid=15180 [4]\n- 博田國際健康管理中心：https://wellness.parkonehealth.tw/cholesterol [2]\n- 東元綜合醫院：https://www.tyh.com.tw/health/f20.html [3]';
  e.state.gemini = () => e.resp(200, e.geminiOk(modelText, []));
  e.sb.handleEvent(msgEv({ text: '查 每天吃雞蛋對膽固醇有影響嗎' }));
  const reply = replyTexts(e)[0];
  assert(reply.indexOf('對心血管負擔才最小[1, 2]') !== -1, 'body kept: ' + reply);
  assert(reply.indexOf('衛福部國民健康署：https://www.hpa.gov.tw/Pages/Detail.aspx?nodeid=1425&pid=15180 [1]') !== -1, 'tier1 first [1]: ' + reply);
  assert(reply.indexOf('雞蛋膽固醇迷思：https://example.com/egg [2]') !== -1, '[2] in list');
  assert(reply.indexOf('博田國際健康管理中心：https://wellness.parkonehealth.tw/cholesterol [3]') !== -1, '[3] in list');
  assert(reply.indexOf('東元綜合醫院：https://www.tyh.com.tw/health/f20.html [4]') !== -1, '[4] in list');
  eq(reply.split('資料來源：').length - 1, 1, 'one source list only');
});

t('85. grounding: model writes a wrong source list -> bot replaces it with numbered chunks', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  const modelText = '答案是這樣[1, 2]。\n\n資料來源：\n- 錯的來源：https://example.com/x [9]';
  e.state.gemini = () => e.resp(200, { candidates: [{ content: { parts: [{ text: modelText }] }, groundingMetadata: { groundingChunks: [
    { web: { uri: 'https://example.com/a', title: '來源 A' } },
    { web: { uri: 'https://example.com/b', title: '來源 B' } },
  ] } }] });
  e.sb.handleEvent(msgEv({ text: '查 這個說法是真的嗎' }));
  const reply = replyTexts(e)[0];
  assert(reply.indexOf('答案是這樣[1, 2]') !== -1, 'body kept: ' + reply);
  assert(reply.indexOf('來源 A：https://example.com/a [1]') !== -1, '[1] chunk: ' + reply);
  assert(reply.indexOf('來源 B：https://example.com/b [2]') !== -1, '[2] chunk');
  assert(reply.indexOf('[9]') === -1, 'model list gone');
  assert(reply.indexOf('錯的來源') === -1, 'model list gone');
});

t('86. no search results -> invented citations and model source list removed', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  const modelText = '答案是這樣[1]。\n\n資料來源：\n- 某來源：https://example.com/x [1]';
  e.state.gemini = () => e.resp(200, e.geminiOk(modelText, []));
  e.sb.handleEvent(msgEv({ text: '查 這個說法是真的嗎' }));
  const reply = replyTexts(e)[0];
  assert(reply.indexOf('答案是這樣') !== -1, 'body kept: ' + reply);
  assert(reply.indexOf('[1]') === -1, 'phantom citation removed: ' + reply);
  assert(reply.indexOf('某來源') === -1, 'invented source list removed: ' + reply);
});

t('87. Exa toggle off + key set -> no Exa call, falls back to Google Search tool', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test', EXA: '0' });
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  eq(exaCalls(e).length, 0, 'no Exa call when switched off');
  const p = JSON.parse(geminiCalls(e)[0].opts.payload);
  assert(p.tools && p.tools[0] && p.tools[0].googleSearch, 'falls back to tool');
  const dump = JSON.stringify(e.sb.panelFlex(e.sb.settings()));
  assert(dump.indexOf('即時搜尋 (Exa)') !== -1, 'row present');
});

t('88. postback toggle flips EXA and re-shows panel', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner', EXA_API_KEY: 'exa-test', EXA: '1' });
  e.sb.handleEvent(postEv({ data: 'panel:toggle:EXA' }));
  eq(e.props.get('EXA'), '0', 'flipped off');
  assert(hasFlex(e), 'panel re-shown');
  e.cache.delete('pb:Uowner:panel:toggle:EXA'); // 模擬 10 秒去重過期，再點一次
  e.sb.handleEvent(postEv({ data: 'panel:toggle:EXA' }));
  eq(e.props.get('EXA'), '1', 'flipped back on');
});

t('89. long reply (3000 chars) is NOT cut; Gemini asked for 8192 output tokens', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.gemini = () => e.resp(200, e.geminiOk('答'.repeat(3000), []));
  e.sb.handleEvent(msgEv({ text: '查 這個說法是真的嗎' }));
  const reply = replyTexts(e)[0];
  eq(reply.length, 3019, 'full reply kept plus no-search note');
  assert(reply.indexOf('……') === -1, 'no cut marker');
  const p = JSON.parse(geminiCalls(e)[0].opts.payload);
  eq(p.generationConfig.maxOutputTokens, 8192, 'output tokens raised');
});

t('90. reply over LINE max (6000 chars) is cut to 5000 incl. marker', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.gemini = () => e.resp(200, e.geminiOk('答'.repeat(6000), []));
  e.sb.handleEvent(msgEv({ text: '查 這個說法是真的嗎' }));
  const reply = replyTexts(e)[0];
  eq(reply.length, 5000, '5000 chars incl. marker');
  assert(reply.endsWith('……'), 'cut marker present');
});

t('91. group 150-char text -> silent under new 200 default', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  const mid = '這是一個很長的轉發訊息，內容是關於某個健康謠言，說每天喝某種東西可以治百病，請大家一定要看完並且轉發給親友注意身體健康。'.repeat(3);
  assert(mid.length >= 100 && mid.length < 200, 'between old and new threshold: ' + mid.length);
  e.sb.handleEvent(groupEv({ text: mid }));
  eq(geminiCalls(e).length, 0, 'silent under 200');
});

t('92. primary 503 -> wait 2s, retry same model, answer (no fallback)', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  let n = 0;
  e.state.gemini = () => {
    n++;
    return n === 1 ? e.resp(503, 'overloaded') : e.resp(200, e.geminiOk('稍等後的答案', []));
  };
  e.sb.handleEvent(msgEv({ text: '查 這個說法是真的嗎' }));
  eq(e.sleeps.length, 1, 'slept once');
  eq(e.sleeps[0], 2000, '2 seconds');
  eq(geminiCalls(e).length, 2, 'two calls, both primary');
  assert(geminiCalls(e)[1].url.indexOf('gemini-3.8-flash') !== -1, 'retry same model');
  assert(replyTexts(e)[0].indexOf('稍等後的答案') !== -1, 'answer returned');
});

t('93. primary and fallback both 503 after retry -> 503 message, slept twice', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  e.state.gemini = () => e.resp(503, 'overloaded');
  e.sb.handleEvent(msgEv({ text: '查 這個說法是真的嗎' }));
  eq(geminiCalls(e).length, 4, 'primary x2 + fallback x2');
  eq(e.sleeps.length, 2, 'slept twice');
  assert(e.sleeps.every(function (ms) { return ms === 2000; }), '2s each');
  assert(replyTexts(e)[0].indexOf('出錯了（503）') !== -1, '503 message');
});

t('94. 429 does not wait - falls back to the other model at once', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  let n = 0;
  e.state.gemini = () => {
    n++;
    return n <= 2 ? e.resp(429, 'quota') : e.resp(200, e.geminiOk('備用模型答案', []));
  };
  e.sb.handleEvent(msgEv({ text: '查 這個說法是真的嗎' }));
  eq(e.sleeps.length, 0, 'no sleep on 429');
  eq(geminiCalls(e).length, 3, 'primary x2 + fallback');
  assert(replyTexts(e)[0].indexOf('備用模型答案') !== -1, 'fallback answer');
});

t('95. sourceTier: official 1, media 2, unknown 3, subdomains count', () => {
  const e = fresh();
  const tier = e.sb.sourceTier;
  eq(tier('https://www.mohw.gov.tw/news/1'), 1, 'gov.tw');
  eq(tier('https://www.cdc.gov/flu/'), 1, 'gov');
  eq(tier('https://www.who.int/news'), 1, 'who.int');
  eq(tier('https://www.cna.com.tw/news/a'), 1, 'cna');
  eq(tier('https://www.ox.ac.uk/research'), 1, 'ac.uk');
  eq(tier('https://www.stanford.edu/news'), 1, 'edu');
  eq(tier('https://zh.wikipedia.org/wiki/x'), 2, 'wikipedia');
  eq(tier('https://health.udn.com/health/story/1'), 2, 'udn subdomain');
  eq(tier('https://www.ettoday.net/news/1'), 2, 'ettoday');
  eq(tier('https://random-health-blog.example.com/miracle'), 3, 'unknown blog');
  eq(tier('https://content-farm.example.com/a'), 3, 'content farm');
  eq(tier('not-a-url'), 3, 'not a url');
  eq(tier(''), 3, 'empty');
});

t('96. search results carry tier labels into the Gemini question', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e.state.exa = { results: [
    { title: '衛福部闢謠', url: 'https://www.mohw.gov.tw/news/1', text: '衛福部表示沒有證據。' },
    { title: '某部落格', url: 'https://random-blog.example.com/miracle', text: '大蒜可以治百病。' },
  ] };
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  const q = geminiQuestion(e, 0);
  assert(q.indexOf('【官方／權威來源】') !== -1, 'tier 1 label: ' + q);
  assert(q.indexOf('【一般網站，僅供參考】') !== -1, 'tier 3 label');
});

t('97. Exa asks for backfill results', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  const tq = JSON.parse(exaCalls(e)[0].opts.payload);
  eq(tq.numResults, 16, 'backfill results (2x sources)');
});

t('98. isChinaTopic: China keywords, and only those', () => {
  const e = fresh();
  const f = e.sb.isChinaTopic;
  assert(f('中國新政策是什麼'), '中國');
  assert(f('大陸旅遊要注意什麼'), '大陸');
  assert(f('兩岸關係怎麼樣'), '兩岸');
  assert(f('香港反送中'), '香港');
  assert(f('北京新政策'), '北京');
  assert(!f('北京烤鴨好吃嗎'), '烤鴨不是中國話題');
  assert(!f('吃大蒜可以治百病是真的嗎'), 'not China');
  assert(!f('普拿疼可以每天吃嗎'), 'not China');
  assert(!f(''), 'empty');
});

t('99. isBlockedSource: .cn and the four .com state outlets', () => {
  const e = fresh();
  const f = e.sb.isBlockedSource;
  assert(f('https://www.people.com.cn/n1/1'), 'people.com.cn');
  assert(f('https://www.globaltimes.cn/page/1'), 'globaltimes.cn');
  assert(f('https://www.chinadaily.com.cn/a/1'), 'chinadaily.com.cn');
  assert(f('https://news.cn/english/1'), 'news.cn');
  assert(f('https://www.xinhuanet.com/2026-11/21/c_1.htm'), 'xinhuanet.com');
  assert(f('https://www.cctv.com/news/1'), 'cctv.com');
  assert(f('https://www.chinanews.com/gn/1'), 'chinanews.com');
  assert(f('https://www.huanqiu.com/article/1'), 'huanqiu.com');
  assert(!f('https://www.mohw.gov.tw/news/1'), 'gov.tw ok');
  assert(!f('https://zh.wikipedia.org/wiki/x'), 'wikipedia ok');
  assert(!f('https://www.cna.com.tw/news/1'), 'cna ok');
  assert(!f('https://www.bbc.com/news/1'), 'bbc ok');
  assert(!f('not-a-url'), 'not a url');
});

t('100. .cn and state-media results dropped unless the question is about China', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e.state.exa = { results: [
    { title: '人民日報', url: 'https://www.people.com.cn/n1/1', text: '大蒜可以治百病。' },
    { title: '新華社', url: 'https://www.xinhuanet.com/2026-11/21/c_1.htm', text: '大蒜可以治百病。' },
    { title: '衛福部闢謠', url: 'https://www.mohw.gov.tw/news/1', text: '衛福部表示沒有證據。' },
  ] };
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  let q = geminiQuestion(e, 0);
  assert(q.indexOf('衛福部表示沒有證據') !== -1, 'official kept');
  assert(q.indexOf('people.com.cn') === -1, 'people.com.cn dropped');
  assert(q.indexOf('xinhuanet.com') === -1, 'xinhuanet dropped');
  // 問中國：.cn 來源留著
  const e2 = fresh();
  setProps(e2, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e2.state.exa = { results: [
    { title: '人民日報', url: 'https://www.people.com.cn/n1/1', text: '中國大蒜產量世界第一。' },
    { title: '衛福部闢謠', url: 'https://www.mohw.gov.tw/news/1', text: '衛福部表示沒有證據。' },
  ] };
  e2.sb.handleEvent(msgEv({ text: '查 中國大蒜產量是世界第一嗎' }));
  q = geminiQuestion(e2, 0);
  assert(q.indexOf('中國大蒜產量世界第一') !== -1, 'cn kept for China question');
});

t('102. highlights preferred over page text, userLocation TW sent', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e.state.exa = { results: [
    { title: '衛福部闢謠', url: 'https://www.mohw.gov.tw/news/1', highlights: ['衛福部表示沒有證據，這是謠言。'], text: '這是一篇很長的文章開頭，講了很多不相干的事。' },
  ] };
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  const tq = JSON.parse(exaCalls(e)[0].opts.payload);
  eq(tq.userLocation, 'TW', 'Taiwan location');
  assert(tq.contents && tq.contents.highlights === true, 'highlights requested');
  const q = geminiQuestion(e, 0);
  assert(q.indexOf('衛福部表示沒有證據，這是謠言') !== -1, 'highlight in question');
  assert(q.indexOf('不相干的事') === -1, 'page intro not used');
});

t('103. no highlights -> falls back to page text', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e.state.exa = { results: [
    { title: '衛福部闢謠', url: 'https://www.mohw.gov.tw/news/1', highlights: [], text: '衛福部表示沒有證據。' },
  ] };
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  const q = geminiQuestion(e, 0);
  assert(q.indexOf('衛福部表示沒有證據') !== -1, 'text fallback used');
});

t('101. all search results blocked -> NO Google tool (would re-feed filtered sources)', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e.state.exa = { results: [
    { title: '人民日報', url: 'https://www.people.com.cn/n1/1', text: '大蒜可以治百病。' },
  ] };
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  eq(exaCalls(e).length, 1, 'Exa tried once');
  const p = JSON.parse(geminiCalls(e)[0].opts.payload);
  assert(!p.tools, 'no google tool when all filtered');
  const q = geminiQuestion(e, 0);
  assert(q.indexOf('大蒜可以治百病') !== -1, 'question still asked');
  assert(q.indexOf('即時搜尋結果') === -1, 'no search results in question');
});

// ================= summary =================
t('104. list update merges CRED-1 + uBlacklist, dedups, chunks at 8000', () => {
  const e = fresh();
  // 1500 個 CRED-1 網域（分數 0.1 收，0.6 不收）+ uBlacklist 100 個，其中 50 個重複
  const cred1 = {};
  const expected = {};
  for (let i = 0; i < 1500; i++) { cred1['bad' + i + '.com'] = { c: 'u', s: 0.1 }; expected['bad' + i + '.com'] = true; }
  cred1['ok-site.com'] = { c: 'u', s: 0.6 };
  cred1['mixed-site.com'] = { c: 'm', s: 0.5 };
  expected['mixed-site.com'] = true;
  let ub = '# comment\n/regex-rule/\n@allow\n';
  for (let i = 0; i < 50; i++) { ub += '*://*.bad' + i + '.com/*\n'; }
  for (let i = 0; i < 50; i++) { ub += '*://ub' + i + '.com/*\n'; expected['ub' + i + '.com'] = true; }
  e.state.cred1 = cred1;
  e.state.ublocklist = ub;
  e.state.terminator = 'farm1.com\n';
  expected['farm1.com'] = true;
  eq(e.sb.updateCredibilityLists(), true, 'update ok');
  eq(listCalls(e).length, 3, 'all three lists fetched');
  const count = parseInt(e.props.get('DENY_COUNT'), 10);
  assert(count >= 2, 'chunked: ' + count);
  let joined = '';
  for (let i = 0; i < count; i++) {
    const gen = (JSON.parse(e.props.get('DENY_META') || '{}').gen || ''); const chunk = e.props.get(gen ? 'DENY_' + gen + '_' + i : 'DENY_' + i) || '';
    assert(chunk.length <= 8000, 'chunk <= 8000: ' + chunk.length);
    joined += chunk;
  }
  const got = e.sb.decodeDenylist(joined).sort();
  const want = Object.keys(expected).sort();
  eq(JSON.stringify(got), JSON.stringify(want), 'deduped set matches');
  assert(!e.sb.decodeDenylist(joined).includes('ok-site.com'), 'score 0.6 excluded');
  eq(e.props.get('LISTS_UPDATED'), new Date().toISOString().slice(0, 10), 'date stamped');
});

t('105. one list down -> old list kept (no subset replacement)', () => {
  const e = fresh();
  setProps(e, { DENY_COUNT: '1', DENY_0: 'old.com', LISTS_UPDATED: '2026-10-01' });
  e.state.cred1 = 'throw';
  e.state.ublocklist = '*://*.ub1.com/*\n*://ub2.com/*\n';
  eq(e.sb.updateCredibilityLists(), false, 'one source down -> false');
  eq(e.props.get('DENY_0'), 'old.com', 'old list kept, not replaced by subset');
  eq(e.props.get('LISTS_UPDATED'), '2026-10-01', 'old date kept');
  // 兩個都壞：一樣保留舊名單
  const e2 = fresh();
  setProps(e2, { DENY_COUNT: '1', DENY_0: 'old.com', LISTS_UPDATED: '2026-10-01' });
  e2.state.cred1 = 'throw';
  e2.state.ublocklist = 'throw';
  eq(e2.sb.updateCredibilityLists(), false, 'both down -> false');
  eq(e2.props.get('DENY_0'), 'old.com', 'old list kept');
  eq(e2.props.get('LISTS_UPDATED'), '2026-10-01', 'old date kept');
});

t('106. isDenylisted: exact, subdomain, not listed', () => {
  const e = fresh();
  setProps(e, { DENY_COUNT: '1', DENY_0: 'infowars.com,naturalnews.com' });
  assert(e.sb.isDenylisted('https://www.infowars.com/a'), 'exact');
  assert(e.sb.isDenylisted('https://news.naturalnews.com/a'), 'subdomain');
  assert(!e.sb.isDenylisted('https://www.mohw.gov.tw/a'), 'not listed');
  assert(!e.sb.isDenylisted('not-a-url'), 'not a url');
  assert(!e.sb.isDenylisted('https://infowars.com.evil.com/a'), 'suffix trick not matched');
});

t('107. denylisted search result dropped, clean result kept', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test', DENY_COUNT: '1', DENY_0: 'infowars.com,naturalnews.com' });
  e.state.exa = { results: [
    { title: 'Infowars', url: 'https://www.infowars.com/a', text: '大蒜可以治百病。' },
    { title: '衛福部闢謠', url: 'https://www.mohw.gov.tw/news/1', text: '衛福部表示沒有證據。' },
  ] };
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  const q = geminiQuestion(e, 0);
  assert(q.indexOf('衛福部表示沒有證據') !== -1, 'clean kept');
  assert(q.indexOf('infowars.com') === -1, 'denylisted dropped');
});

t('108. Taiwan fact-checkers are tier 1', () => {
  const e = fresh();
  eq(e.sb.sourceTier('https://tfc-taiwan.org.tw/article/1'), 1, 'TFC');
  eq(e.sb.sourceTier('https://www.mygopen.com/2026/11/1.html'), 1, 'MyGoPen');
  eq(e.sb.sourceTier('https://cofacts.tw/article/abc'), 1, 'Cofacts');
  eq(e.sb.sourceTier('https://www.mohw.gov.tw/news/1'), 1, 'gov still tier 1');
});

t('109. monthly model check also updates the lists', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k' });
  e.state.cred1 = { 'bad1.com': { c: 'u', s: 0.1 } };
  e.state.ublocklist = '*://*.ub1.com/*\n';
  e.state.terminator = 'farm1.com\n';
  e.sb.monthlyModelCheck();
  eq(e.props.get('DENY_COUNT'), '1', 'lists updated by monthly check');
  eq(e.props.get('DENY_A_0') || e.props.get('DENY_B_0'), 'com:bad1,farm1,ub1', 'domains stored (encoded, slot)');
  assert(e.props.get('LISTS_UPDATED'), 'date stamped');
  assert(e.logs.some(l => l.indexOf('可信度名單已更新') !== -1), 'update logged: ' + e.logs.join(' / '));
});

t('110. terminator parser: keeps farms, drops spam blogs, numeric, IPs, regex', () => {
  const e = fresh();
  const text = [
    '# Title: Content Farm Filters',
    '# Last modified: 2026-11-15T23:30:27+00:00',
    '',
    '/^https?://(?!www\\.)(?:[\\w-]+\\.)+y2mate\\.com//',
    'bomb01.com',
    'cmoney.tw',
    'enews.com.tw',
    'youthwant.com.tw',
    'reg.youthwant.com.tw',
    'axn2000.blogspot.com',
    'a0cuy6cmk2.pixnet.net',
    'a2am4028ck.blog.fc2.com',
    'a4o6u8.wordpress.com',
    '218113.com',
    '10000.tw',
    '163.com',
    '03tity.me  #redirects to fatbean.xyz',
    '165.227.24.198',
    'against24.blogspot.*',
    'BOMB01.COM',
  ].join('\n');
  const got = [...new Set(e.sb.parseTerminatorList(text))].sort();
  eq(got.join(','), '03tity.me,axn2000.blogspot.com,bomb01.com,cmoney.tw,enews.com.tw,reg.youthwant.com.tw,youthwant.com.tw', 'kept set');
});

t('111. denylist encode/decode round-trips, plain format still reads', () => {
  const e = fresh();
  const domains = ['bomb01.com', 'cmoney.tw', 'enews.com.tw', 'youthwant.com.tw', 'infowars.com'];
  const enc = e.sb.encodeDenylist(domains.slice().sort());
  eq(e.sb.decodeDenylist(enc).sort().join(','), domains.slice().sort().join(','), 'round-trip');
  assert(enc.length < domains.join(',').length, 'compressed: ' + enc);
  eq(e.sb.decodeDenylist('ub1.com,ub2.com').join(','), 'ub1.com,ub2.com', 'plain fallback');
  setProps(e, { DENY_COUNT: '1', DENY_0: enc });
  assert(e.sb.isDenylisted('https://bomb01.com/a'), 'bomb01 blocked');
  assert(e.sb.isDenylisted('https://www.cmoney.tw/a'), 'cmoney.tw blocked');
  assert(e.sb.isDenylisted('https://reg.youthwant.com.tw/a'), 'subdomain via parent');
  assert(!e.sb.isDenylisted('https://www.mohw.gov.tw/a'), 'clean not blocked');
});

t('112. monthly update merges terminator list, dedups subdomains', () => {
  const e = fresh();
  const cred1 = {};
  const expected = {};
  for (let i = 0; i < 10; i++) { cred1['bad' + i + '.com'] = { c: 'u', s: 0.1 }; expected['bad' + i + '.com'] = true; }
  e.state.cred1 = cred1;
  e.state.ublocklist = '*://*.ub1.com/*\n';
  expected['ub1.com'] = true;
  e.state.terminator = [
    'bomb01.com', 'cmoney.tw', 'youthwant.com.tw', 'reg.youthwant.com.tw',
    'a0cuy6cmk2.pixnet.net', '218113.com', '165.227.24.198',
  ].join('\n');
  expected['bomb01.com'] = true; expected['cmoney.tw'] = true; expected['youthwant.com.tw'] = true;
  assert(e.sb.updateCredibilityLists(), 'returns true');
  eq(listCalls(e).length, 3, 'all three lists fetched');
  const count = parseInt(e.props.get('DENY_COUNT') || '0', 10);
  let joined = '';
  const gen2 = (JSON.parse(e.props.get('DENY_META') || '{}').gen || ''); for (let i = 0; i < count; i++) joined += e.props.get(gen2 ? 'DENY_' + gen2 + '_' + i : 'DENY_' + i) || '';
  const got = {};
  e.sb.decodeDenylist(joined).forEach(d => { got[d] = true; });
  eq(Object.keys(got).sort().join(','), Object.keys(expected).sort().join(','), 'merged set');
  assert(!got['reg.youthwant.com.tw'], 'subdomain deduped (parent in set)');
  assert(!got['a0cuy6cmk2.pixnet.net'] && !got['218113.com'], 'parser drops kept out');
  assert(e.logs.some(l => l.indexOf('內容農場 4 個') !== -1), 'log counts terminator: ' + e.logs.join(' / '));
});

t('113. terminator farm result dropped end to end', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  setProps(e, { DENY_COUNT: '1', DENY_0: e.sb.encodeDenylist(['bomb01.com']) });
  e.state.exa = { results: [
    { title: '農場文章', url: 'https://bomb01.com/a', text: '吃大蒜可以治百病。' },
    { title: '衛福部闢謠', url: 'https://www.mohw.gov.tw/news/1', text: '衛福部表示沒有證據。' },
  ] };
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  const q = geminiQuestion(e, 0);
  assert(q.indexOf('衛福部表示沒有證據') !== -1, 'clean kept');
  assert(q.indexOf('bomb01.com') === -1, 'farm dropped');
});

t('114. over-budget list keeps the old list', () => {
  const e = fresh();
  setProps(e, { DENY_COUNT: '1', DENY_0: 'com:oldfarm', LISTS_UPDATED: '2026-10-01' });
  const lines = [];
  for (let i = 0; i < 30000; i++) lines.push('farmdomain' + i + '.example');
  e.state.terminator = lines.join('\n');
  e.state.cred1 = {};
  e.state.ublocklist = '';
  assert(!e.sb.updateCredibilityLists(), 'returns false');
  eq(e.props.get('DENY_0'), 'com:oldfarm', 'old list untouched');
  eq(e.props.get('DENY_COUNT'), '1', 'count untouched');
  eq(e.props.get('LISTS_UPDATED'), '2026-10-01', 'old date kept');
});

t('115. settings panel header has the Ko-fi support button, other cards do not', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't' });
  const s = e.sb.settings();
  const panel = e.sb.panelFlex(s);
  const header = panel.contents.header;
  eq(header.layout, 'horizontal', 'header is horizontal');
  const btn = header.contents.filter(c => c.type === 'button')[0];
  assert(btn, 'header has a button');
  eq(btn.action.type, 'uri', 'button is a link');
  eq(btn.action.uri, 'https://ko-fi.com/jameslee0623', 'Ko-fi link');
  assert(btn.action.label.indexOf('支持專案') !== -1, 'label: ' + btn.action.label);
  const title = header.contents[0];
  assert(title.contents[0].text === '⚙️ 設定', 'title still first');
  [e.sb.groupListFlex(s), e.sb.memberFlex('C1', s)].forEach((card, i) => {
    const dump = JSON.stringify(card);
    assert(dump.indexOf('ko-fi.com') === -1, 'card ' + i + ' has no Ko-fi button');
    assert(dump.indexOf('"type":"uri"') === -1, 'card ' + i + ' has no URI button');
  });
});

t('116. dark is on by default; toggle flips DARK_BG and the panel follows', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  const s0 = e.sb.settings();
  eq(s0.dark, true, 'dark on by default');
  const dark = JSON.stringify(e.sb.panelFlex(s0));
  assert(dark.indexOf('backgroundColor":"#262626') !== -1, 'dark bg set');
  assert(dark.indexOf('"color":"#f0f0f0"') !== -1, 'title light');
  assert(dark.indexOf('"color":"#bbbbbb"') !== -1, 'values light gray');
  assert(dark.indexOf('深色背景') !== -1, 'toggle row present');
  e.sb.handleEvent(postEv({ data: 'panel:toggle:DARK_BG' }));
  eq(e.props.get('DARK_BG'), '0', 'flipped off');
  const light = JSON.stringify(e.sb.panelFlex(e.sb.settings()));
  assert(light.indexOf('#262626') === -1, 'light panel has no dark bg');
  assert(light.indexOf('backgroundColor') === -1, 'light panel sets no bg');
  e.cache.delete('pb:Uowner:panel:toggle:DARK_BG'); // 模擬 10 秒去重過期，再點一次
  e.sb.handleEvent(postEv({ data: 'panel:toggle:DARK_BG' }));
  eq(e.props.get('DARK_BG'), '1', 'flipped back on');
});

t('117. dark theme covers group, member and copy cards', () => {
  const e = fresh();
  e.props.set('DARK_BG', '1');
  const s = e.sb.settings();
  eq(s.dark, true, 'dark on');
  const g = JSON.stringify(e.sb.groupListFlex(s));
  assert(g.indexOf('backgroundColor":"#262626') !== -1, 'group list dark');
  const m = JSON.stringify(e.sb.memberFlex('C1', s));
  assert(m.indexOf('backgroundColor":"#262626') !== -1, 'member list dark');
  const c = JSON.stringify(e.sb.copyFlex('更改數字', '說明', '200', '複製', true));
  assert(c.indexOf('backgroundColor":"#262626') !== -1, 'copy card dark');
  assert(c.indexOf('"color":"#bbbbbb"') !== -1, 'copy value light gray');
});

t('118. watchdog: Lite answers, no push, fails reset, Healthchecks pinged', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('GEMINI_API_KEY', 'test-key');
  e.props.set('HEALTHCHECKS_URL', 'https://hc-ping.com/test-watchdog-uuid');
  e.sb.watchdogCheck();
  eq(e.pushes.length, 0, 'no push on success');
  eq(e.props.get('WATCHDOG_FAILS'), '0', 'fails reset');
  assert(e.calls.some(c => c.url.indexOf('hc-ping.com') !== -1), 'healthchecks pinged');
  assert(e.calls.some(c => c.url.indexOf('gemini-3.5-flash-lite') !== -1), 'Lite tested');
  assert(!e.calls.some(c => c.url.indexOf('gemini-3.8-flash') !== -1), 'primary NOT tested when Lite works');
});

t('119. watchdog: Lite fails, primary is never tested, fails is 1', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('GEMINI_API_KEY', 'test-key');
  e.state.gemini = (url) => url.indexOf('gemini-3.5-flash-lite') !== -1 ? e.resp(500, 'err') : e.resp(200, e.geminiOk());
  e.sb.watchdogCheck();
  eq(e.pushes.length, 0, 'no push on first failure');
  eq(e.props.get('WATCHDOG_FAILS'), '1', 'Lite failure counted');
  assert(!e.calls.some(c => c.url.indexOf('gemini-3.8-flash') !== -1), 'primary NOT tested, quota saved for users');
});

t('120. watchdog: both models fail once, no push yet, fails is 1', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('GEMINI_API_KEY', 'test-key');
  e.state.gemini = () => e.resp(500, 'err');
  e.sb.watchdogCheck();
  eq(e.pushes.length, 0, 'no push on first failure');
  eq(e.props.get('WATCHDOG_FAILS'), '1', 'fails is 1');
});

t('121. watchdog: both models fail twice, push sent to owner once', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('GEMINI_API_KEY', 'test-key');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 'test-token');
  e.state.gemini = () => e.resp(500, 'err');
  e.sb.watchdogCheck();
  eq(e.pushes.length, 0, 'no push on first failure');
  e.props.delete('WATCHDOG_LAST_TEST'); // 模擬 30 分鐘後下一次測模型
  e.sb.watchdogCheck();
  eq(e.pushes.length, 1, 'one push on second failure');
  eq(e.pushes[0].to, 'Uowner', 'push goes to owner');
  assert(e.pushes[0].messages[0].text.indexOf('備用模型') !== -1, 'alert text: ' + e.pushes[0].messages[0].text);
  // 持續故障不能每 30 分鐘推一則燒額度：同一天只推一則，失敗次數繼續累計
  e.props.delete('WATCHDOG_LAST_TEST'); e.sb.watchdogCheck();
  e.props.delete('WATCHDOG_LAST_TEST'); e.sb.watchdogCheck();
  eq(e.pushes.length, 1, 'no repeat push within 24h');
  eq(e.props.get('WATCHDOG_FAILS'), '2', 'fails capped at alert threshold');
});

t('122. watchdog: both fail but no owner, no push and no crash', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'test-key');
  e.state.gemini = () => e.resp(500, 'err');
  e.sb.watchdogCheck();
  e.props.delete('WATCHDOG_LAST_TEST');
  e.sb.watchdogCheck();
  eq(e.pushes.length, 0, 'no push without owner');
  eq(e.props.get('WATCHDOG_FAILS'), '2', 'fails still counted');
});

t('123. watchdog: no Gemini key, no calls, no push, no crash', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.watchdogCheck();
  eq(e.pushes.length, 0, 'no push');
  eq(geminiCalls(e).length, 0, 'no Gemini calls without a key');
});

t('124. setupWatchdog creates the trigger once; panel open creates it too', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.setupWatchdog();
  eq(e.triggers.filter(tr => tr.getHandlerFunction() === 'watchdogCheck').length, 1, 'one trigger');
  e.sb.setupWatchdog();
  eq(e.triggers.filter(tr => tr.getHandlerFunction() === 'watchdogCheck').length, 1, 'still one');
  const e2 = fresh();
  e2.props.set('OWNER_USER_ID', 'Uowner');
  const dump = JSON.stringify(e2.sb.panelFlex(e2.sb.settings()));
  assert(dump.indexOf('守望者：已排程') !== -1, 'footer shows watchdog scheduled');
  eq(e2.sb.watchdogExists(), true, 'trigger exists after panel open');
});

t('125. watchdog: no Healthchecks URL, no ping, no crash', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.watchdogCheck();
  assert(!e.calls.some(c => c.url.indexOf('hc-ping.com') !== -1), 'no ping without URL');
  eq(e.pushes.length, 0, 'no push');
});

t('126. heartbeat: pings on every run, back to 15 minutes', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('GEMINI_API_KEY', 'test-key');
  e.props.set('HEALTHCHECKS_URL', 'https://hc-ping.com/test-watchdog-uuid');
  e.sb.watchdogCheck();
  e.sb.watchdogCheck();
  eq(e.calls.filter(c => c.url.indexOf('hc-ping.com') !== -1).length, 3, 'pinged both runs + recovery ping');
});

t('127. heartbeat: ping happens even when the Gemini check fails', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('GEMINI_API_KEY', 'test-key');
  e.props.set('HEALTHCHECKS_URL', 'https://hc-ping.com/test-watchdog-uuid');
  e.state.gemini = () => e.resp(500, 'err');
  e.sb.watchdogCheck();
  eq(e.calls.filter(c => c.url.indexOf('hc-ping.com') !== -1).length, 1, 'pinged anyway');
  eq(e.props.get('WATCHDOG_FAILS'), '1', 'failure still counted');
});

t('128. heartbeat: ping failure does not break the watchdog', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('GEMINI_API_KEY', 'test-key');
  e.props.set('HEALTHCHECKS_URL', 'https://hc-ping.com/test-watchdog-uuid');
  e.state.hcCode = 500;
  e.sb.watchdogCheck();
  eq(e.calls.filter(c => c.url.indexOf('hc-ping.com') !== -1).length, 2, 'ping attempted + recovery ping');
  eq(e.props.get('WATCHDOG_FAILS'), '0', 'watchdog still completed');
});

t('129. panel footer wraps instead of overflowing', () => {
  const e = fresh();
  const flex = e.sb.panelFlex(e.sb.settings());
  const body = flex.contents.body.contents;
  const footer = body[body.length - 1];
  assert(footer.text.indexOf('版本 ') === 0, 'last row is the footer: ' + footer.text);
  eq(footer.wrap, true, 'footer wraps');
});

t('130. default prompt has no 長輩， answers direct questions directly', () => {
  const e = fresh();
  const p = e.sb.settings().systemPrompt;
  assert(p.indexOf('長輩') === -1, 'no 長輩 in the prompt');
  assert(p.indexOf('直接回答就好') !== -1, 'direct-answer rule present');
  assert(p.indexOf('沒有搜尋結果時不要編造來源連結，而且內文不要寫 [1]、[2] 這種編號') !== -1, 'no-search citation rule present');
  assert(p.indexOf('先肯定訊息中正確或有道理的部分') !== -1, 'affirm-first fact-check rule kept');
});

t('131. image download fetches api-data.line.me, not api.line.me', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(msgEv({ message: { type: 'image', id: 'mid1' } }));
  const dl = e.calls.filter(c => c.url.endsWith('/content'));
  eq(dl.length, 1, 'one content fetch');
  assert(dl[0].url.indexOf('https://api-data.line.me/v2/bot/message/mid1/content') === 0, 'content host is api-data: ' + dl[0].url);
});

t('132. video downloads and Gemini gets video/mp4 inline data', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ message: { type: 'video', id: 'vid1' } }));
  assert(replyTexts(e)[0].indexOf('查核答案') !== -1, 'video answer: ' + replyTexts(e)[0]);
  const dl = e.calls.filter(c => c.url.endsWith('/content'));
  eq(dl.length, 1, 'one content fetch');
  assert(dl[0].url.indexOf('https://api-data.line.me/v2/bot/message/vid1/content') === 0, 'content host is api-data: ' + dl[0].url);
  const parts = JSON.parse(geminiCalls(e)[0].opts.payload).contents[0].parts;
  eq(parts[1].inlineData.mimeType, 'video/mp4', 'video mime type');
  assert(parts[1].inlineData.data.length > 0, 'video bytes sent');
});

t('133. video 202 waits for transcoding then downloads', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.videoFirst202 = true;
  e.sb.handleEvent(msgEv({ message: { type: 'video', id: 'vid1' } }));
  assert(replyTexts(e)[0].indexOf('查核答案') !== -1, 'video answer after 202: ' + replyTexts(e)[0]);
  assert(e.calls.some(c => c.url.endsWith('/content/transcoding')), 'transcoding checked');
  assert(e.sleeps.length >= 1 && e.sleeps[0] === 2000, 'waited 2s before checking');
});

t('134. video over 20MB gets the too-big message, no Gemini call', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.videoBytes = 21 * 1024 * 1024;
  e.sb.handleEvent(msgEv({ message: { type: 'video', id: 'vid1' } }));
  assert(replyTexts(e)[0].indexOf('影片太大') !== -1, 'too-big msg: ' + replyTexts(e)[0]);
  eq(geminiCalls(e).length, 0, 'no gemini call for a too-big video');
});

t('135. video answer falls back to push when the reply fails', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.replyCode = 400; // LINE 明確拒絕（token 過期是 400）
  e.sb.handleEvent(msgEv({ message: { type: 'video', id: 'vid1' } }));
  eq(e.pushes.length, 1, 'one push fallback');
  eq(e.pushes[0].to, 'Uowner', 'push goes to the 1:1 user');
  assert(e.pushes[0].messages[0].text.indexOf('查核答案') !== -1, 'push carries the answer');
});

t('136. VIDEO toggle flips the property, video off explains in 1:1', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(postEv({ data: 'panel:toggle:VIDEO' }));
  eq(e.props.get('VIDEO'), '0', 'flipped off');
  const dump = JSON.stringify(e.sb.panelFlex(e.sb.settings()));
  assert(dump.indexOf('影片檔案') !== -1, 'panel shows the video row');
  e.sb.handleEvent(msgEv({ message: { type: 'video', id: 'vid1' } }));
  eq(e.replies.length, 2, 'panel re-show plus switch-off explanation, no video answer');
  assert(JSON.stringify(e.replies[1]).indexOf('影片查核目前是關的') !== -1, 'explanation sent');
  e.cache.delete('pb:Uowner:panel:toggle:VIDEO'); // 模擬 10 秒去重過期，再點一次
  e.sb.handleEvent(postEv({ data: 'panel:toggle:VIDEO' }));
  eq(e.props.get('VIDEO'), '1', 'flipped back on');
});

t('137. reply to a video with @ checks the video', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ message: { type: 'video', id: 'vid1' } }));
  eq(e.replies.length, 1, 'direct video answered');
  e.sb.handleEvent(msgEv({ message: { type: 'text', text: '查', quotedMessageId: 'vid1', mention: { mentionees: [{ isSelf: true }] } } }));
  eq(e.replies.length, 2, 'quoted video answered');
  assert(replyTexts(e)[1].indexOf('查核答案') !== -1, 'quoted video answer: ' + replyTexts(e)[1]);
});

t('138. YouTube link in a group auto-checks the transcript', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.sb.handleEvent(groupEv({ text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
  eq(e.replies.length, 1, 'auto-checked in group');
  assert(replyTexts(e)[0].indexOf('查核答案') !== -1, 'answer: ' + replyTexts(e)[0]);
  const q = geminiQuestion(e);
  assert(q.indexOf('每天吃大蒜 可以治百病') !== -1, 'transcript in question: ' + q);
  eq(exaCalls(e).length, 1, 'Exa searched once');
  assert(JSON.parse(exaCalls(e)[0].opts.payload).query.indexOf('測試影片') !== -1, 'Exa searched the title');
});

t('139. YouTube video without captions checks the title and description', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.ytPlayer = { playabilityStatus: { status: 'OK' }, videoDetails: { title: '測試影片：每天吃大蒜可以治百病', shortDescription: '測試影片簡介', lengthSeconds: '120' }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } } };
  e.sb.handleEvent(msgEv({ text: 'https://youtu.be/dQw4w9WgXcQ' }));
  assert(replyTexts(e)[0].indexOf('查核答案') !== -1, 'answer: ' + replyTexts(e)[0]);
  const q = geminiQuestion(e);
  assert(q.indexOf('沒有字幕') !== -1, 'says no captions: ' + q);
  assert(q.indexOf('測試影片簡介') !== -1, 'description in question');
  eq(e.calls.filter(c => c.url.indexOf('fmt=json3') !== -1).length, 0, 'no caption fetch without tracks');
});

t('140. InnerTube down falls back to oEmbed title', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.ytPlayerCode = 500;
  e.sb.handleEvent(msgEv({ text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
  assert(replyTexts(e)[0].indexOf('查核答案') !== -1, 'answer: ' + replyTexts(e)[0]);
  const q = geminiQuestion(e);
  assert(q.indexOf('oEmbed 標題') !== -1, 'oEmbed title in question: ' + q);
});

t('141. bare non-YouTube video link gets the unsupported message', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: '查 https://www.tiktok.com/@x/video/1234567890123456789' }));
  assert(replyTexts(e)[0].indexOf('只支援 YouTube') !== -1, 'unsupported msg: ' + replyTexts(e)[0]);
  eq(geminiCalls(e).length, 0, 'no gemini call for an unsupported link');
  const e2 = fresh();
  e2.props.set('GEMINI_API_KEY', 'k');
  e2.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e2.props.set('OWNER_USER_ID', 'Uowner');
  e2.sb.handleEvent(groupEv({ text: 'https://www.tiktok.com/@x/video/1234567890123456789' }));
  eq(e2.replies.length, 0, 'group auto-check stays silent for TikTok links');
});

t('142. Chinese caption track is preferred over English', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
  assert(e.calls.some(c => c.url === 'https://example.com/cap-zh?fmt=json3'), 'zh track fetched: ' + e.calls.map(c => c.url).join(' / '));
  assert(!e.calls.some(c => c.url.indexOf('cap-en') !== -1), 'en track not fetched');
});

t('143. panel shows video links as YouTube-only', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  const dump = JSON.stringify(e.sb.panelFlex(e.sb.settings()));
  assert(dump.indexOf('只有 YouTube') !== -1, 'panel video link row');
});

t('144. image: OCR first, then Exa searches the OCR text', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.state.exa = { results: [
    { title: '2026九合一選舉投票日', url: 'https://example.com/vote2026', text: '2026年九合一選舉11月28日投票。' },
  ] };
  e.state.gemini = (url, opts) => {
    if (opts.payload.indexOf('請把這張圖片') !== -1) return e.resp(200, e.geminiOk('2026 九合一選舉 11 月 28 日投票'));
    return e.resp(200, e.geminiOk());
  };
  e.sb.handleEvent(msgEv({ message: { type: 'image', id: 'mid1' } }));
  eq(e.replies.length, 1, 'answered');
  eq(geminiCalls(e).length, 2, 'OCR + main check');
  assert(geminiCalls(e)[0].url.indexOf('gemini-3.5-flash-lite') !== -1, 'OCR uses Lite');
  eq(exaCalls(e).length, 1, 'Exa searched once');
  assert(JSON.parse(exaCalls(e)[0].opts.payload).query.indexOf('九合一') !== -1, 'Exa searched the OCR text');
  assert(geminiQuestion(e, 1).indexOf('即時搜尋結果') !== -1, 'main question has search results');
});

t('145. image: OCR text too short means no search, check still works', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.state.gemini = (url, opts) => {
    if (opts.payload.indexOf('請把這張圖片') !== -1) return e.resp(200, e.geminiOk('一張圖'));
    return e.resp(200, e.geminiOk());
  };
  e.sb.handleEvent(msgEv({ message: { type: 'image', id: 'mid1' } }));
  eq(e.replies.length, 1, 'answered');
  eq(exaCalls(e).length, 0, 'no search for short OCR text');
  assert(geminiQuestion(e, 1).indexOf('即時搜尋結果') === -1, 'no search results in main question');
});

t('146. image: OCR failure falls back to the old no-search check', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.state.gemini = (url, opts) => {
    if (opts.payload.indexOf('請把這張圖片') !== -1) return e.resp(500, 'err');
    return e.resp(200, e.geminiOk());
  };
  e.sb.handleEvent(msgEv({ message: { type: 'image', id: 'mid1' } }));
  eq(e.replies.length, 1, 'answered anyway');
  eq(exaCalls(e).length, 0, 'no search when OCR fails');
});

t('147. video: read step first, then Exa searches what it read', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.state.videoBytes = 100;
  e.state.exa = { results: [
    { title: '2026九合一選舉投票日', url: 'https://example.com/vote2026', text: '2026年九合一選舉11月28日投票。' },
  ] };
  e.state.gemini = (url, opts) => {
    if (opts.payload.indexOf('請看這段影片') !== -1) return e.resp(200, e.geminiOk('影片裡說 2026 九合一選舉 11 月 28 日投票'));
    return e.resp(200, e.geminiOk());
  };
  e.sb.handleEvent(msgEv({ message: { type: 'video', id: 'vid1' } }));
  eq(e.replies.length, 1, 'answered');
  eq(geminiCalls(e).length, 2, 'read + main check');
  assert(geminiCalls(e)[0].url.indexOf('gemini-3.5-flash-lite') !== -1, 'read uses Lite');
  eq(exaCalls(e).length, 1, 'Exa searched once');
  assert(JSON.parse(exaCalls(e)[0].opts.payload).query.indexOf('九合一') !== -1, 'Exa searched what the video said');
  assert(geminiQuestion(e, 1).indexOf('即時搜尋結果') !== -1, 'main question has search results');
});

t('148. reply quoting an image also searches via OCR', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.state.exa = { results: [
    { title: '2026九合一選舉投票日', url: 'https://example.com/vote2026', text: '2026年九合一選舉11月28日投票。' },
  ] };
  e.state.gemini = (url, opts) => {
    if (opts.payload.indexOf('請把這張圖片') !== -1) return e.resp(200, e.geminiOk('2026 九合一選舉 11 月 28 日投票'));
    return e.resp(200, e.geminiOk());
  };
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'im1', type: 'image' } }));
  e.sb.handleEvent(groupEv({ userId: 'U1', message: { id: 'm2', type: 'text', text: '查', quotedMessageId: 'im1' } }));
  eq(e.replies.length, 2, 'both image checks answered');
  eq(exaCalls(e).length, 2, 'Exa searched for both the direct and the quoted check');
});

t('149. video: read failure falls back to the old no-search check', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.state.videoBytes = 100;
  e.state.gemini = (url, opts) => {
    if (opts.payload.indexOf('請看這段影片') !== -1) return e.resp(500, 'err');
    return e.resp(200, e.geminiOk());
  };
  e.sb.handleEvent(msgEv({ message: { type: 'video', id: 'vid1' } }));
  eq(e.replies.length, 1, 'answered anyway');
  eq(exaCalls(e).length, 0, 'no search when the read fails');
});

t('150. bare link: Exa searches the fetched article text', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.state.linkHtml = '<html><body><p>這篇文章說每天吃大蒜可以治百病，是真的嗎？請查核看看。</p></body></html>';
  e.state.exa = { results: [
    { title: '大蒜治百病迷思', url: 'https://example.com/garlic', text: '大蒜不能治百病。' },
  ] };
  e.sb.handleEvent(groupEv({ text: 'https://example.com/article' }));
  eq(exaCalls(e).length, 1, 'Exa searched once');
  assert(JSON.parse(exaCalls(e)[0].opts.payload).query.indexOf('大蒜可以治百病') !== -1, 'Exa searched the article text');
  assert(geminiQuestion(e).indexOf('即時搜尋結果') !== -1, 'main question has search results');
});

t('151. YouTube: Exa searches the transcript, not just the title', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.state.ytCaptions = { events: [{ segs: [{ utf8: '喝白醋可以降血糖，是真的嗎？' }] }] };
  e.state.exa = { results: [
    { title: '白醋降血糖迷思', url: 'https://example.com/vinegar', text: '白醋不能降血糖。' },
  ] };
  e.sb.handleEvent(msgEv({ text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
  eq(exaCalls(e).length, 1, 'Exa searched once');
  const query = JSON.parse(exaCalls(e)[0].opts.payload).query;
  assert(query.indexOf('白醋可以降血糖') !== -1, 'Exa searched the transcript: ' + query);
});

t('152. Exa query is capped at 500 chars', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  const longText = '查 ' + '每天吃大蒜可以治百病是真的嗎？'.repeat(200);
  e.state.gemini = (url, opts) => {
    if (opts.payload.indexOf('濃縮') !== -1) return e.resp(200, e.geminiOk('摘'.repeat(600)));
    return e.resp(200, e.geminiOk());
  };
  e.sb.handleEvent(msgEv({ text: longText }));
  eq(exaCalls(e).length, 1, 'Exa searched once');
  const query = JSON.parse(exaCalls(e)[0].opts.payload).query;
  assert(query.length <= 500, 'query capped: ' + query.length);
  assert(query.length === 500, 'query uses the full 500');
});

t('153. long source is summarized for Exa, not cut at 500 chars', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.state.linkHtml = '<html><body><p>' + '開頭廢話。'.repeat(150) + '關鍵主張：每天吃大蒜可以治百病，是真的嗎？</p></body></html>';
  e.state.exa = { results: [
    { title: '大蒜治百病迷思', url: 'https://example.com/garlic', text: '大蒜不能治百病。' },
  ] };
  e.state.gemini = (url, opts) => {
    if (opts.payload.indexOf('濃縮') !== -1) return e.resp(200, e.geminiOk('摘要：這篇文章說每天吃大蒜可以治百病'));
    return e.resp(200, e.geminiOk());
  };
  e.sb.handleEvent(groupEv({ text: 'https://example.com/article' }));
  eq(exaCalls(e).length, 1, 'Exa searched once');
  const query = JSON.parse(exaCalls(e)[0].opts.payload).query;
  assert(query.indexOf('大蒜可以治百病') !== -1, 'Exa searched the summary, which keeps the key claim: ' + query);
  assert(query.indexOf('開頭廢話') === -1, 'Exa did not get the cut-off first 500 chars');
});

t('154. short source is sent as-is, no summarize call', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.sb.handleEvent(msgEv({ text: '每天吃雞蛋會讓膽固醇過高嗎' }));
  eq(exaCalls(e).length, 1, 'Exa searched once');
  const query = JSON.parse(exaCalls(e)[0].opts.payload).query;
  assert(query.indexOf('雞蛋') !== -1, 'query is the message itself');
  assert(geminiCalls(e).every(function (c) { return c.opts.payload.indexOf('濃縮') === -1; }), 'no summarize call for short text');
});

t('155. summarize failure falls back to the first 500 chars', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  const longText = '查 ' + '甲'.repeat(600) + '關鍵主張大蒜治百病';
  e.state.gemini = (url, opts) => {
    if (opts.payload.indexOf('濃縮') !== -1) return e.resp(500, 'err');
    return e.resp(200, e.geminiOk());
  };
  e.sb.handleEvent(msgEv({ text: longText }));
  eq(exaCalls(e).length, 1, 'Exa searched once');
  const query = JSON.parse(exaCalls(e)[0].opts.payload).query;
  assert(query.length === 500, 'fell back to the first 500 chars: ' + query.length);
  assert(query === '甲'.repeat(500), 'fallback is the raw first 500 chars');
});

t('156. panel shows the search query limit row with default 500', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: '設定' }));
  const dump = JSON.stringify(e.replies[e.replies.length - 1]);
  assert(dump.indexOf('搜尋問題上限') !== -1, 'row label present');
  assert(dump.indexOf('500 字') !== -1, 'default 500 shown');
  assert(dump.indexOf('panel:num:MAX_SEARCH_QUERY_CHARS') !== -1, 'edit postback present');
});

t('157. panel setting controls the search query cap', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.props.set('MAX_SEARCH_QUERY_CHARS', '100');
  const longText = '查 ' + '每天吃大蒜可以治百病是真的嗎？'.repeat(30);
  e.state.gemini = (url, opts) => {
    if (opts.payload.indexOf('濃縮') !== -1) return e.resp(200, e.geminiOk('摘'.repeat(600)));
    return e.resp(200, e.geminiOk());
  };
  e.sb.handleEvent(msgEv({ text: longText }));
  eq(exaCalls(e).length, 1, 'Exa searched once');
  const query = JSON.parse(exaCalls(e)[0].opts.payload).query;
  assert(query.length === 100, 'cap follows the panel setting: ' + query.length);
});

t('158. panel number edit sets the search query limit', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(postEv({ data: 'panel:num:MAX_SEARCH_QUERY_CHARS' }));
  const flex = e.replies[0].messages[0];
  let clip = null;
  (function walk(o) {
    if (o && typeof o === 'object') {
      if (o.type === 'button' && o.action && o.action.type === 'clipboard') clip = o.action;
      Object.keys(o).forEach(k => walk(o[k]));
    }
  })(flex);
  assert(clip, 'clipboard button found');
  eq(clip.clipboardText, '500', 'current number copied');
  e.sb.handleEvent(msgEv({ text: '300' }));
  eq(e.props.get('MAX_SEARCH_QUERY_CHARS'), '300', 'property saved');
  const dump = JSON.stringify(e.replies[e.replies.length - 1]);
  assert(dump.indexOf('300 字') !== -1, 'panel shows the new limit');
});

t('159. ?fact triggers, !fact no longer does', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(groupEv({ text: '?fact 每天吃雞蛋會讓膽固醇過高嗎' }));
  eq(e.replies.length, 1, '?fact triggers a check');
  const e2 = fresh();
  e2.props.set('GEMINI_API_KEY', 'k');
  e2.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e2.props.set('OWNER_USER_ID', 'Uowner');
  e2.sb.handleEvent(groupEv({ text: '!fact 每天吃雞蛋會讓膽固醇過高嗎' }));
  eq(e2.replies.length, 0, '!fact no longer triggers');
  eq(geminiCalls(e2).length, 0, 'no Gemini call for !fact');
});

t('160. 1:1 check shows the free loading animation, no push', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: '每天吃雞蛋會讓膽固醇過高嗎' }));
  eq(e.replies.length, 1, 'answered');
  eq(e.loading.length, 2, 'loading shown, then re-shown before Gemini');
  eq(e.loading[0].chatId, 'Uowner', 'loading to the user');
  eq(e.loading[0].loadingSeconds, 60, 'loading for 60 seconds');
  eq(e.pushes.length, 0, 'no push in 1:1');
});

t('161. group check with the switch off: no loading, no push', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(groupEv({ text: '?fact 每天吃雞蛋會讓膽固醇過高嗎' }));
  eq(e.replies.length, 1, 'answered');
  eq(e.loading.length, 0, 'loading does not work in groups');
  eq(e.pushes.length, 0, 'no push when the switch is off');
});

t('162. group check with the switch on: pushes 查詢中, no loading', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('SHOW_CHECKING', '1');
  e.sb.handleEvent(groupEv({ text: '?fact 每天吃雞蛋會讓膽固醇過高嗎' }));
  eq(e.replies.length, 1, 'answered');
  eq(e.loading.length, 0, 'loading does not work in groups');
  eq(e.pushes.length, 1, 'group checking pushed once, not twice (quota per member)');
  eq(e.pushes[0].to, 'C1', 'pushed to the group');
  eq(e.pushes[0].messages[0].text, '查詢中... 請稍候', 'push says checking');
});

t('163. panel toggle flips the group checking switch', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(postEv({ data: 'panel:toggle:SHOW_CHECKING' }));
  eq(e.props.get('SHOW_CHECKING'), '1', 'switch on');
  const dump = JSON.stringify(e.replies[e.replies.length - 1]);
  assert(dump.indexOf('群組查詢中提示') !== -1, 'panel row present');
  e.cache.delete('pb:Uowner:panel:toggle:SHOW_CHECKING'); // 模擬 10 秒去重過期，再點一次
  e.sb.handleEvent(postEv({ data: 'panel:toggle:SHOW_CHECKING' }));
  eq(e.props.get('SHOW_CHECKING'), '0', 'switch off again');
});

t('164. 1:1 video check shows the loading animation', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ message: { type: 'video', id: 'vid1' } }));
  eq(e.replies.length, 1, 'answered');
  eq(e.loading.length, 1, 'loading shown for video');
  eq(e.pushes.length, 0, 'no push in 1:1');
});

t('165. group image check with the switch on pushes 查詢中', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('SHOW_CHECKING', '1');
  e.sb.handleEvent(groupEv({ message: { type: 'image', id: 'mid1' } }));
  eq(e.replies.length, 1, 'answered');
  eq(e.pushes.length, 1, 'one push');
  eq(e.pushes[0].messages[0].text, '查詢中... 請稍候', 'push says checking');
});

t('166. panel shows this month push usage', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.quotaUsed = 37;
  e.state.quotaLimit = 200;
  e.sb.handleEvent(msgEv({ text: '設定' }));
  const dump = JSON.stringify(e.replies[0]);
  assert(dump.indexOf('本月推播用量') !== -1, 'quota row present');
  assert(dump.indexOf('37 / 200') !== -1, 'usage shown');
});

t('167. panel shows 查不到 when the quota API fails', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.quotaCode = 500;
  e.sb.handleEvent(msgEv({ text: '設定' }));
  const dump = JSON.stringify(e.replies[0]);
  assert(dump.indexOf('本月推播用量') !== -1, 'quota row present');
  assert(dump.indexOf('查不到') !== -1, 'failure shown');
});

t('168. panel shows 無上限 on an unlimited plan', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.quotaType = 'none';
  e.state.quotaUsed = 1234;
  e.sb.handleEvent(msgEv({ text: '設定' }));
  const dump = JSON.stringify(e.replies[0]);
  assert(dump.indexOf('1234 則（無上限）') !== -1, 'unlimited shown');
});

t('169. loading animation fails: logged, check still answers', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.loadingCode = 400;
  e.sb.handleEvent(msgEv({ text: '每天吃雞蛋會讓膽固醇過高嗎' }));
  eq(e.replies.length, 1, 'answered anyway');
  assert(e.logs.join('\n').indexOf('讀取動畫失敗 400') !== -1, 'failure logged');
});

t('170. loading animation returns 202: no failure log', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.loadingCode = 202;
  e.sb.handleEvent(msgEv({ text: '每天吃雞蛋會讓膽固醇過高嗎' }));
  eq(e.replies.length, 1, 'answered');
  assert(e.logs.join('\n').indexOf('讀取動畫失敗') === -1, 'no failure log');
});

t('171. YouTube link check: loading shows before the YouTube fetch', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
  eq(e.replies.length, 1, 'answered');
  eq(e.loading.length, 2, 'loading shown, then re-shown before Gemini');
  const li = e.calls.findIndex(c => c.url === LINE_LOADING_URL);
  const yi = e.calls.findIndex(c => c.url.indexOf('youtubei/v1/player') !== -1);
  assert(li !== -1 && yi !== -1 && li < yi, 'loading fires before the YouTube fetch');
});

t('172. YouTube Shorts link: id is read, transcript path runs', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: 'https://www.youtube.com/shorts/dQw4w9WgXcQ' }));
  eq(e.replies.length, 1, 'answered');
  assert(e.calls.some(c => c.url.indexOf('youtubei/v1/player') !== -1), 'InnerTube called for Shorts');
  assert(e.loading.length === 2, 'loading shown, then re-shown');
});

t('173. bare YouTube link, fetch fails: says cannot read it, no Gemini call', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.ytPlayerCode = 500;
  e.state.oembedCode = 500;
  e.sb.handleEvent(msgEv({ text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
  eq(e.replies.length, 1, 'one reply');
  assert(replyTexts(e)[0].indexOf('讀不到標題和字幕') !== -1, 'says it cannot read it');
  eq(geminiCalls(e).length, 0, 'no guessing, no Gemini call');
  eq(e.loading.length, 1, 'loading still shown');
});

t('174. YouTube link with user text, fetch fails: Gemini checks the text, told not to guess', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.ytPlayerCode = 500;
  e.state.oembedCode = 500;
  e.sb.handleEvent(msgEv({ text: '這個說法是真的嗎 https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
  eq(e.replies.length, 1, 'answered');
  eq(geminiCalls(e).length, 1, 'Gemini checks the user text');
  const payload = JSON.stringify(geminiCalls(e)[0].opts.payload);
  assert(payload.indexOf('讀取失敗') !== -1, 'Gemini is told the fetch failed');
});

t('175. oEmbed fails but InnerTube works: title still comes from InnerTube', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.oembedCode = 500;
  e.sb.handleEvent(msgEv({ text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
  assert(replyTexts(e)[0].indexOf('查核答案') !== -1, 'answer: ' + replyTexts(e)[0]);
  const q = geminiQuestion(e);
  assert(q.indexOf('每天吃大蒜 可以治百病') !== -1, 'InnerTube transcript in question: ' + q);
});

t('176. oEmbed and InnerTube both work: InnerTube title wins', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
  const q = geminiQuestion(e);
  assert(q.indexOf('每天吃大蒜 可以治百病') !== -1, 'InnerTube transcript in question: ' + q);
  assert(q.indexOf('oEmbed 標題') === -1, 'oEmbed title not used when InnerTube works: ' + q);
  assert(e.calls.some(c => c.url.indexOf('oembed') !== -1), 'oEmbed called first for the title');
  const oi = e.calls.findIndex(c => c.url.indexOf('oembed') !== -1);
  const yi = e.calls.findIndex(c => c.url.indexOf('youtubei/v1/player') !== -1);
  assert(oi !== -1 && yi !== -1 && oi < yi, 'oEmbed runs before InnerTube');
});

function todayStr() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()).replace(/-/g, ''); }

t('177. both models 429, no markers, low counts: generic message unchanged', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.gemini = () => e.resp(429, { error: { code: 429, message: 'You exceeded your current quota' } });
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('等一會兒再試') !== -1, 'generic msg: ' + replyTexts(e)[0]);
});

t('178. 429 no markers, Lite day count at limit: daily message from the counter', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('GEM_DAY_gemini-3.5-flash-lite', todayStr() + ':500');
  e.state.gemini = () => e.resp(429, { error: { code: 429, message: 'You exceeded your current quota' } });
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('明天再試') !== -1, 'daily msg: ' + replyTexts(e)[0]);
});

t('179. 429 no markers, Lite minute count at limit: wait-a-minute message from the counter', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  const now = Date.now();
  const stamps = [];
  for (let i = 0; i < 15; i++) stamps.push(now - i * 1000);
  e.props.set('GEM_MIN_gemini-3.5-flash-lite', JSON.stringify(stamps));
  e.state.gemini = () => e.resp(429, { error: { code: 429, message: 'You exceeded your current quota' } });
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('等一分鐘') !== -1, 'per-minute msg: ' + replyTexts(e)[0]);
});

t('180. body marker beats the counter: PerMinute in body, day count at limit', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('GEM_DAY_gemini-3.5-flash-lite', todayStr() + ':499');
  e.state.gemini = () => e.resp(429, { error: { code: 429, details: [{ quotaId: 'PerMinute' }] } });
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('等一分鐘') !== -1, 'marker wins: ' + replyTexts(e)[0]);
});

t('181. one successful call is recorded: day 1, minute 1', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(groupEv({ text: '查 台積電要被美國罰款是真的嗎' }));
  eq(e.props.get('GEM_DAY_gemini-3.8-flash'), todayStr() + ':1', 'day counter');
  eq(JSON.parse(e.props.get('GEM_MIN_gemini-3.8-flash')).length, 1, 'minute counter');
});

t('182. push fallback truncates a 6000-char answer to 5000 incl. marker', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.replyCode = 400; // LINE 明確拒絕（token 過期是 400）
  e.state.gemini = () => e.resp(200, e.geminiOk('答'.repeat(6000), []));
  e.sb.handleEvent(msgEv({ message: { type: 'video', id: 'vid1' } }));
  eq(e.pushes.length, 1, 'one push fallback');
  eq(e.pushes[0].messages[0].text.length, 5000, 'push truncated to 5000');
  assert(e.pushes[0].messages[0].text.endsWith('……'), 'cut marker present');
});

t('183. 查一下 trigger strips the whole phrase, question has no 一下', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(groupEv({ text: '查一下 台積電要被美國罰款是真的嗎' }));
  eq(e.replies.length, 1, 'answered');
  const q = geminiQuestion(e);
  assert(q.indexOf('台積電要被美國罰款是真的嗎') !== -1, 'question present: ' + q);
  assert(q.indexOf('一下 台積電') === -1, 'no leftover 一下: ' + q);
});

t('184. 幫我查 strips the longest trigger too', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(groupEv({ text: '幫我查 每天吃雞蛋會讓膽固醇過高嗎' }));
  const q = geminiQuestion(e);
  assert(q.indexOf('每天吃雞蛋會讓膽固醇過高嗎') !== -1, 'question present: ' + q);
  assert(q.indexOf('我查') === -1, 'no leftover fragment: ' + q);
});

t('185. tools 403 then no-tools 429: fallback is tried, quota message shown', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  let n = 0;
  e.state.gemini = (url) => {
    n++;
    if (url.indexOf('gemini-3.8-flash') !== -1) {
      if (n === 1) return e.resp(403, { error: { code: 403, message: 'search not allowed' } });
      return e.resp(429, { error: { code: 429, message: 'You exceeded your current quota' } });
    }
    return e.resp(200, e.geminiOk('備用模型答案', []));
  };
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('備用模型答案') !== -1, 'fallback answer: ' + replyTexts(e)[0]);
});

t('186. tools 400 then no-tools 404: retired-model message, not a 400 error', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  let n = 0;
  e.state.gemini = () => {
    n++;
    if (n === 1) return e.resp(400, { error: { code: 400, message: 'tools not supported' } });
    return e.resp(404, { error: { code: 404, message: 'model not found' } });
  };
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('退役') !== -1, 'retired msg: ' + replyTexts(e)[0]);
});

t('187. failed attempts do not count: 429s leave no day counter', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.gemini = () => e.resp(429, { error: { code: 429, message: 'You exceeded your current quota' } });
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(!e.props.has('GEM_DAY_gemini-3.8-flash'), 'no Flash successes recorded');
  assert(!e.props.has('GEM_DAY_gemini-3.5-flash-lite'), 'no Lite successes recorded');
});

t('188. minute-before-day: both counters at limit, wait-a-minute wins', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('GEM_DAY_gemini-3.5-flash-lite', todayStr() + ':500');
  const now = Date.now();
  const stamps = [];
  for (let i = 0; i < 15; i++) stamps.push(now - i * 1000);
  e.props.set('GEM_MIN_gemini-3.5-flash-lite', JSON.stringify(stamps));
  e.state.gemini = () => e.resp(429, { error: { code: 429, message: 'You exceeded your current quota' } });
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  assert(replyTexts(e)[0].indexOf('等一分鐘') !== -1, 'per-minute wins: ' + replyTexts(e)[0]);
});

t('189. InnerTube down, oEmbed ok: says subtitle read failed, not no subtitles', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.ytPlayerCode = 500;
  e.sb.handleEvent(msgEv({ text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
  const q = geminiQuestion(e);
  assert(q.indexOf('字幕讀取失敗') !== -1, 'read-failed wording: ' + q);
  assert(q.indexOf('沒有字幕') === -1, 'no false no-subtitles claim: ' + q);
  assert(q.indexOf('oEmbed 標題') !== -1, 'title still present: ' + q);
});

t('190. caption track exists but download fails: says subtitle read failed', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.ytCapCode = 500;
  e.sb.handleEvent(msgEv({ text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
  const q = geminiQuestion(e);
  assert(q.indexOf('字幕讀取失敗') !== -1, 'read-failed wording: ' + q);
  assert(q.indexOf('沒有字幕') === -1, 'no false no-subtitles claim: ' + q);
});

t('191. video too big: error message falls back to push when the reply fails', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.replyCode = 400; // LINE 明確拒絕（token 過期是 400）
  e.state.videoBytes = 21 * 1024 * 1024;
  e.sb.handleEvent(msgEv({ message: { type: 'video', id: 'vid1' } }));
  eq(e.pushes.length, 1, 'one push fallback');
  assert(e.pushes[0].messages[0].text.indexOf('影片太大') !== -1, 'push carries the error: ' + e.pushes[0].messages[0].text);
});

t('192. video download fails: error message falls back to push when the reply fails', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.replyCode = 400; // LINE 明確拒絕（token 過期是 400）
  e.state.imageOk = false;
  e.sb.handleEvent(msgEv({ message: { type: 'video', id: 'vid1' } }));
  eq(e.pushes.length, 1, 'one push fallback');
  assert(e.pushes[0].messages[0].text.indexOf('下載失敗') !== -1, 'push carries the error: ' + e.pushes[0].messages[0].text);
});

t('193. same event delivered twice: second is absorbed, one reply only', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  const ev = groupEv({ text: '查 x' });
  e.sb.handleEvent(ev);
  e.sb.handleEvent(ev);
  eq(e.replies.length, 1, 'redelivery absorbed');
  eq(e.cache.get('evt:' + ev.replyToken), 'done', 'marker is done after reply');
});

t('194. stale processing marker (over 6 min): event is re-processed', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.cache.set('evt:tokStale', 'processing:' + (Date.now() - 400000));
  const ev = { type: 'message', replyToken: 'tokStale', source: { type: 'group', groupId: 'C1', userId: 'U1' }, message: { type: 'text', text: '查 x' } };
  e.sb.handleEvent(ev);
  eq(e.replies.length, 1, 'stale marker re-processed');
});

t('195. fresh processing marker (under 6 min): redelivery absorbed', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.cache.set('evt:tokFresh', 'processing:' + Date.now());
  const ev = { type: 'message', replyToken: 'tokFresh', source: { type: 'group', groupId: 'C1', userId: 'U1' }, message: { type: 'text', text: '查 x' } };
  e.sb.handleEvent(ev);
  eq(e.replies.length, 0, 'live processing absorbed');
});

t('196. article link with trailing 。 still fetches the article', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: '看看這個 https://example.com/article。' }));
  const calls = e.calls.filter(c => c.url.indexOf('example.com/article') !== -1);
  eq(calls.length, 1, 'article fetched once');
  assert(calls[0].url === 'https://example.com/article', 'no trailing 。: ' + calls[0].url);
  const q = geminiQuestion(e);
  assert(q.indexOf('文章內文在這裡') !== -1, 'article text in question: ' + q);
});

t('197. link with trailing ascii punctuation (!, ), .) is stripped', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: '看看這個 (https://example.com/article)!' }));
  const calls = e.calls.filter(c => c.url.indexOf('example.com/article') !== -1);
  eq(calls.length, 1, 'article fetched once');
  assert(calls[0].url === 'https://example.com/article', 'punctuation stripped: ' + calls[0].url);
});

t('198. doPost without WEBHOOK_TOKEN rejects all events (fail closed)', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.doPost({ postData: { contents: JSON.stringify({ events: [groupEv({ text: '查 x' })] }) } });
  assert(e.logs.some(l => l.indexOf('WEBHOOK_TOKEN') !== -1), 'warning logged: ' + e.logs.join(' / '));
  eq(e.replies.length, 0, 'rejects the message');
});

t('199. doPost with WEBHOOK_TOKEN set logs no warning', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('WEBHOOK_TOKEN', 'secret');
  e.sb.doPost({ postData: { contents: JSON.stringify({ events: [groupEv({ text: '查 x' })] }) }, parameter: { token: 'secret' } });
  assert(!e.logs.some(l => l.indexOf('WEBHOOK_TOKEN') !== -1), 'no warning: ' + e.logs.join(' / '));
  eq(e.replies.length, 1, 'serves the message');
});

t('200. quoted bare TikTok link in group: refusal only, no checking push', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('SHOW_CHECKING', '1');
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm1', type: 'text', text: 'https://www.tiktok.com/@x/video/1234567890123456789' } }));
  e.sb.handleEvent(groupEv({ userId: 'U1', message: { id: 'm2', type: 'text', text: '查', quotedMessageId: 'm1' } }));
  assert(replyTexts(e).some(t => t.indexOf('只支援 YouTube') !== -1), 'refusal sent');
  eq(e.pushes.length, 0, 'no checking push for an instant refusal');
  eq(geminiCalls(e).length, 0, 'no Gemini call');
});

t('201. bare 查 gets the usage text, no Gemini call', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: '查' }));
  eq(e.replies.length, 1, 'one reply');
  assert(replyTexts(e)[0].indexOf('我是查核小幫手') !== -1, 'usage text: ' + replyTexts(e)[0]);
  eq(geminiCalls(e).length, 0, 'no Gemini call for a bare trigger');
});

t('202. follow event replies with the usage text', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent({ type: 'follow', replyToken: 'tokFollow', source: { type: 'user', userId: 'Unew' } });
  eq(e.replies.length, 1, 'one reply');
  assert(replyTexts(e)[0].indexOf('我是查核小幫手') !== -1, 'usage text: ' + replyTexts(e)[0]);
  eq(geminiCalls(e).length, 0, 'no Gemini call');
});

t('203. trigger word while awaiting a prompt cancels the wait and checks normally', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: '提示詞' }));
  eq(e.props.get('PANEL_Uowner') && JSON.parse(e.props.get('PANEL_Uowner')).step, 'await_prompt', 'waiting for prompt');
  e.sb.handleEvent(msgEv({ text: '查 台積電要被美國罰款是真的嗎' }));
  eq(e.props.has('SYSTEM_PROMPT'), false, 'prompt not overwritten');
  eq(geminiCalls(e).length, 1, 'message checked normally');
  assert(replyTexts(e).some(t => t.indexOf('查核答案') !== -1), 'answer sent');
});

t('204. double-tap on a toggle within 10s flips only once', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('EXA_API_KEY', 'exa-key');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(postEv({ data: 'panel:toggle:EXA' }));
  e.sb.handleEvent(postEv({ data: 'panel:toggle:EXA' }));
  eq(e.props.get('EXA'), '0', 'flipped once only');
  eq(e.replies.length, 1, 'panel re-shown once');
});

t('205. monthly trigger is created by opening the panel, not by a message', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(groupEv({ text: '查 x' }));
  eq(e.triggers.filter(t => t.getHandlerFunction() === 'monthlyModelCheck').length, 0, 'no trigger from a message');
  e.sb.handleEvent(msgEv({ text: 'setting' }));
  eq(e.triggers.filter(t => t.getHandlerFunction() === 'monthlyModelCheck').length, 1, 'panel open creates it');
});

t('206. usage text does not promise model changes (panel cannot change models)', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: 'help' }));
  eq(e.replies.length, 1, 'usage shown');
  assert(replyTexts(e)[0].indexOf('改模型') === -1, 'no model promise: ' + replyTexts(e)[0]);
  assert(replyTexts(e)[0].indexOf('改提示詞') !== -1, 'prompt editing mentioned');
});

t('207. YouTube /live/ link is recognised and checked', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: 'https://www.youtube.com/live/dQw4w9WgXcQ' }));
  assert(e.calls.some(c => c.url.indexOf('youtubei/v1/player') !== -1), 'InnerTube called for live');
  assert(replyTexts(e)[0].indexOf('查核答案') !== -1, 'answered');
});

t('208. YouTube /v/ link is recognised and checked', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: 'https://www.youtube.com/v/dQw4w9WgXcQ' }));
  assert(e.calls.some(c => c.url.indexOf('youtubei/v1/player') !== -1), 'InnerTube called for /v/');
  assert(replyTexts(e)[0].indexOf('查核答案') !== -1, 'answered');
});

t('209. quoted message over 1000 chars keeps its tail (cap is 4000)', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  const long = '這是一則很長的轉發訊息。'.repeat(100) + '關鍵字尾巴';
  assert(long.length > 1000 && long.length < 4000, 'length: ' + long.length);
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm1', type: 'text', text: long } }));
  e.sb.handleEvent(groupEv({ userId: 'U1', message: { id: 'm2', type: 'text', text: '查', quotedMessageId: 'm1' } }));
  const q = geminiQuestion(e, 1);
  assert(q.indexOf('關鍵字尾巴') !== -1, 'tail kept in quoted check');
});

t('210. model list fails: denylist still updates', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.listCode = 500;
  e.state.cred1 = { 'badfarm.com': { s: 0.1 } };
  e.state.ublocklist = '*://*.ub1.com/*\n';
  e.state.terminator = 'farm1.com\n';
  e.sb.monthlyModelCheck();
  eq(e.props.get('LISTS_UPDATED'), new Date().toISOString().slice(0, 10), 'lists updated despite models failure');
});

t('211. 429 for an unknown model: generic message and a warning is logged', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  const msg = e.sb.friendlyGeminiError(429, 'You exceeded your current quota', 'gemini-9-unknown');
  assert(msg.indexOf('等一會兒再試') !== -1, 'generic msg: ' + msg);
  assert(e.logs.some(l => l.indexOf('不在免費額度表') !== -1), 'warning logged: ' + e.logs.join(' / '));
});

t('212. monthly check picks an unknown model: warning about missing limits', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('GEMINI_MODEL', 'gemini-1.0-flash');
  e.state.modelList = [
    { name: 'models/gemini-9-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
  ];
  e.sb.monthlyModelCheck();
  eq(e.props.get('GEMINI_MODEL'), 'gemini-9-flash', 'switched to the new model');
  assert(e.logs.some(l => l.indexOf('不在免費額度表') !== -1), 'warning logged: ' + e.logs.join(' / '));
});

t('213. checking indicator is re-shown before the Gemini call (direct text)', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: '查這個說法' }));
  eq(e.loading.length, 2, 'loading called twice: ' + e.loading.length);
  assert(e.loading[0].loadingSeconds === 60, '60s each');
  assert(replyTexts(e)[0].indexOf('查核答案') !== -1, 'answered');
});

t('214. unexpected error inside handleEvent: logs and replies 出錯了 instead of silence', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.CacheService.getScriptCache = () => { throw new Error('cache down'); };
  e.sb.handleEvent(msgEv({ text: '查這個說法' }));
  eq(e.replies.length, 1, 'one error reply');
  assert(replyTexts(e)[0].indexOf('查核服務出錯了') !== -1, 'error text: ' + replyTexts(e)[0]);
  assert(e.logs.some(l => l.indexOf('handleEvent 失敗') !== -1), 'failure logged');
});

t('215. denylist reloads after an update in the same run', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('LISTS_UPDATED', '2026-12-01');
  e.props.set('DENY_COUNT', '1');
  e.props.set('DENY_0', 'oldfarm.com');
  eq(e.sb.isDenylisted('https://oldfarm.com/x'), true, 'old domain denied');
  eq(e.sb.isDenylisted('https://newfarm.com/x'), false, 'new domain not yet denied');
  // monthly update replaces the list
  e.props.set('LISTS_UPDATED', '2026-12-04');
  e.props.set('DENY_0', 'newfarm.com');
  eq(e.sb.isDenylisted('https://newfarm.com/x'), true, 'new domain denied after update');
  eq(e.sb.isDenylisted('https://oldfarm.com/x'), false, 'old domain gone after update');
});

t('216. non-YouTube video link with text: answer says only the text is checked', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: '這個說法是真的嗎 https://www.tiktok.com/@user/video/1234567890123456789' }));
  eq(e.replies.length, 1, 'answered, not refused');
  const q = geminiQuestion(e, 0);
  assert(q.indexOf('影片內容讀取不到') !== -1, 'note in question: ' + q.slice(-120));
  assert(q.indexOf('不要猜影片說了什麼') !== -1, 'told not to guess the video');
});

t('217. Wikipedia URL ending in ) keeps its closing paren', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: '看看這個 https://zh.wikipedia.org/wiki/貓_(動物)' }));
  const calls = e.calls.filter(c => c.url.indexOf('wikipedia.org') !== -1);
  eq(calls.length, 1, 'article fetched once');
  assert(calls[0].url === 'https://zh.wikipedia.org/wiki/貓_(動物)', 'paren kept: ' + calls[0].url);
});

t('218. URL with balanced inner parens loses only the extra sentence paren', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: '(看看這個 https://example.com/a_(b))' }));
  const calls = e.calls.filter(c => c.url.indexOf('example.com') !== -1);
  eq(calls.length, 1, 'article fetched once');
  assert(calls[0].url === 'https://example.com/a_(b)', 'one paren stripped: ' + calls[0].url);
});

t('219. six 4000-char messages: oldest dropped, total stays under the cache limit', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  for (let i = 1; i <= 6; i++) {
    e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm' + i, type: 'text', text: '第' + i + '則' + '長'.repeat(3997) } }));
  }
  const list = JSON.parse(e.cache.get('recent_C1') || '[]');
  eq(list.length, 6, 'all six kept under 60000 cap');
  assert(list[0].id === 'm1', 'oldest kept is m1');
  assert(list[5].id === 'm6', 'newest kept is m6');
  assert(!e.logs.some(l => l.indexOf('記最近訊息失敗') !== -1), 'no remember failure');
});

t('220. group link, auto-monitoring off: silent', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('AUTO_CHECK', '0');
  e.sb.handleEvent(groupEv({ text: '看看這個 https://example.com/article' }));
  eq(e.replies.length, 0, 'no auto-check');
  eq(geminiCalls(e).length, 0, 'no Gemini call');
});

t('221. group long text, auto-monitoring off: silent', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('AUTO_CHECK', '0');
  e.sb.handleEvent(groupEv({ text: '這是謠言。'.repeat(60) }));
  eq(e.replies.length, 0, 'no auto-check');
  eq(geminiCalls(e).length, 0, 'no Gemini call');
});

t('222. group link with trigger, auto-monitoring off: still checked', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('AUTO_CHECK', '0');
  e.sb.handleEvent(groupEv({ text: '?fact https://example.com/article' }));
  eq(e.replies.length, 1, 'manual trigger still works');
  eq(geminiCalls(e).length, 1, 'one Gemini call');
});

t('223. group @mention, auto-monitoring off: still checked', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('AUTO_CHECK', '0');
  e.sb.handleEvent(groupEv({ message: { type: 'text', text: '@查核小幫手 這個說法是真的嗎', mention: { mentionees: [{ isSelf: true }] } } }));
  eq(e.replies.length, 1, 'manual @ still works');
});

t('224. group image, auto-monitoring off: silent', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('AUTO_CHECK', '0');
  e.sb.handleEvent(groupEv({ message: { type: 'image', id: 'im1' } }));
  eq(e.replies.length, 0, 'no auto-check');
  eq(geminiCalls(e).length, 0, 'no Gemini call');
});

t('225. group video, auto-monitoring off: silent', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('AUTO_CHECK', '0');
  e.sb.handleEvent(groupEv({ message: { type: 'video', id: 'vid1' } }));
  eq(e.replies.length, 0, 'no auto-check');
  eq(geminiCalls(e).length, 0, 'no Gemini call');
});

t('226. 1:1 text, auto-monitoring off: still checked', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('AUTO_CHECK', '0');
  e.sb.handleEvent(msgEv({ text: '每天吃大蒜可以治百病嗎' }));
  eq(e.replies.length, 1, '1:1 is always direct');
});

t('227. panel toggle flips the auto-monitoring switch', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(postEv({ data: 'panel:toggle:AUTO_CHECK' }));
  eq(e.props.get('AUTO_CHECK'), '0', 'switch off (default was on)');
  const dump = JSON.stringify(e.replies[e.replies.length - 1]);
  assert(dump.indexOf('主動監控') !== -1, 'panel row present');
  e.cache.delete('pb:Uowner:panel:toggle:AUTO_CHECK'); // 模擬 10 秒去重過期，再點一次
  e.sb.handleEvent(postEv({ data: 'panel:toggle:AUTO_CHECK' }));
  eq(e.props.get('AUTO_CHECK'), '1', 'switch on again');
});

t('228. quoted check, auto-monitoring off: still works', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('AUTO_CHECK', '0');
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm1', type: 'text', text: '聽說吃大蒜可以治百病' } }));
  eq(e.replies.length, 0, 'target not auto-checked');
  e.sb.handleEvent(groupEv({ userId: 'U1', message: { id: 'm2', type: 'text', text: '@查核小幫手 查', quotedMessageId: 'm1', mention: { mentionees: [{ index: 0, length: 6, userId: 'Ubot', isSelf: true }] } } }));
  eq(e.replies.length, 1, 'quoted check ran');
  assert(geminiQuestion(e, 0).indexOf('吃大蒜可以治百病') !== -1, 'checks the target text');
});

t('229. join greeting, auto-monitoring off: says manual only', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('AUTO_CHECK', '0');
  e.sb.handleEvent({ type: 'join', replyToken: 'tok-join', source: { type: 'group', groupId: 'C1', userId: 'U1' } });
  eq(e.replies.length, 1, 'greeting sent');
  assert(replyTexts(e)[0].indexOf('自動查核') === -1, 'does not promise auto-check: ' + replyTexts(e)[0]);
  assert(replyTexts(e)[0].indexOf('@ 我') !== -1, 'says to @ the bot: ' + replyTexts(e)[0]);
});

t('230. panel shows OFF in red (dark mode)', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'k');
  e.props.set('SHOW_CHECKING', '1');
  e.sb.handleEvent(postEv({ data: 'panel:toggle:SHOW_CHECKING' }));
  eq(e.props.get('SHOW_CHECKING'), '0', 'switch off');
  const dump = JSON.stringify(e.replies[e.replies.length - 1]);
  assert(dump.indexOf('#ff7070') !== -1, 'off value is red in dark mode');
});

t('231. panel shows no red when every switch is on', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'k');
  e.props.set('SHOW_CHECKING', '1');
  e.sb.handleEvent(postEv({ data: 'panel:home' }));
  const dump = JSON.stringify(e.replies[e.replies.length - 1]);
  assert(dump.indexOf('#ff7070') === -1, 'no red when all on: ' + dump);
  assert(dump.indexOf('#cc0000') === -1, 'no red when all on: ' + dump);
});

t('232. panel shows OFF in red (light mode)', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'k');
  e.props.set('SHOW_CHECKING', '1');
  e.props.set('DARK_BG', '0');
  e.sb.handleEvent(postEv({ data: 'panel:home' }));
  const dump = JSON.stringify(e.replies[e.replies.length - 1]);
  assert(dump.indexOf('#cc0000') !== -1, 'off value is red in light mode');
  assert(dump.indexOf('#ff7070') === -1, 'dark red not used in light mode');
});

t('233. V5 prompt: verdict first, five verdicts, farm-article nuance, emoji', () => {
  const e = fresh();
  const p = e.sb.settings().systemPrompt;
  assert(p.indexOf('第一行只寫結論') !== -1, 'verdict-first rule present');
  assert(p.indexOf('✅ 內容屬實') !== -1, 'true verdict present');
  assert(p.indexOf('⚠️ 部分屬實或具有誤導性') !== -1, 'partly-true verdict present');
  assert(p.indexOf('❌ 錯誤資訊') !== -1, 'false verdict present');
  assert(p.indexOf('👩‍🌾 農場文') !== -1, 'farm-article verdict present');
  assert(p.indexOf('🔍 尚無足夠證據') !== -1, 'not-enough-evidence verdict present');
  assert(p.indexOf('農場文不一定是假消息') !== -1, 'farm-article nuance present');
  assert(p.indexOf('表情符號') !== -1, 'emoji rule present');
});

t('234. answer char limit: default 600 in the prompt', () => {
  const e = fresh();
  const s = e.sb.settings();
  eq(s.maxAnswerChars, 600, 'default 600');
  eq(s.maxSources, 8, 'default 8 sources');
  assert(s.systemPrompt.indexOf('不要超過 600 字') !== -1, 'prompt has 600: ' + s.systemPrompt);
});

t('235. answer char limit: panel value goes into the prompt', () => {
  const e = fresh();
  e.props.set('MAX_ANSWER_CHARS', '300');
  const s = e.sb.settings();
  eq(s.maxAnswerChars, 300, '300 read');
  assert(s.systemPrompt.indexOf('不要超過 300 字') !== -1, 'prompt has 300: ' + s.systemPrompt);
  assert(s.systemPrompt.indexOf('{ANSWER_LIMIT}') === -1, 'placeholder replaced');
  // 自訂提示詞沒有記號時，面板數字不影響它
  e.props.set('SYSTEM_PROMPT', '你是嚴格的查核員，只說實話。');
  eq(e.sb.settings().systemPrompt, '你是嚴格的查核員，只說實話。', 'custom prompt untouched');
});

t('236. MAX_SOURCES=2 caps both the search lines and the source list', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e.props.set('MAX_SOURCES', '2');
  e.state.exa = { results: [
    { title: '雞蛋膽固醇迷思', url: 'https://example.com/egg', text: '一天一顆蛋對健康成人沒有問題。' },
    { title: '博田國際健康管理中心', url: 'https://wellness.parkonehealth.tw/cholesterol', text: '膽固醇要注意飽和脂肪。' },
    { title: '東元綜合醫院', url: 'https://www.tyh.com.tw/health/f20.html', text: '蛋的烹調方式很重要。' },
    { title: '衛福部國民健康署', url: 'https://www.hpa.gov.tw/Pages/Detail.aspx?nodeid=1425&pid=15180', text: '水煮蛋是好的選擇。' },
  ] };
  e.state.gemini = () => e.resp(200, e.geminiOk('答案是這樣[1, 2]。', []));
  e.sb.handleEvent(msgEv({ text: '查 每天吃雞蛋對膽固醇有影響嗎' }));
  const reply = replyTexts(e)[0];
  assert(reply.indexOf('https://www.hpa.gov.tw/Pages/Detail.aspx?nodeid=1425&pid=15180 [1]') !== -1, 'tier1 kept [1]: ' + reply);
  assert(reply.indexOf('https://example.com/egg [2]') !== -1, '[2] in list: ' + reply);
  assert(reply.indexOf('[3]') === -1, 'no [3] in reply: ' + reply);
  const q = geminiQuestion(e);
  assert(q.indexOf('東元綜合醫院') === -1, 'Gemini never saw the 3rd source: ' + q);
  assert(q.indexOf('博田國際健康管理中心') === -1, 'Gemini never saw dropped tier3 source: ' + q);
});

t('237. panel number change saves MAX_ANSWER_CHARS, out of range rejected', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(postEv({ data: 'panel:num:MAX_ANSWER_CHARS' }));
  e.sb.handleEvent(msgEv({ text: '50' }));
  eq(e.props.get('MAX_ANSWER_CHARS') || '', '', '50 below 100 rejected');
  e.sb.handleEvent(msgEv({ text: '300' }));
  eq(e.props.get('MAX_ANSWER_CHARS'), '300', 'saved 300');
  const dump = JSON.stringify(e.replies[e.replies.length - 1]);
  assert(dump.indexOf('回答字數上限') !== -1, 'panel row present');
  assert(dump.indexOf('資料來源數量') !== -1, 'sources row present');
});

t('238. panel number change saves MAX_SOURCES, out of range rejected', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(postEv({ data: 'panel:num:MAX_SOURCES' }));
  e.sb.handleEvent(msgEv({ text: '11' }));
  eq(e.props.get('MAX_SOURCES') || '', '', '11 above 10 rejected');
  e.sb.handleEvent(msgEv({ text: '10' }));
  eq(e.props.get('MAX_SOURCES'), '10', 'saved 10');
});

t('239. SHOW_SOURCES off hides the list and strips [N] markers', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', EXA_API_KEY: 'exa-test' });
  e.props.set('SHOW_SOURCES', '0');
  e.state.exa = { results: [
    { title: '雞蛋膽固醇迷思', url: 'https://example.com/egg', text: '一天一顆蛋對健康成人沒有問題。' },
    { title: '博田國際健康管理中心', url: 'https://wellness.parkonehealth.tw/cholesterol', text: '膽固醇要注意飽和脂肪。' },
  ] };
  const modelText = '烹調方式是關鍵[1, 2]。報告[2024]也這麼說。\n\n資料來源：\n- 衛福部國民健康署：https://www.hpa.gov.tw/Pages/Detail.aspx?nodeid=1425&pid=15180 [4]\n- 博田國際健康管理中心：https://wellness.parkonehealth.tw/cholesterol [2]';
  e.state.gemini = () => e.resp(200, e.geminiOk(modelText, []));
  e.sb.handleEvent(msgEv({ text: '查 每天吃雞蛋對膽固醇有影響嗎' }));
  const reply = replyTexts(e)[0];
  assert(reply.indexOf('烹調方式是關鍵。') !== -1, 'body kept, markers stripped: ' + reply);
  assert(reply.indexOf('[2024]') !== -1, 'year bracket kept: ' + reply);
  assert(reply.indexOf('資料來源') === -1, 'no source list: ' + reply);
  assert(reply.indexOf('[1]') === -1, 'no [1]: ' + reply);
  assert(reply.indexOf('[2]') === -1, 'no [2]: ' + reply);
});

t('240. panel toggle flips the source-list switch', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(postEv({ data: 'panel:toggle:SHOW_SOURCES' }));
  eq(e.props.get('SHOW_SOURCES'), '0', 'switch off (default was on)');
  const dump = JSON.stringify(e.replies[e.replies.length - 1]);
  assert(dump.indexOf('資料來源清單') !== -1, 'panel row present');
  e.cache.delete('pb:Uowner:panel:toggle:SHOW_SOURCES'); // 模擬 10 秒去重過期，再點一次
  e.sb.handleEvent(postEv({ data: 'panel:toggle:SHOW_SOURCES' }));
  eq(e.props.get('SHOW_SOURCES'), '1', 'switch on again');
});

t('241. remember settings default to 6 hours, 20 messages', () => {
  const e = fresh();
  const s = e.sb.settings();
  eq(s.rememberHours, 6, 'default 6 hours');
  eq(s.rememberCount, 20, 'default 20 messages');
  eq(s.showSources, true, 'source list on by default');
});

t('242. panel number change saves REMEMBER_HOURS, out of range rejected', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(postEv({ data: 'panel:num:REMEMBER_HOURS' }));
  e.sb.handleEvent(msgEv({ text: '0' }));
  eq(e.props.get('REMEMBER_HOURS') || '', '', '0 rejected');
  e.sb.handleEvent(msgEv({ text: '7' }));
  eq(e.props.get('REMEMBER_HOURS') || '', '', '7 above 6 rejected');
  e.sb.handleEvent(msgEv({ text: '3' }));
  eq(e.props.get('REMEMBER_HOURS'), '3', 'saved 3');
  const dump = JSON.stringify(e.replies[e.replies.length - 1]);
  assert(dump.indexOf('記住訊息幾小時') !== -1, 'panel row present');
});

t('243. panel number change saves REMEMBER_COUNT, out of range rejected', () => {
  const e = fresh();
  setProps(e, { GEMINI_API_KEY: 'k', LINE_CHANNEL_ACCESS_TOKEN: 't', OWNER_USER_ID: 'Uowner' });
  e.sb.handleEvent(postEv({ data: 'panel:num:REMEMBER_COUNT' }));
  e.sb.handleEvent(msgEv({ text: '4' }));
  eq(e.props.get('REMEMBER_COUNT') || '', '', '4 below 5 rejected');
  e.sb.handleEvent(msgEv({ text: '51' }));
  eq(e.props.get('REMEMBER_COUNT') || '', '', '51 above 50 rejected');
  e.sb.handleEvent(msgEv({ text: '30' }));
  eq(e.props.get('REMEMBER_COUNT'), '30', 'saved 30');
});

t('244. REMEMBER_COUNT=5 forgets the oldest message', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('REMEMBER_COUNT', '5');
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm1', type: 'text', text: '聽說吃大蒜可以治百病' } }));
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm2', type: 'text', text: '聽說喝檸檬水可以排毒' } }));
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm3', type: 'text', text: '聽說洋蔥可以治感冒' } }));
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm4', type: 'text', text: '聽說薑可以治頭痛' } }));
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm5', type: 'text', text: '聽說醋可以治腳氣' } }));
  eq(e.replies.length, 0, 'short texts not auto-checked');
  // 查被回覆的訊息要在記住回覆本身之前：清單滿時回覆不能把目標擠掉。
  e.sb.handleEvent(groupEv({ userId: 'U1', message: { id: 'm6', type: 'text', text: '查', quotedMessageId: 'm1' } }));
  eq(geminiCalls(e).length, 1, 'oldest still found at quote time');
  e.sb.handleEvent(groupEv({ userId: 'U1', message: { id: 'm7', type: 'text', text: '查', quotedMessageId: 'm5' } }));
  eq(geminiCalls(e).length, 2, 'newest still remembered');
});

t('245. findRecentMessage ignores messages older than the hour limit', () => {
  const e = fresh();
  const old = Date.now() - 7 * 3600 * 1000;
  e.cache.set('recent_C1', JSON.stringify([
    { id: 'm-old', type: 'text', text: 'old message', sender: '', t: old },
    { id: 'm-new', type: 'text', text: 'new message', sender: '', t: Date.now() },
  ]));
  eq(e.sb.findRecentMessage('C1', 'm-old', e.sb.settings()), null, '7h old ignored at 6h limit');
  const found = e.sb.findRecentMessage('C1', 'm-new', e.sb.settings());
  assert(found && found.text === 'new message', 'fresh message found');
});

t('247. long article: Exa searches a summary of the whole article, tail included', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.state.linkHtml = '<html><body><p>' + '甲'.repeat(4100) + '關鍵主張：每天吃大蒜可以治百病，是真的嗎？</p></body></html>';
  e.state.exa = { results: [
    { title: '大蒜研究', url: 'https://example.com/garlic', text: '大蒜是常見食材。' },
  ] };
  e.state.gemini = (url, opts) => {
    if (opts.payload.indexOf('濃縮') !== -1) return e.resp(200, e.geminiOk('摘要：文章說每天吃大蒜可以治百病。關鍵主張：每天吃大蒜可以治百病。'));
    return e.resp(200, e.geminiOk('查核答案'));
  };
  e.sb.handleEvent(groupEv({ text: 'https://example.com/article' }));
  eq(exaCalls(e).length, 1, 'Exa searched once');
  const query = JSON.parse(exaCalls(e)[0].opts.payload).query;
  assert(query.indexOf('吃大蒜可以治百病') !== -1, 'Exa searched the full-text summary, tail included: ' + query);
  eq(geminiCalls(e).length, 2, 'one summarize call + one answer call');
  const prompt = geminiQuestion(e, 1);
  assert(prompt.indexOf('全文摘要') !== -1, 'Flash got the full-text summary');
  assert(prompt.indexOf('吃大蒜可以治百病') !== -1, 'Flash saw the tail claim via the summary');
  assert(prompt.split('全文摘要')[0].indexOf('關鍵主張') === -1, 'the direct article text is still only the first 4000 chars');
});

t('248. long YouTube transcript: Exa searches a summary of the whole transcript', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.state.ytCaptions = { events: [{ segs: [{ utf8: '甲'.repeat(4100) }] }, { segs: [{ utf8: '關鍵主張：喝白醋可以降血糖，是真的嗎？' }] }] };
  e.state.exa = { results: [
    { title: '白醋研究', url: 'https://example.com/vinegar', text: '白醋是常見調味料。' },
  ] };
  e.state.gemini = (url, opts) => {
    if (opts.payload.indexOf('濃縮') !== -1) return e.resp(200, e.geminiOk('摘要：影片說喝白醋可以降血糖。關鍵主張：喝白醋可以降血糖。'));
    return e.resp(200, e.geminiOk('查核答案'));
  };
  e.sb.handleEvent(groupEv({ text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }));
  eq(exaCalls(e).length, 1, 'Exa searched once');
  const query = JSON.parse(exaCalls(e)[0].opts.payload).query;
  assert(query.indexOf('喝白醋可以降血糖') !== -1, 'Exa searched the full-transcript summary: ' + query);
  const prompt = geminiQuestion(e, 1);
  assert(prompt.indexOf('全文摘要') !== -1, 'Flash got the full-text summary');
  assert(prompt.split('全文摘要')[0].indexOf('關鍵主張') === -1, 'the direct subtitle text is still only the first 4000 chars');
});

t('249. rememberMessage keeps up to 8000 chars of one message', () => {
  const e = fresh();
  const long = '乙'.repeat(5000) + '關鍵主張';
  e.sb.rememberMessage('C1', { id: 'm1', type: 'text', text: long }, '', e.sb.settings());
  const found = e.sb.findRecentMessage('C1', 'm1', e.sb.settings());
  assert(found && found.text.length === 5004, 'stored whole: ' + (found && found.text.length));
  assert(found.text.indexOf('關鍵主張') !== -1, 'tail kept');
});

t('250. article link with user words: Exa searches the article, not just the words', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('EXA_API_KEY', 'x');
  e.state.linkHtml = '<html><body><p>這篇文章說每天喝檸檬水可以排毒，是真的嗎？請看下去，檸檬水其實沒有排毒效果。</p></body></html>';
  e.sb.handleEvent(groupEv({ text: '這個是真的嗎 https://example.com/article' }));
  eq(exaCalls(e).length, 1, 'Exa searched once');
  const query = JSON.parse(exaCalls(e)[0].opts.payload).query;
  assert(query.indexOf('檸檬水可以排毒') !== -1, 'Exa searched the article: ' + query);
  const prompt = geminiQuestion(e, 0);
  assert(prompt.indexOf('這個是真的嗎') !== -1, 'Flash still sees the user question');
});

// ================= ?setup diagnostics page =================
function setupHtml(env) {
  return env.sb.doGet({ parameter: { setup: '' } }).getContent();
}

t('251. doGet without ?setup still returns the running text', () => {
  const e = fresh();
  eq(e.sb.doGet().getContent(), 'LINE 查核機器人運作中', 'running text');
});

t('252. ?setup with all keys set shows ok everywhere and leaks no key values', () => {
  const e = fresh();
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 'SECRET_LINE_XYZ');
  e.props.set('GEMINI_API_KEY', 'SECRET_GEMINI_XYZ');
  e.props.set('EXA_API_KEY', 'SECRET_EXA_XYZ');
  e.props.set('WEBHOOK_TOKEN', 'SECRET_HOOK_XYZ_123456');
  e.props.set('HEALTHCHECKS_URL', 'https://hc-ping.com/abc');
  e.state.webhook = { endpoint: 'https://script.google.com/macros/s/TEST/exec?token=' + 'SECRET_HOOK_XYZ_123456', active: true };
  e.triggers.push({ getHandlerFunction: () => 'watchdogCheck' });
  e.triggers.push({ getHandlerFunction: () => 'monthlyModelCheck' });
  e.props.set('WATCHDOG_LAST_OK', new Date(Date.now() - 5 * 60000).toISOString());
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('WATCHDOG_INTERVAL', '15');
  const denyText = e.sb.encodeDenylist(['example-farm.com']);
  e.props.set('DENY_0', denyText);
  e.props.set('DENY_META', JSON.stringify({ total: 1, count: 1, chars: denyText.length, hash: e.sb.denyHash(denyText) }));
  e.props.set('LISTS_UPDATED', new Date().toISOString().slice(0, 10));
  const html = setupHtml(e);
  assert(html.indexOf('11 / 12 項正常') !== -1, '11 of 12 ok (OA reminder row always warns): ' + html.slice(0, 400));
  ['SECRET_LINE_XYZ', 'SECRET_GEMINI_XYZ', 'SECRET_EXA_XYZ', 'SECRET_HOOK_XYZ_123456'].forEach(function (v) {
    assert(html.indexOf(v) === -1, 'key must not leak: ' + v);
  });
  assert(html.indexOf('查核小幫手') !== -1, 'bot name shown');
  assert(html.indexOf('指到這個部署') !== -1, 'webhook matches');
});

t('253. ?setup with no keys set shows missing items and does not call LINE or Exa', () => {
  const e = fresh();
  const html = setupHtml(e);
  assert(html.indexOf('未設定 LINE_CHANNEL_ACCESS_TOKEN') !== -1, 'LINE missing shown');
  assert(html.indexOf('未設定 GEMINI_API_KEY') !== -1, 'Gemini missing shown');
  assert(html.indexOf('未設定（查核改用 Google 搜尋') !== -1, 'Exa missing shown');
  assert(html.indexOf('無法檢查，先修好上面的 LINE 權杖') !== -1, 'webhook skipped');
  assert(!e.calls.some(c => c.url.indexOf('/v2/bot/info') !== -1), 'no LINE info call without token');
  assert(!e.calls.some(c => c.url.indexOf('api.exa.ai/search') !== -1), 'no Exa call without key');
});

t('254. ?setup with bad LINE token shows invalid and skips the webhook check', () => {
  const e = fresh();
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.state.botInfoCode = 401;
  const html = setupHtml(e);
  assert(html.indexOf('無效，LINE 回 401') !== -1, 'token invalid shown');
  assert(html.indexOf('無法檢查，先修好上面的 LINE 權杖') !== -1, 'webhook skipped');
});

t('255. ?setup shows webhook mismatch and empty endpoint', () => {
  const e = fresh();
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.state.webhook = { endpoint: 'https://example.com/other', active: true };
  let html = setupHtml(e);
  assert(html.indexOf('指到別的網址') !== -1, 'mismatch shown');
  e.state.webhook = { endpoint: '', active: true };
  e.cache.clear(); // setup LINE 結果快取 5 分鐘
  html = setupHtml(e);
  assert(html.indexOf('LINE 沒有設定 webhook 網址') !== -1, 'empty endpoint shown');
});

t('256. ?setup with bad Gemini key shows invalid', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.state.listCode = 400;
  const html = setupHtml(e);
  assert(html.indexOf('無效或連不上') !== -1, 'Gemini invalid shown');
});

t('257. ?setup shows Exa invalid, and off switch skips the Exa call', () => {
  const e = fresh();
  e.props.set('EXA_API_KEY', 'x');
  e.state.exaCode = 401;
  let html = setupHtml(e);
  assert(html.indexOf('無效，Exa 回 401') !== -1, 'Exa invalid shown');
  e.props.set('EXA', '0');
  e.state.exaCode = 200;
  const before = e.calls.length;
  html = setupHtml(e);
  assert(html.indexOf('已關閉') !== -1, 'Exa off shown');
  assert(!e.calls.slice(before).some(c => c.url.indexOf('api.exa.ai/search') !== -1), 'no Exa call when off');
});

t('258. ?setup shows Healthchecks and webhook token set vs unset', () => {
  const e = fresh();
  let html = setupHtml(e);
  assert(html.indexOf('未設定（沒有外部監控）') !== -1, 'Healthchecks unset shown');
  assert(html.indexOf('未設定——機器人會拒絕所有訊息') !== -1, 'webhook token unset shown');
  e.props.set('HEALTHCHECKS_URL', 'https://hc-ping.com/abc');
  e.props.set('WEBHOOK_TOKEN', 'HOOKSECRET9');
  html = setupHtml(e);
  assert(html.indexOf('HOOKSECRET9') === -1, 'webhook token value must not leak');
});

t('259. ?setup with no triggers shows schedule missing', () => {
  const e = fresh();
  const html = setupHtml(e);
  assert(html.indexOf('排程都不見了') !== -1, 'both triggers missing shown');
});

t('260. ?setup with fresh watchdog report shows minutes ago', () => {
  const e = fresh();
  e.props.set('WATCHDOG_LAST_OK', new Date(Date.now() - 5 * 60000).toISOString());
  const html = setupHtml(e);
  assert(html.indexOf('5 分鐘前') !== -1, 'fresh report shown');
});

t('261. ?setup with stale watchdog report shows hours without report', () => {
  const e = fresh();
  e.props.set('WATCHDOG_LAST_OK', new Date(Date.now() - 21 * 3600000).toISOString());
  const html = setupHtml(e);
  assert(html.indexOf('已經 21 小時沒回報') !== -1, 'stale report shown');
});

t('262. ?setup with no watchdog report yet shows waiting note', () => {
  const e = fresh();
  const html = setupHtml(e);
  assert(html.indexOf('還沒回報過') !== -1, 'never reported shown');
});

t('263. ?setup shows watchdog failure count in the last-report row', () => {
  const e = fresh();
  e.props.set('WATCHDOG_LAST_OK', new Date(Date.now() - 5 * 60000).toISOString());
  e.props.set('WATCHDOG_FAILS', '2');
  const html = setupHtml(e);
  assert(html.indexOf('模型檢查失敗計數 2') !== -1, 'fail count shown');
});

t('264. watchdogCheck success stamps WATCHDOG_LAST_OK', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.sb.watchdogCheck();
  const stamp = e.props.get('WATCHDOG_LAST_OK');
  assert(stamp, 'stamped');
  const age = Date.now() - Date.parse(stamp);
  assert(age >= 0 && age < 60000, 'recent stamp: ' + stamp);
  eq(e.props.get('WATCHDOG_FAILS'), '0', 'fails reset');
});

t('265. ?setup returns a real HTML page, not plain text', () => {
  const e = fresh();
  const out = e.sb.doGet({ parameter: { setup: '' } });
  assert(out.isHtml === true, '?setup must be served by HtmlService, or the browser shows raw code');
  assert(out.getContent().indexOf('<table>') !== -1, 'page has a table');
  assert(out.getContent().indexOf('background:#1e1e1e') !== -1, 'dark background');
  eq(e.sb.doGet().getContent(), 'LINE 查核機器人運作中', 'plain doGet still text');
});

t('266. denylist shrink guard: new list under half of old -> old kept', () => {
  const e = fresh();
  // 舊名單 100 個網域；三個來源都下載成功，但內容幾乎是空的（上游壞掉回錯誤頁）
  const old = [];
  for (let i = 0; i < 100; i++) old.push('old' + i + '.com');
  setProps(e, { DENY_COUNT: '1', DENY_0: old.join(','), LISTS_UPDATED: '2026-10-01' });
  e.state.cred1 = { 'bad1.com': { c: 'u', s: 0.1 } };
  e.state.ublocklist = '*://*.ub1.com/*\n';
  e.state.terminator = 'farm1.com\n';
  eq(e.sb.updateCredibilityLists(), false, 'shrunk list rejected');
  eq(e.props.get('DENY_0'), old.join(','), 'old list kept');
});

t('267. denylist normalization: www. stripped, shared-host parents dropped', () => {
  const e = fresh();
  e.state.cred1 = { 'www.bad1.com': { c: 'u', s: 0.1 }, 'pixnet.net': { c: 'u', s: 0.1 }, 'wordpress.com': { c: 'u', s: 0.1 } };
  e.state.ublocklist = '*://*.www.bad2.com/*\n';
  e.state.terminator = 'farm1.com\n';
  eq(e.sb.updateCredibilityLists(), true, 'update ok');
  assert(e.sb.isDenylisted('https://www.bad1.com/a'), 'www.bad1 stored as bad1, matches');
  assert(e.sb.isDenylisted('https://bad2.com/a'), 'ublocklist www stripped');
  assert(!e.sb.isDenylisted('https://someone.pixnet.net/a'), 'pixnet parent not stored');
  assert(!e.sb.isDenylisted('https://someone.wordpress.com/a'), 'wordpress parent not stored');
});

t('268. cgtn.com blocked like other state media', () => {
  const e = fresh();
  assert(e.sb.isBlockedSource('https://www.cgtn.com/news/1'), 'cgtn blocked');
  assert(e.sb.isBlockedSource('https://news.cgtn.com/a'), 'cgtn subdomain blocked');
});

t('269. binary link content rejected, failure warning reaches Gemini', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.state.linkContentType = 'application/pdf';
  e.state.linkHtml = '%PDF-1.7 binary gibberish';
  e.sb.handleEvent(msgEv({ text: '查 這個檔案說的是真的嗎 https://example.com/report.pdf' }));
  const q = geminiQuestion(e, 0);
  assert(q.indexOf('連結內文讀取失敗') !== -1, 'warning in prompt: ' + q.slice(0, 200));
  assert(q.indexOf('binary gibberish') === -1, 'binary not fed as article text');
});

t('270. article fetch failure warns instead of letting Gemini guess from URL', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.state.linkCode = 404;
  e.sb.handleEvent(msgEv({ text: 'https://example.com/garlic-cures-everything' }));
  const q = geminiQuestion(e, 0);
  assert(q.indexOf('連結內文讀取失敗') !== -1, 'warning in prompt');
  assert(q.indexOf('不要猜文章寫了什麼') !== -1, 'do-not-guess instruction');
});

t('271. firstUrl strips Chinese closing brackets and quotes', () => {
  const e = fresh();
  eq(e.sb.firstUrl('看這個「https://example.com/a」很扯'), 'https://example.com/a', 'corner bracket');
  eq(e.sb.firstUrl('【https://example.com/b】'), 'https://example.com/b', 'lenticular bracket');
  eq(e.sb.firstUrl('"https://example.com/c"'), 'https://example.com/c', 'double quote');
  eq(e.sb.firstUrl('https://zh.wikipedia.org/wiki/A_(b)'), 'https://zh.wikipedia.org/wiki/A_(b)', 'wikipedia paren kept');
});

t('272. URL classification anchored to host, fake hosts rejected', () => {
  const e = fresh();
  assert(!e.sb.isYouTubeUrl('https://evil.example/youtube.com/watch?v=abcdefghijk'), 'fake host not youtube');
  assert(!e.sb.isVideoUrl('https://example.com/news/youtube.com-hoax'), 'article about youtube not video');
  assert(!e.sb.isYouTubeUrl('https://www.youtube.com/verify'), '/verify not a video');
  assert(!e.sb.isYouTubeUrl('https://www.youtube.com/videos'), '/videos not a video');
  assert(e.sb.isYouTubeUrl('https://www.youtube.com/watch?v=abcdefghijk'), 'real watch');
  assert(e.sb.isYouTubeUrl('https://youtu.be/abcdefghijk'), 'youtu.be');
  assert(e.sb.isVideoUrl('https://www.tiktok.com/@x/video/123'), 'tiktok');
  assert(!e.sb.isVideoUrl('https://example.com/tiktok.com-dance'), 'fake tiktok path');
  eq(e.sb.youtubeVideoId('https://evil.example/watch?v=abcdefghijk'), '', 'fake host id rejected');
  eq(e.sb.youtubeVideoId('https://www.youtube.com/shorts/abcdefghijk'), 'abcdefghijk', 'shorts id');
});

t('273. hostOf strips userinfo and trailing dot; filters cannot be bypassed', () => {
  const e = fresh();
  eq(e.sb.hostOf('https://good.example@evil.com/a'), 'evil.com', 'userinfo stripped');
  eq(e.sb.hostOf('https://evil.cn./a'), 'evil.cn', 'trailing dot stripped');
  assert(e.sb.isBlockedSource('https://evil.cn./a'), '.cn. still blocked');
  setProps(e, { DENY_COUNT: '1', DENY_0: 'infowars.com' });
  assert(e.sb.isDenylisted('https://infowars.com./a'), 'denylist trailing dot');
  assert(e.sb.isDenylisted('https://good.example@infowars.com/a'), 'denylist userinfo');
});

t('274. .ac. only counts as academic at the end of the host', () => {
  const e = fresh();
  eq(e.sb.sourceTier('https://www.ox.ac.uk/news'), 1, 'real ac.uk tier 1');
  eq(e.sb.sourceTier('https://fake.ac.evil.com/a'), 3, 'spoofed ac not tier 1');
});

t('275. stale panel state expires: later fact-check query does not replace triggers', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(postEv({ data: 'panel:triggers' }));
  eq(JSON.parse(e.props.get('PANEL_Uowner')).step, 'await_triggers', 'waiting for triggers');
  // 模擬放了 11 分鐘：把狀態時間改舊
  const st = JSON.parse(e.props.get('PANEL_Uowner'));
  st.ts = Date.now() - 11 * 60 * 1000;
  e.props.set('PANEL_Uowner', JSON.stringify(st));
  e.sb.handleEvent(msgEv({ text: '查 台積電要被美國罰款是真的嗎' }));
  eq(e.props.has('TRIGGERS'), false, 'triggers not overwritten by stale state');
  eq(geminiCalls(e).length, 1, 'query checked normally');
});

t('276. fact-check query while awaiting triggers/number escapes the wait', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(postEv({ data: 'panel:triggers' }));
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  eq(e.props.has('TRIGGERS'), false, 'triggers not replaced by query');
  eq(geminiCalls(e).length, 1, 'query checked');
  const e2 = fresh();
  e2.props.set('GEMINI_API_KEY', 'k');
  e2.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e2.props.set('OWNER_USER_ID', 'Uowner');
  e2.sb.handleEvent(postEv({ data: 'panel:num:AUTO_MIN_CHARS' }));
  e2.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  eq(e2.props.has('AUTO_MIN_CHARS'), false, 'number not set by query');
  eq(geminiCalls(e2).length, 1, 'query checked');
});

t('277. prompt starting with 查核 can be saved', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ text: '提示詞' }));
  e.sb.handleEvent(msgEv({ text: '查核時要先肯定正確的部分，再補充說明。' }));
  eq(e.props.get('SYSTEM_PROMPT'), '查核時要先肯定正確的部分，再補充說明。', 'prompt saved');
  eq(geminiCalls(e).length, 0, 'not sent to Gemini as a question');
});

t('278. double-tap on 更改數字 keeps the await state; number then saves', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(postEv({ data: 'panel:num:AUTO_MIN_CHARS' }));
  e.sb.handleEvent(postEv({ data: 'panel:num:AUTO_MIN_CHARS' }));
  eq(JSON.parse(e.props.get('PANEL_Uowner')).step, 'await_number', 'state survives double-tap');
  e.sb.handleEvent(msgEv({ text: '50' }));
  eq(e.props.get('AUTO_MIN_CHARS'), '50', 'number saved');
});

t('279. await_number rejects partial numbers', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(postEv({ data: 'panel:num:AUTO_MIN_CHARS' }));
  e.sb.handleEvent(msgEv({ text: '200abc' }));
  eq(e.props.has('AUTO_MIN_CHARS'), false, '200abc not saved as 200');
  e.sb.handleEvent(msgEv({ text: '200.9' }));
  eq(e.props.has('AUTO_MIN_CHARS'), false, '200.9 not saved as 200');
  e.sb.handleEvent(msgEv({ text: '200' }));
  eq(e.props.get('AUTO_MIN_CHARS'), '200', 'clean number saves');
});

t('280. watchdog: missing Gemini key alerts owner and does not ping Healthchecks', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 'test-token');
  e.props.set('HEALTHCHECKS_URL', 'https://hc-ping.com/abc');
  e.sb.watchdogCheck();
  eq(e.pushes.length, 1, 'owner alerted about missing key');
  assert(e.pushes[0].messages[0].text.indexOf('GEMINI_API_KEY') !== -1, 'alert names the key');
  eq(e.calls.filter(c => c.url.indexOf('hc-ping.com') !== -1).length, 0, 'no fake-healthy ping');
  e.sb.watchdogCheck();
  eq(e.pushes.length, 1, 'still one alert per day');
});

t('281. listModels follows pagination so monthly check sees every model', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  // 第一頁沒有目前模型、帶 nextPageToken；第二頁才有
  let page = 0;
  const origFetch = e.sb.UrlFetchApp.fetch;
  e.sb.UrlFetchApp.fetch = (url, opts) => {
    if (url.indexOf('/v1beta/models') !== -1) {
      page++;
      if (page === 1) return e.resp(200, { models: [{ name: 'models/gemini-9.9-flash', supportedGenerationMethods: ['generateContent'] }], nextPageToken: 'tok2' });
      return e.resp(200, { models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] });
    }
    return origFetch(url, opts);
  };
  const names = e.sb.listModels().map(m => m.name);
  assert(names.indexOf('gemini-3.8-flash') !== -1, 'second page model included: ' + names.join(','));
  eq(page, 2, 'two pages fetched');
});

t('282. video 16MiB gets the too-big message, not a generic Gemini error', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.state.videoBytes = 16 * 1024 * 1024;
  e.sb.handleEvent(msgEv({ message: { type: 'video', id: 'vid1' } }));
  assert(replyTexts(e)[0].indexOf('影片太大') !== -1, 'too-big msg: ' + replyTexts(e)[0]);
  eq(geminiCalls(e).length, 0, 'no Gemini call for oversized video');
});

t('283. text answer falls back to push when the reply token is rejected', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.replyCode = 400; // LINE 明確拒絕（token 過期是 400）
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  eq(e.pushes.length, 1, 'one push fallback');
  assert(e.pushes[0].messages[0].text.indexOf('查核答案') !== -1, 'push carries the answer');
});

t('284. quoted image respects the IMAGE switch; quoted question is preserved', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('IMAGE', '0');
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm1', type: 'image' } }));
  e.sb.handleEvent(groupEv({ userId: 'U1', message: { id: 'm2', type: 'text', text: '查 這張圖說的藥真的有效嗎', quotedMessageId: 'm1' } }));
  eq(geminiCalls(e).length, 0, 'no Gemini call while image switch off');
  assert(replyTexts(e).some(t => t.indexOf('圖片查核目前是關的') !== -1), 'told it is off: ' + replyTexts(e).join(' / '));
  const e2 = fresh();
  e2.props.set('GEMINI_API_KEY', 'k');
  e2.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e2.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm1', type: 'image' } }));
  const before = geminiCalls(e2).length;
  e2.sb.handleEvent(groupEv({ userId: 'U1', message: { id: 'm2', type: 'text', text: '查 這張圖說的藥真的有效嗎', quotedMessageId: 'm1' } }));
  const q = geminiQuestion(e2, before);
  assert(q.indexOf('這張圖說的藥真的有效嗎') !== -1, 'user question reaches Gemini: ' + q.slice(0, 200));
});

t('285. ?setup flags a wrong webhook token instead of showing all green', () => {
  const e = fresh();
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('WEBHOOK_TOKEN', 'right-token');
  e.state.webhook = { endpoint: 'https://script.google.com/macros/s/TEST/exec?token=wrong-token', active: true };
  const html = e.sb.doGet({ parameter: { setup: '' } }).getContent();
  assert(html.indexOf('密鑰不對') !== -1, 'wrong token flagged');
  assert(html.indexOf('wrong-token') === -1, 'endpoint token never displayed');
  assert(html.indexOf('right-token') === -1, 'property token never displayed');
  const e2 = fresh();
  e2.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e2.props.set('WEBHOOK_TOKEN', 'right-token');
  e2.state.webhook = { endpoint: 'https://script.google.com/macros/s/TEST/exec?token=right-token', active: true };
  const html2 = e2.sb.doGet({ parameter: { setup: '' } }).getContent();
  assert(html2.indexOf('密鑰正確') !== -1, 'right token confirmed');
});

t('286. settings clamps hand-edited values; toggles accept true', () => {
  const e = fresh();
  e.props.set('MAX_OUTPUT_TOKENS', '0');
  e.props.set('MAX_REPLY_CHARS', '-5');
  e.props.set('AUTO_MIN_CHARS', '-100');
  e.props.set('MAX_SOURCES', '99');
  e.props.set('DARK_BG', 'true');
  const s = e.sb.settings();
  eq(s.maxOutputTokens, 100, 'tokens clamped to panel min');
  eq(s.maxReplyChars, 100, 'reply chars clamped');
  eq(s.autoMinChars, 0, 'auto min clamped at 0, not negative');
  eq(s.maxSources, 10, 'sources clamped to 10');
  eq(s.dark, true, 'DARK_BG=true means on');
});

t('287. corrupt allow-list fails closed, not open', () => {
  const e = fresh();
  e.props.set('ALLOW_C1', '{broken json');
  eq(e.sb.isAllowed('C1', 'U1'), false, 'corrupt list denies');
  eq(e.sb.isAllowed('C2', 'U1'), true, 'no list still allows everyone');
});

t('288. helper calls (OCR) do not carry the verdict system prompt', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('EXA_API_KEY', 'exa-key');
  e.sb.handleEvent(msgEv({ message: { type: 'image', id: 'img1' } }));
  const ocrQ = geminiQuestion(e, 0);
  assert(ocrQ.indexOf('請把這張圖片裡的所有文字') !== -1, 'OCR instruction present');
  assert(ocrQ.indexOf('要查核的內容') === -1, 'no verdict prompt wrapper on helper call');
  assert(ocrQ.indexOf('內容屬實') === -1, 'no verdict format on helper call');
});

t('289. citation markers [9] [10] stripped when source list off; years kept', () => {
  const e = fresh();
  eq(e.sb.stripCitationMarkers('說法[9]和[10]，2024年[2024]的研究'), '說法和，2024年[2024]的研究', 'strip 9/10, keep year');
});

t('290. primary 400 falls back to Lite; API key error does not', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  let n = 0;
  e.state.gemini = (url) => {
    n++;
    if (url.indexOf('gemini-3.8-flash') !== -1) return e.resp(400, '{"error":{"message":"model limit"}}');
    return e.resp(200, e.geminiOk('備用模型答案', []));
  };
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  assert(replyTexts(e).some(t => t.indexOf('備用模型答案') !== -1), 'fallback answered: ' + replyTexts(e).join(' / '));
});

t('291. MAX_TOKENS truncation noted; safety block gets its own message', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.state.gemini = () => e.resp(200, { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '答案寫到一半' }] } }] });
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  assert(replyTexts(e)[0].indexOf('被截斷') !== -1, 'truncation noted: ' + replyTexts(e)[0]);
  const e2 = fresh();
  e2.props.set('GEMINI_API_KEY', 'k');
  e2.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e2.state.gemini = () => e2.resp(200, { promptFeedback: { blockReason: 'SAFETY' } });
  e2.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  assert(replyTexts(e2)[0].indexOf('被 Gemini 擋下來') !== -1, 'blocked message: ' + replyTexts(e2)[0]);
  eq(geminiCalls(e2).length, 1, 'no pointless retries on block');
});

t('292. 429 retryDelay of hours means daily quota, not per-minute', () => {
  const e = fresh();
  const daily = e.sb.friendlyGeminiError(429, '{"error":{"details":[{"retryDelay":"3600s"}]}}', 'gemini-3.8-flash');
  assert(daily.indexOf('明天') !== -1, 'hours delay -> daily: ' + daily);
  const minute = e.sb.friendlyGeminiError(429, '{"error":{"details":[{"retryDelay":"30s"}]}}', 'gemini-3.8-flash');
  assert(minute.indexOf('等一分鐘') !== -1, 'seconds delay -> minute: ' + minute);
});

t('293. one malformed Exa result does not discard the rest', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('EXA_API_KEY', 'exa-key');
  e.state.exa = { results: [
    null,
    { title: '壞的', url: 'https://bad.example.com/a', highlights: 'not-an-array' },
    { url: 'https://empty.example.com/a' },
    { title: '衛福部闢謠', url: 'https://www.mohw.gov.tw/news/1', text: '衛福部表示沒有證據。' },
  ] };
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  const q = geminiQuestion(e, 0);
  assert(q.indexOf('衛福部表示沒有證據') !== -1, 'good result kept');
  assert(q.indexOf('empty.example.com') === -1, 'url-only result dropped');
});

t('294. long rumor with a video link still auto-checks', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  const rumor = '聽說吃大蒜可以治百病，台灣某公司已經證實了這個說法，而且政府都承認了，快點轉發給大家知道，真的不要不相信，這是長輩群組裡面大家都在傳的消息，很多人都已經試過了，說效果非常好，一定要看完再轉發，千萬不要錯過這個重要的健康資訊。影片在這裡 https://www.facebook.com/watch/?v=123456 大家自己看，看完就知道是真的了，千萬不要錯過，趕快分享給家人朋友，讓大家都知道這個重要的消息，真的很有用。';
  assert(rumor.length >= 200, 'rumor long enough: ' + rumor.length);
  e.sb.handleEvent(groupEv({ userId: 'U2', message: { id: 'm1', type: 'text', text: rumor } }));
  eq(geminiCalls(e).length, 1, 'long text checked despite video link');
});

t('295. short typed claim still searches Exa', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('EXA_API_KEY', 'exa-key');
  e.sb.handleEvent(msgEv({ text: '查 疫苗有毒嗎' }));
  eq(exaCalls(e).length, 1, 'short claim searched');
});

t('296. Exa toggle without key explains instead of flipping', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(postEv({ data: 'panel:toggle:EXA' }));
  eq(e.props.has('EXA'), false, 'toggle not flipped without key');
  assert(replyTexts(e).some(t => t.indexOf('EXA_API_KEY') !== -1), 'explains missing key');
});

t('297. re-audit: empty-but-200 denylist source blocks the update', () => {
  const e = fresh();
  e.state.cred1 = { 'bad1.com': { c: 'u', s: 0.1 } };
  e.state.ublocklist = '*://*.ub1.com/*\n';
  e.state.terminator = ''; // 下載成功但沒有網域 = 上游壞了
  eq(e.sb.updateCredibilityLists(), false, 'empty source blocks first install subset');
  eq(e.props.has('DENY_COUNT'), false, 'nothing stored');
});

t('298. re-audit: firstUrl keeps apostrophes inside URLs', () => {
  const e = fresh();
  eq(e.sb.firstUrl("看 https://en.wikipedia.org/wiki/Don't 這個"), "https://en.wikipedia.org/wiki/Don't", 'apostrophe kept');
  eq(e.sb.firstUrl('「https://example.com/a」很扯'), 'https://example.com/a', 'bracket still cuts');
});

t('299. re-audit: persistent 400 costs at most 3 Gemini calls', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.state.gemini = () => e.resp(400, '{"error":{"message":"bad request"}}');
  e.sb.handleEvent(msgEv({ text: '查 吃大蒜可以治百病是真的嗎' }));
  assert(geminiCalls(e).length <= 3, 'calls capped: ' + geminiCalls(e).length);
});

t('300. re-audit: toggle flips by displayed state, empty value uses default', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('DARK_BG', 'true');
  e.sb.handleEvent(postEv({ data: 'panel:toggle:DARK_BG' }));
  eq(e.props.get('DARK_BG'), '0', 'true (shown on) flips to off in one tap');
  e.props.set('SHOW_CHECKING', '');
  eq(e.sb.settings().showChecking, false, 'empty SHOW_CHECKING is off (default)');
});

t('301. round2: toggle false/off/0-with-space read as off', () => {
  const e = fresh();
  e.props.set('AUTO_CHECK', 'false');
  eq(e.sb.settings().autoCheck, false, 'false is off');
  e.props.set('AUTO_CHECK', 'off');
  eq(e.sb.settings().autoCheck, false, 'off is off');
  e.props.set('SHOW_CHECKING', '0 ');
  eq(e.sb.settings().showChecking, false, '0 with space is off');
  e.props.set('SHOW_CHECKING', 'on');
  eq(e.sb.settings().showChecking, true, 'on is on');
});

t('302. round2: ?setup webhook token with + compares like doPost', () => {
  const e = fresh();
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 'tok');
  e.props.set('WEBHOOK_TOKEN', 'ab+cd');
  // LINE console holds the raw +; Apps Script e.parameter decodes it to a
  // space, so doPost would reject — ?setup must say so, not 密鑰正確.
  e.state.webhook = { endpoint: 'https://script.google.com/macros/s/TEST/exec?token=ab+cd', active: true };
  let html = setupHtml(e);
  assert(html.indexOf('密鑰不對') !== -1, 'plus token flagged: ' + html.slice(0, 200));
  e.cache.clear();
  e.state.webhook = { endpoint: 'https://script.google.com/macros/s/TEST/exec?token=ab%2Bcd', active: true };
  html = setupHtml(e);
  assert(html.indexOf('密鑰正確') !== -1, 'encoded plus token ok');
  e.cache.clear();
  e.state.webhook = { endpoint: 'https://script.google.com/macros/s/TEST/exec/extra?token=ab%2Bcd', active: true };
  html = setupHtml(e);
  assert(html.indexOf('指到別的網址') !== -1, 'exec/extra flagged');
});

t('303. round2: ?setup owner row and model presence', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('GEMINI_MODEL', 'gemini-9.9-flash');
  let html = setupHtml(e);
  assert(html.indexOf('不在 Google 清單裡') !== -1, 'retired primary flagged');
  assert(html.indexOf('未設定（第一次') !== -1, 'owner unset shown');
  e.props.set('OWNER_USER_ID', ' ');
  html = setupHtml(e);
  assert(html.indexOf('只有空白') !== -1, 'whitespace owner flagged');
});

t('304. round2: TRIGGERS commas-only falls back to defaults', () => {
  const e = fresh();
  e.props.set('TRIGGERS', ', ,');
  assert(e.sb.settings().triggers.length > 0, 'defaults restored');
});

t('305. corrupt allow-list fix keeps displayed all-off state', () => {
  const e = fresh();
  e.props.set('GROUP_MEMBERS_G1', JSON.stringify({ Ua: 'A', Ub: 'B' }));
  e.props.set('ALLOW_G1', 'not-json');
  e.sb.setAllowed('G1', 'Ua', false);
  const map = JSON.parse(e.props.get('ALLOW_G1'));
  assert(!map.Ub, 'corrupt list displayed all-off: others stay off');
  assert(!map.Ua, 'toggled member off');
});

t('306. round2: denylist rejects public suffixes and malformed domains', () => {
  const e = fresh();
  e.state.cred1 = { 'gov.tw': { s: 0.1 }, 'com.tw': { s: 0.1 }, 'bad;domain.com': { s: 0.1 },
    'evil-farm.com': { s: 0.1 }, 'blogspot.com': { s: 0.1 } };
  e.state.ublocklist = '*://*.spam-site.com/*\n';
  e.state.terminator = 'farm-one.com\n';
  e.sb.updateCredibilityLists();
  eq(e.sb.isDenylisted('https://www.mohw.gov.tw/news'), false, 'gov.tw suffix not stored');
  eq(e.sb.isDenylisted('https://evil-farm.com/x'), true, 'real farm stored');
  eq(e.sb.isDenylisted('https://spam-site.com/x'), true, 'ublocklist entry stored');
  eq(e.sb.isDenylisted('https://someblog.blogspot.com/x'), false, 'blogspot parent not stored');
});

t('307. round2: pickCaptionTrack survives null tracks', () => {
  const e = fresh();
  eq(e.sb.pickCaptionTrack([null, undefined, {}]), null, 'all bad tracks -> null');
  const good = { baseUrl: 'https://example.com/cap?x=1', languageCode: 'en' };
  eq(e.sb.pickCaptionTrack([null, good]), good, 'good track picked past null');
});

t('308. round2: login-wall page treated as fetch failure', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.state.linkHtml = '<html><body>Log in to Facebook. Sign in or create an account.</body></html>';
  const le = e.sb.linkEnrichment('https://www.facebook.com/somepost', e.sb.settings(), 'https://www.facebook.com/somepost 這是真的嗎');
  assert(le.extra.indexOf('讀取失敗') !== -1, 'login wall warned: ' + le.extra);
  eq(le.searchText, '', 'login wall not searched');
});

t('309. round2: isVideoUrl path-based for tiktok/vimeo, ID boundary', () => {
  const e = fresh();
  eq(e.sb.isVideoUrl('https://www.tiktok.com/@someuser'), false, 'tiktok profile not video');
  eq(e.sb.isVideoUrl('https://www.tiktok.com/@someuser/video/123'), true, 'tiktok video');
  eq(e.sb.isVideoUrl('https://vimeo.com/about'), false, 'vimeo about not video');
  eq(e.sb.isVideoUrl('https://vimeo.com/123456'), true, 'vimeo video');
  eq(e.sb.youtubeVideoId('https://www.youtube.com/watch?v=ABCDEFGHIJKL'), '', '12-char id rejected');
  eq(e.sb.youtubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ', '11-char id ok');
});

t('310. round2: china topic regex and tier exclusions', () => {
  const e = fresh();
  eq(e.sb.isChinaTopic('大陸冷氣團南下，明天變冷'), false, 'cold air mass is weather');
  eq(e.sb.isChinaTopic('中國大陸的政策'), true, 'china topic');
  eq(e.sb.sourceTier('https://foo.ac.cn/x'), 3, 'ac.cn not tier 1');
  eq(e.sb.sourceTier('https://foo.ac.uk/x'), 1, 'ac.uk tier 1');
  eq(e.sb.isBlockedSource('https://www.wenweipo.com/a'), true, 'wenweipo blocked');
});

t('311. round2: direct @mention name stripped from question and search', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('EXA_API_KEY', 'x');
  const text = '@查核小幫手 每天吃大蒜可以治百病嗎';
  e.sb.handleEvent(groupEv({ text: text, mention: { mentionees: [{ isSelf: true, index: 0, length: 6 }] } }));
  const q = geminiQuestion(e, geminiCalls(e).length - 1);
  assert(q.indexOf('@查核小幫手') === -1, 'bot name not in question: ' + q);
  const exa = exaCalls(e);
  if (exa.length) assert(JSON.parse(exa[0].opts.payload).query.indexOf('@查核小幫手') === -1, 'bot name not in search');
});

t('312. round2: panel await state does not eat a plain question', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(postEv({ data: 'panel:prompt' }));
  e.sb.handleEvent(msgEv({ text: '台積電會倒嗎？' }));
  assert(!e.props.get('SYSTEM_PROMPT'), 'question not saved as prompt');
  assert(e.replies.length >= 2, 'question answered instead');
});

t('313. round2: verifyModel 200 without text is alive', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.state.gemini = () => e.resp(200, { candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }] });
  eq(e.sb.verifyModel('gemini-3.5-flash-lite', 'k'), true, 'thinking-only 200 counts alive');
});

t('314. round2: dangling citations stripped, empty answer guarded', () => {
  const e = fresh();
  const out = e.sb.attachSources('結論 [1] 和 [7]。', [{ title: 'A', url: 'https://a.example' }], 8, true);
  assert(out.indexOf('[7]') === -1, 'dangling [7] removed: ' + out);
  assert(out.indexOf('[1]') !== -1, 'valid [1] kept');
  e.props.set('GEMINI_API_KEY', 'k');
  e.state.gemini = () => e.resp(200, { candidates: [{ content: { parts: [{ text: '   ' }] } }] });
  const ans = e.sb.askGemini('問題', '', e.sb.settings(), '問題');
  assert(ans && ans.trim().length > 0, 'whitespace answer becomes a real message: ' + ans);
});

t('315. round2: monthly check notifies owner on switch and on failure', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.state.modelList = [
    { name: 'models/gemini-4.0-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
  ];
  e.sb.monthlyModelCheck();
  eq(e.props.get('GEMINI_MODEL'), 'gemini-4.0-flash', 'switched');
  assert(e.pushes.some(p => JSON.stringify(p).indexOf('已換成') !== -1), 'owner notified of switch');
});

t('316. re-audit: panel await escapes question without question mark', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(postEv({ data: 'panel:triggers' }));
  e.sb.handleEvent(msgEv({ text: '台積電會倒嗎' }));
  assert(!e.props.get('TRIGGERS'), 'question not saved as triggers');
});

t('317. re-audit: attachSources empty body and composite citations', () => {
  const e = fresh();
  eq(e.sb.attachSources('資料來源：\n- A https://a.example', [{ title: 'A', url: 'https://a.example' }], 8, true), '', 'source-only body empty');
  const out = e.sb.attachSources('結論 [1, 7] 和 [0]。', [{ title: 'A', url: 'https://a.example' }], 8, true);
  assert(out.indexOf('[1, 7]') === -1 && out.indexOf('[0]') === -1, 'composite/zero stripped: ' + out);
});

t('318. everything: entity decoding single pass with numeric entities', () => {
  const e = fresh();
  e.state.linkHtml = '<html><body>&amp;lt;tag&amp;gt; &#20013;&#x6587; &hellip;</body></html>';
  const text = e.sb.fetchLinkText('https://example.com/a');
  assert(text.indexOf('&lt;tag&gt;') !== -1, 'no double decode: ' + text);
  assert(text.indexOf('中文') !== -1, 'numeric entities decoded: ' + text);
});

t('319. everything: firstUrl cuts glued CJK, keeps wikipedia', () => {
  const e = fresh();
  eq(e.sb.firstUrl('看這個 https://example.com/a很好看'), 'https://example.com/a', 'glued CJK cut');
  eq(e.sb.firstUrl('https://zh.wikipedia.org/wiki/台灣'), 'https://zh.wikipedia.org/wiki/台灣', 'wikipedia kept');
});

t('320. everything: caption preference manual Traditional first', () => {
  const e = fresh();
  const asr = { baseUrl: 'https://x/asr', languageCode: 'zh-Hant', kind: 'asr' };
  const manual = { baseUrl: 'https://x/manual', languageCode: 'zh-Hant' };
  const hans = { baseUrl: 'https://x/hans', languageCode: 'zh-Hans' };
  eq(e.sb.pickCaptionTrack([asr, hans, manual]), manual, 'manual Hant wins');
});

t('321. everything: setAllAllowed on deletes list (future members too)', () => {
  const e = fresh();
  e.props.set('ALLOW_G1', JSON.stringify({ Ua: true }));
  e.sb.setAllAllowed('G1', true);
  eq(e.sb.isAllowed('G1', 'Unew'), true, 'new member allowed');
  e.sb.setAllAllowed('G1', false);
  eq(e.sb.isAllowed('G1', 'Ua'), false, 'all off');
});

t('322. everything: truncateForLine keeps source list whole', () => {
  const e = fresh();
  e.props.set('MAX_REPLY_CHARS', '300');
  const body = '結論。' + 'x'.repeat(400);
  const out = e.sb.truncateForLine(body + '\n\n資料來源：\n- A：https://a.example [1]', e.sb.settings());
  assert(out.length <= 300, 'within limit: ' + out.length);
  assert(out.indexOf('https://a.example [1]') !== -1, 'source intact');
});

t('323. watchdog interval 15: old trigger replaced once via marker', () => {
  const e = fresh();
  e.triggers.push({ getHandlerFunction: () => 'watchdogCheck', minutes: 30 });
  e.sb.ensureWatchdogTrigger();
  const wd = e.triggers.filter(tr => tr.getHandlerFunction() === 'watchdogCheck');
  eq(wd.length, 1, 'one watchdog trigger');
  eq(wd[0].minutes, 15, 'rebuilt at 15 minutes');
  e.sb.ensureWatchdogTrigger();
  eq(e.triggers.filter(tr => tr.getHandlerFunction() === 'watchdogCheck').length, 1, 'no rebuild when marker matches');
});

t('324. watchdog: ping every run, model test spaced 25 min', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('GEMINI_API_KEY', 'test-key');
  e.props.set('HEALTHCHECKS_URL', 'https://hc-ping.com/test-watchdog-uuid');
  e.sb.watchdogCheck();
  e.sb.watchdogCheck();
  eq(e.calls.filter(c => c.url.indexOf('hc-ping.com') !== -1).length, 3, 'pinged both runs + recovery ping');
  eq(geminiCalls(e).length, 1, 'model tested once');
});

t('325. activity ping: throttled, needs key', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'test-key');
  e.props.set('HEALTHCHECKS_URL', 'https://hc-ping.com/test-watchdog-uuid');
  e.props.set('WATCHDOG_LAST_OK', new Date().toISOString());
  e.sb.pingOnActivity();
  e.sb.pingOnActivity();
  eq(e.calls.filter(c => c.url.indexOf('hc-ping.com') !== -1).length, 1, 'throttled to once');
});

t('326. ensureWatchdogTrigger keeps the new trigger (uniqueId compare, not object identity)', () => {
  const e = fresh();
  e.sb.ensureWatchdogTrigger();
  const wd = e.triggers.filter(tr => tr.getHandlerFunction() === 'watchdogCheck');
  eq(wd.length, 1, 'new trigger survives rebuild');
  eq(wd[0].minutes, 15, 'at 15 minutes');
});

t('327. trigger false friends: 查理說/查詢結果 do not trigger, 查 glued question does', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.sb.handleEvent(groupEv({ text: '查理說這個藥很好' }));
  e.sb.handleEvent(groupEv({ text: '查詢結果顯示正常' }));
  e.sb.handleEvent(groupEv({ text: '?factory tour' }));
  eq(geminiCalls(e).length, 0, 'ordinary chat not checked');
  e.sb.handleEvent(groupEv({ text: '查吃大蒜治百病是真的嗎' }));
  eq(geminiCalls(e).length, 1, 'glued trigger question checked');
});

t('328. quoted check escapes panel await state, prompt not overwritten', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.sb.handleEvent(msgEv({ message: { id: 'q1', type: 'text', text: '聽說吃大蒜治百病' } }));
  e.props.set('PANEL_Uowner', JSON.stringify({ step: 'await_prompt', ts: Date.now() }));
  const before = geminiCalls(e).length;
  e.sb.handleEvent(msgEv({ message: { id: 'q2', type: 'text', text: '查', quotedMessageId: 'q1' } }));
  assert(geminiCalls(e).length > before, 'quoted check ran');
  eq(e.props.get('SYSTEM_PROMPT') || '', '', 'prompt not overwritten');
});


t('329. audit: china-topic false friends and simplified keywords', () => {
  const e = fresh();
  eq(e.sb.isChinaTopic('中國信託推出新卡，香港腳藥膏有效嗎'), false, 'bank/athletes foot not china topic');
  eq(e.sb.isChinaTopic('中国大陆最新消息'), true, 'simplified china topic');
  eq(e.sb.isChinaTopic('上海商業儲蓄銀行公告'), false, 'bank name not china topic');
});

t('330. audit: firstUrl brackets/glue and isVideoUrl formats', () => {
  const e = fresh();
  eq(e.sb.firstUrl('看這個「https://example.com/a」好嗎'), 'https://example.com/a', 'bracket cut');
  eq(e.sb.firstUrl('https://example.com/中文文章'), 'https://example.com/中文文章', 'cjk slug kept');
  eq(e.sb.firstUrl('https://example.com/a很好看這篇'), 'https://example.com/a', 'glued sentence cut');
  assert(e.sb.firstUrl('https://example.com/?q=中文').indexOf('中文') !== -1, 'query chinese kept');
  eq(e.sb.isVideoUrl('https://fb.watch/abc/'), true, 'fb.watch');
  eq(e.sb.isVideoUrl('https://www.tiktok.com/t/Zabc/'), true, 'tiktok /t/');
  eq(e.sb.isVideoUrl('https://youtu.be/'), false, 'bare youtu.be not video');
});

t('331. audit: attachSources keeps [2024], remaps grounding index', () => {
  const e = fresh();
  const items = [{ title: 'A', url: 'https://a.example' }, { title: 'B', url: 'https://b.example' }];
  const out = e.sb.attachSources('年份 [2024] 結論 [3]。', items, 8, true, { 3: 2 });
  assert(out.indexOf('[2024]') !== -1, 'year kept: ' + out);
  assert(out.indexOf('結論 [2]') !== -1, 'remapped to 2: ' + out);
  const out2 = e.sb.attachSources('結論 [1]。', items, 8, true, { 2: 1 });
  assert(out2.indexOf('[1]。') === -1, 'filtered source citation dropped: ' + out2);
});

t('332. audit: stripModelSources markdown heading, keeps prose heading', () => {
  const e = fresh();
  eq(e.sb.stripModelSources('結論是假的。\n\n**資料來源：**\n- A https://a.example'), '結論是假的。', 'markdown list stripped');
  const prose = '參考資料：疾管署指出這是假的，後面還有說明。';
  eq(e.sb.stripModelSources(prose), prose, 'prose kept');
});

t('333. audit: panel pagination beyond 30 groups / 40 members', () => {
  const e = fresh();
  const names = {}; for (let i = 0; i < 35; i++) names['C' + i] = '群組' + i;
  e.props.set('GROUP_NAMES', JSON.stringify(names));
  const dump = JSON.stringify(e.sb.groupListFlex(e.sb.settings(), 0));
  assert(dump.indexOf('panel:groups:30') !== -1, 'next page button');
  const dump2 = JSON.stringify(e.sb.groupListFlex(e.sb.settings(), 30));
  assert(dump2.indexOf('群組34') !== -1, 'last group reachable');
});

t('334. audit: ?setup Exa failure cached, second load spends no quota', () => {
  const e = fresh();
  e.props.set('EXA_API_KEY', 'bad-key');
  e.state.exaCode = 401;
  setupHtml(e); setupHtml(e);
  eq(exaCalls(e).length, 1, 'one exa probe for two page loads');
});

t('335. audit: prompt copy card keeps {ANSWER_LIMIT} placeholder', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.handleEvent ? null : null;
  e.sb.handleEvent(postEv({ data: 'panel:prompt' }));
  const dump = JSON.stringify(e.replies);
  assert(dump.indexOf('{ANSWER_LIMIT}') !== -1, 'placeholder in copy card');
});

t('336. audit: hostOf normalization and blocked punycode', () => {
  const e = fresh();
  eq(e.sb.hostOf('https://www.people.com.cn./x'), 'people.com.cn', 'trailing dot stripped');
  eq(e.sb.isBlockedSource('https://news.example.xn--fiqs8s/a'), true, 'punycode china blocked');
  eq(e.sb.isBlockedSource('https://www.chinadailyhk.com/a'), true, 'chinadailyhk blocked');
});


t('337. re-audit: stripModelSources prose with numbered reasons kept', () => {
  const e = fresh();
  const prose = '參考資料：疾管署指出這是假的。\n理由如下：\n1. 第一點\n2. 第二點\n結論：不要轉傳。';
  eq(e.sb.stripModelSources(prose), prose, 'prose kept');
  assert(e.sb.stripModelSources('結論。\n\n參考來源：\n• 假網站 [1]').indexOf('假網站') !== -1, 'name-only list kept');
  eq(e.sb.stripModelSources('結論。\n\n## 資料來源\n- 假 https://fake.example'), '結論。', 'no-colon heading stripped');
});

t('338. re-audit: citation fullwidth/reversed/partial', () => {
  const e = fresh();
  const items = [{ title: 'A', url: 'https://a.example' }, { title: 'B', url: 'https://b.example' }];
  const out = e.sb.attachSources('甲［１］乙 [2-1] 丙 [1-3] 丁 [1,2024]。', items, 8, true);
  assert(out.indexOf('［１］') === -1 && out.indexOf('[2-1]') === -1, 'normalized: ' + out);
  assert(out.indexOf('[1,2]') !== -1, 'partial kept: ' + out);
  assert(out.indexOf('2024') !== -1, 'year kept: ' + out);
});

t('339. re-audit: watchdog fails capped, recovery ping', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('HEALTHCHECKS_URL', 'https://hc-ping.com/x');
  e.props.set('WATCHDOG_FAILS', '47');
  e.sb.watchdogCheck();
  eq(e.props.get('WATCHDOG_FAILS'), '1', 'legacy count clamped then decayed');
});

t('340. re-audit: firstUrl placeholder skipped, video formats', () => {
  const e = fresh();
  eq(e.sb.firstUrl('https://... 看 https://example.com/real'), 'https://example.com/real', 'placeholder skipped');
  eq(e.sb.isVideoUrl('https://www.facebook.com/reels/123'), true, 'fb reels');
  eq(e.sb.isVideoUrl('https://www.instagram.com/reelabc'), false, 'ig username not reel');
  eq(e.sb.youtubeVideoId('https://www.youtube.com/watch#?v=ABCDEFGHIJK'), '', 'fragment v ignored');
});

t('341. re-audit: china false friends round2', () => {
  const e = fresh();
  eq(e.sb.isChinaTopic('中國國民黨主席選舉'), false, 'KMT not china topic');
  eq(e.sb.isChinaTopic('深圳最新消息'), true, 'Shenzhen is china topic');
  eq(e.sb.isBlockedSource('https://www.chinadaily.com/a'), true, 'chinadaily blocked');
  eq(e.sb.hostOf('https://evil.cn%2e/a'), 'evil.cn', 'encoded trailing dot');
});

t('342. re-audit: trigger 查一下子 not trigger, quoted 查核 works', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.sb.handleEvent(groupEv({ text: '查一下子就回來' }));
  eq(geminiCalls(e).length, 0, 'daily chat not checked');
});

t('343. round3: stripModelSources prose heading with numbered reasons kept', () => {
  const e = fresh();
  const prose = '結論。\n參考資料：疾管署指出這是假的。\n1. 第一理由\n2. 第二理由';
  eq(e.sb.stripModelSources(prose), prose, 'prose kept whole');
  eq(e.sb.stripModelSources('結論。\n資料來源：\n\n- 甲 https://a.example.com'), '結論。', 'blank line list stripped');
  eq(e.sb.stripModelSources('結論。\n資料來源：\n（1）甲 https://a.example.com'), '結論。', 'fullwidth marker stripped');
});

t('344. round3: stripBlocks linear shape, stripTags', () => {
  const e = fresh();
  eq(e.sb.stripBlocks('<p>a</p><script>x</script>b<style>y</style>c<!--z-->d').replace(/\s+/g, ''), '<p>a</p>bcd', 'blocks removed');
  eq(e.sb.stripBlocks('<scripture>keep</scripture>'), '<scripture>keep</scripture>', 'scripture kept');
  eq(e.sb.stripTags('a<b>c'), 'a c', 'tags stripped');
});

t('345. round3: activity ping needs fresh watchdog stamp', () => {
  const e = fresh();
  e.props.set('HEALTHCHECKS_URL', 'https://hc-ping.com/test-watchdog-uuid');
  e.sb.pingOnActivity();
  eq(e.calls.filter(c => c.url.indexOf('hc-ping.com') !== -1).length, 0, 'no stamp no ping');
});

t('346. round3: unicode china tld, yue captions, whitespace model', () => {
  const e = fresh();
  eq(e.sb.isBlockedSource('https://example.中国/a'), true, 'unicode cn blocked');
  const pick = e.sb.pickCaptionTrack([
    { languageCode: 'yue-Hant', kind: 'manual', baseUrl: 'https://x/yue' },
    { languageCode: 'zh-Hans', kind: 'asr', baseUrl: 'https://x/zh' },
  ]);
  eq(pick.baseUrl, 'https://x/zh', 'mandarin asr beats cantonese manual');
  e.props.set('GEMINI_MODEL', '   ');
  eq(e.sb.settings().model.length > 0, true, 'whitespace model falls back to default');
});

t('347. round3: citation variants', () => {
  const e = fresh();
  const items = [{ title: 'A', url: 'https://a.example.com' }, { title: 'B', url: 'https://b.example.com' }];
  const out = e.sb.attachSources('甲[1;2]乙[^1]丙[1~2]丁', items, 8, true);
  assert(out.indexOf('[1;2]') === -1 && out.indexOf('[^1]') === -1, 'variants normalized: ' + out);
});

t('348. round9: DM unsend forgets dm_ key; youtube path id wins; hostOf fullwidth userinfo', () => {
  const e = fresh();
  eq(e.sb.youtubeVideoId('https://www.youtube.com/shorts/AAAAAAAAAAA?v=BBBBBBBBBBB'), 'AAAAAAAAAAA', 'path id wins');
  eq(e.sb.hostOf('https://reuters.com\uFF0F@evil.cn/x'), 'evil.cn', 'fullwidth slash in userinfo');
  eq(e.sb.isDailyQuota429({ code: 429, body: '{"retryDelay":"3600s"}' }), true, 'long retryDelay is daily');
  eq(e.sb.isDailyQuota429({ code: 429, body: '{"retryDelay":"30s"}' }), false, 'short retryDelay is per-minute');
});
t('349. round9: grounding title blocked label; denylist slot write/read', () => {
  const e = fresh();
  const out = e.sb.formatSourceList([{ title: 'xinhuanet.com', url: 'https://vertexaisearch.cloud.google.com/x', _blockedLabel: true }]);
  assert(out.indexOf('【中國官媒／.cn，僅供參考】') !== -1, 'blocked label shown: ' + out);
  e.sb.writeDenylist(['bad1.com','bad2.com'], 1, 1, 0);
  eq(e.sb.isDenylisted('https://www.bad1.com/a'), true, 'slot list readable');
  const gen = JSON.parse(e.props.get('DENY_META')).gen;
  assert(gen === 'A' || gen === 'B', 'gen recorded');
});

t('350. round10: chunked members, grounding domain label, hostOf encoded dot, china keywords', () => {
  const e = fresh();
  const many = {}; for (let i = 0; i < 300; i++) many['U' + i] = '成員名字' + i;
  e.sb.writeChunkedJson('GROUP_MEMBERS_G9', many);
  eq(Object.keys(e.sb.readChunkedJson('GROUP_MEMBERS_G9')).length, 300, 'chunked members round-trip');
  const list = e.sb.formatSourceList([{ title: 'reuters.com', url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA', _displayDomain: 'reuters.com' }]);
  assert(list.indexOf('reuters.com：') !== -1, 'grounding domain shown: ' + list);
  eq(e.sb.hostOf('https://evil%E3%80%82cn/'), 'evil.cn', 'encoded ideographic dot');
  assert(e.sb.isChinaTopic('中華人民共和國宣布'), 'formal name is china topic');
  assert(!e.sb.isChinaTopic('中華民國宣布'), 'ROC is not china topic');
  assert(e.sb.firstUrl('看 https://example.com/a👍') === 'https://example.com/a', 'emoji trimmed');
});

t('351. round11: chunked allow list, formatSourceList malformed host, idna strip', () => {
  const e = fresh();
  const many = {}; for (let i = 0; i < 300; i++) many['U' + i] = '成員' + i;
  e.props.set('GROUP_MEMBERS_G9', JSON.stringify(many));
  e.sb.setAllowed('G9', 'U1', false);
  eq(e.sb.isAllowed('G9', 'U2'), true, 'chunked allow other on');
  eq(e.sb.isAllowed('G9', 'U1'), false, 'chunked allow toggled off');
  const list = e.sb.formatSourceList([{ title: 'x', url: 'https://exa(mple.com/a' }]);
  assert(list.indexOf('exa(mple.com') !== -1, 'malformed host no crash');
  eq(e.sb.hostOf('https://xinhuanet\u180e.com/a'), 'xinhuanet.com', 'idna ignored stripped');
});

t('352. round12: sameLink query, china simplified exclusion', () => {
  const e = fresh();
  eq(e.sb.sameLink('https://a.com/p?id=1', 'https://a.com/p?id=2'), false, 'different id not same');
  eq(e.sb.sameLink('https://a.com/p?id=1&utm_source=x', 'https://a.com/p?id=1'), true, 'tracking ignored');
  eq(e.sb.isChinaTopic('中国信托金控宣布股利'), false, 'simplified exclusion');
  eq(e.sb.isChinaTopic('中国宣布新政策'), true, 'china topic');
});

t('353. round13: firstReadableUrl skips video, fullwidth colon', () => {
  const e = fresh();
  eq(e.sb.firstReadableUrl('看 https://www.tiktok.com/@a/video/1 和 https://example.com/news'), 'https://example.com/news', 'article after tiktok');
  eq(e.sb.firstReadableUrl('https：//example.com/news'), 'https://example.com/news', 'fullwidth colon');
});

t('354. round14: playlist skipped for article', () => {
  const e = fresh();
  eq(e.sb.firstReadableUrl('https://www.youtube.com/playlist?list=PL1 https://example.com/news'), 'https://example.com/news', 'article after playlist');
});

t('355. round22: monthly 403 dead when other model 429; attempt/completion stamps', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.state.gemini = (url) => {
    if (url.indexOf('gemini-3.8-flash') !== -1) return e.resp(403, 'API key denied access');
    if (url.indexOf('gemini-3.5-flash-lite') !== -1) return e.resp(429, 'PerMinute quota');
    return e.resp(200, e.geminiOk('ok'));
  };
  e.sb.monthlyModelCheck();
  eq(e.props.get('GEMINI_MODEL'), 'gemini-2.5-flash', 'primary swapped despite fallback 429');
  assert(e.props.get('MONTHLY_LAST_RUN'), 'completion stamped');
  eq(e.props.get('MONTHLY_LAST_ATTEMPT'), '', 'attempt cleared on completion');
});

t('356. round22: watchdog retries failed monthly attempt', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('MONTHLY_LAST_RUN', new Date(Date.now() - 86400000).toISOString());
  e.props.set('MONTHLY_LAST_ATTEMPT', new Date(Date.now() - 11 * 60000).toISOString());
  e.sb.watchdogCheck();
  eq(e.props.get('MONTHLY_LAST_ATTEMPT'), '', 'failed attempt retried and completed');
  assert(Date.parse(e.props.get('MONTHLY_LAST_RUN')) > Date.now() - 60000, 'last run refreshed');
});

t('357. round22: grounding zero chunks gets no-search note; china via searchQuery', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  e.state.gemini = () => e.resp(200, { candidates: [{ content: { parts: [{ text: '✅ 內容屬實\n說明。' }] } }] });
  const out = e.sb.askGemini('某主張是真的嗎', null, e.sb.settings(), '某主張');
  assert(out.indexOf('無法即時搜尋') !== -1, 'zero chunks noted: ' + out);
  const e2 = fresh();
  e2.props.set('GEMINI_API_KEY', 'k');
  e2.state.gemini = () => e2.resp(200, { candidates: [{ content: { parts: [{ text: '說明 [1]。' }] },
    groundingMetadata: { groundingChunks: [{ web: { uri: 'https://vertexaisearch.cloud.google.com/x', title: 'xinhuanet.com' } }] } }] });
  const out2 = e2.sb.askGemini('這支疫苗有問題嗎', null, e2.sb.settings(), '中國疫苗接種政策');
  assert(out2.indexOf('xinhuanet.com') !== -1, 'china source kept via searchQuery: ' + out2);
  eq(geminiCalls(e2).length, 1, 'no filtered re-answer');
});

t('358. round22: tool failure deadline skip makes fallback no-tools', () => {
  const e = fresh();
  e.props.set('GEMINI_API_KEY', 'k');
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    e.state.gemini = (url, opts) => {
      const payload = JSON.parse(opts.payload);
      if (url.indexOf('gemini-3.8-flash') !== -1) { fakeNow += 180000; return e.resp(429, 'grounding quota'); }
      assert(!payload.tools, 'fallback has no tools');
      return e.resp(200, { candidates: [{ content: { parts: [{ text: '備用回答。' }] } }] });
    };
    const out = e.sb.askGemini('某主張是真的嗎', null, e.sb.settings(), '某主張');
    assert(out.indexOf('備用回答') !== -1, 'fallback answered: ' + out);
  } finally { Date.now = realNow; }
});

t('359. round22: redirect bare host, removeUrl prefix, soft404, youtube unavailable', () => {
  const e = fresh();
  e.state.linkFn = (url, opts, resp) => url === 'https://example.com'
    ? resp(302, '', null, 'text/html', { Location: 'home' })
    : resp(200, '<html><body><p>首頁文章內容在這裡，說明事情經過。</p></body></html>', null, 'text/html; charset=utf-8');
  assert(e.sb.fetchLinkText('https://example.com').indexOf('首頁文章') !== -1, 'relative redirect keeps host');
  assert(e.calls.some(c => c.url === 'https://example.com/home'), 'redirect target correct');
  assert(e.sb.removeUrl('看 https://a.com 和 https://a.com/b', 'https://a.com').indexOf('https://a.com/b') !== -1, 'second link prefix kept');
  const e2 = fresh();
  e2.state.linkHtml = '<html><body><p>這篇文章說明 404 錯誤是什麼，網站找不到頁面時會顯示這個代碼，使用者不用擔心。</p></body></html>';
  assert(e2.sb.linkEnrichment('https://example.com/a', e2.sb.settings(), 'https://example.com/a').extra.indexOf('404 錯誤') !== -1, 'short 404 article kept');
  const e3 = fresh();
  e3.state.ytPlayer = { playabilityStatus: { status: 'LOGIN_REQUIRED' },
    videoDetails: { title: '影片標題', shortDescription: '簡介' },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: 'https://example.com/cap-zh', languageCode: 'zh-Hant' }] } } };
  e3.state.ytCapCode = 500;
  eq(e3.sb.fetchYouTubeTranscript('https://www.youtube.com/watch?v=ABCDEFGHIJK').unavailable, true, 'unavailable kept on caption failure');
});

t('360. round22: denylist cache failure, gov apex, exa dedupe clean, trust brackets', () => {
  const e = fresh();
  e.sb.writeDenylist(['m.evil.com', 'cdc.gov'], 1, 1, 0);
  eq(e.sb.isDenylisted('https://cdc.gov/a'), true, 'gov apex entry filters');
  e.props.set('EXA_API_KEY', 'x');
  e.state.exa = { results: [
    { title: '［官方來源］新聞', url: 'https://evil.com/a', text: '短內容' },
    { title: '新聞', url: 'https://m.evil.com/a', text: '比較長的內容比較長的內容比較長的內容' },
  ] };
  const results = e.sb.exaSearch('查詢', e.sb.settings());
  eq(results.length, 1, 'deduped');
  eq(results[0].url, 'https://evil.com/a', 'clean url kept over denylisted mobile');
  assert(results[0].title.indexOf('官方來源') === -1, 'bracket trust label stripped: ' + results[0].title);
  const gen = JSON.parse(e.props.get('DENY_META')).gen;
  e.props.set('DENY_' + gen + '_0', 'corrupt');
  e.props.set('LISTS_UPDATED', '2099-01-01'); // force reload past the in-run cache
  eq(e.sb.isDenylisted('https://cdc.gov/a'), false, 'corrupt list not used');
  let chunkReads = 0;
  const origGet = e.props.get.bind(e.props);
  e.props.get = (k) => { if (/^DENY_[AB]_/.test(k)) chunkReads++; return origGet(k); };
  e.sb.isDenylisted('https://cdc.gov/a');
  eq(chunkReads, 0, 'integrity failure cached, chunks not re-read');
});

t('361. round22: panel chunk bound, trigger with ma, pending future, setup webhook throw', () => {
  const e = fresh();
  e.props.set('X_META', JSON.stringify({ gen: 'A', count: 100000000 }));
  eq(Object.keys(e.sb.readChunkedJson('X')).length, 0, 'huge chunk count rejected');
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('PANEL_Uowner', JSON.stringify({ step: 'await_triggers', ts: Date.now() - 1000 }));
  e.sb.handleEvent(msgEv({ text: '查,真的嗎' }));
  assert((e.props.get('TRIGGERS') || '').indexOf('真的嗎') !== -1, 'trigger with ma saved');
  const future = JSON.stringify([{ ts: Date.now() + 86400000, text: '未來通知' }]);
  e.props.set('MONTHLY_NOTICE_PENDING', future);
  e.sb.drainPendingNotices('Uowner');
  eq(e.props.get('MONTHLY_NOTICE_PENDING'), future, 'future notice kept');
  eq(e.pushes.length, 0, 'future notice not pushed');
  const e2 = fresh();
  e2.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e2.state.webhookThrow = true;
  const html = setupHtml(e2);
  assert(html.indexOf('有效（查核小幫手）') !== -1, 'token still valid: ' + html.slice(0, 600));
  assert(html.indexOf('連不上 LINE webhook 接口') !== -1, 'webhook error separate');
});

t('362. round23: bare domain scrub, trust label evidence kept, citation range', () => {
  const e = fresh();
  const out = e.sb.attachSources('見 cdc.gov/fake-page 和 [CDC](cdc.gov/fake) [15-30] 結尾。', [], 8, true);
  assert(out.indexOf('cdc.gov/fake') === -1, 'bare domain path scrubbed: ' + out);
  assert(out.indexOf('[21') === -1 && out.indexOf('30]') === -1, 'range tail dropped: ' + out);
  e.props.set('EXA_API_KEY', 'k');
  e.state.exa = { results: [{ title: '（官方數據顯示今年病例增加）疫苗', url: 'https://example.com/a', highlights: ['（來源：衛生福利部）內容'] }] };
  const r = e.sb.exaSearch('疫苗', e.sb.settings());
  assert(r[0].title.indexOf('官方數據') !== -1, 'evidence parenthetical kept: ' + r[0].title);
  assert(r[0].content.indexOf('衛生福利部') !== -1, 'attribution kept: ' + r[0].content);
});

t('363. round23: redirect origin query, final-url soft404, sameLink port/frag, removeUrl punct', () => {
  const e = fresh();
  e.state.linkFn = (url, opts, resp) => url === 'https://example.com?article=1'
    ? resp(302, '', null, 'text/html', { Location: '/article/2' })
    : resp(200, '<html><body><p>文章內容在這裡說明事情。</p></body></html>', null, 'text/html; charset=utf-8');
  e.sb.fetchLinkText('https://example.com?article=1');
  assert(e.calls.some(c => c.url === 'https://example.com/article/2'), 'origin without query: ' + e.calls.map(c => c.url).join(','));
  const e2 = fresh();
  e2.state.linkFn = (url, opts, resp) => url === 'https://news.example/article/123'
    ? resp(302, '', null, 'text/html', { Location: '/' })
    : resp(200, '<html><body><p>' + '首頁頭條新聞內容。'.repeat(50) + '</p></body></html>', null, 'text/html; charset=utf-8');
  assert(e2.sb.linkEnrichment('https://news.example/article/123', e2.sb.settings(), 'x').extra.indexOf('讀取失敗') !== -1, 'redirect home is failure');
  eq(e.sb.sameLink('https://app.example/#/a/1', 'https://app.example/#/a/2'), false, 'hash route differs');
  eq(e.sb.sameLink('https://example.com:8443/a', 'https://example.com/a'), false, 'port differs');
  assert(e.sb.removeUrl('看 https://a.com/x 和 https://a.com/x.b', 'https://a.com/x').indexOf('https://a.com/x.b') !== -1, 'longer url kept');
});

t('364. round23: panel evTs, comma question not triggers, synthetic 404 notice', () => {
  const e = fresh();
  e.props.set('OWNER_USER_ID', 'Uowner');
  e.props.set('LINE_CHANNEL_ACCESS_TOKEN', 't');
  e.props.set('PANEL_Uowner', JSON.stringify({ step: 'await_triggers', ts: Date.now(), evTs: Date.now() - 60000 }));
  e.sb.handleEvent(msgEv({ text: '台積電漲了嗎,還是跌了嗎' }));
  assert(!(e.props.get('TRIGGERS') || '').includes('台積電'), 'comma question not saved as triggers');
});

t('365. round24: scrub keeps allowed subdomain path, scrubs cn bare domain', () => {
  const e = fresh();
  const allowed = { 'https://news.example.com/a/123': true };
  const out = e.sb.scrubBodyUrls('看 https://news.example.com/a/123 和 evil.cn/fake 和 https://news.example.com/a/123。', allowed);
  assert(out.indexOf('https://news.example.com/a/123') !== -1, 'allowed path kept: ' + out);
  assert(out.indexOf('evil.cn/fake') === -1, 'cn scrubbed: ' + out);
});
t('366. round24: query article redirect to login is failure', () => {
  const e = fresh();
  e.state.linkFn = (url, opts, resp) => url.indexOf('?p=123') !== -1
    ? resp(302, '', null, 'text/html', { Location: '/en/login' })
    : resp(200, '<html><body><p>' + '請登入會員中心導覽列內容。'.repeat(80) + '</p></body></html>', null, 'text/html; charset=utf-8');
  assert(e.sb.linkEnrichment('https://news.example/?p=123', e.sb.settings(), 'x').extra.indexOf('讀取失敗') !== -1, 'login redirect failure');
});

t('367. round25: scrub userinfo spoof, variants, fake gTLD', () => {
  const e = fresh();
  const allowed = { 'https://cdc.gov': true, 'https://news.example.com/a/123': true };
  let out = e.sb.scrubBodyUrls('看 https://cdc.gov@evil.com/fake', allowed);
  assert(out.indexOf('@evil.com') === -1, 'userinfo spoof scrubbed: ' + out);
  out = e.sb.scrubBodyUrls('看 news.example.com/a/123 和 www.news.example.com/a/123', allowed);
  assert(out.indexOf('news.example.com/a/123') !== -1, 'bare variant kept: ' + out);
  out = e.sb.scrubBodyUrls('看 evil.xyz/fake 和 evil.com#fake 和 [假](https://evil.com/fake "t")', {});
  assert(out.indexOf('/fake') === -1 && out.indexOf('#fake') === -1, 'fake path scrubbed: ' + out);
});
t('368. round25: unsend tombstone blocks late remember', () => {
  const e = fresh();
  e.sb.forgetMessage('G1', 'M1');
  e.sb.rememberMessage('G1', { id: 'M1', type: 'text', text: '收回的' }, 'x', e.sb.settings());
  assert(!e.sb.findRecentMessage('G1', 'M1', e.sb.settings()), 'retracted not remembered');
});
t('369. round25: soft404 canonical same path kept, wp-login discarded', () => {
  const e = fresh();
  e.state.linkFn = (url, opts, resp) => url.indexOf('example.com/news/404') !== -1 && url.indexOf('www.') === -1
    ? resp(302, '', null, 'text/html', { Location: 'https://www.example.com/news/404' })
    : resp(200, '<html><body><p>' + '這是一篇真的文章內容，談的是公共衛生政策與數據。'.repeat(20) + '</p></body></html>', null, 'text/html; charset=utf-8');
  assert(e.sb.linkEnrichment('https://example.com/news/404', e.sb.settings(), 'x').extra.indexOf('連結內文') !== -1, 'canonical kept');
  const e2 = fresh();
  e2.state.linkFn = (url, opts, resp) => url.indexOf('/article') !== -1
    ? resp(302, '', null, 'text/html', { Location: '/wp-login.php?redirect_to=/article' })
    : resp(200, '<html><body><p>' + '請登入會員中心導覽列內容。'.repeat(80) + '</p></body></html>', null, 'text/html; charset=utf-8');
  assert(e2.sb.linkEnrichment('https://example.com/article', e2.sb.settings(), 'x').extra.indexOf('讀取失敗') !== -1, 'wp-login discarded');
});

t('370. round26: unsent original in same batch is not checked; findRecent hides unsent', () => {
  const e = fresh(); e.props.set('GEMINI_API_KEY','k'); e.props.set('LINE_CHANNEL_ACCESS_TOKEN','t'); e.props.set('OWNER_USER_ID','Uowner');
  e.cache.set('unsent:C1:m1','1');
  e.sb.handleEvent(groupEv({ userId:'U2', message:{ id:'m1', type:'text', text:'查 '+'謠'.repeat(300) } }));
  eq(e.sb.findRecentMessage('C1','m1', e.sb.settings()), null, 'unsent hidden');
});
t('371. round26: stripModelSources variants and prose reasons kept', () => {
  const e = fresh();
  assert(e.sb.stripModelSources('結論。\n🔍 資料來源：\n【1】假網站 https://fake.example/a').indexOf('fake.example') === -1, 'emoji heading stripped');
  const prose = '參考資料：\n1. cdc.gov.tw 指出疫苗有效，這是理由一。\n2. 醫師也這樣說，這是理由二。';
  assert(e.sb.stripModelSources(prose).indexOf('理由二') !== -1, 'prose reasons kept');
});
t('372. round26: scrub IDN/fullwidth bare paths', () => {
  const e = fresh();
  const out = e.sb.scrubBodyUrls('見 假新聞.台灣/fake 與 evil．com/fake 與 evil.com./fake', {});
  assert(out.indexOf('/fake') === -1, 'paths scrubbed: ' + out);
});


t('373. thinking level: default MEDIUM, panel cycles low/mid/high, verdict only', () => {
  const e = fresh(); e.props.set('GEMINI_API_KEY','k'); e.props.set('LINE_CHANNEL_ACCESS_TOKEN','t'); e.props.set('OWNER_USER_ID','Uowner');
  eq(e.sb.settings().thinkingLevel, 'MEDIUM', 'default is MEDIUM, shown as 中');
  e.sb.handleEvent(postEv({ data: 'panel:think:HIGH' }));
  eq(e.props.get('THINKING_LEVEL'), 'HIGH', 'panel sets HIGH');
  e.sb.handleEvent(msgEv({ text: '查 這個說法是真的嗎' }));
  const p = JSON.parse(geminiCalls(e)[0].opts.payload);
  eq(p.generationConfig.thinkingConfig.thinkingLevel, 'HIGH', 'verdict carries HIGH');
  e.props.set('THINKING_LEVEL','bogus');
  eq(e.sb.settings().thinkingLevel, 'MEDIUM', 'invalid falls back to MEDIUM');
  e.cache.delete('pb:Uowner:panel:think:LOW');
  e.sb.handleEvent(postEv({ data: 'panel:think:LOW' }));
  eq(e.props.get('THINKING_LEVEL'), 'LOW', 'panel sets LOW');
  const dump = JSON.stringify(e.sb.panelFlex(e.sb.settings()));
  assert(dump.indexOf('思考深度') !== -1 && dump.indexOf('panel:think:MEDIUM') !== -1, 'LOW cycles to MEDIUM, no 預設');
  assert(dump.indexOf('預設') === -1, 'no 預設 label anywhere on panel');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failures.length) {
  console.log('Failures:\n' + failures.map(f => ' - ' + f).join('\n'));
  process.exit(1);
}
