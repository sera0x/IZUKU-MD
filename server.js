// IZUKU pairing site v2. QR + pair-code login, hands out IZUKU-XXXXXXXXXXXX
// SESSION_ID tokens. The bot resolves the token against this server
// (PAIR_SERVER) and deletes it after the first fetch, single use.
// Tracks daily successful links (persisted to stats.json, resets at midnight).
const http = require('http')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const QRCode = require('qrcode')

// Baileys is loaded straight from a bot checkout (the site pairs with the same
// transport the bot ships). The chat workspace used to be that checkout, but it
// is not guaranteed to have node_modules installed, so try the deploy trees too.
const BA_PATH = [
    '/root/izuku-public/node_modules/baileys',
    '/root/izuku-plain/node_modules/baileys',
    '/root/izuku/node_modules/baileys',
].find((candidate) => {
    try {
        require.resolve(candidate)
        return true
    } catch {
        return false
    }
})
if (!BA_PATH) {
    console.error('izuku-pair: no baileys install found (run npm install in a bot checkout)')
    process.exit(1)
}
const B = require(BA_PATH)
const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    Browsers,
    DisconnectReason,
} = B

const PORT = process.env.PORT || 3000
const BASE = '/root/izuku-pair-web/sessions'
const STATS = '/root/izuku-pair-web/stats.json'
const REPO = 'https://github.com/sera0x/IZUKU-MD'

const SUPPORT_GROUP = 'https://chat.whatsapp.com/LX81tezyiR60hpDmQacWdX?s=cl&p=i&mlu=4&ilr=4&iam=2'
const DEVELOPER = 'https://wa.me/2349051178294'

const WELCOME_TEXT = [
    '*🍃 IZUKU-MD — linked*',
    '',
    '*✅ Session id ready*',
    'It was sent in the message above, on its own, so a tap copies only the code.',
    '',
    '*📥 Deploy in 3 steps*',
    '1. Open *config.env*',
    `2. Paste the code after *SESSION_ID=*`,
    '3. Start the bot — it pulls the session once and the code stops working',
    '',
    '*⚠️ Keep it private*',
    'Anyone holding the code can take over the linked WhatsApp account.',
    '',
    '*🆘 Support*',
    `▸ Group: ${SUPPORT_GROUP}`,
    `▸ Developer: ${DEVELOPER}`,
].join('\n')

const DEV = 'https://github.com/sera0x'
const SUPPORT = 'https://chat.whatsapp.com/LX81tezyiR60hpDmQacWdX?s=cl&p=i&mlu=4&ilr=4&iam=2'
const JOB_TTL = 4 * 60 * 1000
const FONT_DIR = path.join(__dirname, 'fonts')
fs.mkdirSync(BASE, { recursive: true })

function loadStats() {
    try {
        const s = JSON.parse(fs.readFileSync(STATS, 'utf8'))
        if (s.day === new Date().toISOString().slice(0, 10)) return s
    } catch {}
    return { day: new Date().toISOString().slice(0, 10), count: 0, total: 0 }
}
function bumpStats() {
    const s = loadStats()
    s.count += 1
    s.total = (s.total || 0) + 1
    fs.writeFileSync(STATS, JSON.stringify(s))
    return s
}

const silentLogger = () => ({ level: 'silent', child: silentLogger, error: () => {}, warn: () => {}, info: () => {}, trace: () => {}, debug: () => {} })
const jobs = new Map()

function esc(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

function fmtLeft(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000))
    return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0')
}

function qrBlock(job) {
    if (!job.qrSvg) return '<p class="qr-fallback">QR unavailable right now. Use the pairing code above.</p>'
    return '<div class="qr-shell">' + job.qrSvg + '</div>'
}

const ICON = {
    copy: '<svg class="ico-copy" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg><svg class="ico-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 12 5 5L20 6"/></svg>',
    github: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .5C5.73.5.9 5.33.9 11.6c0 4.9 3.17 9.06 7.57 10.53.55.1.75-.24.75-.53v-1.86c-3.08.67-3.73-1.49-3.73-1.49-.5-1.28-1.23-1.62-1.23-1.62-1-.68.08-.67.08-.67 1.1.08 1.68 1.13 1.68 1.13.98 1.68 2.57 1.2 3.2.92.1-.72.39-1.2.7-1.48-2.46-.28-5.04-1.23-5.04-5.47 0-1.21.43-2.2 1.13-2.97-.11-.28-.49-1.4.11-2.92 0 0 .92-.3 3.02 1.13a10.5 10.5 0 0 1 5.5 0c2.1-1.43 3.02-1.13 3.02-1.13.6 1.52.22 2.64.11 2.92.7.77 1.13 1.76 1.13 2.97 0 4.25-2.59 5.18-5.06 5.46.4.34.75 1.01.75 2.04v3.03c0 .29.2.64.76.53a11.1 11.1 0 0 0 7.56-10.53C23.1 5.33 18.27.5 12 .5z"/></svg>',
    support: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 0 1-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 0 1-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 0 1 2.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0 0 12.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 0 0 5.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893A11.821 11.821 0 0 0 20.465 3.488"/></svg>',
    dev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.4"/><path d="M5 20c0-3.3 3.1-6 7-6s7 2.7 7 6"/></svg>',
    link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 14.5 14.5 9.5"/><path d="M8.1 12.1 6.5 13.7a3.4 3.4 0 0 0 4.8 4.8l1.6-1.6"/><path d="M15.9 11.9l1.6-1.6a3.4 3.4 0 0 0-4.8-4.8l-1.6 1.6"/></svg>',
    phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M10.5 18.5h3"/></svg>',
    bot: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="8" width="16" height="11" rx="3"/><path d="M12 8V4.5"/><circle cx="12" cy="3.5" r="1"/><path d="M9 13h.01M15 13h.01M9.5 16.2c1.5.9 3.5.9 5 0"/></svg>',
}

function copyBtn(value) {
    return '<button class="copy" type="button" data-copy="' + esc(value) + '" aria-label="Copy to clipboard"><span class="ico" aria-hidden="true">' + ICON.copy + '</span><span class="label">Copy</span></button>'
}

function brand() {
    return '<a class="brand" href="/" aria-label="IZUKU pairing home"><span class="brand-mark">' + ICON.link + '</span><span class="brand-word">izuku</span><span class="brand-tag">pairing</span></a>'
}

function stateOf(job) {
    const j = job || {}
    const token = j.token || ''
    const code = j.code || ''
    const status = j.status || ''
    const err = j.error ? String(j.error) : ''
    const live = !!job
    return {
        j, token, code, status, err, live,
        badge: token ? 'Linked' : err ? 'Failed' : code ? 'Waiting' : status ? 'Working' : 'Waiting',
        tone: token ? 'ok' : err ? 'bad' : (code || status) ? 'warn' : 'idle',
    }
}

function revOf(job) {
    const j = job || {}
    return [j.token || '', j.code || '', j.status || '', j.error || '', j.qrRev || 0, j.deadline || 0].join('|')
}

