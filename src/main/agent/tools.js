'use strict';

// MCP tool definitions for agent mode. Handlers validate their own arguments,
// because MCP clients do not reliably enforce inputSchema, and reach a tab
// only through bridge.requireTab, which applies the access rules.
//
// requireTab names the target's kind: a Chromium tab ('tab', worked through
// page-driver.js on its webContents) or a background tab ('background', a
// page in the local Obscura engine, worked through the background driver).
// Both drivers have the same function names and result shapes, so every tool
// routes by kind; only navigate and release_tab differ.

const fs = require('fs');
const os = require('os');
const path = require('path');
const policy = require('./policy');
const cdpTab = require('./cdp-tab');
const {
  formatSnapshot, formatTabs, formatPageText, formatHidden, formatMatches, formatDownloads, formatBytes,
} = require('./format');
const {
  KEY_NAMES, WORLD_ID, parseKey, keyRefusal, dragRefusal, dropRefusal, dialogNote, splitRef,
} = require('./page-driver');
const { CALL_TIMEOUT_MS } = require('./mcp-server');

const NAV_SETTLE_MS = 15000;
const MAX_URL = 8192;
const MAX_TYPE = 10000;
const WAIT_MAX_MS = 30000;
// Looking up a field's form before Enter is pressed: how long to wait for a
// loading page, then for the page to answer, before asking the person anyway.
const FORM_LOOKUP_LOAD_MS = 5000;
const FORM_LOOKUP_MS = 3000;

const NO_ANSWER = 'The person did not answer in time; ask them in chat before trying again.';
const MAX_FIELDS = 50;
const MAX_UPLOADS = 10;
const MAX_PATH = 4096;
const MAX_LISTED_DOWNLOADS = 50;
// When this run of Biclutch started (ms). Download records outlive a restart,
// but the webContents ids they name start again from 1, so list_downloads
// shows only this run's records.
const RUN_STARTED_AT = Math.floor(typeof performance !== 'undefined' && performance.timeOrigin > 0
  ? performance.timeOrigin : Date.now() - process.uptime() * 1000);
// Entries of each refused folder looked at for symlinks (upload_file).
const MAX_LINKS_LOOKED_AT = 1000;
// What background tabs cannot do yet; bring_to_front moves one into a visible tab.
const IN_BACKGROUND = (what) => `${what} does not work in background tabs yet. Call bring_to_front to move this tab into `
  + 'a visible tab (it keeps its sign-in if it is still on the site it opened on), then try again.';
// A prompt() asking for one of these is for the person to answer.
const SECRET_PROMPT_RE = /\b(pass(word|code|phrase)?|passwd|pwd|pin|otp|one[\s-]?time|verification[\s-]?code|security[\s-]?code|auth(entication)?[\s-]?code|2fa|mfa|cvc|cvv|card[\s-]?number|credit[\s-]?card|debit[\s-]?card|expiry|expiration|ssn|social[\s-]?security)\b/i;

// ---------- risky actions (docs/agent-mode.md, "Approval prompts") ----------

// Words on a control that commits something the person may not want done for
// them: spending money, sending or posting, deleting, booking, agreeing.
const RISKY_WORDS = [
  'buy', 'purchase', 'order', 'check out', 'checkout', 'pay', 'payment', 'donate', 'subscribe', 'unsubscribe',
  'confirm', 'send', 'post', 'repost', 'publish', 'tweet', 'retweet', 'reply', 'share', 'delete', 'remove',
  'erase', 'deactivate', 'transfer', 'withdraw', 'book', 'reserve', 'sign', 'accept', 'agree',
];
const RISKY_RE = new RegExp(`\\b(?:${RISKY_WORDS.map((w) => w.replace(' ', '[\\s-]*')).join('|')})\\b`, 'i');
// Phrases with one of those words that only sign in or look something up.
const SAFE_PHRASES = new RegExp([
  '\\bsign[\\s-]*(?:in|up|out|on|off)\\b',
  '\\b(?:order|purchase|booking)s?\\s+(?:history|status|details|summary)\\b',
  '\\b(?:track|view|find)\\s+(?:your\\s+|my\\s+|an?\\s+)?(?:order|booking)s?\\b',
].join('|'), 'gi');

// The same kinds of words in other languages, written as people see them;
// riskyWord compares them case-folded, without accents (fold). Words in
// scripts with spaces between words are matched whole (an inflected form
// needs its own entry); Japanese, Chinese, Korean and Hindi ones anywhere
// in the text. Plain nouns that also name lists ("Bestellungen", "Mis
// pedidos") are left out, so menus and history links do not ask.
const RISKY_WORDS_INTL = {
  de: [
    'kaufen', 'jetzt kaufen', 'kauf', 'bestellen', 'jetzt bestellen', 'zahlungspflichtig', 'bestellung abschicken',
    'bestellung absenden', 'bestellung abschließen', 'kauf abschließen', 'zur kasse', 'bezahlen', 'jetzt zahlen', 'zahlung',
    'senden', 'absenden', 'abschicken', 'versenden', 'posten', 'veröffentlichen', 'löschen', 'entfernen', 'bestätigen',
    'abonnieren', 'überweisen', 'überweisung', 'spenden', 'buchen', 'reservieren', 'akzeptieren', 'zustimmen',
    'einverstanden', 'teilen', 'antworten', 'kündigen', 'deaktivieren', 'unterschreiben', 'bestellung aufgeben',
  ],
  fr: [
    'acheter', 'acheter maintenant', 'commander', 'passer commande', 'passer la commande', 'valider la commande',
    'valider le paiement', 'payer', 'paiement', 'envoyer', 'publier', 'poster', 'supprimer', 'effacer', 'retirer',
    'confirmer', 'abonner', 'désabonner', 'virement', 'transférer', 'faire un don', 'réserver', 'accepter', 'accepte',
    "j'accepte", 'partager', 'répondre', 'signer', 'je commande', 'faites un don',
    // The polite imperatives buttons use ("Commandez", "Payez maintenant").
    'achetez', 'commandez', 'payez', 'envoyez', 'publiez', 'supprimez', 'effacez', 'confirmez', 'abonnez', 'transférez',
    'réservez', 'acceptez', 'partagez',
    // "Valider ma commande", "Passez votre commande", "Finaliser la commande".
    ...['valider', 'validez', 'passer', 'passez', 'confirmer', 'finaliser', 'finalisez']
      .flatMap((verb) => ['ma', 'la', 'votre'].map((det) => `${verb} ${det} commande`)),
  ],
  es: [
    'comprar', 'compra', 'comprar ahora', 'pagar', 'pago', 'realizar pedido', 'hacer pedido', 'tramitar pedido',
    'finalizar compra', 'enviar', 'publicar', 'eliminar', 'borrar', 'quitar', 'confirmar', 'suscribirse', 'suscribir',
    'suscríbete', 'darse de baja', 'transferir', 'transferencia', 'donar', 'reservar', 'aceptar', 'acepto', 'compartir',
    'responder', 'firmar', 'envía', 'confirma', 'borra', 'acepta', 'reserva ahora',
  ],
  it: [
    'acquista', 'acquistare', 'acquisto', 'compra', 'comprare', 'ordina ora', 'invia ordine', 'conferma ordine',
    'effettua ordine', 'paga', 'pagare', 'pagamento', 'vai alla cassa', 'invia', 'inviare', 'pubblica', 'pubblicare',
    'elimina', 'eliminare', 'cancella', 'rimuovi', 'conferma', 'confermare', 'abbonati', 'bonifico', 'trasferisci', 'dona',
    'donare', 'prenota', 'prenotare', 'accetta', 'accetto', 'condividi', 'rispondi', 'firmare', 'ordina',
    'concludi ordine', "concludi l'ordine", 'completa ordine', "completa l'ordine",
  ],
  pt: [
    'comprar', 'compra', 'comprar agora', 'pagar', 'pagamento', 'finalizar compra', 'fazer pedido', 'finalizar pedido',
    'encomendar', 'enviar', 'publicar', 'postar', 'excluir', 'apagar', 'remover', 'eliminar', 'confirmar', 'assinar',
    'inscrever-se', 'inscreva-se', 'transferir', 'transferência', 'doar', 'reservar', 'aceitar', 'aceito', 'concordo',
    'compartilhar', 'partilhar', 'responder', 'fechar pedido', 'fechar compra', 'concluir pedido', 'concluir compra',
    'efetuar pedido', 'efetuar compra',
  ],
  nl: [
    'kopen', 'nu kopen', 'koop nu', 'bestellen', 'bestel', 'bestelling plaatsen', 'bestelling afronden', 'betalen',
    'betaal', 'betaling', 'afrekenen', 'verzenden', 'verzend', 'versturen', 'verstuur', 'publiceren', 'publiceer',
    'verwijderen', 'verwijder', 'wissen', 'bevestigen', 'bevestig', 'abonneren', 'overmaken', 'overboeken', 'doneren',
    'doneer', 'reserveren', 'reserveer', 'nu boeken', 'boek nu', 'accepteren', 'accepteer', 'akkoord', 'delen',
    'beantwoorden', 'ondertekenen', 'plaats bestelling', 'plaats je bestelling', 'plaats uw bestelling',
  ],
  pl: [
    'kup', 'kupuję', 'kupić', 'kup teraz', 'zamów', 'zamawiam', 'zapłać', 'płatność', 'zapłata', 'przejdź do kasy',
    'wyślij', 'wysłać', 'opublikuj', 'publikuj', 'usuń', 'skasuj', 'potwierdź', 'potwierdzam', 'subskrybuj',
    'zasubskrybuj', 'przelew', 'przelej', 'wpłać', 'zarezerwuj', 'rezerwuj', 'akceptuj', 'akceptuję', 'zgadzam się',
    'udostępnij', 'odpowiedz', 'podpisz',
  ],
  tr: [
    'satın al', 'hemen al', 'sepeti onayla', 'öde', 'ödeme', 'ödemeyi tamamla', 'sipariş ver', 'siparişi tamamla',
    'gönder', 'paylaş', 'yayınla', 'sil', 'kaldır', 'onayla', 'abone ol', 'havale', 'para gönder', 'bağış', 'bağış yap',
    'rezervasyon yap', 'kabul et', 'kabul ediyorum', 'katılıyorum', 'yanıtla', 'cevapla', 'imzala', 'satın alın',
    'alışverişi tamamla', 'ödemeye geç',
  ],
  ru: [
    'купить', 'оплатить', 'оплата', 'заказать', 'оформить заказ', 'оформить', 'отправить', 'опубликовать', 'удалить',
    'стереть', 'убрать', 'подтвердить', 'подписаться', 'пожертвовать', 'забронировать', 'принять', 'принимаю',
    'согласен', 'согласна', 'согласиться', 'поделиться', 'ответить', 'перевести деньги', 'подписать',
  ],
  id: [
    'beli', 'beli sekarang', 'bayar', 'pembayaran', 'pesan sekarang', 'kirim', 'kirimkan', 'posting', 'terbitkan',
    'hapus', 'konfirmasi', 'berlangganan', 'langganan', 'donasi', 'setuju', 'saya setuju', 'bagikan', 'balas',
    'tanda tangani', 'buat pesanan', 'proses pesanan', 'selesaikan pesanan',
  ],
};
// Matched anywhere in the text: these scripts write words without spaces,
// or attach endings to them.
const RISKY_PARTS_INTL = {
  ja: [
    '購入', '買う', '注文', '支払', 'お支払い', '決済', 'レジに進む', '送信', '投稿', '公開', '削除', '確定', '申し込',
    '申込', '購読', '送金', '振込', '振り込', '寄付', '予約', '同意', '承諾', '共有', '返信', '退会', '解約', '署名',
  ],
  zh: [
    '购买', '購買', '下单', '下單', '提交订单', '提交訂單', '支付', '付款', '结算', '結算', '结账', '結帳', '发送', '發送',
    '发布', '發布', '發佈', '发表', '發表', '删除', '刪除', '移除', '确认', '订阅', '訂閱', '转账', '轉帳', '轉賬',
    '汇款', '匯款', '捐赠', '捐贈', '捐款', '预订', '預訂', '预约', '預約', '接受', '分享', '回复', '回覆', '签署', '簽署',
    '注销', '註銷',
  ],
  ko: [
    '구매', '구입', '주문', '결제', '보내기', '전송', '게시', '발행', '삭제', '제거', '구독', '송금', '이체', '기부', '후원',
    '예약', '동의', '수락', '공유', '답장', '답글', '탈퇴', '서명',
  ],
  hi: [
    'खरीदें', 'खरीदे', 'ख़रीदें', 'खरीदना', 'ऑर्डर करें', 'ऑर्डर दें', 'भुगतान', 'चेकआउट', 'भेजें', 'पोस्ट करें',
    'प्रकाशित करें', 'हटाएं', 'हटाएँ', 'मिटाएं', 'मिटाएँ', 'डिलीट', 'पुष्टि करें', 'सदस्यता लें', 'दान करें', 'बुक करें',
    'स्वीकार', 'सहमत', 'शेयर करें', 'जवाब दें', 'ट्रांसफर',
  ],
};
// Phrases with one of those words that only sort or look something up
// (Italian "Ordina per prezzo", sort by price).
const SAFE_WORDS_INTL = ['ordina per'];
// Phrases with one of those that only list or look something up: order
// histories, payment methods, Korean "export" and "notice board".
const SAFE_PARTS_INTL = [
  '注文履歴', '購入履歴', '注文状況', '予約履歴', '购买记录', '購買記錄', '支付方式', '付款方式',
  '주문 내역', '주문내역', '주문 조회', '주문조회', '구매 내역', '구매내역', '결제 수단', '결제수단', '결제 내역', '결제내역',
  '예약 내역', '예약내역', '내보내기', '게시판',
];

