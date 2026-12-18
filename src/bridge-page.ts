// Voice-bridge prototype 1: a single page served by the Worker itself so the
// microphone gets a secure context and the ask API stays same-origin.
// The page carries no secret; the bridge token arrives in the URL fragment
// (never sent to the server), is moved to localStorage, and is stripped from
// the address bar on first load.

export const bridgeHeaders: Record<string, string> = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
    "img-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
}

// Replies may end with a "[usage] ..." accounting footer. It must never be
// shown (and later never spoken), so strip it wherever a reply is handled.
export function stripUsageFooter(text: string): string {
  return text
    .replace(/\n[ \t]*\[usage\][^\n]*[ \t]*$/i, '')
    .replace(/^[ \t]*\[usage\][^\n]*[ \t]*$/i, '')
    .trimEnd()
}

export const bridgeManifest = JSON.stringify({
  name: 'ミューゼ通話（試作）',
  short_name: 'ミューゼ通話',
  start_url: '/bridge/',
  scope: '/bridge/',
  display: 'standalone',
  background_color: '#1d1712',
  theme_color: '#1d1712',
  icons: [{ src: '/bridge/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
})

export const bridgeIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<rect width="100" height="100" rx="20" fill="#1d1712"/>
<rect x="41" y="14" width="18" height="38" rx="9" fill="#f0a35e"/>
<path d="M30 42a20 20 0 0 0 40 0" fill="none" stroke="#f0a35e" stroke-width="6" stroke-linecap="round"/>
<line x1="50" y1="64" x2="50" y2="78" stroke="#f0a35e" stroke-width="6" stroke-linecap="round"/>
<line x1="36" y1="80" x2="64" y2="80" stroke="#f0a35e" stroke-width="6" stroke-linecap="round"/>
</svg>
`

// Network-first for the page itself, never cache the ask API. The token lives
// in localStorage, not in any cached URL.
export const bridgeServiceWorker = `
self.addEventListener('install', (event) => { self.skipWaiting(); });
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.pathname.startsWith('/v1/')) return;
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        const copy = response.clone();
        caches.open('bridge-v1').then((cache) => cache.put(event.request, copy));
        return response;
      })
      .catch(() => caches.match(event.request)),
  );
});
`

export const bridgePage = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#1d1712">
<title>ミューゼ通話（試作1）</title>
<link rel="manifest" href="/bridge/manifest.webmanifest">
<link rel="icon" href="/bridge/icon.svg" type="image/svg+xml">
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 16px; min-height: 100dvh;
    background: #1d1712; color: #f3e9dc;
    font-family: system-ui, "Hiragino Sans", "Noto Sans JP", sans-serif;
    display: flex; flex-direction: column; gap: 14px;
  }
  h1 { font-size: 20px; margin: 4px 0 0; }
  #status { color: #c9b299; font-size: 14px; min-height: 1.4em; }
  #status.error { color: #ff9d8a; }
  textarea {
    width: 100%; min-height: 96px; resize: vertical;
    background: #2a2019; color: inherit; border: 1px solid #4a3828;
    border-radius: 12px; padding: 12px; font-size: 17px; line-height: 1.5;
  }
  button {
    border: 0; border-radius: 14px; padding: 16px; font-size: 18px;
    font-weight: 700; cursor: pointer; width: 100%;
  }
  button:disabled { opacity: 0.45; cursor: default; }
  #talk { background: #b35c1e; color: #fff7ec; font-size: 20px; padding: 22px 16px; }
  #talk.listening { background: #a02c22; }
  #send { background: #3d5a3a; color: #eef7ec; }
  #replyBox {
    background: #241b14; border: 1px solid #4a3828; border-radius: 12px;
    padding: 14px; flex: 1;
  }
  #reply { font-size: 18px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; }
  #reply:empty::before { content: "ミューゼの返事がここに出る。"; color: #8d7a63; }
  #meta { color: #c9b299; font-size: 13px; margin-top: 10px; min-height: 1.2em; }
  details { color: #c9b299; font-size: 14px; }
  details input {
    width: 100%; margin: 8px 0; padding: 10px; border-radius: 10px;
    border: 1px solid #4a3828; background: #2a2019; color: inherit; font-size: 15px;
  }
  details button { padding: 10px; font-size: 15px; margin-top: 6px; background: #3a2c20; color: inherit; }
  .note { color: #8d7a63; font-size: 12px; line-height: 1.6; }
</style>
</head>
<body>
<h1>🎙️ ミューゼ通話（試作1）</h1>
<div id="status">読み込み中…</div>
<textarea id="text" placeholder="喋った内容がここに出る。直してから送れるし、直接書いてもいい。"></textarea>
<button id="talk" type="button">🎤 押して喋る</button>
<button id="send" type="button">送る</button>
<div id="replyBox"><div id="reply"></div><div id="meta"></div></div>
<details id="tokenBox">
  <summary>トークン設定</summary>
  <p>通常はQRコードから開けば自動で入る。手で入れる時だけここを使う。</p>
  <input id="tokenInput" type="password" autocomplete="off" placeholder="トークン">
  <button id="tokenSave" type="button">トークンを保存</button>
  <button id="tokenClear" type="button">トークンを消す</button>
</details>
<p class="note">音声認識はChrome／端末の仕組みを使う。喋った音声が認識サービスへ送られる場合がある。返事はまだ文字だけ（声は試作2）。</p>
<script>
(function () {
  'use strict';
  var TOKEN_KEY = 'bridge-token';
  var statusEl = document.getElementById('status');
  var textEl = document.getElementById('text');
  var talkBtn = document.getElementById('talk');
  var sendBtn = document.getElementById('send');
  var replyEl = document.getElementById('reply');
  var metaEl = document.getElementById('meta');

  function setStatus(message, isError) {
    statusEl.textContent = message;
    statusEl.className = isError ? 'error' : '';
  }
  function getToken() {
    try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
  }
  function refreshReady() {
    if (getToken()) setStatus('準備OK。押して喋るか、書いて送ってくれ。');
    else setStatus('トークンが未設定。QRコードから開き直すか、下の「トークン設定」から入れてくれ。', true);
  }

  // Token hand-off: #t=<token> in the fragment (never sent to the server).
  // Store it, then scrub the fragment from the address bar and history.
  var match = location.hash.match(/[#&]t=([^&]+)/);
  if (match) {
    try { localStorage.setItem(TOKEN_KEY, decodeURIComponent(match[1])); } catch (e) {}
    history.replaceState(null, '', location.pathname + location.search);
  }
  refreshReady();

  document.getElementById('tokenSave').addEventListener('click', function () {
    var value = document.getElementById('tokenInput').value.trim();
    if (!value) return;
    try { localStorage.setItem(TOKEN_KEY, value); } catch (e) {}
    document.getElementById('tokenInput').value = '';
    refreshReady();
  });
  document.getElementById('tokenClear').addEventListener('click', function () {
    try { localStorage.removeItem(TOKEN_KEY); } catch (e) {}
    refreshReady();
  });

  function stripUsageFooter(text) {
    return text
      .replace(/\\n[ \\t]*\\[usage\\][^\\n]*[ \\t]*$/i, '')
      .replace(/^[ \\t]*\\[usage\\][^\\n]*[ \\t]*$/i, '')
      .replace(/\\s+$/, '');
  }

  var sending = false;
  function send() {
    var message = textEl.value.trim();
    if (!message) { setStatus('送る内容が空だ。喋るか書いてくれ。', true); return; }
    var token = getToken();
    if (!token) { refreshReady(); return; }
    if (sending) return;
    sending = true;
    sendBtn.disabled = true;
    talkBtn.disabled = true;
    setStatus('送信中…ミューゼが考えてる。');
    var started = performance.now();
    fetch('/v1/bridge/ask', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: message }),
    }).then(function (response) {
      return response.text().then(function (raw) {
        var data = null;
        try { data = JSON.parse(raw); } catch (e) {}
        var seconds = ((performance.now() - started) / 1000).toFixed(1);
        if (response.status === 401) {
          setStatus('トークンが合わない。QRコードから開き直してくれ。', true);
          return;
        }
        var reply = data && data.reply ? stripUsageFooter(data.reply) : '';
        if (!reply) {
          var reason = data && data.error ? '（' + data.error + '）' : '';
          setStatus('返事が取れなかった' + reason + '。もう一度送ってみてくれ。', true);
          metaEl.textContent = '往復 ' + seconds + ' 秒（失敗）';
          return;
        }
        replyEl.textContent = reply;
        metaEl.textContent = '往復 ' + seconds + ' 秒';
        textEl.value = '';
        setStatus(data.complete === false ? '届いた（続きがあるかもしれん）。' : '届いた。続けて喋れるぞ。');
      });
    }).catch(function () {
      setStatus('通信に失敗した。電波を確認してもう一度どうぞ。', true);
    }).then(function () {
      sending = false;
      sendBtn.disabled = false;
      talkBtn.disabled = false;
    });
  }
  sendBtn.addEventListener('click', send);

  var Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  var recognition = null;
  var listening = false;
  var stopRequested = false;
  var finalText = '';

  function setTalkUi() {
    talkBtn.textContent = listening ? '⏹ 止める' : '🎤 押して喋る';
    talkBtn.className = listening ? 'listening' : '';
  }
  if (!Recognition) {
    talkBtn.disabled = true;
    talkBtn.textContent = 'このブラウザは音声入力に未対応';
  } else {
    recognition = new Recognition();
    recognition.lang = 'ja-JP';
    recognition.interimResults = true;
    recognition.continuous = true;
    recognition.onresult = function (event) {
      var interim = '';
      for (var i = event.resultIndex; i < event.results.length; i++) {
        var result = event.results[i];
        if (result.isFinal) finalText += result[0].transcript;
        else interim += result[0].transcript;
      }
      textEl.value = finalText + interim;
    };
    recognition.onerror = function (event) {
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        stopRequested = true;
        setStatus('マイクが許可されてない。ブラウザのサイト設定でマイクを許可してくれ。', true);
      } else if (event.error === 'no-speech') {
        // Keep waiting; onend restarts while listening.
      } else if (event.error !== 'aborted') {
        setStatus('音声認識でつまずいた（' + event.error + '）。もう一度どうぞ。', true);
      }
    };
    recognition.onend = function () {
      if (listening && !stopRequested) {
        // Chrome ends recognition after a pause; restart until told to stop.
        try { recognition.start(); return; } catch (e) {}
      }
      listening = false;
      setTalkUi();
      if (!sending) setStatus(textEl.value.trim() ? '聞き取れた。直して「送る」を押してくれ。' : '聞き取れなかった。もう一度どうぞ。');
    };
    talkBtn.addEventListener('click', function () {
      if (listening) {
        stopRequested = true;
        recognition.stop();
        return;
      }
      finalText = textEl.value ? textEl.value.replace(/\\s+$/, '') + ' ' : '';
      stopRequested = false;
      listening = true;
      setTalkUi();
      setStatus('聞いてる…喋り終わったら「止める」。');
      try { recognition.start(); } catch (e) {
        listening = false;
        setTalkUi();
        setStatus('音声認識を始められなかった。もう一度どうぞ。', true);
      }
    });
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/bridge/sw.js', { scope: '/bridge/' }).catch(function () {});
  }
})();
</script>
</body>
</html>
`