function panelBody(job) {
    const { j, token, code, status, err } = stateOf(job)
    const left = j.deadline ? fmtLeft(j.deadline - Date.now()) : ''
    if (token) {
        return '<div class="success-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m4 12 5 5L20 6"/></svg></div>'
            + '<h2 class="panel-h">You are in.</h2>'
            + '<p class="panel-lead">Paste this into <code class="inline-code">SESSION_ID</code> in the bot .env and start the bot. It is deleted the moment the bot fetches it.</p>'
            + '<div class="token-box"><code>' + esc(token) + '</code>' + copyBtn(token) + '</div>'
            + '<p class="warn-note">Anyone holding this id can run the bot on this account. Keep it to yourself.</p>'
            + (j.raw ? '<details class="raw"><summary>Raw session data</summary><pre>' + esc(j.raw) + '</pre></details>' : '')
            + '<p class="panel-note"><a class="text-link" href="/">Pair another number</a></p>'
    }
    if (code) {
        return '<h2 class="panel-h">Scan it or type it.</h2>'
            + '<ol class="mini-steps">'
            + '<li>Open WhatsApp, then <b>Settings</b>, <b>Linked devices</b>, <b>Link a device</b>.</li>'
            + '<li>Choose <b>Link with phone number instead</b>.</li>'
            + '<li>Type the code below, or scan the QR.</li>'
            + '</ol>'
            + '<div class="code-box"><code>' + esc(code) + '</code>' + copyBtn(code) + '</div>'
            + '<div class="timer-line"><span>Code window</span><b data-deadline="' + (j.deadline || 0) + '">' + left + '</b></div>'
            + '<div class="or"><span>or scan the QR</span></div>'
            + '<div class="qr-wrap">' + qrBlock(j) + '</div>'
            + '<p class="panel-note">Keep this tab open until WhatsApp finishes.</p>'
    }
    if (err) {
        return '<div class="error-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M7 7l10 10M17 7 7 17"/></svg></div>'
            + '<h2 class="panel-h">That did not work.</h2>'
            + '<p class="error-line">' + esc(err) + '</p>'
            + '<a class="btn ghost" href="/">Try again</a>'
    }
    if (status) {
        return '<p class="status-line"><span class="spinner" aria-hidden="true"></span>' + esc(status) + '</p>'
            + '<div class="progress" aria-hidden="true"><i></i></div>'
            + '<p class="panel-note">Updates live. If the connection drops, a fresh code appears here.</p>'
            + (j.deadline ? '<div class="timer-line"><span>Pairing window</span><b data-deadline="' + j.deadline + '">' + left + '</b></div>' : '')
    }
    return '<p class="panel-lead">Drop your number and this panel comes alive: pairing code, QR, then your session id.</p>'
        + '<dl class="facts">'
        + '<div><dt>Session id</dt><dd><code>IZUKU-XXXXXXXXXXXX</code></dd></div>'
        + '<div><dt>Lifetime</dt><dd>One fetch, then deleted</dd></div>'
        + '<div><dt>Reusable</dt><dd>No</dd></div>'
        + '</dl>'
}