/**
 * `text` compared without case and accents: lower case, accents removed
 * (only the combining marks Latin and Cyrillic letters decompose into, so
 * Hindi vowel signs and Japanese voicing marks stay), and the letters that
 * do not decompose (ß, ı, ł, ø) written plainly.
 */
function fold(text) {
  return String(text == null ? '' : text).normalize('NFC').toLowerCase()
    .replace(/ß/g, 'ss').replace(/ı/g, 'i').replace(/ł/g, 'l').replace(/ø/g, 'o').replace(/đ/g, 'd')
    .replace(/[’‘ʼ]/g, '\'')
    // Spanish ñ is a letter of its own: "Doña" is not Italian "dona" (donate).
    .replace(/ñ/g, '\ue000')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .replace(/\ue000/g, 'ñ');
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const foldedList = (lists) => [...new Set(Object.values(lists).flat().map(fold))]
  // Longest first, so "satin al" is found before "al" would be.
  .sort((a, b) => b.length - a.length);
// Not inside a word: no letter, mark or digit of any script next to it.
const RISKY_INTL_RE = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${foldedList(RISKY_WORDS_INTL)
  .map((w) => escapeRe(w).replace(/ /g, '[\\s\\-]+')).join('|')})(?![\\p{L}\\p{M}\\p{N}])`, 'u');
const RISKY_PARTS_RE = new RegExp(foldedList(RISKY_PARTS_INTL).map(escapeRe).join('|'), 'u');
const SAFE_PARTS_RE = new RegExp(SAFE_PARTS_INTL.map(fold).map(escapeRe).join('|'), 'gu');
const SAFE_WORDS_RE = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${SAFE_WORDS_INTL.map(fold).map((w) => escapeRe(w).replace(/ /g, '[\\s\\-]+')).join('|')})(?![\\p{L}\\p{M}\\p{N}])`, 'gu');
// Characters of scripts written without spaces: about two make a word, three
// in Japanese, whose kana endings and particles take more ("アカウントを削除する",
// delete the account, is four).
const DENSE_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;

// Words on a text field whose Enter may send what was typed (chat and comment boxes).
const COMPOSER_RE = /\b(?:message|comment|reply|chat|tweet|post|send|compose)\b/i;
// Controls that only take input; clicking one acts on nothing.
const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'spinbutton', 'slider']);
const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number']);
// Roles whose element acts when Enter (or Space, except links) is pressed on it.
const PRESSABLE_ROLES = new Set([
  'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'checkbox', 'radio', 'switch', 'tab', 'option',
]);
// <input> types that are buttons: Enter on one presses it alone. Enter on any
// other input in a form (a checkbox, a radio button) submits the form.
const BUTTON_INPUT_TYPES = new Set(['submit', 'button', 'image', 'reset']);
// Focus inside one of these (a frame from another site) can't be looked into.
const FRAME_TAGS = new Set(['iframe', 'frame', 'fencedframe', 'object', 'embed']);
// Long link text is a headline or a result ("How to delete your account"),
// not an action; buttons say what they do in a few words.
const MAX_LINK_WORDS = 4;
const MAX_NAME_WORDS = 10;

function clean(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

function words(text) {
  const s = clean(text);
  if (!s) return 0;
  // Japanese, Chinese and Korean text has few spaces: count about two of
  // their characters as a word (three in Japanese), so a long headline is not
  // taken for a button.
  const dense = (s.match(DENSE_RE) || []).length;
  return Math.max(s.split(' ').length, Math.ceil(dense / (KANA_RE.test(s) ? 3 : 2)));
}

/**
 * The risky word in `text` ("order" in "Place your order", "löschen" in
 * "Konto löschen"), case-folded and without accents ("loschen"), or ''.
 */
function riskyWord(text) {
  const s = fold(clean(text)).replace(SAFE_PHRASES, ' ').replace(SAFE_PARTS_RE, ' ').replace(SAFE_WORDS_RE, ' ');
  const m = s.match(RISKY_RE) || s.match(RISKY_INTL_RE) || s.match(RISKY_PARTS_RE);
  return m ? m[0].toLowerCase().replace(/[\s-]+/g, ' ') : '';
}

/** Text for the person, without double quotes (the refusal wraps it in them). */
function quote(text, max = 60) {
  return `“${short(clean(text).replace(/"/g, '\''), max)}”`;
}

function isTextField(info) {
  const role = String(info.role || '').toLowerCase();
  const tag = String(info.tag || '').toLowerCase();
  const type = String(info.type || '').toLowerCase();
  return FIELD_ROLES.has(role) || tag === 'select' || tag === 'textarea'
    || (tag === 'input' && TEXT_INPUT_TYPES.has(type)) || info.editable === true;
}

/** The risky name a press on `info` would act on, or ''. */
function pressedName(info) {
  if (!info || typeof info !== 'object' || isTextField(info)) return '';
  const role = String(info.role || '').toLowerCase();
  const limit = role === 'link' ? MAX_LINK_WORDS : MAX_NAME_WORDS;
  for (const candidate of [info.name, info.value, info.text]) {
    const name = clean(candidate);
    if (name && words(name) <= limit && riskyWord(name)) return name;
  }
  return '';
}

/**
 * What a click on the element `info` describes (driver.elementCenter: role,
 * name, tag, type) would do, for the approval prompt, or '' when not risky.
 */
function clickRisk(info) {
  const name = pressedName(info);
  if (name) return `click ${quote(name)}`;
  const over = riskyCover(info);
  if (over) {
    const own = clean(info.name);
    return `click ${own ? quote(own, 40) : 'an element'}, which may press ${quote(over)} on top of it`;
  }
  return '';
}

/** The risky name of something on top of the element that takes the click (coveredBy: `tag#id "name"`), or ''. */
function riskyCover(info) {
  const cover = info && typeof info.coveredBy === 'string' ? info.coveredBy.match(/"(.+)"\s*$/) : null;
  const over = cover ? clean(cover[1]) : '';
  return over && words(over) <= MAX_NAME_WORDS && riskyWord(over) ? over : '';
}

/**
 * What changed between the element as the person was asked about it and as
 * it is now, when the change makes the click do something else risky (a
 * Delete dialog now on top of the approved button), or ''.
 */
function clickChange(before, after) {
  const name = pressedName(after);
  if (name && name !== pressedName(before)) return `the element now reads ${quote(name)}`;
  const over = riskyCover(after);
  if (over && over !== riskyCover(before)) return `${quote(over)} is now on top of the element and would take the click`;
  return '';
}

/** The first risky submit control name in `context.submits`, or ''. */
function riskySubmit(context) {
  const submits = context && Array.isArray(context.submits) ? context.submits : [];
  return submits.map(clean).find((name) => name && words(name) <= MAX_NAME_WORDS && riskyWord(name)) || '';
}

/**
 * What pressing Enter (type with submit, press_key Enter) or Space would do,
 * or '' when not risky. `context` is { field, form, submits } from the page:
 * the field typed into or the focused element ({ tag, type, role, name,
 * editable }), whether it is in a form, and the names of that form's submit
 * controls. Without a context (the page could not be asked) or with focus in
 * a frame from another site, what the key does is unknown, and that is asked
 * about too; `site` (the tab's host) names the page in that question.
 */
function submitRisk({ action = 'press_key', key = 'Enter', context, site = '' } = {}) {
  const typing = action === 'type';
  if (key !== 'Enter' && (typing || key !== 'Space')) return '';
  const where = site ? `on ${clean(site).replace(/"/g, '')}` : 'on this page';
  const unchecked = 'Biclutch could not check what that does';
  if (!context || typeof context !== 'object') {
    return typing ? `type into a field ${where} and press Enter (${unchecked})` : `press ${key} ${where} (${unchecked})`;
  }
  const field = context.field;
  // No field: the ref is gone (the action reports it) or nothing has focus.
  if (!field || typeof field !== 'object') return '';
  const role = String(field.role || '').toLowerCase();
  const tag = String(field.tag || '').toLowerCase();
  const type = String(field.type || '').toLowerCase();
  if (FRAME_TAGS.has(tag)) {
    return typing ? `type into a frame ${where} and press Enter (${unchecked})` : `press ${key} in a frame ${where} (${unchecked})`;
  }
  const textField = isTextField(field);
  const buttonLike = tag === 'button' || (tag === 'input' && BUTTON_INPUT_TYPES.has(type));
  const pressable = PRESSABLE_ROLES.has(role) || buttonLike || tag === 'a'
    || (tag === 'input' && (type === 'checkbox' || type === 'radio'));
  // Enter or Space on a focused button presses it, like a click. Enter on a
  // checkbox or radio button submits its form instead (said below, if risky).
  if (!typing && pressable && !textField) {
    if (key === 'Space' && (role === 'link' || tag === 'a')) return '';
    const formInput = tag === 'input' && !buttonLike;
    const name = pressedName(field);
    if (name && !(formInput && key === 'Enter' && riskySubmit(context))) return `press ${key} on ${quote(name)}`;
    if (!formInput) return '';
  }
  if (key !== 'Enter') return '';
  // Enter in a text field, or on any other <input> in a form (a checkbox, a
  // radio button), submits the form through its default button.
  if (!textField && (typing || tag !== 'input' || buttonLike)) return '';
  const fieldName = clean(field.name);
  const kind = type === 'checkbox' ? 'a checkbox' : type === 'radio' ? 'a radio button' : 'a field';
  const named = fieldName ? quote(fieldName, 40) : kind;
  const what = typing ? `type into ${named} and press Enter`
    : textField ? `press Enter in ${named}` : `press Enter on ${named}`;
  const risky = riskySubmit(context);
  if (risky) return `${what}, which submits ${quote(risky)}`;
  // A chat or comment box outside a form (or in one without a submit button)
  // usually sends on Enter.
  const submits = Array.isArray(context.submits) ? context.submits : [];
  if (textField && !submits.length && fieldName && COMPOSER_RE.test(fieldName) && !/\bsearch\b/i.test(fieldName)
    && role !== 'searchbox' && type !== 'search') {
    return `${what}, which may send it`;
  }
  return '';
}

/**
 * Alt with a letter, digit or symbol (Shift may come too) on Windows and
 * Linux, Control+Alt on macOS: Chromium's keys for an element's keyboard
 * shortcut (accesskey), which press that element like a click.
 */
function accessCombo(k) {
  return !!k && !!k.char && k.alt && !k.meta;
}

/**
 * What pressing the shortcut `label` (Alt+Shift+S) would press, or '' when
 * nothing risky. `context` is submitContextOp's answer with `access`, the
 * elements whose accesskey it is; without it, or with the focus in a frame
 * from another site (whose own shortcuts apply), that is unknown and asked
 * about too.
 */
function accessRisk({ label, context, site = '' } = {}) {
  const where = site ? `on ${clean(site).replace(/"/g, '')}` : 'on this page';
  const unchecked = `press ${label} ${where} (Biclutch could not check what that does)`;
  if (!context || typeof context !== 'object' || !Array.isArray(context.access)) return unchecked;
  const field = context.field;
  if (field && typeof field === 'object' && FRAME_TAGS.has(String(field.tag || '').toLowerCase())) return unchecked;
  for (const target of context.access) {
    const name = pressedName(target);
    if (name) return `press ${label}, the keyboard shortcut of ${quote(name)}, which presses it`;
  }
  return '';
}

/**
 * Where Tab or Shift+Tab (`label`) left the keyboard focus, as a question for
 * the person, or '' when it is not risky. `context` is submitContext's answer
 * for the focused element, as for Enter. On a Buy or Delete control, the
 * person's own Enter or Space there (Space to scroll, once they are back in
 * the tab) would press it. Focus in a frame from another site, or a page that
 * could not be asked, is unknown and asked about too. Text fields are not
 * asked about: type puts the focus in those anyway.
 */
function focusRisk({ label = 'Tab', context, site = '' } = {}) {
  const where = site ? `on ${clean(site).replace(/"/g, '')}` : 'on this page';
  if (!context || typeof context !== 'object') {
    return `press ${label} ${where} (Biclutch could not check where that puts the keyboard focus)`;
  }
  const field = context.field;
  if (!field || typeof field !== 'object') return '';
  const role = String(field.role || '').toLowerCase();
  const tag = String(field.tag || '').toLowerCase();
  const type = String(field.type || '').toLowerCase();
  if (FRAME_TAGS.has(tag)) return `press ${label} ${where}, which puts the keyboard focus in an embedded frame Biclutch cannot check`;
  const pressable = PRESSABLE_ROLES.has(role) || tag === 'button' || tag === 'a'
    || (tag === 'input' && (BUTTON_INPUT_TYPES.has(type) || type === 'checkbox' || type === 'radio'));
  if (!pressable || isTextField(field)) return '';
  const name = pressedName(field);
  return name ? `press ${label}, which puts the keyboard focus on ${quote(name)} (Enter or Space there would press it)` : '';
}

/**
 * Runs in the page, in the driver's isolated world: the field `ref` names (or
 * the focused element when `ref` is empty, or the element `given`, which
 * page-driver passes for focus inside a closed shadow root) and the submit
 * controls of its form. With `accessKey`, also `access`: the elements (at
 * most 10) whose keyboard shortcut (accesskey) that key is.
 */
function submitContextOp(ref, accessKey, given) {
  const tidy = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 120);
  const textOf = (n) => tidy(n.innerText != null ? n.innerText : n.textContent);
  const attr = (n, name) => (typeof n.getAttribute === 'function' ? n.getAttribute(name) || '' : '');
  // Rich text: isContentEditable, or the contenteditable attribute where an engine has no such property (Obscura).
  const editableText = (n) => {
    if (typeof n.isContentEditable === 'boolean') return n.isContentEditable;
    for (let m = n, i = 0; m && m.nodeType === 1 && i < 100; m = m.parentElement, i++) {
      const v = typeof m.getAttribute === 'function' ? m.getAttribute('contenteditable') : null;
      if (v == null) continue;
      const t = String(v).trim().toLowerCase();
      if (t === 'false') return false;
      if (t === '' || t === 'true' || t === 'plaintext-only') return true;
    }
    return false;
  };
  let el = null;
  if (given) {
    el = given;
  } else if (ref) {
    const state = globalThis.__biclutch;
    el = state && state.refs ? state.refs.get(ref) : null;
    if (!el || !el.isConnected) return { gone: true, field: null, form: false, submits: [] };
  } else {
    el = document.activeElement;
    for (let i = 0; el && i < 20; i++) {
      let inner = el.shadowRoot ? el.shadowRoot.activeElement : null;
      if (!inner && (el.localName === 'iframe' || el.localName === 'frame')) {
        try { inner = el.contentDocument ? el.contentDocument.activeElement : null; } catch { inner = null; }
      }
      if (!inner || inner === el) break;
      el = inner;
    }
    if (el === document.body || el === document.documentElement) el = null;
  }
  const typeOf = (n) => (n.localName === 'input' || n.localName === 'button' ? String(n.type || '').toLowerCase() : '');
  const nameOf = (n) => {
    const tag = n.localName;
    const type = tag === 'input' ? typeOf(n) : '';
    let s = tidy(attr(n, 'aria-label'));
    const ids = tidy(attr(n, 'aria-labelledby'));
    if (!s && ids) {
      const root = typeof n.getRootNode === 'function' ? n.getRootNode() : null;
      s = tidy(ids.split(' ').map((id) => {
        const t = (root && root !== document && typeof root.getElementById === 'function' && root.getElementById(id))
          || document.getElementById(id);
        return t ? textOf(t) : '';
      }).join(' '));
    }
    if (!s && n.labels && n.labels.length) s = tidy(Array.from(n.labels).map(textOf).join(' '));
    if (!s && (type === 'submit' || type === 'button' || type === 'reset')) s = tidy(n.value) || (type === 'submit' ? 'Submit' : '');
    if (!s && type === 'image') s = tidy(attr(n, 'alt'));
    if (!s && tag !== 'input' && tag !== 'textarea' && tag !== 'select' && !editableText(n)) s = textOf(n);
    if (!s) s = tidy(attr(n, 'placeholder') || attr(n, 'aria-placeholder') || attr(n, 'title'));
    if (!s && tag === 'button') s = tidy(n.value);
    return s.slice(0, 80);
  };
  const describe = (n) => {
    const tag = n.localName || '';
    const type = typeOf(n);
    let role = tidy(attr(n, 'role')).toLowerCase().split(' ')[0];
    if (!role) {
      if (tag === 'a') role = 'link';
      else if (tag === 'button' || (tag === 'input' && ['submit', 'button', 'image', 'reset'].includes(type))) role = 'button';
      else if (tag === 'input' && (type === 'checkbox' || type === 'radio')) role = type;
      else if (tag === 'input' && type === 'search') role = 'searchbox';
      else if (tag === 'textarea' || tag === 'input' || editableText(n)) role = 'textbox';
      else if (tag === 'select') role = 'combobox';
      else role = tag;
    }
    const editable = tag === 'textarea' || editableText(n)
      || (tag === 'input' && !['submit', 'button', 'image', 'reset', 'checkbox', 'radio', 'file', 'hidden', 'range', 'color'].includes(type));
    return { tag, type, role, name: nameOf(n), editable };
  };
  let access;
  if (accessKey) {
    access = [];
    const want = String(accessKey).toLowerCase();
    let nodes = [];
    try { nodes = Array.from(document.querySelectorAll('[accesskey]')); } catch { nodes = []; }
    for (const n of nodes) {
      if (!attr(n, 'accesskey').toLowerCase().split(/\s+/).includes(want)) continue;
      access.push(describe(n));
      if (access.length >= 10) break;
    }
  }
  if (!el) return { field: null, form: false, submits: [], ...(access ? { access } : {}) };
  let form = el.form || null;
  if (!form && typeof el.closest === 'function') {
    try { form = el.closest('form'); } catch { form = null; }
  }
  const submits = [];
  if (form && form.elements) {
    for (const c of Array.from(form.elements)) {
      const ct = typeOf(c);
      if ((c.localName === 'button' && ct === 'submit') || (c.localName === 'input' && (ct === 'submit' || ct === 'image'))) {
        submits.push(nameOf(c));
        if (submits.length >= 10) break;
      }
    }
  }
  return { field: describe(el), form: !!form, submits, ...(access ? { access } : {}) };
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
}