function page(job, stats, extra = {}) {
    const { j, token, err, live, badge, tone } = stateOf(job)
    const formErr = extra.error || ''
    const phone = extra.phone || ''
    const today = stats.count
    const all = stats.total || 0
    const year = new Date().getFullYear()
    const ticker = [['PAIR', ''], ['SCAN', 'outline'], ['LINK', ''], ['RUN', 'outline']]
        .map(([t, c]) => '<span class="marquee-word' + (c ? ' ' + c : '') + '">' + t + '</span><i class="marquee-sep"></i>').join('')

    return `<!DOCTYPE html>
<html lang="en"${live ? ' class="is-live"' : ''}>
<head>
<title>Link your WhatsApp to IZUKU</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="description" content="Pair a WhatsApp number with IZUKU and get a single-use session id for your bot.">
<meta name="theme-color" content="#000000">
<link rel="preload" href="/fonts/inter-tight.woff2" as="font" type="font/woff2" crossorigin>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect width='24' height='24' rx='6' fill='%233ee88a'/%3E%3Cpath d='M9.5 14.5 14.5 9.5M8.1 12.1 6.5 13.7a3.4 3.4 0 0 0 4.8 4.8l1.6-1.6M15.9 11.9l1.6-1.6a3.4 3.4 0 0 0-4.8-4.8l-1.6 1.6' stroke='%2306130a' stroke-width='1.8' fill='none' stroke-linecap='round'/%3E%3C/svg%3E">
<script>document.documentElement.classList.add('js')</script>
${live && !token && !err ? '<noscript><meta http-equiv="refresh" content="5"></noscript>' : ''}
<style>
@font-face{font-family:'Inter Tight';src:url('/fonts/inter-tight.woff2') format('woff2');font-weight:400 800;font-style:normal;font-display:swap}
@font-face{font-family:'JetBrains Mono';src:url('/fonts/jetbrains-mono.woff2') format('woff2');font-weight:400 600;font-style:normal;font-display:swap}
*,*::before,*::after{box-sizing:border-box}
*{margin:0}
html{-webkit-text-size-adjust:100%;color-scheme:dark;scrollbar-color:#2a2a2a #000;scrollbar-width:thin}
:root{
--bg:#000;--surface:#050505;--surface-2:#0a0a0a;
--line:#1a1a1a;--line-2:#262626;--line-3:#333;
--text:#f4f4f4;--muted:#8b8b8b;--dim:#5c5c5c;
--green:#3ee88a;--amber:#e6b45c;--danger:#ff6b63;
--sans:'Inter Tight',system-ui,-apple-system,sans-serif;
--mono:'JetBrains Mono',ui-monospace,monospace;
}
::-webkit-scrollbar{width:10px}
::-webkit-scrollbar-track{background:#000}
::-webkit-scrollbar-thumb{background:#242424;border:2px solid #000;border-radius:99px}
html,body{min-height:100%}
body{font-family:var(--sans);background:var(--bg);color:var(--text);font-size:15.5px;line-height:1.6;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;overflow-x:hidden}
::selection{background:rgba(255,255,255,.18);color:#fff}
:focus-visible{outline:2px solid var(--green);outline-offset:3px;border-radius:6px}
a{color:inherit}
.field{position:fixed;inset:0;z-index:0;width:100%;height:100%;pointer-events:none;opacity:.8;mask-image:linear-gradient(#000 0%,#000 48%,transparent 82%);-webkit-mask-image:linear-gradient(#000 0%,#000 48%,transparent 82%)}
.grain{position:fixed;inset:0;z-index:2;pointer-events:none;opacity:.022;mix-blend-mode:screen;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E")}
header,main,footer{position:relative;z-index:1}
.wrap{width:min(1120px,calc(100% - 40px));margin-inline:auto}
.nav-shell{position:fixed;top:14px;left:0;right:0;z-index:60;display:flex;justify-content:center;padding:0 16px;pointer-events:none}
.nav-pill{pointer-events:auto;width:min(1020px,100%);display:flex;align-items:center;justify-content:space-between;gap:16px;padding:9px 10px 9px 16px;border:1px solid var(--line-2);border-radius:999px;background:#000}
.brand{display:inline-flex;align-items:center;gap:9px;text-decoration:none;color:var(--text);min-height:36px}
.brand-mark{width:26px;height:26px;flex:none;border-radius:8px;display:grid;place-items:center;background:var(--text);color:#000}
.brand-mark svg{width:15px;height:15px}
.brand-word{font-size:16px;font-weight:700;letter-spacing:-.04em;line-height:1}
.brand-tag{font-size:11.5px;color:var(--muted);padding-left:9px;border-left:1px solid var(--line-2);line-height:1}
.site-nav{display:flex;align-items:center;gap:2px}
.site-nav a{display:inline-flex;align-items:center;min-height:36px;padding:0 12px;border-radius:999px;color:var(--muted);text-decoration:none;font-size:13px;font-weight:500;transition:color .2s ease,background-color .2s ease}
.site-nav a:hover{color:var(--text);background:rgba(255,255,255,.05)}
.site-nav .nav-cta{margin-left:4px;padding:0 16px;background:var(--text);color:#000;font-weight:600;font-size:12.5px;transition:background-color .2s ease,transform .15s cubic-bezier(.2,0,0,1)}
.site-nav .nav-cta:hover{background:#dedede;color:#000}
.site-nav .nav-cta:active{transform:scale(.96)}
.hero{min-height:100svh;display:flex;flex-direction:column;justify-content:center;padding:150px 0 76px;scroll-margin-top:100px}
.hero-tag{display:inline-flex;align-items:center;gap:8px;padding:7px 12px;border:1px solid var(--line-2);border-radius:999px;background:rgba(255,255,255,.025);font-family:var(--mono);font-size:10px;letter-spacing:.14em;color:var(--muted);text-transform:uppercase}
.hero-tag .dot{width:5px;height:5px;border-radius:50%;background:var(--green);animation:breathe 2.4s ease-in-out infinite}
h1{margin-top:26px;font-family:var(--sans);font-weight:600;font-size:clamp(2.7rem,8.6vw,7rem);line-height:.93;letter-spacing:-.055em;text-wrap:balance}
h1 .line{display:block;overflow:hidden;padding-bottom:.045em}
h1 .line>span{display:block}
h1 .line.dim>span{color:var(--muted)}
.hero-bottom{display:grid;grid-template-columns:1.02fr .98fr;gap:clamp(34px,5vw,76px);align-items:start;margin-top:clamp(38px,5vw,58px)}
.lede{max-width:43ch;font-size:16px;line-height:1.65;color:var(--muted);text-wrap:pretty}
.lede b{color:var(--text);font-weight:500}
.pair-form{margin-top:26px}
.pair-form label{display:block;margin-bottom:8px;font-size:12.5px;font-weight:500;color:var(--text)}
.field-row{display:flex;gap:10px;flex-wrap:wrap}
input[type=tel]{flex:1;min-width:0;height:54px;padding:0 16px;font-family:var(--mono);font-size:14px;letter-spacing:.03em;font-variant-numeric:tabular-nums;color:var(--text);background:var(--surface-2);border:1px solid var(--line-2);border-radius:10px;outline:none;transition:border-color .2s ease,background-color .2s ease,box-shadow .2s ease}
input[type=tel]::placeholder{color:var(--dim)}
input[type=tel]:hover{border-color:var(--line-3);background:#0d0d0d}
input[type=tel]:focus{border-color:#4a4a4a;background:#0d0d0d;box-shadow:0 0 0 3px rgba(255,255,255,.07)}
.btn{position:relative;display:inline-flex;align-items:center;justify-content:center;height:54px;padding:0 22px;border:0;border-radius:10px;background:var(--text);color:#000;font-family:var(--sans);font-size:14px;font-weight:600;letter-spacing:-.01em;cursor:pointer;text-decoration:none;white-space:nowrap;transition:background-color .2s ease,transform .15s cubic-bezier(.2,0,0,1),border-color .2s ease}
.btn:hover{background:#dedede}
.btn:active{transform:scale(.96)}
.btn[disabled]{cursor:progress;background:#bdbdbd;transform:none}
.btn .btn-spin{width:13px;height:13px;margin-right:9px;border-radius:50%;border:2px solid rgba(0,0,0,.2);border-top-color:#000;animation:spin .8s linear infinite}
.btn.ghost{height:44px;background:transparent;border:1px solid var(--line-2);color:var(--text);font-weight:500;font-size:13.5px}
.btn.ghost:hover{background:rgba(255,255,255,.05);border-color:var(--line-3)}
.hint{margin-top:10px;font-size:12px;color:var(--dim)}
.form-error{display:flex;gap:7px;align-items:flex-start;margin-top:10px;font-size:12.5px;line-height:1.5;color:var(--danger)}
.stats{display:flex;flex-wrap:wrap;gap:24px;margin-top:28px;padding-top:18px;border-top:1px solid var(--line)}
.stat{display:flex;align-items:baseline;gap:7px}
.stat-v{font-family:var(--mono);font-size:13px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--text)}
.stat-k{font-size:11.5px;color:var(--muted)}
.panel{background:var(--surface);border:1px solid var(--line-2);border-radius:20px;padding:1px}
.panel-inner{border-radius:19px;padding:21px;background:var(--surface);border:1px solid rgba(255,255,255,.025)}
.panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:15px;border-bottom:1px solid var(--line)}
.panel-kicker{display:inline-flex;align-items:center;gap:7px;font-family:var(--mono);font-size:10.5px;letter-spacing:.12em;color:var(--muted);text-transform:uppercase}
.pulse-dot{width:5px;height:5px;border-radius:50%;background:#3d3d3d}
.pulse-dot.on{background:var(--green);animation:breathe 2.4s ease-in-out infinite}
.badge{display:inline-flex;align-items:center;height:23px;padding:0 9px;border:1px solid var(--line-2);border-radius:999px;font-family:var(--mono);font-size:10px;letter-spacing:.08em;color:var(--muted);text-transform:uppercase}
.badge.ok{color:var(--green);border-color:rgba(62,232,138,.32)}
.badge.warn{color:var(--amber);border-color:rgba(230,180,92,.3)}
.badge.bad{color:var(--danger);border-color:rgba(255,107,99,.3)}
.linkmap{display:flex;align-items:flex-start;gap:8px;padding:22px 2px 20px}
.node{display:flex;flex-direction:column;align-items:center;gap:5px;width:86px;text-align:center}
.node-icon{width:42px;height:42px;border:1px solid var(--line-2);border-radius:12px;display:grid;place-items:center;background:var(--surface-2);color:var(--muted);transition:color .25s ease,border-color .25s ease}
.node-icon svg{width:20px;height:20px}
.node-name{font-size:11.5px;font-weight:500;line-height:1.3;color:var(--text)}
.node-sub{font-size:10.5px;color:var(--dim);line-height:1.3}
.beam{position:relative;flex:1;height:1px;margin-top:21px;background:repeating-linear-gradient(90deg,#2a2a2a 0 5px,transparent 5px 10px)}
.beam-pulse{position:absolute;top:-3px;left:0;width:7px;height:7px;border-radius:50%;background:var(--green);opacity:0}
.linkmap.live .beam-pulse{opacity:1;animation:travel 2.4s cubic-bezier(.4,0,.2,1) infinite}
.beam-check{position:absolute;left:50%;top:50%;display:grid;place-items:center;width:20px;height:20px;border-radius:50%;background:var(--green);color:#000;opacity:0;transform:translate(-50%,-50%) scale(.6);transition:opacity .25s ease,transform .3s cubic-bezier(.2,1.2,.4,1);box-shadow:0 0 0 4px var(--surface)}
.beam-check svg{width:12px;height:12px;stroke-width:2.6}
.linkmap.ok .beam{background:var(--green);opacity:.55}
.linkmap.ok .beam-check{opacity:1;transform:translate(-50%,-50%) scale(1)}
.linkmap.ok .node:last-child .node-icon{border-color:rgba(62,232,138,.4);color:var(--green)}
.linkmap.bad .node:first-child .node-icon{border-color:rgba(255,107,99,.4);color:var(--danger)}
.panel-body{padding-top:15px;border-top:1px solid var(--line)}
.panel-h{font-size:22px;font-weight:600;line-height:1.2;letter-spacing:-.035em}
.panel-lead{margin-top:8px;font-size:13px;line-height:1.65;color:var(--muted)}
.inline-code{font-family:var(--mono);font-size:11.5px;color:var(--text);background:rgba(255,255,255,.07);padding:1px 5px;border-radius:4px}
.facts{margin-top:14px}
.facts>div{display:flex;justify-content:space-between;gap:16px;padding:10px 0;border-top:1px solid var(--line);font-size:12px}
.facts>div:last-child{border-bottom:1px solid var(--line)}
.facts dt{color:var(--muted)}
.facts dd{min-width:0;text-align:right;font-weight:500;color:var(--text);overflow-wrap:anywhere}
.facts code{font-family:var(--mono);font-size:10.5px;color:var(--text);letter-spacing:.02em}
.status-line{display:flex;align-items:center;gap:10px;min-height:22px;font-size:13.5px;font-weight:500}
.spinner{width:13px;height:13px;flex:none;border-radius:50%;border:1.5px solid #2a2a2a;border-top-color:var(--text);animation:spin .9s linear infinite}
.progress{height:2px;margin-top:16px;background:#141414;overflow:hidden}
.progress i{display:block;width:38%;height:100%;background:var(--text);animation:sweep 1.6s ease-in-out infinite}
.panel-note{margin-top:12px;font-size:11.5px;line-height:1.6;color:var(--dim)}
.mini-steps{margin:12px 0 0;padding-left:19px;font-size:12.5px;line-height:1.65;color:var(--muted)}
.mini-steps li{margin-top:6px;padding-left:2px}
.mini-steps li::marker{font-family:var(--mono);font-size:10px;color:var(--dim)}
.mini-steps b{color:var(--text);font-weight:500}
.code-box,.token-box{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:14px;padding:12px 12px 12px 15px;border:1px solid var(--line-2);border-radius:12px;background:var(--surface-2)}
.code-box code{font-family:var(--mono);font-size:clamp(1.3rem,5vw,1.7rem);font-weight:500;letter-spacing:.18em;color:var(--green);white-space:nowrap}
.token-box code{min-width:0;font-family:var(--mono);font-size:12px;line-height:1.5;letter-spacing:.03em;color:var(--text);word-break:break-all}
.copy{position:relative;display:inline-flex;align-items:center;gap:6px;flex:none;height:32px;padding:0 10px;border:1px solid var(--line-2);border-radius:7px;background:#0d0d0d;color:var(--muted);font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;transition:color .18s ease,border-color .18s ease,background-color .18s ease}
.copy:hover{color:var(--text);border-color:var(--line-3);background:#121212}
.copy::after{content:'';position:absolute;inset:-6px}
.copy .ico{position:relative;display:block;width:14px;height:14px}
.copy svg{position:absolute;inset:0;width:14px;height:14px;transition:opacity .2s cubic-bezier(.2,0,0,1),transform .2s cubic-bezier(.2,0,0,1),filter .2s cubic-bezier(.2,0,0,1)}
.copy .ico-check{opacity:0;transform:scale(.25);filter:blur(4px)}
.copy[data-copied] .ico-copy{opacity:0;transform:scale(.25);filter:blur(4px)}
.copy[data-copied] .ico-check{opacity:1;transform:scale(1);filter:blur(0)}
.copy[data-copied]{color:var(--green);border-color:rgba(62,232,138,.35)}
.timer-line{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:9px;font-size:11px;color:var(--dim)}
.timer-line b{font-family:var(--mono);font-weight:400;font-size:11px;color:var(--amber);font-variant-numeric:tabular-nums}
.or{display:flex;align-items:center;gap:10px;margin-top:18px;font-size:11px;color:var(--dim)}
.or::before,.or::after{content:'';flex:1;height:1px;background:var(--line)}
.qr-wrap{display:flex;justify-content:center;margin-top:12px}
.qr-shell{width:min(230px,100%);padding:10px;border-radius:14px;background:#fff;box-shadow:0 24px 60px -42px #000}
.qr-svg{display:block;width:100%;height:auto;border-radius:5px}
.qr-fallback{margin-top:12px;font-size:12px;line-height:1.6;color:var(--muted);text-align:center}
.warn-note{margin-top:11px;font-size:11.5px;line-height:1.6;color:var(--amber)}
.success-mark,.error-mark{width:34px;height:34px;margin-bottom:12px;border-radius:10px;display:grid;place-items:center;background:rgba(62,232,138,.09);border:1px solid rgba(62,232,138,.3);color:var(--green);animation:pop .5s cubic-bezier(.2,1.4,.4,1) both}
.success-mark svg,.error-mark svg{width:15px;height:15px}
.error-mark{background:rgba(255,107,99,.08);border-color:rgba(255,107,99,.3);color:var(--danger)}
.raw{margin-top:14px;padding-top:12px;border-top:1px solid var(--line)}
.raw summary{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:11.5px;color:var(--muted);cursor:pointer;list-style:none}
.raw summary::-webkit-details-marker{display:none}
.raw summary::after{content:'';width:9px;height:9px;flex:none;background:linear-gradient(var(--muted),var(--muted)) center/9px 1px no-repeat,linear-gradient(var(--muted),var(--muted)) center/1px 9px no-repeat;transition:transform .2s cubic-bezier(.2,0,0,1)}
.raw[open] summary::after{transform:rotate(45deg)}
.raw pre{margin-top:10px;padding:10px;max-height:140px;overflow:auto;background:#080808;border:1px solid var(--line);border-radius:7px;font-family:var(--mono);font-size:10px;line-height:1.5;color:var(--muted);white-space:pre-wrap;word-break:break-all}
.error-line{margin:10px 0 16px;font-size:13px;line-height:1.6;color:var(--danger)}
.text-link{color:var(--text);text-decoration:underline;text-decoration-color:var(--line-3);text-underline-offset:3px;transition:text-decoration-color .18s ease}
.text-link:hover{text-decoration-color:var(--text)}
.marquee{overflow:hidden;border-block:1px solid var(--line);background:#000;padding:26px 0;mask-image:linear-gradient(90deg,transparent,#000 6%,#000 94%,transparent);-webkit-mask-image:linear-gradient(90deg,transparent,#000 6%,#000 94%,transparent)}
.marquee-track{display:flex;width:max-content;animation:marquee 38s linear infinite}
.marquee:hover .marquee-track{animation-play-state:paused}
.marquee-group{display:flex;align-items:center;gap:34px;padding-right:34px}
.marquee-word{font-size:clamp(2rem,5vw,4.2rem);font-weight:600;letter-spacing:-.045em;line-height:1;white-space:nowrap;color:var(--text)}
.marquee-word.outline{color:transparent;-webkit-text-stroke:1px #3a3a3a}
.marquee-sep{width:9px;height:9px;flex:none;border:1px solid #3a3a3a;transform:rotate(45deg)}
.section{padding:clamp(64px,8vw,108px) 0;border-bottom:1px solid var(--line);background:#000}
.section-head{display:flex;align-items:flex-end;justify-content:space-between;gap:24px;flex-wrap:wrap}
.section-h{font-size:clamp(1.9rem,3.6vw,2.9rem);font-weight:600;line-height:1.08;letter-spacing:-.045em}
.section-sub{max-width:40ch;font-size:13px;line-height:1.65;color:var(--muted)}
.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:clamp(20px,3vw,34px);margin-top:46px}
.step{position:relative;padding-top:24px;border-top:1px solid var(--line)}
.step::before{content:'';position:absolute;top:-1px;left:0;width:0;height:1px;background:var(--text);transition:width .45s cubic-bezier(.2,.7,.2,1)}
.step:hover::before{width:100%}
.step-num{display:block;font-size:clamp(2.6rem,4.4vw,3.8rem);font-weight:600;letter-spacing:-.06em;line-height:.9;color:transparent;-webkit-text-stroke:1px #343434}
.step h3{margin-top:20px;font-size:16px;font-weight:500;letter-spacing:-.02em}
.step p{margin-top:7px;font-size:12.5px;line-height:1.65;color:var(--muted)}
.step code{font-family:var(--mono);font-size:11.5px;color:var(--text);background:rgba(255,255,255,.07);padding:1px 5px;border-radius:4px}
.step b{color:var(--text);font-weight:500}
.faq-list{max-width:860px;margin-top:34px}
.faq details{border-top:1px solid var(--line)}
.faq details:last-child{border-bottom:1px solid var(--line)}
.faq summary{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:18px 0;font-size:14px;font-weight:500;letter-spacing:-.01em;cursor:pointer;list-style:none;transition:color .18s ease}
.faq summary:hover{color:#c9c9c9}
.faq summary::-webkit-details-marker{display:none}
.faq summary::after{content:'';width:10px;height:10px;flex:none;background:linear-gradient(var(--muted),var(--muted)) center/10px 1px no-repeat,linear-gradient(var(--muted),var(--muted)) center/1px 10px no-repeat;transition:transform .22s cubic-bezier(.2,0,0,1)}
.faq details[open] summary::after{transform:rotate(45deg)}
.faq .answer{padding:0 0 18px;max-width:60ch;font-size:12.5px;line-height:1.7;color:var(--muted);text-wrap:pretty}
.faq .answer a{color:var(--text);text-decoration-color:var(--line-3);text-underline-offset:3px}
.faq .answer a:hover{text-decoration-color:var(--text)}
.site-foot{padding:clamp(44px,6vw,64px) 0 0;background:#000;overflow:hidden}
.foot-grid{display:grid;grid-template-columns:1fr 1.2fr;gap:38px;align-items:start}
.foot-brand p{margin-top:12px;max-width:34ch;font-size:12.5px;line-height:1.65;color:var(--muted)}
.foot-brand p a{color:var(--text);text-decoration:none;border-bottom:1px solid var(--line-3);transition:border-color .18s ease}
.foot-brand p a:hover{border-color:var(--text)}
.foot-links{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
.foot-link{display:flex;gap:10px;align-items:flex-start;padding:14px;border:1px solid var(--line);border-radius:12px;background:var(--surface);text-decoration:none;color:var(--text);transition:transform .2s cubic-bezier(.2,0,0,1),border-color .2s ease,background-color .2s ease}
.foot-link:hover{transform:translateY(-2px);border-color:var(--line-3);background:#080808}
.foot-link svg{width:16px;height:16px;flex:none;margin-top:2px;color:var(--muted);transition:color .2s ease}
.foot-link:hover svg{color:var(--text)}
.foot-link b{display:block;font-size:12px;font-weight:500;line-height:1.4}
.foot-link small{display:block;margin-top:1px;font-size:10.5px;line-height:1.45;color:var(--dim)}
.foot-base{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-top:34px;padding-top:18px;border-top:1px solid var(--line);font-size:11px;color:var(--dim)}
.foot-word{margin-top:38px;font-size:clamp(4rem,18vw,13rem);font-weight:600;letter-spacing:-.06em;line-height:.76;text-align:center;color:transparent;-webkit-text-stroke:1px #262626;user-select:none;white-space:nowrap;transform:translateY(10%)}
@media (prefers-reduced-motion: no-preference){
html{scroll-behavior:smooth}
.load{opacity:0;transform:translateY(16px);filter:blur(4px);animation:reveal .8s cubic-bezier(.16,1,.3,1) forwards;animation-delay:var(--d,0s)}
.is-live .load{opacity:1;transform:none;filter:none;animation:none}
.nav-pill{animation:navIn .8s cubic-bezier(.16,1,.3,1) both}
.is-live .nav-pill{animation:none}
h1 .line>span{transform:translateY(112%);animation:lineUp 1s cubic-bezier(.16,1,.3,1) forwards}
h1 .line:nth-child(1)>span{animation-delay:.1s}
h1 .line:nth-child(2)>span{animation-delay:.19s}
.is-live h1 .line>span{transform:none;animation:none}
.js .js-reveal{opacity:0;transform:translateY(18px);filter:blur(4px);transition:opacity .65s cubic-bezier(.16,1,.3,1),transform .65s cubic-bezier(.16,1,.3,1),filter .65s cubic-bezier(.16,1,.3,1);transition-delay:var(--d,0s)}
.js .js-reveal.in{opacity:1;transform:none;filter:blur(0)}
.is-live .js-reveal{opacity:1;transform:none;filter:none}
}
@keyframes reveal{to{opacity:1;transform:none;filter:blur(0)}}
@keyframes lineUp{to{transform:translateY(0)}}
@keyframes navIn{from{opacity:0;transform:translateY(-14px);filter:blur(6px)}to{opacity:1;transform:none;filter:blur(0)}}
@keyframes travel{0%{left:0;opacity:0}12%{opacity:1}82%{opacity:1}100%{left:calc(100% - 7px);opacity:0}}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes breathe{0%,100%{opacity:1}50%{opacity:.35}}
@keyframes marquee{to{transform:translateX(-50%)}}
@keyframes sweep{0%{transform:translateX(-110%)}100%{transform:translateX(360%)}}
@keyframes pop{from{opacity:0;transform:scale(.7)}to{opacity:1;transform:scale(1)}}
@media (prefers-reduced-motion: reduce){
*,*::before,*::after{animation-duration:.01ms !important;animation-iteration-count:1 !important;transition-duration:.01ms !important;scroll-behavior:auto !important}
.load,.js .js-reveal{opacity:1;transform:none;filter:none}
h1 .line>span{transform:none}
.marquee-track{animation:none}
}
@media (max-width:940px){
.hero{min-height:0;padding-top:128px}
.hero-bottom{grid-template-columns:1fr;gap:38px}
.panel{max-width:600px}
.steps{grid-template-columns:1fr;gap:0;margin-top:34px}
.step{padding:22px 0}
.foot-grid{grid-template-columns:1fr;gap:28px}
}
@media (max-width:720px){
.site-nav a:not(.nav-cta){display:none}
}
@media (max-width:640px){
.wrap{width:calc(100% - 32px)}
.brand-tag{display:none}
.nav-shell{top:10px;padding:0 12px}
.hero{padding-top:112px;padding-bottom:56px}
h1{font-size:clamp(2.4rem,10.6vw,3.4rem)}
.hero-bottom{margin-top:34px}
.linkmap{padding:18px 0 16px}
.node{width:76px}
.steps{margin-top:28px}
.foot-links{grid-template-columns:1fr}
.foot-base{flex-direction:column;gap:6px}
.marquee{padding:20px 0}
.marquee-group{gap:24px;padding-right:24px}
}
@media (max-width:460px){
.field-row .btn{width:100%}
.code-box{flex-wrap:wrap}
}

</style>
</head>
<body>
<canvas class="field" id="field" aria-hidden="true"></canvas>
<div class="grain" aria-hidden="true"></div>

<header class="nav-shell">
<div class="nav-pill">
${brand()}
<nav class="site-nav" aria-label="Project links">
<a href="${REPO}" target="_blank" rel="noopener">GitHub</a>
<a href="${SUPPORT}" target="_blank" rel="noopener">Support</a>
<a class="nav-cta" href="#pair">Pair now</a>
</nav>
</div>
</header>

<main>
<section class="hero wrap" id="pair">
<div class="hero-top">
<span class="hero-tag load" style="--d:.06s"><span class="dot" aria-hidden="true"></span>Pairing server live</span>
<h1><span class="line"><span>Link a number.</span></span><span class="line dim"><span>Get a session id.</span></span></h1>
</div>
<div class="hero-bottom">
<div class="hero-copy">
<p class="lede load" style="--d:.17s">One WhatsApp link, one single-use key for your bot. Use the code or scan the QR. The id works once, then it is wiped from the server.</p>
<p class="hint load" style="--d:.21s">If your bot is unresponsive after deploying, retry linking to get a new session id.</p>
<form class="pair-form load" action="/start" method="get" style="--d:.25s">
<label for="phone">WhatsApp number</label>
<div class="field-row">
<input id="phone" name="phone" type="tel" inputmode="numeric" autocomplete="tel" placeholder="234 801 234 5678" value="${esc(phone)}" required>
<button class="btn" type="submit">Pair this number</button>
</div>
<p class="hint">Country code first, digits only. Spaces are ignored.</p>
${formErr ? '<p class="form-error" role="alert">' + esc(formErr) + '</p>' : ''}
</form>
<div class="stats load" style="--d:.33s">
<div class="stat"><span class="stat-v" data-count="${today}">${today}</span><span class="stat-k">linked today</span></div>
<div class="stat"><span class="stat-v" data-count="${all}">${all}</span><span class="stat-k">all time</span></div>
</div>
</div>

<aside class="panel load" style="--d:.19s" aria-label="Link status">
<div class="panel-inner">
<div class="panel-head">
<span class="panel-kicker"><span class="pulse-dot${live && !err && !token ? ' on' : ''}" aria-hidden="true"></span>Link status</span>
<span class="badge ${tone}">${badge}</span>
</div>
<div class="linkmap${live && !token && !err ? ' live' : ''}${token ? ' ok' : ''}${err ? ' bad' : ''}">
<div class="node">
<span class="node-icon">${ICON.phone}</span>
<span class="node-name">Your phone</span>
<span class="node-sub">WhatsApp</span>
</div>
<div class="beam" aria-hidden="true">
<span class="beam-pulse"></span>
<span class="beam-check"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="m4 12 5 5L20 6"/></svg></span>
</div>
<div class="node">
<span class="node-icon">${ICON.bot}</span>
<span class="node-name">IZUKU</span>
<span class="node-sub">${token ? 'linked' : 'session'}</span>
</div>
</div>
<div class="panel-body" data-rev="${esc(revOf(job))}" aria-live="polite">
${panelBody(job)}
</div>
</div>
</aside>
</div>
</section>

<div class="marquee" aria-hidden="true">
<div class="marquee-track">
<div class="marquee-group">${ticker}</div>
<div class="marquee-group">${ticker}</div>
</div>
</div>

<section class="section wrap" aria-labelledby="how-h">
<div class="section-head">
<h2 class="section-h" id="how-h">Three moves, one minute.</h2>
<p class="section-sub">Do it from the phone you want to link. The session id is the only thing you need to keep.</p>
</div>
<div class="steps">
<div class="step js-reveal" style="--d:0s">
<span class="step-num" aria-hidden="true">01</span>
<h3>Drop the number</h3>
<p>Country code first, digits only. It stays in memory while pairing and is never written to the stats file.</p>
</div>
<div class="step js-reveal" style="--d:.08s">
<span class="step-num" aria-hidden="true">02</span>
<h3>Approve it in WhatsApp</h3>
<p>Open <b>Linked devices</b>, tap <b>Link a device</b>, then <b>Link with phone number instead</b>. Type the code or scan the QR.</p>
</div>
<div class="step js-reveal" style="--d:.16s">
<span class="step-num" aria-hidden="true">03</span>
<h3>Grab the session id</h3>
<p>Paste it into <code>SESSION_ID</code> in the bot .env and start the bot. One fetch, then the id stops working.</p>
</div>
</div>
</section>

<section class="section wrap faq" aria-labelledby="faq-h">
<div class="section-head">
<h2 class="section-h" id="faq-h">Quick answers.</h2>
<p class="section-sub">The support group and the README cover the rest.</p>
</div>
<div class="faq-list js-reveal">
<details>
<summary>Can a session id be reused?</summary>
<p class="answer">No. The bot fetches it once and the server deletes it immediately. To reconnect, pair the number again.</p>
</details>
<details>
<summary>Where does the session id go?</summary>
<p class="answer">Into <code>SESSION_ID</code> in the bot's .env file. Save it, then start the bot. If the bot is already running, restart it after saving.</p>
</details>
<details>
<summary>What happens to my number?</summary>
<p class="answer">It stays in memory only while this pairing runs and is never written to disk. The bot stores the linked session, not the number you typed here.</p>
</details>
<details>
<summary>The code expired before I entered it</summary>
<p class="answer">Codes rotate and pairing windows close. Start again for a fresh code and keep this tab open until WhatsApp finishes.</p>
</details>
<details>
<summary>Something went wrong</summary>
<p class="answer">Start again first. If it still fails, ask in the <a href="${SUPPORT}" target="_blank" rel="noopener">support group</a> or open an issue on <a href="${REPO}/issues" target="_blank" rel="noopener">GitHub</a>.</p>
</details>
</div>
</section>
</main>

<footer class="site-foot">
<div class="wrap">
<div class="foot-grid">
<div class="foot-brand">
${brand(false)}
<p>An open-source WhatsApp bot built by <a href="${DEV}" target="_blank" rel="noopener">sera0x</a>. Code, setup notes and releases live on GitHub.</p>
</div>
<nav class="foot-links" aria-label="Developer links">
<a class="foot-link" href="${REPO}" target="_blank" rel="noopener">
<span class="foot-ico">${ICON.github}</span>
<span><b>Source code</b><small>IZUKU-MD on GitHub</small></span>
</a>
<a class="foot-link" href="${DEV}" target="_blank" rel="noopener">
<span class="foot-ico">${ICON.dev}</span>
<span><b>Developer</b><small>sera0x on GitHub</small></span>
</a>
<a class="foot-link" href="${SUPPORT}" target="_blank" rel="noopener">
<span class="foot-ico">${ICON.support}</span>
<span><b>Contact</b><small>WhatsApp support group</small></span>
</a>
</nav>
</div>
<div class="foot-base">
<p>A session id grants full control of the linked WhatsApp account. Keep it private.</p>
<p>IZUKU &copy; ${year}</p>
</div>
<div class="foot-word" aria-hidden="true">izuku</div>
</div>
</footer>

<script>
(function () {
    var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    var live = document.documentElement.classList.contains('is-live')

    function fallback(value, done) {
        var area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.top = '-1000px'
        document.body.appendChild(area)
        area.select()
        try { document.execCommand('copy') } catch (e) {}
        document.body.removeChild(area)
        done()
    }
    function flash(button) {
        button.setAttribute('data-copied', '1')
        var label = button.querySelector('.label')
        if (label) label.textContent = 'Copied'
        clearTimeout(button._copiedTimer)
        button._copiedTimer = setTimeout(function () {
            button.removeAttribute('data-copied')
            if (label) label.textContent = 'Copy'
        }, 1800)
    }
    function bindCopy(root) {
        (root || document).querySelectorAll('[data-copy]').forEach(function (button) {
            if (button._copyBound) return
            button._copyBound = true
            button.addEventListener('click', function () {
                var value = button.getAttribute('data-copy')
                var done = function () { flash(button) }
                if (navigator.clipboard && window.isSecureContext) {
                    navigator.clipboard.writeText(value).then(done).catch(function () { fallback(value, done) })
                } else {
                    fallback(value, done)
                }
            })
        })
    }
    bindCopy()

    var form = document.querySelector('.pair-form')
    if (form) {
        form.addEventListener('submit', function () {
            var button = form.querySelector('button')
            if (!button || button.disabled) return
            button.disabled = true
            button.setAttribute('aria-busy', 'true')
            button.innerHTML = '<span class="btn-spin" aria-hidden="true"></span>Connecting'
        })
        window.addEventListener('pageshow', function () {
            var button = form.querySelector('button')
            if (button && button.disabled) {
                button.disabled = false
                button.removeAttribute('aria-busy')
                button.textContent = 'Pair this number'
            }
        })
    }

    function tickDeadlines() {
        document.querySelectorAll('[data-deadline]').forEach(function (el) {
            var end = Number(el.getAttribute('data-deadline')) || 0
            if (!end) return
            var left = end - Date.now()
            if (left <= 0) { el.textContent = 'expired'; return }
            var s = Math.ceil(left / 1000)
            el.textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0')
        })
    }
    setInterval(tickDeadlines, 1000)
    tickDeadlines()

    if (live) {
        var jobId = new URLSearchParams(window.location.search).get('id')
        var body = document.querySelector('.panel-body')
        if (jobId && body && window.fetch) {
            var rev = body.getAttribute('data-rev')
            var badgeEl = document.querySelector('.badge')
            var mapEl = document.querySelector('.linkmap')
            var dotEl = document.querySelector('.pulse-dot')
            var pollTimer = setInterval(poll, 3000)
            var stopped = false

            function poll() {
                if (stopped) return
                fetch('/state?id=' + encodeURIComponent(jobId), { cache: 'no-store' })
                    .then(function (res) { return res.ok ? res.json() : null })
                    .then(function (state) {
                        if (!state) return
                        if (state.done) { stopped = true; clearInterval(pollTimer) }
                        if (state.rev === rev) return
                        rev = state.rev
                        body.innerHTML = state.panel
                        body.setAttribute('data-rev', rev)
                        if (badgeEl) { badgeEl.textContent = state.badge; badgeEl.className = 'badge ' + state.tone }
                        if (mapEl) {
                            mapEl.classList.toggle('live', !!state.map.live)
                            mapEl.classList.toggle('ok', !!state.map.ok)
                            mapEl.classList.toggle('bad', !!state.map.bad)
                        }
                        if (dotEl) dotEl.classList.toggle('on', !!state.dotOn)
                        bindCopy(body)
                        tickDeadlines()
                    })
                    .catch(function () {})
            }
            poll()
        }
    }

    if (!live) {
        document.querySelectorAll('[data-count]').forEach(function (el) {
            var target = Number(el.getAttribute('data-count')) || 0
            if (reduce || target < 1) { el.textContent = target; return }
            var start = performance.now()
            function frame(now) {
                var p = Math.min(1, (now - start) / 1000)
                el.textContent = Math.round(target * (1 - Math.pow(1 - p, 3)))
                if (p < 1) requestAnimationFrame(frame)
            }
            el.textContent = '0'
            requestAnimationFrame(frame)
        })

        var reveals = document.querySelectorAll('.js-reveal')
        if ('IntersectionObserver' in window) {
            var io = new IntersectionObserver(function (entries) {
                entries.forEach(function (entry) {
                    if (entry.isIntersecting) {
                        entry.target.classList.add('in')
                        io.unobserve(entry.target)
                    }
                })
            }, { threshold: 0.12 })
            reveals.forEach(function (el) { io.observe(el) })
        } else {
            reveals.forEach(function (el) { el.classList.add('in') })
        }
    }

    var field = document.getElementById('field')
    if (field && field.getContext) {
        var ctx = field.getContext('2d')
        var dots = []
        var cw = 0, ch = 0, dpr = 1, raf = 0
        var started = performance.now()
        var draw = function (now) {
            ctx.clearRect(0, 0, cw, ch)
            var t = (now - started) / 1000
            ctx.fillStyle = '#ffffff'
            for (var i = 0; i < dots.length; i += 2) {
                var x = dots[i], y = dots[i + 1]
                var wave = Math.sin(x * 0.012 + t * 0.8) * Math.cos(y * 0.014 - t * 0.6)
                ctx.globalAlpha = 0.07 + (wave + 1) * 0.09
                ctx.fillRect(x + wave * 2.4, y + wave * 2.4, 1 + (wave + 1) * 0.5, 1 + (wave + 1) * 0.5)
            }
            ctx.globalAlpha = 1
            if (!reduce) raf = requestAnimationFrame(draw)
        }
        var resize = function () {
            dpr = Math.min(window.devicePixelRatio || 1, 2)
            cw = field.clientWidth
            ch = field.clientHeight
            field.width = Math.floor(cw * dpr)
            field.height = Math.floor(ch * dpr)
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
            dots = []
            var gap = cw < 700 ? 26 : 30
            for (var x = gap / 2; x < cw; x += gap) {
                for (var y = gap / 2; y < ch; y += gap) dots.push(x, y)
            }
            draw(performance.now())
        }
        resize()
        if (!reduce) raf = requestAnimationFrame(draw)
        var resizeTimer
        window.addEventListener('resize', function () {
            clearTimeout(resizeTimer)
            resizeTimer = setTimeout(function () {
                cancelAnimationFrame(raf)
                resize()
                if (!reduce) raf = requestAnimationFrame(draw)
            }, 150)
        }, { passive: true })
        document.addEventListener('visibilitychange', function () {
            if (document.hidden) cancelAnimationFrame(raf)
            else if (!reduce) raf = requestAnimationFrame(draw)
        })
    }
})()
</script>
</body>
</html>`
}

function expireJob(job, message) {
    if (!job || job.token) return
    clearTimeout(job.timer)
    job.error = job.error || message
    job.status = ''
    job.code = null
    job.qr = null
    job.qrSvg = null
    try { job.sock?.end(undefined) } catch {}
}

// `sock.user.id` comes back device-qualified (`2348012345678:12@s.whatsapp.net`).
// Sending to the device jid is what dropped session ids into a stranger's chat:
// address the bare phone jid so the id always lands in the linked account's own
// chat ("Message yourself").
function selfChatJid(job, sock) {
    const me = String(sock.user?.id || '')
    const bare = me.split('@')[0].split(':')[0].replace(/\D/g, '')
    if (/^\d{7,15}$/.test(bare)) return bare + '@s.whatsapp.net'
    const phone = String(job.phone || '').replace(/\D/g, '')
    return /^\d{7,15}$/.test(phone) ? phone + '@s.whatsapp.net' : ''
}

async function connectJob(job) {
    if (job.token || job.error || job.connecting) return
    if (Date.now() > job.deadline) { expireJob(job, 'This pairing window expired. Start again.'); return }
    job.connecting = true
    const dir = path.join(BASE, job.id)
    fs.mkdirSync(dir, { recursive: true })
    let sock
    let saveCreds = () => {}
    try {
        const auth = await useMultiFileAuthState(dir)
        saveCreds = auth.saveCreds
        const { version } = await fetchLatestBaileysVersion()
        sock = makeWASocket({
            version,
            auth: auth.state,
            logger: (() => { const noop = () => {}; const l = { level: 'silent', child: () => l, warn: noop, error: noop, info: noop, debug: noop, trace: noop, fatal: noop }; return l })(),
            browser: Browsers.ubuntu('Chrome'),
            markOnlineOnConnect: false,
            printQRInTerminal: false,
        })
    } catch (e) {
        job.connecting = false
        job.error = 'Could not reach WhatsApp: ' + e.message
        return
    }
    job.connecting = false
    job.sock = sock
    job.attempt = (job.attempt || 0) + 1
    const gen = job.gen = (job.gen || 0) + 1
    let requested = false
    let settled = false

    sock.ev.on('creds.update', saveCreds)
    sock.ev.on('connection.update', async (u) => {
        if (job.gen !== gen || job.token || job.error) return

        if (u.qr) {
            job.qr = u.qr
            try {
                const raw = await QRCode.toString(u.qr, {
                    type: 'svg',
                    margin: 1,
                    width: 260,
                    errorCorrectionLevel: 'M',
                    color: { dark: '#07100a', light: '#ffffff' },
                })
                if (job.gen !== gen) return
                job.qrSvg = raw.replace('<svg ', '<svg class="qr-svg" role="img" aria-label="WhatsApp linking QR code" ')
            } catch {
                job.qrSvg = null
            }
            job.qrRev = (job.qrRev || 0) + 1
            if (!requested) {
                requested = true
                try {
                    const pairing = await sock.requestPairingCode(job.phone)
                    if (job.gen !== gen) return
                    job.code = pairing
                    job.status = ''
                } catch {
                    if (job.gen !== gen) return
                    job.code = null
                    job.status = 'Could not get a pairing code. Scan the QR instead.'
                }
            }
        }

        if (u.connection === 'open' && !settled) {
            settled = true
            job.status = 'Linked. Building your session id…'
            job.code = null
            job.qr = null
            job.qrSvg = null
            if (job.error) return
            try {
                // Do NOT bundle yet. Bundling ~2s after link (the old flow) shipped
                // an incomplete session: lid-mappings / tctokens / app-state keys
                // only arrive during the post-link sync and after the first sends,
                // so restored bots connected but went deaf within hours. Send first,
                // let the session dir settle, bundle LAST.
                const token = 'IZUKU-' + crypto.randomBytes(6).toString('hex').toUpperCase()
                const jid = selfChatJid(job, sock)
                // Initial sync window before any send.
                await new Promise((r) => setTimeout(r, 8000))
                if (job.error) return
                if (jid) {
                    try {
                        await sock.sendMessage(jid, { text: '*🍃 IZUKU-MD — linked*\nBuilding your session id…' })
                    } catch {}
                }
                // Wait until the session dir stops changing (sync + send keys
                // flushed), at least ~12s and at most ~45s after the send.
                const dirSignature = () => fs.readdirSync(dir).sort().map((name) => {
                    try { const st = fs.statSync(path.join(dir, name)); return name + ':' + st.size + ':' + Math.round(st.mtimeMs) } catch { return name }
                }).join('|')
                let lastSig = dirSignature()
                let stablePolls = 0
                const settleStart = Date.now()
                while (Date.now() - settleStart < 45000) {
                    await new Promise((r) => setTimeout(r, 2000))
                    if (job.error) return
                    const sig = dirSignature()
                    stablePolls = sig === lastSig ? stablePolls + 1 : 0
                    lastSig = sig
                    if (stablePolls >= 3 && Date.now() - settleStart >= 12000) break
                }
                try { await saveCreds() } catch {}
                // Bundle the WHOLE session dir (creds + Signal session / pre-keys /
                // sender keys / lid-mappings / tctokens), not just creds.json.
                const files = {}
                for (const name of fs.readdirSync(dir)) {
                    const full = path.join(dir, name)
                    if (!fs.statSync(full).isFile()) continue
                    files[name] = fs.readFileSync(full, 'utf8')
                }
                if (!files['creds.json']) throw new Error('Session has no creds.json.')
                const creds = JSON.parse(files['creds.json'])
                // QR/pair-code bundles ship registered=false, which makes the bot
                // retry the consumed SESSION_ID on every reconnect. It IS registered.
                creds.registered = true
                files['creds.json'] = JSON.stringify(creds)
                const bundle = Buffer.from(JSON.stringify({ v: 2, files }), 'utf8').toString('base64')
                fs.writeFileSync(path.join(BASE, token), bundle)
                job.token = token
                job.raw = bundle
                job.status = ''
                job.error = null
                clearTimeout(job.timer)
                bumpStats()
                // The id goes out on its own message so copying it on a phone grabs
                // only the code, then the welcome text follows separately. The token
                // file already exists by now, so deploying immediately cannot 404.
                try {
                    if (!jid) throw new Error('Linked WhatsApp account is unavailable.')
                    await sock.sendMessage(jid, { text: token })
                    await new Promise((r) => setTimeout(r, 1500))
                    await sock.sendMessage(jid, { text: WELCOME_TEXT })
                    await new Promise((r) => setTimeout(r, 3500))
                } catch {}
                try { sock.end(undefined) } catch {}
            } catch (e) { job.error = 'Could not build the session: ' + e.message }
        }

        if (u.connection === 'close' && !settled) {
            job.gen = (job.gen || 0) + 1
            try { sock.end(undefined) } catch {}
            const statusCode = u.lastDisconnect?.error?.output?.statusCode
            if (statusCode === DisconnectReason.loggedOut) {
                expireJob(job, 'WhatsApp ended the link. Start again.')
                return
            }
            if (Date.now() > job.deadline) { expireJob(job, 'This pairing window expired. Start again.'); return }
            if (job.reconnecting) return
            job.reconnecting = true
            job.status = 'Connection lost. Reconnecting…'
            job.code = null
            job.qr = null
            job.qrSvg = null
            job.attempt = (job.attempt || 0) + 1
            setTimeout(() => {
                job.reconnecting = false
                connectJob(job).catch((e) => { job.error = 'Reconnect failed: ' + e.message })
            }, Math.min(1200 * job.attempt, 5000))
        }
    })
}