/**
 * The page's answer to submitContextOp, or null when it can't be had (a page
 * still loading or not answering, a test double); submitRisk then asks the
 * person anyway. Never throws: the action itself reports a stale ref or a
 * closed tab.
 */
async function pageSubmitContext(wc, ref, signal, accessKey = '') {
  if (!wc || typeof wc.executeJavaScriptInIsolatedWorld !== 'function') return null;
  const loading = () => {
    try {
      return !wc.getURL() || (typeof wc.isLoadingMainFrame === 'function' && wc.isLoadingMainFrame() === true);
    } catch {
      return true;
    }
  };
  // Electron holds isolated-world calls until a loading page has finished.
  const end = Date.now() + FORM_LOOKUP_LOAD_MS;
  while (loading()) {
    if (Date.now() > end || (signal && signal.aborted)) return null;
    await delay(100);
  }
  const code = `(${submitContextOp.toString()})(${JSON.stringify(ref || '')}, ${JSON.stringify(accessKey || '')})`;
  let timer = null;
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => wc.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code }])),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), FORM_LOOKUP_MS);
        if (timer.unref) timer.unref();
      }),
    ]);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function stopReason(signal) {
  const reason = signal && signal.reason;
  return reason instanceof Error ? reason : new Error('The action was stopped.');
}

function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

const TAB_ID = { type: 'integer', minimum: 1, description: 'Tab id from list_tabs or open_tab.' };
const REF = {
  type: 'string',
  pattern: '^(f[0-9]+:)?e[0-9]+$',
  description: 'Element ref from the latest snapshot, for example "e12", or "f2:e5" for an element inside a frame.',
};
const POINT = {
  type: 'object',
  properties: {
    x: { type: 'number', minimum: 0, description: 'Pixels from the left edge of the last screenshot.' },
    y: { type: 'number', minimum: 0, description: 'Pixels from the top edge of the last screenshot.' },
  },
  required: ['x', 'y'],
  additionalProperties: false,
};

const PATTERN_HINTS = {
  ref: '"ref" must be an element ref like "e12" (or "f2:e5" inside a frame) from the latest snapshot.',
};
// What an argument that may take one of several forms must look like.
const ANY_OF_HINTS = {
  from: '"from" must be an element ref like "e12" or a point like {"x": 120, "y": 340} in the last screenshot.',
  to: '"to" must be an element ref like "e12" or a point like {"x": 120, "y": 340} in the last screenshot.',
  value: 'must be text, or true or false for a checkbox, switch or radio button.',
};

function objectSchema(properties, required = []) {
  const schema = { type: 'object', properties, additionalProperties: false };
  if (required.length) schema.required = required;
  return schema;
}

function rangeMessage(name, lo, hi) {
  if (lo !== undefined && hi !== undefined) return `${name} must be between ${lo} and ${hi}.`;
  return lo !== undefined ? `${name} must be at least ${lo}.` : `${name} must be at most ${hi}.`;
}

const TYPE_WORDS = {
  integer: 'a whole number', number: 'a number', string: 'a string', boolean: 'true or false', array: 'a list', object: 'an object',
};

function typeOk(type, value) {
  switch (type) {
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'array': return Array.isArray(value);
    case 'object': return !!value && typeof value === 'object' && !Array.isArray(value);
    default: return true;
  }
}

function checkValue(key, value, spec) {
  const name = `"${key}"`;
  // The property's own name ("ref" for "fields[2].ref"), for the hints.
  const base = key.replace(/^.*\./, '').replace(/\[\d+\]$/, '');
  if (Array.isArray(spec.anyOf)) {
    for (const option of spec.anyOf) {
      try {
        return checkValue(key, value, option);
      } catch { /* try the next form */ }
    }
    const hint = ANY_OF_HINTS[base];
    throw new Error(hint ? (hint.startsWith('"') ? hint : `${name} ${hint}`) : `${name} is not in the expected format.`);
  }
  if (spec.type && !typeOk(spec.type, value)) throw new Error(`${name} must be ${TYPE_WORDS[spec.type] || spec.type}.`);
  if (spec.enum && !spec.enum.includes(value)) throw new Error(`${name} must be one of: ${spec.enum.join(', ')}.`);
  if (typeof value === 'number'
    && ((spec.minimum !== undefined && value < spec.minimum) || (spec.maximum !== undefined && value > spec.maximum))) {
    throw new Error(rangeMessage(name, spec.minimum, spec.maximum));
  }
  if (typeof value === 'string') {
    if (spec.minLength && value.length < spec.minLength) {
      throw new Error(spec.minLength === 1 ? `${name} must not be empty.` : `${name} must be at least ${spec.minLength} characters.`);
    }
    if (spec.maxLength !== undefined && value.length > spec.maxLength) {
      throw new Error(`${name} is too long (at most ${spec.maxLength} characters).`);
    }
    if (spec.pattern && !new RegExp(spec.pattern).test(value)) {
      throw new Error(PATTERN_HINTS[base] || `${name} is not in the expected format.`);
    }
  }
  if (Array.isArray(value)) {
    if (spec.minItems !== undefined && value.length < spec.minItems) {
      throw new Error(spec.minItems === 1 ? `${name} must not be empty.` : `${name} must have at least ${spec.minItems} items.`);
    }
    if (spec.maxItems !== undefined && value.length > spec.maxItems) throw new Error(`${name} has too many items (at most ${spec.maxItems}).`);
    return spec.items ? value.map((item, i) => checkValue(`${key}[${i}]`, item, spec.items)) : value;
  }
  if (spec.type === 'object' && spec.properties) return checkObject(value, spec, `${key}.`);
  return value;
}

/** Checks an object against `schema` (properties, required, closed); returns the known keys. */
function checkObject(input, schema, prefix = '') {
  const props = schema.properties || {};
  const names = Object.keys(props);
  for (const key of Object.keys(input)) {
    if (!Object.prototype.hasOwnProperty.call(props, key)) {
      throw new Error(names.length
        ? `Unknown argument "${prefix}${key}". ${prefix ? `It takes: ${names.join(', ')}.` : `This tool takes: ${names.join(', ')}.`}`
        : `Unknown argument "${key}". This tool takes no arguments.`);
    }
  }
  const out = {};
  for (const key of names) {
    const value = input[key];
    // Some clients send null for optional arguments they leave out.
    if (value === undefined || value === null) {
      if ((schema.required || []).includes(key)) throw new Error(`Missing required argument "${prefix}${key}".`);
      continue;
    }
    out[key] = checkValue(`${prefix}${key}`, value, props[key]);
  }
  return out;
}

/** Checks `args` against the subset of JSON Schema the tools use; returns the known keys. */
function validate(args, schema) {
  const input = args === undefined || args === null ? {} : args;
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('Arguments must be a JSON object.');
  return checkObject(input, schema);
}

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function anySignal(...signals) {
  const list = signals.filter(Boolean);
  if (list.length <= 1) return list[0];
  return AbortSignal.any(list);
}

/** Resolves once `prev` has, or rejects as soon as `signal` aborts. */
function turn(prev, signal) {
  if (!signal) return prev;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('The action was stopped.'));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    prev.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

function short(text, max = 40) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function where(url) {
  try {
    const u = new URL(url);
    return short(u.host + (u.pathname === '/' ? '' : u.pathname), 60);
  } catch {
    return short(url, 60);
  }
}

function label(info, ref) {
  const role = (info && info.role) || 'element';
  return info && info.name ? `${role} ${JSON.stringify(info.name)}` : `${role} ${ref}`;
}

function urlOf(wc) {
  try { return wc.getURL() || ''; } catch { return ''; }
}

/** The tab's host, for the person ("shop.example"), or ''. */
function siteOf(wc) {
  try { return new URL(urlOf(wc)).host; } catch { return ''; }
}

function titleOf(wc) {
  try { return wc.getTitle() || ''; } catch { return ''; }
}

function checkedUrl(bridge, url) {
  const check = policy.checkAgentUrl(url, bridge.blockedHosts());
  if (!check.ok) throw new Error(check.reason);
  return check.url;
}

/** The history entry `step` (-1 or 1) away from the current one: { index, url }, or null. */
function historyEntry(history, step) {
  try {
    const index = history.getActiveIndex() + step;
    if (!Number.isInteger(index) || index < 0) return null;
    const entry = history.getEntryAtIndex(index);
    return entry && typeof entry.url === 'string' && entry.url ? { index, url: entry.url } : null;
  } catch {
    return null;
  }
}