function startJob(job) {
    job.deadline = Date.now() + JOB_TTL
    job.timer = setTimeout(() => expireJob(job, 'This pairing window expired. Start again.'), JOB_TTL)
    connectJob(job).catch((e) => { job.error = 'Could not start pairing: ' + e.message })
}

const fontCache = new Map()

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x')
    try {
        const fm = url.pathname.match(/^\/fonts\/(sora|manrope|jetbrains-mono)\.woff2$/)
        if (fm) {
            let data = fontCache.get(fm[1])
            if (!data) {
                data = fs.readFileSync(path.join(FONT_DIR, fm[1] + '.woff2'))
                fontCache.set(fm[1], data)
            }
            res.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'public, max-age=31536000, immutable' })
            res.end(data)
            return
        }
        // bot pulls the session once, then it's gone. accepts IZUKU-XXXXXXXXXXXX
        const m = url.pathname.match(/^\/session\/(?:IZUKU-)?([A-Za-z0-9]{12})$/i)
        if (m) {
            const file = path.join(BASE, 'IZUKU-' + m[1].toUpperCase())
            if (fs.existsSync(file)) {
                const creds = fs.readFileSync(file, 'utf8')
                fs.unlinkSync(file)
                res.writeHead(200, { 'content-type': 'text/plain' })
                res.end(creds)
            } else {
                res.writeHead(404, { 'content-type': 'text/plain' })
                res.end('gone or already used')
            }
            return
        }
        if (url.pathname === '/install.sh') {
            require('fs').readFile('/root/izuku-pair-web/install.sh', (err, buf) => {
                if (err) { res.writeHead(500); res.end('missing'); return }
                res.writeHead(200, { 'content-type': 'text/x-shellscript', 'cache-control': 'no-store' })
                res.end(buf)
            })
            return
        }
        if (url.pathname === '/download') {
            const { execFile } = require('child_process')
            const tmp = '/tmp/izuku-download-' + Date.now()
            execFile('bash', ['-c', 'rm -rf ' + tmp + ' && cp -r /tmp/izuku-clean ' + tmp + ' && rm -rf ' + tmp + '/.git && cd ' + tmp + ' && zip -qr - .'], { encoding: 'buffer', maxBuffer: 100 * 1024 * 1024 }, (err, zipBuf) => {
                if (err) { res.writeHead(500); res.end('zip failed'); return }
                res.writeHead(200, {
                    'content-type': 'application/zip',
                    'content-disposition': 'attachment; filename="IZUKU-MD-2.0.zip"',
                    'cache-control': 'no-store'
                })
                res.end(zipBuf)
            })
            return
        }
        if (url.pathname === '/stats') {
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            res.end(JSON.stringify(loadStats()))
            return
        }
        if (url.pathname === '/state') {
            const job = jobs.get(url.searchParams.get('id'))
            let payload
            if (job) {
                const s = stateOf(job)
                payload = {
                    rev: revOf(job),
                    panel: panelBody(job),
                    badge: s.badge,
                    tone: s.tone,
                    dotOn: s.live && !s.err && !s.token,
                    map: { live: s.live && !s.token && !s.err, ok: !!s.token, bad: !!s.err },
                    done: !!(s.token || s.err),
                }
            } else {
                payload = {
                    rev: 'gone',
                    panel: '<div class="error-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M7 7l10 10M17 7 7 17"/></svg></div><h2 class="panel-h">Session gone.</h2><p class="error-line">This pairing is no longer on the server. Start a new one.</p><a class="btn ghost" href="/">Pair again</a>',
                    badge: 'Gone',
                    tone: 'bad',
                    dotOn: false,
                    map: { live: false, ok: false, bad: true },
                    done: true,
                }
            }
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            res.end(JSON.stringify(payload)); return
        }
        if (url.pathname === '/start') {
            const phone = (url.searchParams.get('phone') || '').replace(/\D/g, '')
            if (phone.length < 7) {
                res.writeHead(200, { 'content-type': 'text/html' })
                res.end(page(null, loadStats(), { error: 'That number looks short. Include the country code and use digits only.', phone }))
                return
            }
            const id = crypto.randomBytes(4).toString('hex')
            const job = { id, phone, code: null, qr: null, qrSvg: null, sessionId: null, token: null, status: 'Reaching WhatsApp…', error: null }
            jobs.set(id, job)
            for (const [jid, j] of jobs) if (j.deadline && Date.now() - j.deadline > 7200000) jobs.delete(jid)
            startJob(job)
            res.writeHead(302, { Location: '/job?id=' + id }); res.end(); return
        }
        if (url.pathname === '/job') {
            let job = jobs.get(url.searchParams.get('id'))
            if (job && job.token && job.tokenViewed) job = { id: job.id, phone: job.phone, code: null, qr: null, qrSvg: null, token: job.token, status: 'This link was already used. Start a new pairing for a fresh session id.', error: null, consumed: true }
            if (job && job.token) job.tokenViewed = true
            res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store, no-cache, must-revalidate, max-age=0', 'cdn-cache-control': 'no-store', 'cloudflare-cdn-cache-control': 'no-store', 'vary': 'Cookie' })
            res.end(page(job, loadStats())); return
        }
        res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }); res.end(page(null, loadStats()))
    } catch (e) {
        res.writeHead(500, { 'content-type': 'text/plain' }); res.end(String(e.message))
    }
})

server.listen(PORT, () => console.log('pairing site v2 on ' + PORT))