/** `text` with " (background)" at the end of its first line when `target` is a background tab. */
function say(target, text) {
  if (!target || target.kind !== 'background') return text;
  const nl = text.indexOf('\n');
  return nl < 0 ? `${text} (background)` : `${text.slice(0, nl)} (background)${text.slice(nl)}`;
}

const tabQueues = new WeakMap(); // bridge -> Map(tabId -> queue tail)

/** An http(s) origin for the person ("https://shop.example"), or ''. */
function originOf(url) {
  try {
    const u = new URL(String(url || '').replace(/^blob:/i, ''));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : '';
  } catch {
    return '';
  }
}

/**
 * A file path as the upload question shows it: in double quotes, with any
 * quote, backslash or control character in it escaped (JSON), so a name
 * cannot close the quotes and read as another file or another site. The
 * bridge then shows what is left that could mislead (bidi marks, line
 * separators) as escapes too. Windows names hold none of those, and keep
 * their backslashes as they are.
 */
function quotePath(p) {
  return process.platform === 'win32' ? `"${p}"` : JSON.stringify(String(p));
}

function realOr(p) {
  try { return fs.realpathSync(p); } catch { return p; }
}

/** What kind of form field fill_form sees in elementCenter's `info`: 'text' | 'select' | 'toggle' | ''. */
function fieldKind(info) {
  const tag = String(info.tag || '').toLowerCase();
  const type = String(info.type || '').toLowerCase();
  const role = String(info.role || '').toLowerCase();
  if (tag === 'select') return 'select';
  if ((tag === 'input' && (type === 'checkbox' || type === 'radio'))
    || ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(role)) return 'toggle';
  if (tag === 'input' && ['date', 'time', 'datetime-local', 'month', 'week'].includes(type)) return 'text';
  if (info.editable) return 'text';
  return '';
}

/** A checkbox value: true, false, or null when `value` is not one. */
function toggleValue(value) {
  if (typeof value === 'boolean') return value;
  const v = String(value).trim().toLowerCase();
  if (['true', 'checked', 'on', 'yes', '1', 'check'].includes(v)) return true;
  if (['false', 'unchecked', 'off', 'no', '0', 'uncheck'].includes(v)) return false;
  return null;
}

/**
 * `driver` works Chromium tabs (page-driver.js); background tabs go to
 * `options.backgroundDriver`, else to the bridge's (bridge.backgroundDriver()).
 * options.profileDir and options.home (tests) stand in for Biclutch's profile
 * folder and the home folder upload_file keeps files from; options.downloads
 * for the download list (else the app's, bridge.ctx.dl), and
 * options.runStartedAt for when this run started (list_downloads).
 */
function createTools(bridge, driver = require('./page-driver'), options = {}) {
  if (!bridge) throw new TypeError('createTools needs a bridge');
  const { backgroundDriver } = options || {};

  function backgroundDriverNow() {
    const bg = backgroundDriver || (typeof bridge.backgroundDriver === 'function' ? bridge.backgroundDriver() : null);
    if (!bg) throw new Error('Background tabs are not available in this copy of Biclutch.');
    return bg;
  }

  /**
   * The tab a tool works on: { kind, page, driver, signal, tab, win, wc, cdp, cdpError }.
   * `page` is what the driver takes (the webContents, or the background
   * driver's tab); tab, win and wc are set for Chromium tabs only. A
   * Chromium tab gets its DevTools connection (cdp-tab.js) here, held until
   * the agent's access ends; without one (DevTools in the way) cdpError says
   * why, and only frames, dialogs, uploads and drags need it. A dialog the
   * page is showing stops every tool but those given `dialogOk`.
   */
  async function useTab(tabId, ctx, { dialogOk = false } = {}) {
    const target = await bridge.requireTab(tabId);
    const signal = anySignal(target.signal, ctx && ctx.signal);
    let on;
    if (target.kind === 'background') {
      on = {
        kind: 'background', page: target.handle, driver: backgroundDriverNow(), signal, tab: null, win: null, wc: null, cdp: null, cdpError: '',
      };
    } else {
      const { tab, win } = target;
      const wc = target.wc || tab.wc;
      let cdp = null;
      let cdpError = '';
      try {
        cdp = await cdpTab.attach(wc, { signal: target.signal });
      } catch (err) {
        if (target.signal && target.signal.aborted) throw stopReason(target.signal);
        cdpError = err && err.message ? err.message : String(err);
      }
      on = { kind: 'tab', page: wc, driver, signal, tab, win, wc, cdp, cdpError };
    }
    if (ctx && typeof ctx === 'object') ctx.target = on;
    if (!dialogOk && on.cdp && on.cdp.dialog) throw new Error(dialogNote(on.cdp.dialog, bridge.blockedHosts()));
    return on;
  }

  /** Driver options: the signal, and for Chromium tabs the blocked sites frames are checked against. */
  const opts = (on, extra = {}) => (on.kind === 'tab'
    ? { signal: on.signal, blockedHosts: bridge.blockedHosts(), ...extra }
    : { signal: on.signal, ...extra });

  /** Throws unless the Chromium tab has its DevTools connection. */
  function needCdp(on, what) {
    if (on.kind !== 'tab') return;
    if (!on.cdp || !on.cdp.attached) throw new Error(`${what} needs Biclutch's DevTools connection to the tab. ${on.cdpError || cdpTab.DEVTOOLS_BUSY}`);
  }

  /**
   * Asks the person before a risky action (`text` says what it would do),
   * within the call's `deadline` (ms since the epoch). Resolves
   * { refused, asked }: refused is null to go ahead, or the MCP error result
   * to return instead; asked says whether the person was asked at all. A take-back, a closed tab or a cancelled call
   * rejects with its reason. `always` asks even when the person turned off
   * "Ask before risky actions" (uploads, frames that cannot be checked);
   * `kind` names the question in the activity log.
   */
  async function confirmRisky(tabId, text, signal, deadline, { always = false, kind = 'risky' } = {}) {
    let outcome;
    const ask = { signal, deadline, always, kind };
    if (typeof bridge.approval === 'function') {
      outcome = await bridge.approval(tabId, text, ask);
    } else if (typeof bridge.requestApproval === 'function') {
      outcome = { allow: await bridge.requestApproval(tabId, text, ask) === true, reason: 'denied' };
    } else {
      // Nothing can ask the person, so the action is not taken for them.
      return { refused: errorResult(`The person has not allowed "${text}"; ask them in chat.`), asked: false };
    }
    if (outcome && outcome.allow === true) {
      // Never taken without the person's yes, whatever the setting says.
      if (always && outcome.reason === 'off') {
        return { refused: errorResult(`Biclutch could not ask the person about "${text}", so it was not done; ask them in chat.`), asked: false };
      }
      return { refused: null, asked: outcome.reason !== 'off' };
    }
    if (signal && signal.aborted) throw stopReason(signal);
    if (outcome && outcome.reason === 'too-long') {
      // The bridge shows a question about files in full or not at all.
      return {
        refused: errorResult('The question was too long to show the person in full, so they were not asked and nothing was done. '
          + (kind === 'upload' ? 'Upload fewer files at a time, or files with shorter paths.' : 'Ask them in chat.')),
        asked: false,
      };
    }
    const why = outcome && outcome.reason === 'timeout' ? NO_ANSWER : `The person said no to "${text}".`;
    return { refused: errorResult(why), asked: true };
  }

  /**
   * Asks before a risky action, then looks again before it is taken: the
   * person can take a while to answer, and by then a dialog may sit on top of
   * the approved button or focus may have moved. `measure` resolves
   * { text, always?, kind?, ... } (text: what the action would do, '' when
   * not risky); `changed(before, now)` says how a new measurement differs in
   * a way that makes the action do something else risky, or ''. Resolves
   * { refused, last }: refused is null to go ahead, or the MCP error result
   * to return instead; last is the latest measurement.
   */
  async function askFirst(tabId, ctx, signal, measure, changed) {
    const before = await measure();
    if (!before || !before.text) return { refused: null, last: before };
    const { refused, asked } = await confirmRisky(tabId, before.text, signal, ctx && ctx.deadline, {
      always: before.always === true, kind: before.kind || 'risky',
    });
    if (refused || !asked) return { refused, last: before };
    const now = await measure();
    const change = changed(before, now);
    if (!change) return { refused: null, last: now };
    bridge.activity(tabId, 'Stopped: the page changed after you allowed it');
    return {
      refused: errorResult(`The page changed while the person was being asked: ${change}. Nothing was done; `
        + 'take a new snapshot and try again.'),
      last: now,
    };
  }

  // For type with submit and press_key: the question changed, to something still risky.
  const keyChange = (before, now) => (now.text && now.text !== before.text ? `it would now ${now.text}` : '');

  /**
   * submitContextOp's answer for `ref` (or the focused element), from the
   * driver when it offers one. `accessKey` also asks for the elements that
   * key is the keyboard shortcut of (only the page's own lookup does that).
   */
  async function submitContext(target, ref, signal, accessKey = '') {
    const d = target.driver;
    if (typeof d.submitContext === 'function') {
      if (accessKey) return null;
      try { return await d.submitContext(target.page, ref || null, { signal }); } catch { return null; }
    }
    if (target.kind === 'background') return null;
    // Frames are not looked into here: submitRisk asks about Enter in a frame anyway.
    if (ref && splitRef(ref).key) return null;
    return pageSubmitContext(target.page, ref, signal, accessKey);
  }

  /**
   * `context` (submitContext's answer for the focused element), or what the
   * focus really is when it is inside a closed shadow root, whose host is all
   * the page's own lookup sees: the driver follows it there through the
   * DevTools connection. null (asked about as unchecked) when that fails.
   */
  async function focusContext(on, context, signal) {
    if (on.kind !== 'tab' || !on.cdp || !on.cdp.attached || typeof on.driver.focusedElement !== 'function') return context;
    let focus;
    try {
      focus = await on.driver.focusedElement(on.page, opts(on));
    } catch {
      if (signal && signal.aborted) throw stopReason(signal);
      return null;
    }
    if (!focus || !focus.closed) return context;
    if (focus.frame) return { field: { tag: 'iframe' }, form: false, submits: [] };
    return focus.context && typeof focus.context === 'object' ? focus.context : null;
  }

  /**
   * After Tab or Shift+Tab in a Chromium tab, where the keyboard focus
   * landed (focusRisk). Left on a Buy or Delete control, the person's own
   * Enter or Space would press it once they are in the tab, so that waits
   * for their yes as Enter and Space do: the focus is taken off it before
   * they are asked, and goes back only on a yes, then is looked at again.
   * Resolves null when there was nothing to ask, { refused } with the error
   * result to return, or { note } for the result.
   */
  async function focusLanding(on, tabId, k, ctx) {
    const { page, signal } = on;
    const d = on.driver;
    const measure = async () => ({
      text: focusRisk({ label: k.label, context: await focusContext(on, await submitContext(on, null, signal), signal), site: siteOf(page) }),
    });
    const tryDriver = async (fn) => {
      if (typeof fn !== 'function') return false;
      try {
        return (await fn.call(d, page, { signal })) === true;
      } catch {
        if (signal && signal.aborted) throw stopReason(signal);
        return false;
      }
    };
    const park = () => tryDriver(d.parkFocus);
    const after = (off) => (off ? `${k.label} was pressed, but the keyboard focus was then taken off where it landed.`
      : `${k.label} was pressed, and Biclutch could not take the keyboard focus off where it landed: click some plain `
        + 'text on the page to move it.');
    const before = await measure();
    if (!before.text) return null;
    let parked = await park();
    const { refused } = await confirmRisky(tabId, before.text, signal, ctx && ctx.deadline);
    if (refused) {
      if (!parked) parked = await park();
      return { refused: errorResult(`${refused.content[0].text} ${after(parked)}`) };
    }
    if (parked && !(await tryDriver(d.restoreFocus))) {
      return { note: 'the person allowed it, but Biclutch could not put the keyboard focus back there, so nothing has it now.' };
    }
    const now = await measure();
    const change = keyChange(before, now);
    if (!change) return null;
    const off = await park();
    bridge.activity(tabId, 'Stopped: the page changed after you allowed it');
    return {
      refused: errorResult(`The page changed while the person was being asked: ${change}. ${after(off)} `
        + 'Take a new snapshot and try again.'),
    };
  }

  // tabId -> the end of the queue of calls on that tab, shared by every tool
  // set on this bridge. One call at a time per tab: run together, clicks and
  // typing scroll and move focus under each other, land on the wrong element
  // and still report success.
  let queues = tabQueues.get(bridge);
  if (!queues) tabQueues.set(bridge, (queues = new Map()));

  async function oneAtATime(tabId, signal, fn) {
    const prev = queues.get(tabId) || Promise.resolve();
    let release;
    const mine = new Promise((resolve) => { release = resolve; });
    const tail = prev.then(() => mine);
    queues.set(tabId, tail);
    try {
      await turn(prev, signal);
      return await fn();
    } finally {
      release();
      if (queues.get(tabId) === tail) queues.delete(tabId);
    }
  }

  /** The dialog the tab is showing after a call, if any (Chromium tabs). */
  const dialogAfter = (context) => {
    const cdp = context.target && context.target.cdp;
    return cdp && cdp.attached ? cdp.dialog : null;
  };

  /**
   * Runs a tool and says when the page is now showing a dialog (the action
   * may have opened it): in the result, or in the error.
   */
  async function withDialogNote(name, context, fn) {
    let result;
    try {
      result = await fn();
    } catch (err) {
      if (err && err.dialog) throw new Error(dialogNote(err.dialog, bridge.blockedHosts()));
      const d = name === 'handle_dialog' ? null : dialogAfter(context);
      if (d && err instanceof Error && !/handle_dialog|answer it/i.test(err.message)) {
        err.message = `${err.message}\n${dialogNote(d, bridge.blockedHosts())}`;
      }
      throw err;
    }
    // After handle_dialog too: the page may show another dialog straight away.
    const d = dialogAfter(context);
    if (d && result && Array.isArray(result.content)) {
      const note = dialogNote(d, bridge.blockedHosts());
      const text = result.content.find((c) => c && c.type === 'text');
      if (text) text.text = `${text.text}\n${note}`;
      else result.content.push({ type: 'text', text: note });
    }
    return result;
  }

  const tool = (name, description, inputSchema, annotations, run, prepare, { queue = true } = {}) => ({
    name,
    description,
    inputSchema,
    annotations,
    handler: async (args, ctx = {}) => {
      // The MCP server gives up on a call after CALL_TIMEOUT_MS: a question to
      // the person must end before then, however long the call has waited.
      const startedAt = Date.now();
      const input = validate(prepare ? prepare(args) : args, inputSchema);
      const given = ctx && Number(ctx.deadline);
      const context = { ...(ctx || {}), deadline: given > 0 ? given : startedAt + CALL_TIMEOUT_MS };
      const go = () => withDialogNote(name, context, () => run(input, context));
      // handle_dialog does not wait behind a call the dialog is holding up.
      if (input.tabId === undefined || !queue) return go();
      return oneAtATime(input.tabId, context.signal, go);
    },
  });

  /** Home and profile folders for upload_file, resolved (symlinks followed). */
  function uploadRoots() {
    let profile = options.profileDir || '';
    if (!profile) {
      try { profile = require('electron').app.getPath('userData'); } catch { profile = ''; }
    }
    if (!profile || typeof profile !== 'string') {
      throw new Error('Biclutch could not tell where its own profile folder is, so no file can be uploaded.');
    }
    const home = options.home || os.homedir();
    return { home: realOr(home), homeGiven: home, profileDir: realOr(profile), profileGiven: profile };
  }

  /**
   * Resolves and checks each path for upload_file: [{ given, real, size,
   * mtimeMs, ino }]. Throws the first refusal. Both the path given and the
   * file's real path are checked, against the home and profile folders as
   * configured and as resolved, and against each refused folder as written
   * and as resolved (a symlinked ~/.ssh): a refused file stays refused
   * whichever name the agent uses for it.
   */
  async function checkFiles(paths) {
    const roots = uploadRoots();
    const homes = [...new Set([roots.home, roots.homeGiven])];
    const profiles = [...new Set([roots.profileDir, roots.profileGiven])];
    // Refused folders resolved now, once each, for this call only: where
    // each really is, and where the symlinks directly inside it lead.
    const resolved = new Map();
    const realpath = (dir) => {
      if (!resolved.has(dir)) resolved.set(dir, (() => { try { return fs.realpathSync(dir); } catch { return null; } })());
      return resolved.get(dir);
    };
    const links = new Map();
    const linked = (dir) => {
      if (!links.has(dir)) {
        const out = [];
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { entries = []; }
        for (const e of entries.slice(0, MAX_LINKS_LOOKED_AT)) {
          if (!e.isSymbolicLink()) continue;
          try { out.push(fs.realpathSync(path.join(dir, e.name))); } catch { /* a dangling link leads nowhere */ }
        }
        links.set(dir, out);
      }
      return links.get(dir);
    };
    const out = [];
    for (const raw of paths) {
      let given = String(raw).trim();
      if (given === '~' || given.startsWith('~/') || given.startsWith('~\\')) given = path.join(roots.homeGiven, given.slice(1));
      if (!path.isAbsolute(given)) throw new Error(`Give the full path of each file: ${JSON.stringify(String(raw))} is not one.`);
      given = path.normalize(given);
      let real;
      try {
        real = await fs.promises.realpath(given);
      } catch (err) {
        if (err && err.code === 'ENOENT') throw new Error(`There is no file at ${given}.`);
        throw new Error(`Biclutch cannot read ${given}.`);
      }
      let stat;
      try { stat = await fs.promises.stat(real); } catch { throw new Error(`Biclutch cannot read ${given}.`); }
      const name = path.basename(given);
      for (const file of [real, given]) {
        for (const home of homes) {
          for (const profileDir of profiles) {
            const check = policy.checkUploadPath(file, { home, profileDir, realpath, linked, name });
            if (!check.ok) throw new Error(check.reason);
          }
        }
      }
      const check = policy.checkUploadPath(real, { stat });
      if (!check.ok) throw new Error(check.reason);
      try {
        await fs.promises.access(real, fs.constants.R_OK);
      } catch {
        throw new Error(`Biclutch cannot read ${given}.`);
      }
      if (out.some((f) => f.real === real)) throw new Error(`${given} is listed twice.`);
      out.push({ given, real, size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino });
    }
    return out;
  }

  /** The download list (records with tabId, byAgent and ts), or null. */
  function downloadsNow() {
    const dl = options.downloads || (bridge.ctx && bridge.ctx.dl) || null;
    return dl && typeof dl.list === 'function' ? dl : null;
  }

  return [
    tool('list_tabs',
      'List the browser tabs you may use, with their tabId, title, URL and access: "shared" (the person handed it '
      + 'to you) or "agent" (you opened it with open_tab). Background tabs (open_tab with background: true) are '
      + 'marked "background". Pass the tabId to the other tools.',
      objectSchema({}),
      { readOnlyHint: true },
      async () => {
        const list = await bridge.listAccessible();
        const tabs = Array.isArray(list) ? list : [];
        const background = tabs.some((t) => t && t.kind === 'background');
        // format.js prints the access in brackets: "(agent, background)".
        const shown = background ? tabs.map((t) => (t && t.kind === 'background' ? { ...t, access: `${t.access}, background` } : t)) : list;
        const text = formatTabs(shown);
        return textResult(background
          ? `${text}\nBackground tabs run in a hidden local engine; the person does not see them. release_tab closes one.`
          : text);
      }),

    tool('open_tab',
      'Open a new tab at an http(s) URL, behind the person\'s current tab, in their browser session (their sign-ins '
      + 'apply). Returns the new tabId. Sites the person has blocked are refused. Set background to true to work in a '
      + 'hidden local engine without opening a visible tab; the site\'s sign-in is copied in. Some sites (video, live '
      + 'chat, heavy web apps) may not work there.',
      objectSchema({
        url: { type: 'string', maxLength: MAX_URL, description: 'Absolute http:// or https:// URL.' },
        background: {
          type: 'boolean',
          default: false,
          description: 'Open the page in a hidden local engine instead of a visible tab, with the site\'s sign-in copied in.',
        },
      }, ['url']),
      { openWorldHint: true },
      async ({ url, background = false }, ctx) => {
        const target = checkedUrl(bridge, url);
        if (background) {
          if (typeof bridge.openBackgroundTab !== 'function') throw new Error('Background tabs are not available in this copy of Biclutch.');
          const opened = await bridge.openBackgroundTab(target, { signal: ctx.signal });
          const bgId = opened && opened.tabId;
          if (bgId == null) throw new Error('The background tab could not be opened.');
          bridge.activity(bgId, `Opened ${where(target)} in the background`, 'access');
          // The driver checked the address it landed on before handing the tab over.
          const title = (opened && opened.title) || '';
          const note = opened && typeof opened.note === 'string' && opened.note ? `\n${opened.note}` : '';
          return textResult(`Opened tabId ${bgId} (background): ${(opened && opened.url) || target}${title ? `\nTitle: ${title}` : ''}\n`
            + `It runs in a hidden local engine, so the person does not see it. Call release_tab when you are done; it closes the tab.${note}`);
        }
        const tab = await bridge.openTab(target);
        const wc = tab && tab.wc;
        const tabId = tab && tab.id != null ? tab.id : wc && wc.id;
        if (tabId == null) throw new Error('The tab could not be opened.');
        bridge.activity(tabId, `Opened ${where(target)}`, 'access');
        if (wc) await driver.settle(wc, NAV_SETTLE_MS, { signal: ctx.signal });
        const landed = wc ? urlOf(wc) : '';
        const after = landed ? policy.checkAgentUrl(landed, bridge.blockedHosts()) : { ok: true };
        // The bridge has already ended access. The address and title are left
        // out: a redirect to a blocked site can carry tokens in its URL.
        if (!after.ok) throw new Error(`Tab ${tabId} was redirected to a page agents cannot use, so you cannot use it. ${after.reason}`);
        // Nothing has loaded yet: only the address the agent asked for is known.
        // The title is left out, as it may name a page the person opened instead.
        if (!landed) return textResult(`Opened tabId ${tabId}: ${target}\nThe page is still loading.`);
        // While it loaded, the person may have taken the tab back and opened
        // their own page in it, which the agent must not learn about.
        if (!bridge.accessOf(tab)) throw new Error(`The person took back tab ${tabId} while it loaded, so you cannot use it.`);
        const title = titleOf(wc);
        return textResult(`Opened tabId ${tabId}: ${landed}${title ? `\nTitle: ${title}` : ''}`);
      }),

    tool('navigate',
      'Load a URL in a tab, or go back, forward or reload. Give exactly one of url or action. Waits for the page to load.',
      objectSchema({
        tabId: TAB_ID,
        url: { type: 'string', maxLength: MAX_URL, description: 'Absolute http:// or https:// URL to load.' },
        action: { type: 'string', enum: ['back', 'forward', 'reload'] },
      }, ['tabId']),
      { openWorldHint: true },
      async ({ tabId, url, action }, ctx) => {
        if (url !== undefined && action !== undefined) throw new Error('Give either url or action, not both.');
        if (url === undefined && action === undefined) throw new Error('Give a url, or an action: back, forward or reload.');
        const target = url !== undefined ? checkedUrl(bridge, url) : null;
        const on = await useTab(tabId, ctx);
        const { tab, wc, signal } = on;
        if (on.kind === 'background') {
          bridge.activity(tabId, target ? `Opening ${where(target)}`
            : action === 'reload' ? 'Reloading' : action === 'back' ? 'Going back' : 'Going forward');
          // The background driver checks the address before it goes (the
          // history entry, for back and forward) and every page it lands on;
          // its errors leave out a blocked page's address.
          const res = (await on.driver.navigate(on.page, target ? { url: target, signal } : { action, signal })) || {};
          const now = res.url || urlOf(on.page);
          const title = res.title || titleOf(on.page);
          // The driver's note when the site seems to turn automated browsers away.
          const note = typeof res.note === 'string' && res.note ? `\n${res.note}` : '';
          return textResult(say(on, `Now at ${now || target || '(unknown)'}${title ? `\nTitle: ${title}` : ''}${note}`));
        }
        if (target) {
          bridge.activity(tabId, `Opening ${where(target)}`);
          if (typeof tab.load === 'function') tab.load(target);
          else wc.loadURL(target).catch(() => { /* the page shows the error */ });
        } else if (action === 'reload') {
          bridge.activity(tabId, 'Reloading');
          wc.reload();
        } else {
          // The page to go to is checked first: the tab's history can hold an
          // internal page or a blocked site from before it was handed over.
          const back = action === 'back';
          const history = wc.navigationHistory;
          const entry = history ? historyEntry(history, back ? -1 : 1) : null;
          if (!entry) throw new Error(back ? 'There is no earlier page in this tab.' : 'There is no later page in this tab.');
          const check = policy.checkAgentUrl(entry.url, bridge.blockedHosts());
          // The address is left out: a blocked site's URL can carry tokens.
          if (!check.ok) {
            throw new Error(`The ${back ? 'earlier' : 'later'} page in this tab is one agents cannot use, so you cannot go ${action} to it. ${check.reason}`);
          }
          bridge.activity(tabId, back ? 'Going back' : 'Going forward');
          // goToIndex lands on exactly the entry checked above; goBack and
          // goForward may skip entries a page added without a user gesture.
          if (typeof history.goToIndex === 'function') history.goToIndex(entry.index);
          else if (back) history.goBack();
          else history.goForward();
        }
        await driver.settle(wc, NAV_SETTLE_MS, { signal });
        const now = urlOf(wc);
        const after = now ? policy.checkAgentUrl(now, bridge.blockedHosts()) : { ok: true };
        // As in open_tab, the address is left out: a redirect to a blocked site can carry tokens in its URL.
        if (!after.ok) throw new Error(`Tab ${tabId} ended up on a page agents cannot use, so you cannot use it. ${after.reason}`);
        const title = titleOf(wc);
        return textResult(`Now at ${now || target || '(unknown)'}${title ? `\nTitle: ${title}` : ''}`);
      }),

    tool('snapshot',
      'Describe the page: its interactive elements, each with a ref like e12 for click, type and select_option, '
      + 'then the visible text. Elements inside embedded frames (from this site or others) are listed under their '
      + 'frame, with refs like f2:e5 that every tool accepts. Take a new snapshot after the page changes; refs from '
      + 'an earlier page stop working. Values of password and payment fields show as [hidden].',
      objectSchema({ tabId: TAB_ID }, ['tabId']),
      { readOnlyHint: true },
      async ({ tabId }, ctx) => {
        const on = await useTab(tabId, ctx);
        bridge.activity(tabId, 'Looking at the page');
        return textResult(say(on, formatSnapshot(await on.driver.snapshot(on.page, opts(on)))));
      }),

    tool('click',
      'Click an element by its ref from the latest snapshot, with a real mouse click. A new tab the page opens '
      + 'because of the click is yours, in the background; the result gives its tabId. Clicking something that buys, '
      + 'pays, sends, posts, deletes or agrees to something first asks the person, who may say no.',
      objectSchema({ tabId: TAB_ID, ref: REF }, ['tabId', 'ref']),
      {},
      async ({ tabId, ref }, ctx) => {
        const on = await useTab(tabId, ctx);
        const { page, signal } = on;
        const d = on.driver;
        // What the click would press, looked up first: a Buy, Send or Delete
        // button waits for the person's go-ahead.
        let measured = null;
        if (typeof d.elementCenter === 'function') {
          const { refused, last } = await askFirst(tabId, ctx, signal, async () => {
            const info = await d.elementCenter(page, ref, opts(on));
            return { info, text: clickRisk(info) };
          }, (before, now) => clickChange(before.info, now.info));
          if (refused) return refused;
          measured = last && last.info;
        }
        bridge.activity(tabId, `Clicking ${ref}`);
        const startedAt = Date.now();
        // The driver measures again just before the press: anything that
        // became risky since (a Delete button moved under the pointer) stops it.
        const check = measured ? (now) => clickChange(measured, now) : null;
        const info = await d.click(page, ref, opts(on, check ? { check } : {}));
        let text = `Clicked ${label(info, ref)}\nURL: ${urlOf(page)}`;
        if (info && info.coveredBy) text += `\nNote: ${info.coveredBy} was on top of it, so the click may have gone there.`;
        if (info && info.via === 'dom') {
          text += on.kind === 'background'
            ? '\nNote: the page has embedded frames, or the engine\'s mouse click did not reach the element, so this was a '
              + 'simulated click; a few sites ignore those.'
            : '\nNote: the tab is in the background, so this was a simulated click; a few sites ignore those.';
        }
        // Tabs the page opened while the agent clicked (target=_blank links,
        // window.open) are the agent's, behind the person's current tab.
        // Background tabs open none (the engine does not follow them).
        if (on.kind === 'tab') {
          for (const id of bridge.openedFrom(tabId, startedAt)) {
            text += `\nOpened new tab ${id} in the background (you can use it).`;
          }
        }
        return textResult(say(on, text));
      }),

    tool('type',
      'Type text into a text field by ref. Replaces what is in the field unless clear is false; set submit to press '
      + 'Enter afterwards. Date and time fields take their value in ISO form, for example 2026-12-24 or 14:30. '
      + 'Password, one-time-code and payment card fields are refused: the person fills those in. Submitting a form '
      + 'that buys, pays, sends, posts or deletes first asks the person, who may say no.',
      objectSchema({
        tabId: TAB_ID,
        ref: REF,
        text: { type: 'string', maxLength: MAX_TYPE, description: 'Text to type. An empty string with clear empties the field.' },
        submit: { type: 'boolean', default: false, description: 'Press Enter after typing.' },
        clear: { type: 'boolean', default: true, description: 'Replace the existing content (default) instead of adding to it.' },
      }, ['tabId', 'ref', 'text']),
      {},
      async ({ tabId, ref, text, submit = false, clear = true }, ctx) => {
        const on = await useTab(tabId, ctx);
        const { page, signal } = on;
        if (submit) {
          const { refused } = await askFirst(tabId, ctx, signal, async () => ({
            text: submitRisk({ action: 'type', key: 'Enter', context: await submitContext(on, ref, signal), site: siteOf(page) }),
          }), keyChange);
          if (refused) return refused;
        }
        bridge.activity(tabId, `Typing into ${ref}`);
        const info = await on.driver.typeText(page, ref, text, opts(on, { clear, submit }));
        const enter = submit ? ' and pressed Enter' : '';
        // Date and time pickers get their value set rather than typed.
        if (info && info.valueSet) {
          return textResult(say(on, `Set ${label(info, ref)} to ${JSON.stringify(String(info.value || ''))}${enter}\nURL: ${urlOf(page)}`));
        }
        const count = `${text.length} character${text.length === 1 ? '' : 's'}`;
        return textResult(say(on, `Typed ${count} into ${label(info, ref)}${enter}\nURL: ${urlOf(page)}`));
      }),

    tool('press_key',
      'Press a key, or a key combination such as "Control+A", "Shift+Tab", "Meta+Enter" or "Control+Shift+K" '
      + `(modifiers: Control, Shift, Alt, Meta). Keys: ${KEY_NAMES.join(', ')}, F1 to F12, and letters, digits and symbols `
      + 'with Control, Meta or Alt (use type to enter text). It goes to the element that has focus (click or type into '
      + 'an element first to focus it). Browser shortcuts (new or closed tabs and windows, quit, the address bar, back '
      + 'and forward, reload, DevTools, full screen) and paste are refused. Enter or Space that would buy, pay, send, '
      + 'post or delete first asks the person, who may say no; so does Tab or Shift+Tab that puts the focus on such a '
      + 'button or link.',
      objectSchema({
        tabId: TAB_ID,
        key: { type: 'string', minLength: 1, maxLength: 40, description: 'A key name like "Enter", or a combination like "Control+A".' },
      }, ['tabId', 'key']),
      {},
      async ({ tabId, key }, ctx) => {
        const k = parseKey(key);
        if (!k) {
          throw new Error(`Unknown key ${JSON.stringify(key)}. Give a key name (${KEY_NAMES.join(', ')}, or F1 to F12), `
            + 'or a combination such as "Control+A", "Shift+Tab" or "Meta+Enter".');
        }
        const refusal = keyRefusal(k);
        if (refusal) throw new Error(refusal);
        const combo = !k.name || k.control || k.shift || k.alt || k.meta;
        const on = await useTab(tabId, ctx);
        const { page, signal } = on;
        if (on.kind === 'background' && combo && on.driver.combos !== true) throw new Error(IN_BACKGROUND('Key combinations and F keys'));
        // Enter submits and Space presses a focused button or checks a box,
        // whatever modifiers come with them (Chromium acts on the key itself).
        const enter = k.name === 'Enter';
        const space = k.name === 'Space';
        // Alt with a letter (Control+Alt on macOS) presses whatever element
        // has that letter as its keyboard shortcut (accesskey), like a click.
        const access = accessCombo(k);
        // Where the focus is, before the person is asked about a key that
        // would be refused anyway (the driver checks again as it presses).
        if ((enter || space || access) && on.kind === 'tab' && typeof on.driver.keyFocusCheck === 'function') {
          const why = await on.driver.keyFocusCheck(page, k, opts(on));
          if (why) throw new Error(why);
        }
        if (enter || space) {
          const { refused } = await askFirst(tabId, ctx, signal, async () => {
            const context = await focusContext(on, await submitContext(on, null, signal), signal);
            const text = submitRisk({ action: 'press_key', key: k.name, context, site: siteOf(page) });
            return { text: text && combo ? text.replace(`press ${k.name}`, `press ${k.label}`) : text };
          }, keyChange);
          if (refused) return refused;
        } else if (access) {
          const { refused } = await askFirst(tabId, ctx, signal, async () => ({
            text: accessRisk({ label: k.label, context: await submitContext(on, null, signal, k.char), site: siteOf(page) }),
          }), keyChange);
          if (refused) return refused;
        }
        bridge.activity(tabId, `Pressing ${k.label}`);
        await on.driver.pressKey(page, combo ? k.label : k.name, opts(on));
        // Tab and Shift+Tab move the focus: where it landed is looked at.
        let note = '';
        if (k.name === 'Tab' && on.kind === 'tab') {
          const landing = await focusLanding(on, tabId, k, ctx);
          if (landing && landing.refused) return landing.refused;
          if (landing && landing.note) note = `\nNote: ${landing.note}`;
        }
        return textResult(say(on, `Pressed ${k.label}\nURL: ${urlOf(page)}${note}`));
      },
      (args) => {
        // Accept "enter" for "Enter", and "ctrl+a" for "Control+A".
        if (!args || typeof args !== 'object' || typeof args.key !== 'string') return args;
        const k = parseKey(args.key);
        return k ? { ...args, key: k.label } : args;
      }),

    tool('select_option',
      'Choose an option in a dropdown list (<select>) by ref, matching the option\'s value or its visible label.',
      objectSchema({
        tabId: TAB_ID,
        ref: REF,
        value: { type: 'string', maxLength: 1000, description: 'The option\'s value or visible label (case-insensitive).' },
      }, ['tabId', 'ref', 'value']),
      {},
      async ({ tabId, ref, value }, ctx) => {
        const on = await useTab(tabId, ctx);
        bridge.activity(tabId, `Choosing "${short(value, 30)}" in ${ref}`);
        const res = await on.driver.selectOption(on.page, ref, value, opts(on));
        const chosen = res && res.label != null ? res.label : value;
        return textResult(say(on, `Selected ${JSON.stringify(chosen)} in ${label(res, ref)}`));
      }),

    tool('scroll',
      'Scroll the page up or down by a number of screens (default 1).',
      objectSchema({
        tabId: TAB_ID,
        direction: { type: 'string', enum: ['up', 'down'] },
        amount: { type: 'number', minimum: 0.1, maximum: 10, default: 1, description: 'Screens to scroll.' },
      }, ['tabId', 'direction']),
      {},
      async ({ tabId, direction, amount = 1 }, ctx) => {
        const on = await useTab(tabId, ctx);
        bridge.activity(tabId, `Scrolling ${direction}`);
        const res = (await on.driver.scroll(on.page, direction, amount, { signal: on.signal })) || {};
        const what = res.container ? 'the main panel' : 'the page';
        const edge = res.atBottom ? ' (at the bottom)' : res.atTop ? ' (at the top)' : '';
        if (res.moved === false) {
          return textResult(say(on, `Could not scroll ${direction}: ${what} is already at the ${direction === 'up' ? 'top' : 'bottom'}.`));
        }
        const pos = Number.isFinite(res.scrollY) ? `; now ${res.scrollY} px from the top${edge}` : edge;
        return textResult(say(on, `Scrolled ${what} ${direction}${pos}.`));
      }),

    tool('read_page',
      'Read the page\'s visible text (with title and URL). Use snapshot to find elements to act on.',
      objectSchema({
        tabId: TAB_ID,
        maxChars: { type: 'integer', minimum: 100, maximum: 100000, default: 20000 },
      }, ['tabId']),
      { readOnlyHint: true },
      async ({ tabId, maxChars = 20000 }, ctx) => {
        const on = await useTab(tabId, ctx);
        bridge.activity(tabId, 'Reading the page');
        return textResult(say(on, formatPageText(await on.driver.readText(on.page, { maxChars, signal: on.signal }))));
      }),

    tool('wait_for',
      'Wait until text appears on the page (case-insensitive), up to timeoutMs. Without text, just wait timeoutMs. '
      + `At most ${WAIT_MAX_MS} ms.`,
      objectSchema({
        tabId: TAB_ID,
        text: { type: 'string', minLength: 1, maxLength: 500 },
        timeoutMs: { type: 'integer', minimum: 0, maximum: WAIT_MAX_MS, default: 10000 },
      }, ['tabId']),
      { readOnlyHint: true },
      async ({ tabId, text, timeoutMs = 10000 }, ctx) => {
        const on = await useTab(tabId, ctx);
        bridge.activity(tabId, text ? `Waiting for "${short(text, 30)}"` : 'Waiting');
        const res = (await on.driver.waitFor(on.page, { text, timeoutMs, signal: on.signal })) || {};
        const seconds = (ms) => `${Math.round((Number(ms) || 0) / 100) / 10} s`;
        if (!text) return textResult(say(on, `Waited ${seconds(timeoutMs)}.`));
        if (!res.found && res.loading) {
          throw new Error(`The page was still loading after ${seconds(timeoutMs)}, so ${JSON.stringify(text)} could not be looked for. `
            + 'Call wait_for again, or reload the page with navigate {action: "reload"}.');
        }
        if (!res.found) throw new Error(`${JSON.stringify(text)} did not appear within ${seconds(timeoutMs)}.`);
        return textResult(say(on, `Found ${JSON.stringify(text)} after ${seconds(res.elapsedMs)}.`));
      }),

    tool('screenshot',
      'Take a JPEG screenshot of the visible part of the tab. Password, payment and one-time-code fields, and '
      + 'embedded frames from other sites, are blacked out.',
      objectSchema({ tabId: TAB_ID }, ['tabId']),
      { readOnlyHint: true },
      async ({ tabId }, ctx) => {
        const on = await useTab(tabId, ctx);
        bridge.activity(tabId, 'Taking a screenshot');
        const shot = await on.driver.screenshot(on.page, { signal: on.signal });
        const content = [{ type: 'image', data: shot.data, mimeType: 'image/jpeg' }];
        const note = formatHidden(shot.hidden);
        if (on.kind === 'background') {
          const first = `Tab ${tabId} (background), drawn by the local engine; some pages look a little different from Chromium.`;
          content.push({ type: 'text', text: note ? `${first}\n${note}` : first });
        } else if (note) {
          content.push({ type: 'text', text: note });
        }
        return { content };
      }),

    tool('release_tab',
      'Give the tab back to the person when you are done with it. You cannot use it again unless they hand it over. '
      + 'A background tab is closed.',
      objectSchema({ tabId: TAB_ID }, ['tabId']),
      {},
      async ({ tabId }, ctx) => {
        const on = await useTab(tabId, ctx, { dialogOk: true });
        if (on.kind === 'background') {
          bridge.activity(tabId, 'Closing the background tab', 'access');
          bridge.takeBack({ id: tabId, kind: 'background' }, 'agent');
          return textResult(`Tab ${tabId} (background) is closed. You can no longer use it.`);
        }
        bridge.activity(tabId, 'Giving the tab back', 'access');
        bridge.takeBack(on.tab, 'agent');
        return textResult(`Tab ${tabId} is back with the person. You can no longer use it.`);
      }),

    tool('fill_form',
      'Fill several form fields at once, by ref: text fields, text areas and rich-text boxes (value: text), date and '
      + 'time fields (ISO text, for example 2026-12-24), dropdown lists (value: the option\'s value or label), and '
      + 'checkboxes, switches and radio buttons (value: true or false). Does not submit the form. Password, '
      + 'one-time-code and payment card fields are refused, and then nothing is filled. Checking a box that agrees to '
      + 'something first asks the person, who may say no.',
      objectSchema({
        tabId: TAB_ID,
        fields: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_FIELDS,
          description: 'The fields to fill, in order.',
          items: {
            type: 'object',
            properties: {
              ref: REF,
              value: { anyOf: [{ type: 'string', maxLength: MAX_TYPE }, { type: 'boolean' }], description: 'Text, or true or false.' },
            },
            required: ['ref', 'value'],
            additionalProperties: false,
          },
        },
      }, ['tabId', 'fields']),
      {},
      async ({ tabId, fields }, ctx) => {
        const on = await useTab(tabId, ctx);
        const { page, signal } = on;
        const d = on.driver;
        // Every field is looked at first: a password or card field anywhere
        // refuses the whole form before anything is typed.
        const plan = [];
        for (const f of fields) {
          if (plan.some((p) => p.ref === f.ref)) throw new Error(`${f.ref} is listed twice.`);
          const info = (await d.elementCenter(page, f.ref, opts(on))) || {};
          if (info.redacted || policy.isSensitiveField(info)) {
            throw new Error(`${f.ref} (${label(info, f.ref)}): ${policy.SENSITIVE_FIELD_MESSAGE} Nothing was filled.`);
          }
          const kind = fieldKind(info);
          if (!kind) throw new Error(`${f.ref} (${label(info, f.ref)}) is not a form field. Nothing was filled; use click for buttons and links.`);
          // A field in a frame with something of the page on top of it: the
          // click that fills it would go there instead.
          if (info.coverAbove) {
            throw new Error(`${f.ref} (${label(info, f.ref)}) is covered by ${info.coveredBy} on the page. Nothing was filled; `
              + 'close what covers it first.');
          }
          let want = f.value;
          if (kind === 'toggle') {
            want = toggleValue(f.value);
            if (want === null) throw new Error(`${f.ref} (${label(info, f.ref)}) takes true or false. Nothing was filled.`);
            const radio = String(info.type).toLowerCase() === 'radio' || /radio/.test(String(info.role));
            if (radio && !want) {
              throw new Error(`${f.ref} (${label(info, f.ref)}) is a radio button: choose another one in its group instead of `
                + 'unchecking it. Nothing was filled.');
            }
          } else if (typeof f.value !== 'string') {
            throw new Error(`${f.ref} (${label(info, f.ref)}) takes text, not true or false. Nothing was filled.`);
          }
          plan.push({ ref: f.ref, info, kind, want });
        }
        // Checkbox and radio states come from a snapshot (refs are stable within a document).
        if (plan.some((p) => p.kind === 'toggle')) {
          const snap = (await d.snapshot(page, opts(on))) || {};
          const elements = Array.isArray(snap.elements) ? snap.elements : [];
          for (const p of plan.filter((x) => x.kind === 'toggle')) {
            const el = elements.find((e) => e.ref === p.ref);
            if (!el || (el.checked !== true && el.checked !== false)) {
              throw new Error(`${p.ref} (${label(p.info, p.ref)}): Biclutch could not tell whether it is checked. Nothing was filled; use click.`);
            }
            p.checked = el.checked;
          }
        }
        // Checking "I agree to the terms" agrees to something, as a click on it would.
        const risky = plan.filter((p) => p.kind === 'toggle' && p.want !== p.checked).map((p) => clickRisk(p.info)).filter(Boolean);
        if (risky.length) {
          const { refused } = await confirmRisky(tabId, risky.join('; '), signal, ctx.deadline);
          if (refused) return refused;
        }
        bridge.activity(tabId, `Filling ${plan.length} field${plan.length === 1 ? '' : 's'}`);
        const done = [];
        for (const p of plan) {
          try {
            if (p.kind === 'select') {
              const res = (await d.selectOption(page, p.ref, p.want, opts(on))) || {};
              done.push(`Selected ${JSON.stringify(res.label != null ? res.label : p.want)} in ${p.ref} (${label(p.info, p.ref)})`);
            } else if (p.kind === 'toggle') {
              if (p.want === p.checked) {
                done.push(`${p.ref} (${label(p.info, p.ref)}) was already ${p.want ? 'checked' : 'unchecked'}`);
              } else {
                await d.click(page, p.ref, opts(on));
                done.push(`${p.want ? 'Checked' : 'Unchecked'} ${p.ref} (${label(p.info, p.ref)})`);
              }
            } else {
              const res = (await d.typeText(page, p.ref, p.want, opts(on, { clear: true, submit: false }))) || {};
              done.push(res.valueSet
                ? `Set ${p.ref} (${label(p.info, p.ref)}) to ${JSON.stringify(String(res.value || ''))}`
                : `Typed ${p.want.length} character${p.want.length === 1 ? '' : 's'} into ${p.ref} (${label(p.info, p.ref)})`);
            }
          } catch (err) {
            const before = done.length ? `Filled ${done.length} of ${plan.length} fields (${done.join('; ')}), then ` : '';
            // A dialog is described here, with the blocked sites: one from a
            // site agents cannot use keeps its message to itself.
            const why = err && err.dialog ? dialogNote(err.dialog, bridge.blockedHosts()) : err && err.message ? err.message : err;
            throw new Error(`${before}${p.ref} failed: ${why}`);
          }
        }
        return textResult(say(on, `Filled ${plan.length} field${plan.length === 1 ? '' : 's'}; the form was not submitted.\n`
          + `${done.map((line) => `- ${line}`).join('\n')}\nURL: ${urlOf(page)}`));
      }),

    tool('upload_file',
      'Give files from the person\'s computer to a file input on the page, by ref (the file input, its label, or an '
      + 'element with one file input inside; file inputs hidden behind a styled button are listed in snapshots too). '
      + `paths: 1 to ${MAX_UPLOADS} full file paths. The person is always asked first, and sees each file and the site. `
      + 'Refused: SSH, GPG and cloud keys, keyrings and keychains, password managers, wallets, developer and AI-agent '
      + 'tokens and settings, .env files, other browsers\' and mail apps\' profiles, Biclutch\'s own profile, anything '
      + 'that is not an ordinary file, and files over 100 MB. Nothing is submitted.',
      objectSchema({
        tabId: TAB_ID,
        ref: REF,
        paths: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_UPLOADS,
          items: { type: 'string', minLength: 1, maxLength: MAX_PATH },
          description: 'Full paths of the files, for example /home/me/Documents/cv.pdf.',
        },
      }, ['tabId', 'ref', 'paths']),
      {},
      async ({ tabId, ref, paths }, ctx) => {
        const on = await useTab(tabId, ctx);
        const { page, signal } = on;
        const d = on.driver;
        if (on.kind === 'background' && (typeof d.fileInput !== 'function' || typeof d.setFiles !== 'function')) {
          throw new Error(IN_BACKGROUND('Uploading files'));
        }
        needCdp(on, 'Uploading files');
        const files = await checkFiles(paths);
        const input = (await d.fileInput(page, ref, opts(on))) || {};
        if (input.none) throw new Error(`Element ${ref} (${label(input, ref)}) is not a file input. Take a snapshot: file inputs show as "file".`);
        if (input.disabled) throw new Error(`The file input ${ref} is disabled.`);
        if (files.length > 1 && !input.multiple) throw new Error(`The file input ${ref} takes one file; ${files.length} were given.`);
        const site = input.origin || originOf(urlOf(page));
        // A file in a hidden folder of the home folder (~/.config/...) is
        // where apps keep their settings and keys: the question says so.
        const { home } = uploadRoots();
        const hidden = (real) => {
          const rel = path.relative(home, real);
          return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel) && rel.split(path.sep).some((part) => part.startsWith('.'));
        };
        const text = `upload ${files.map((f) => `${quotePath(f.real)} (${formatBytes(f.size)}${hidden(f.real) ? ', in a hidden settings folder' : ''})`)
          .join(', ')} to ${site || 'this page'}`;
        const { refused } = await confirmRisky(tabId, text, signal, ctx.deadline, { always: true, kind: 'upload' });
        if (refused) return refused;
        // The person can take a while: the files and the page are looked at again.
        const again = await checkFiles(paths);
        const same = again.length === files.length && again.every((f, i) => f.real === files[i].real
          && f.size === files[i].size && f.mtimeMs === files[i].mtimeMs && f.ino === files[i].ino);
        if (!same) throw new Error('A file changed while the person was being asked, so nothing was uploaded. Try again.');
        const now = (await d.fileInput(page, ref, opts(on))) || {};
        if (now.none || now.disabled) throw new Error(`Element ${ref} is no longer a file input, so nothing was uploaded. Take a new snapshot.`);
        if ((now.origin || originOf(urlOf(page))) !== site) {
          throw new Error('The page moved to another site while the person was being asked, so nothing was uploaded.');
        }
        bridge.activity(tabId, `Uploading ${files.length} file${files.length === 1 ? '' : 's'} to ${ref}`);
        await d.setFiles(page, ref, files.map((f) => f.real), opts(on));
        const list = files.map((f) => `${path.basename(f.real)} (${formatBytes(f.size)})`).join(', ');
        return textResult(say(on, `The person allowed it: gave ${list} to ${label(input, ref)} on ${site || 'the page'}. `
          + `Nothing was submitted.\nURL: ${urlOf(page)}`));
      }),

    tool('click_at',
      'Click at a point in the last screenshot of the tab: x and y are pixels in that image (take a screenshot first; '
      + 'after the page scrolls or changes, take a new one). For things a snapshot cannot name, such as a canvas. '
      + 'Prefer click with a ref when there is one. Clicking something that buys, pays, sends, posts, deletes or agrees '
      + 'to something, or a point inside an embedded frame Biclutch cannot check, first asks the person.',
      objectSchema({
        tabId: TAB_ID,
        x: { type: 'number', minimum: 0, description: 'Pixels from the left edge of the last screenshot.' },
        y: { type: 'number', minimum: 0, description: 'Pixels from the top edge of the last screenshot.' },
      }, ['tabId', 'x', 'y']),
      {},
      async ({ tabId, x, y }, ctx) => {
        const on = await useTab(tabId, ctx);
        const { page, signal } = on;
        const d = on.driver;
        if (typeof d.pointAt !== 'function' || typeof d.clickAt !== 'function') throw new Error(IN_BACKGROUND('click_at'));
        const at = `(${Math.round(x)}, ${Math.round(y)})`;
        const { refused, last } = await askFirst(tabId, ctx, signal, async () => {
          const point = await d.pointAt(page, x, y, opts(on));
          const frame = point.frame;
          if (frame && frame.usable === false) {
            throw new Error(`The point ${at} is inside a frame showing a page agents cannot use, so it was not clicked.`);
          }
          if (frame && !frame.inspectable) {
            const host = (() => { try { return new URL(frame.url).host; } catch { return ''; } })();
            return { point, always: true, kind: 'frame', text: `click at ${at} inside an embedded frame${host ? ` from ${host}` : ''} that Biclutch cannot check` };
          }
          return { point, text: point.info ? clickRisk(point.info) : '' };
        }, (before, now) => {
          const b = before.point;
          const n = now.point;
          if ((n.frame && !n.frame.inspectable) !== (b.frame && !b.frame.inspectable)) return 'what is at that point changed';
          return clickChange(b.info, n.info);
        });
        if (refused) return refused;
        const point = last.point;
        bridge.activity(tabId, `Clicking at ${at}`);
        const startedAt = Date.now();
        await d.clickAt(page, point, opts(on));
        const what = point.info ? ` on ${label(point.info, 'element')}` : point.frame ? ' inside an embedded frame' : '';
        const inFrame = point.frame && point.frame.key && point.info ? ` in frame ${point.frame.key}` : '';
        let text = `Clicked at ${at}${what}${inFrame}\nURL: ${urlOf(page)}`;
        if (on.kind === 'tab' && typeof bridge.openedFrom === 'function') {
          for (const id of bridge.openedFrom(tabId, startedAt)) text += `\nOpened new tab ${id} in the background (you can use it).`;
        }
        return textResult(say(on, text));
      }),

    tool('hover',
      'Move the mouse over an element (ref) or a point in the last screenshot (x and y, in its pixels), and leave it '
      + 'there, to open menus and tooltips that appear on hover. Take a snapshot afterwards to see what appeared.',
      objectSchema({
        tabId: TAB_ID,
        ref: REF,
        x: { type: 'number', minimum: 0, description: 'Pixels from the left edge of the last screenshot (with y, instead of ref).' },
        y: { type: 'number', minimum: 0, description: 'Pixels from the top edge of the last screenshot (with x, instead of ref).' },
      }, ['tabId']),
      {},
      async ({ tabId, ref, x, y }, ctx) => {
        const byPoint = x !== undefined || y !== undefined;
        if (ref !== undefined && byPoint) throw new Error('Give either ref, or x and y, not both.');
        if (ref === undefined && (x === undefined || y === undefined)) throw new Error('Give a ref, or both x and y.');
        const on = await useTab(tabId, ctx);
        const { page } = on;
        const d = on.driver;
        if (typeof d.hover !== 'function' || (byPoint && typeof d.pointAt !== 'function')) throw new Error(IN_BACKGROUND('hover'));
        let target = { ref };
        if (byPoint) {
          const point = await d.pointAt(page, x, y, opts(on));
          if (point.frame && point.frame.usable === false) throw new Error('That point is inside a frame showing a page agents cannot use.');
          target = { point };
        }
        bridge.activity(tabId, ref ? `Hovering over ${ref}` : `Hovering at (${Math.round(x)}, ${Math.round(y)})`);
        const at = (await d.hover(page, target, opts(on))) || {};
        const over = ref ? label(at, ref) : at.info ? label(at.info, 'element') : 'that point';
        return textResult(say(on, `The mouse is over ${over}. Take a snapshot to see what appeared (menus, tooltips).\nURL: ${urlOf(page)}`));
      }),

    tool('drag',
      'Drag with the mouse from one place to another: press at "from", move there in steps, and let go at "to". '
      + 'Each is an element ref ("e12") or a point {"x", "y"} in the last screenshot\'s pixels. HTML drag and drop '
      + '(draggable items, drop zones) and sliders or sortable lists that follow the mouse both work. Both places must '
      + 'be on screen together. Dropping onto something that deletes, sends or buys first asks the person.',
      objectSchema({
        tabId: TAB_ID,
        from: { anyOf: [REF, POINT], description: 'Where the drag starts: a ref, or {"x", "y"} in the last screenshot.' },
        to: { anyOf: [REF, POINT], description: 'Where it ends: a ref, or {"x", "y"} in the last screenshot.' },
      }, ['tabId', 'from', 'to']),
      {},
      async ({ tabId, from, to }, ctx) => {
        const on = await useTab(tabId, ctx);
        const { page, signal } = on;
        const d = on.driver;
        if (typeof d.drag !== 'function') throw new Error(IN_BACKGROUND('drag'));
        needCdp(on, 'drag');
        const byPoint = typeof from !== 'string' || typeof to !== 'string';
        if (byPoint && typeof d.pointAt !== 'function') throw new Error(IN_BACKGROUND('drag by position'));
        const place = async (v) => (typeof v === 'string' ? { ref: v } : { point: await d.pointAt(page, v.x, v.y, opts(on)) });
        const nameOf = async (end, scroll) => {
          if (end.point) return end.point.info || null;
          return d.elementCenter(page, end.ref, opts(on, { noScroll: !scroll }));
        };
        const show = (v) => (typeof v === 'string' ? v : `(${Math.round(v.x)}, ${Math.round(v.y)})`);
        const { refused, last } = await askFirst(tabId, ctx, signal, async () => {
          const a = await place(from);
          const b = await place(to);
          for (const end of [a, b]) {
            if (end.point && end.point.frame && end.point.frame.usable === false) {
              throw new Error('A point of the drag is inside a frame showing a page agents cannot use, so nothing was dragged.');
            }
          }
          if ([a, b].some((end) => end.point && end.point.frame && !end.point.frame.inspectable)) {
            return { a, b, always: true, kind: 'frame', text: `drag from ${show(from)} to ${show(to)} inside an embedded frame Biclutch cannot check` };
          }
          // Measured as drag places them: the start may scroll into view, the drop target may not.
          const fromInfo = await nameOf(a, !byPoint);
          // A password or payment field's value would land, readable, wherever it is dropped.
          const why = dragRefusal(fromInfo, null);
          if (why) throw new Error(why);
          const toInfo = await nameOf(b, false);
          // Text dropped into a password or payment field would fill it for the person.
          const into = dropRefusal(toInfo);
          if (into) throw new Error(into);
          const target = toInfo ? clean(toInfo.name || toInfo.text) : '';
          const risky = target && words(target) <= MAX_NAME_WORDS && riskyWord(target);
          const source = fromInfo && clean(fromInfo.name) ? quote(fromInfo.name, 40) : show(from);
          // Something on top of the drop target (a dialog, a banner) takes the drop instead.
          const over = toInfo ? riskyCover(toInfo) : '';
          const text = risky ? `drag ${source} onto ${quote(target)}`
            : over ? `drag ${source} onto ${quote(target || show(to), 40)}, which may drop it on ${quote(over)} on top of it` : '';
          return { a, b, target, text };
        }, (before, now) => (now.text && now.text !== before.text ? `it would now ${now.text}` : ''));
        if (refused) return refused;
        bridge.activity(tabId, `Dragging ${show(from)} to ${show(to)}`);
        const res = (await d.drag(page, last.a, last.b, opts(on))) || {};
        const how = res.html5 ? ' (HTML drag and drop)' : '';
        return textResult(say(on, `Dragged from ${show(from)} to ${show(to)}${how}\nURL: ${urlOf(page)}`));
      }),

    tool('find',
      'Find visible elements on the page containing some text (case-insensitive), including inside embedded frames, '
      + 'and get refs for them to use with click, hover or type. Quicker than a whole snapshot on a long page.',
      objectSchema({
        tabId: TAB_ID,
        text: { type: 'string', minLength: 1, maxLength: 200, description: 'The text to look for.' },
      }, ['tabId', 'text']),
      { readOnlyHint: true },
      async ({ tabId, text }, ctx) => {
        const on = await useTab(tabId, ctx);
        const d = on.driver;
        bridge.activity(tabId, `Looking for "${short(text, 30)}"`);
        let res;
        if (typeof d.find === 'function') {
          res = (await d.find(on.page, text, opts(on))) || {};
        } else {
          // Background tabs: the interactive elements of a snapshot.
          const needle = clean(text).toLowerCase();
          const snap = (await d.snapshot(on.page, opts(on))) || {};
          const all = (Array.isArray(snap.elements) ? snap.elements : [])
            .filter((el) => [el.name, el.redacted ? '' : el.value].some((v) => clean(v).toLowerCase().includes(needle)));
          res = { matches: all.slice(0, 20), more: all.length > 20 || !!snap.truncated, interactiveOnly: true };
        }
        return textResult(say(on, formatMatches(text, res)));
      }),

    tool('handle_dialog',
      'Answer the JavaScript dialog (alert, confirm or prompt) the page is showing: accept true presses OK, false '
      + 'presses Cancel. text is what to type into a prompt. While a dialog shows, other tools on the tab say so and '
      + 'do nothing. Accepting a confirm that deletes, sends, buys or agrees to something first asks the person; a '
      + 'prompt asking for a password, code or card number is for the person.',
      objectSchema({
        tabId: TAB_ID,
        accept: { type: 'boolean', description: 'true for OK, false for Cancel.' },
        text: { type: 'string', maxLength: 2000, description: 'For a prompt: the text to answer with.' },
      }, ['tabId', 'accept']),
      {},
      async ({ tabId, accept, text }, ctx) => {
        const on = await useTab(tabId, ctx, { dialogOk: true });
        const { page, signal } = on;
        if (on.kind === 'background') throw new Error(IN_BACKGROUND('handle_dialog'));
        needCdp(on, 'Answering dialogs');
        const cdp = on.cdp;
        const shown = cdp.dialog;
        if (!shown) throw new Error(`No dialog is showing in tab ${tabId}.`);
        let host = '';
        try { host = shown.url ? new URL(shown.url).hostname : ''; } catch { host = ''; }
        if (host && policy.hostBlocked(host, bridge.blockedHosts())) {
          throw new Error('The dialog is from a site agents cannot use. Ask the person to answer it.');
        }
        if (text !== undefined && shown.type !== 'prompt') throw new Error(`text is only for prompts; this is ${shown.type === 'alert' ? 'an alert' : `a ${shown.type} dialog`}.`);
        if (shown.type === 'prompt' && accept && text && SECRET_PROMPT_RE.test(shown.message)) {
          throw new Error('This prompt asks for a password, code or card number, which is for the person. Ask them to answer '
            + 'it, or dismiss it with accept false.');
        }
        const message = clean(shown.message);
        if (accept && (shown.type === 'confirm' || shown.type === 'beforeunload')) {
          const { refused } = await askFirst(tabId, ctx, signal, async () => {
            const d = cdp.dialog;
            if (!d) return { dialog: null, text: '' };
            const m = clean(d.message);
            if (d.type === 'beforeunload') return { dialog: d, text: 'leave the page (it says changes may not be saved)' };
            return { dialog: d, text: riskyWord(m) ? `answer OK to the page's question ${quote(m, 80)}` : '' };
          }, (before, now) => (now.dialog !== before.dialog ? 'the dialog is no longer the one the person was asked about' : ''));
          if (refused) return refused;
        }
        const kinds = { alert: 'alert', confirm: 'confirm dialog', prompt: 'prompt', beforeunload: '"leave this page?" dialog' };
        bridge.activity(tabId, accept ? 'Answering OK to a dialog' : 'Dismissing a dialog');
        await cdp.handleDialog({ accept, promptText: shown.type === 'prompt' && accept ? (text || '') : undefined });
        await on.driver.settle(page, 500, { signal });
        const said = message ? ` ${JSON.stringify(short(message, 200))}` : '';
        return textResult(`${accept ? 'Accepted' : 'Dismissed'} the ${kinds[shown.type] || 'dialog'}${said}`
          + `${shown.type === 'prompt' && accept && text ? ` with ${text.length} character${text.length === 1 ? '' : 's'}` : ''}.\nURL: ${urlOf(page)}`);
      },
      null,
      { queue: false }),

    tool('list_downloads',
      'List the files agents downloaded in this run of Biclutch, from tabs they were using, other agents\' included '
      + '(each download asked the person first): name, size, state and where it was saved. Give tabId for one tab\'s '
      + 'downloads only.',
      objectSchema({ tabId: { ...TAB_ID, description: 'Only downloads started from this tab (optional).' } }),
      { readOnlyHint: true },
      async ({ tabId }) => {
        const dl = downloadsNow();
        if (!dl) throw new Error('Downloads are not available in this copy of Biclutch.');
        // This run's only: after a restart, an old record's tab id names
        // some other tab, and the agent that caused it may be another one.
        const runStart = Number.isFinite(options.runStartedAt) ? options.runStartedAt : RUN_STARTED_AT;
        // Nor, where the bridge says when the agents' current token was made
        // (0: before this run), from before it: an agent set up again with a
        // new token (the port moved) does not see what the one before it
        // downloaded. A bridge that has the check but cannot answer lists
        // nothing. One without it (older copies, tests) keeps the run's start.
        let since = runStart;
        if (typeof bridge.tokenIssuedAt === 'function') {
          let tokenAt;
          try { tokenAt = Number(bridge.tokenIssuedAt()); } catch { tokenAt = NaN; }
          if (!Number.isFinite(tokenAt) || tokenAt < 0) {
            throw new Error('Biclutch could not check when your connection token was made, so no downloads are listed. Try again.');
          }
          since = Math.max(runStart, tokenAt);
        }
        let items = (dl.list() || []).filter((r) => r && typeof r === 'object' && r.byAgent === true && Number(r.ts) >= since);
        if (tabId !== undefined) items = items.filter((r) => Number(r.tabId) === tabId);
        return textResult(formatDownloads(items.slice(0, MAX_LISTED_DOWNLOADS), { tabId, more: items.length > MAX_LISTED_DOWNLOADS }));
      }),

    tool('bring_to_front',
      'Show a tab to the person: a visible tab becomes the active tab in its window, so they can watch (and '
      + 'screenshots work); a background tab moves into a visible tab, under a new tabId, and stays yours, with its '
      + 'sign-in if it is still on the site it opened on. Use it when a background tab needs something it cannot do, '
      + 'or before asking the person to look.',
      objectSchema({ tabId: TAB_ID }, ['tabId']),
      {},
      async ({ tabId }, ctx) => {
        const on = await useTab(tabId, ctx, { dialogOk: true });
        if (on.kind === 'background') {
          if (typeof bridge.promote !== 'function') throw new Error('Moving a background tab into a visible tab is not available in this copy of Biclutch.');
          bridge.activity(tabId, 'Moving the background tab into a visible tab', 'access');
          const res = await bridge.promote(tabId);
          let id = null;
          if (typeof res === 'number') id = res;
          else if (res && typeof res === 'object') id = res.tabId != null ? res.tabId : res.id != null ? res.id : res.wc && res.wc.id;
          const idText = Number.isInteger(Number(id)) && id != null ? ` as tabId ${id}` : '';
          // The bridge copies the sign-in back only while the tab is on the
          // site it opened on, and says signIn: false when it did not.
          const signIn = res && typeof res === 'object' && res.signIn === false
            ? 'without its sign-in (it was not brought over)' : 'with its sign-in';
          return textResult(`Background tab ${tabId} is now a visible tab${idText}, in front in the person's window, `
            + `${signIn}. ${idText ? `Use tabId ${id} from now on; tab ${tabId} is closed.` : `Call list_tabs for its new tabId; tab ${tabId} is closed.`}`);
        }
        if (typeof bridge.bringToFront !== 'function') throw new Error('Bringing a tab to the front is not available in this copy of Biclutch.');
        bridge.activity(tabId, 'Bringing the tab to the front', 'access');
        await bridge.bringToFront(tabId);
        return textResult(`Tab ${tabId} is now the active tab in the person's window, so they can watch. Screenshots work on it now.`);
      }),
  ];
}

module.exports = {
  createTools, validate, riskyWord, clickRisk, submitRisk, focusRisk, submitContextOp, fieldKind, toggleValue, NO_ANSWER,
  SECRET_PROMPT_RE,
};
