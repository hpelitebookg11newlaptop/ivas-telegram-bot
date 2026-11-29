/* Fast Forward Mini App — front end.
 *
 * No secret lives in this file: no bot token, no iVAS key, no
 * Supabase key. The page only sends Telegram's `initData` to the
 * webapp-api Edge Function, which validates it server-side (HMAC
 * with the bot token) and returns ONLY that user's own data.
 *
 * API: POST https://iypahipohifnfikdvojf.supabase.co/functions/v1/webapp-api
 *   body: { initData, action, params }
 *   actions: me, numbers, range, live, search, stats, balance, account, webhook
 */

(function () {
  "use strict";

  var API_URL = "https://iypahipohifnfikdvojf.supabase.co/functions/v1/webapp-api";
  var BOT_URL = "https://t.me/fastforward69_Bot";

  var tg = (window.Telegram && window.Telegram.WebApp) ? window.Telegram.WebApp : null;
  var initData = tg ? (tg.initData || "") : "";
  var tgUser = (tg && tg.initDataUnsafe && tg.initDataUnsafe.user) ? tg.initDataUnsafe.user : null;

  var resultsPanel = document.getElementById("results-panel");
  var resultsTitle = document.getElementById("results-title");
  var resultsBody = document.getElementById("results-body");
  var searchPanel = document.getElementById("search-panel");
  var searchInput = document.getElementById("search-input");
  var userChip = document.getElementById("user-chip");

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function haptic() {
    try {
      if (tg && tg.HapticFeedback) tg.HapticFeedback.impactOccurred("light");
    } catch (e) { /* haptics are optional */ }
  }

  function showResults(title, html) {
    resultsTitle.textContent = title;
    resultsBody.innerHTML = html;
    resultsPanel.classList.remove("hidden");
    searchPanel.classList.add("hidden");
    resultsPanel.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function showLoading(title) {
    showResults(title, '<p class="muted">⏳ Loading…</p>');
  }

  function showError(title, message) {
    showResults(title, '<div class="notice">' + esc(message) + "</div>");
  }

  function friendlyError(code) {
    if (code === "invalid_init_data") {
      return "This app must be opened from Telegram. Close it and open it again from @fastforward69_Bot (tap Open App).";
    }
    if (code === "not_approved" || code === "not_registered") {
      return "⏳ Please wait for admin approval first. Press /start in the bot and wait for the admin to approve you.";
    }
    if (code === "no_key") {
      return "🔑 Your iVAS API key is not saved yet. Send it as a message to @fastforward69_Bot — the bot deletes it after saving. Then come back here.";
    }
    if (code === "ivas_auth") {
      return "⚠️ iVAS rejected your API key. Send a new key to the bot.";
    }
    if (code === "ivas_error") {
      return "⚠️ iVAS did not answer. Please try again in a minute.";
    }
    if (code === "ivas_no_account") {
      return "ℹ️ iVAS has no /account endpoint in the current API docs (it was in an older version). Your numbers, stats and earnings are under GET NUMBER, TRAFFIC and Balance.";
    }
    if (code === "empty_query") {
      return "Type something to search for first.";
    }
    return "⚠️ Something went wrong. Please try again.";
  }

  function api(action, params) {
    return fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: initData, action: action, params: params || {} }),
    }).then(function (res) { return res.json(); });
  }

  function messageHtml(m) {
    var html = '<div class="row"><span class="num">' + esc(m.number || "") + "</span>";
    if (m.sender) html += "<br>From: " + esc(m.sender);
    if (m.received_at) html += "<br>Time: " + esc(m.received_at);
    if (m.body) html += "<br>" + esc(m.body);
    if (m.otp) html += '<br><span class="otp">🔑 ' + esc(m.otp) + "</span>";
    return html + "</div>";
  }

  function statsHtml(stats, title) {
    var html = "<h3>" + esc(title) + "</h3>";
    var keys = Object.keys(stats || {});
    if (!keys.length) return html + '<p class="muted">No statistics returned for this period yet.</p>';
    keys.forEach(function (k) {
      var v = stats[k];
      if (v == null) return;
      if (Array.isArray(v)) {
        html += "<p><b>" + esc(k) + ":</b></p>";
        v.slice(0, 10).forEach(function (item) {
          html += "<p>• " + esc(typeof item === "object" ? JSON.stringify(item) : item) + "</p>";
        });
      } else if (typeof v === "object") {
        html += "<p><b>" + esc(k) + ":</b> " + esc(JSON.stringify(v)) + "</p>";
      } else {
        html += "<p><b>" + esc(k) + ":</b> " + esc(v) + "</p>";
      }
    });
    return html;
  }

  /* ---- Actions ---- */

  function doNumbers() {
    showLoading("📱 Your numbers");
    api("numbers").then(function (r) {
      if (!r.ok) return showError("📱 Your numbers", friendlyError(r.error));
      var d = r.data || {};
      if (!d.total) {
        return showResults("📱 Your numbers",
          '<p class="muted">You have no numbers allocated yet. iVAS allocates numbers.</p>');
      }
      var html = "<p>You have <b>" + esc(d.total) + "</b> numbers in <b>" +
        esc((d.ranges || []).length) + "</b> ranges. Tap a range to see its numbers:</p>";
      (d.ranges || []).forEach(function (rg) {
        html += '<button class="btn btn-blue range-btn" data-range="' + esc(rg.name) + '">' +
          esc(rg.name) + " (" + esc(rg.count) + ")</button>";
      });
      showResults("📱 Your numbers", html);
      bindRangeButtons();
    }).catch(function () { showError("📱 Your numbers", friendlyError("server_error")); });
  }

  function bindRangeButtons() {
    var btns = resultsBody.querySelectorAll("[data-range]");
    btns.forEach(function (b) {
      b.addEventListener("click", function () { doRange(b.getAttribute("data-range"), 0); });
    });
  }

  function doRange(rangeName, page) {
    showLoading("📱 " + rangeName);
    api("range", { range: rangeName, page: page }).then(function (r) {
      if (!r.ok) return showError("📱 " + rangeName, friendlyError(r.error));
      var d = r.data || {};
      var html = "<p><b>" + esc(d.range || rangeName) + "</b> — page " +
        esc((d.page || 0) + 1) + "/" + esc(d.total_pages || 1) + "</p>";
      (d.numbers || []).forEach(function (n) {
        html += '<div class="row"><span class="num">' + esc(n) +
          '</span> <button class="btn btn-grey btn-small" data-copy="' + esc(n) +
          '">📋 Copy</button></div>';
      });
      if ((d.total_pages || 1) > 1) {
        html += '<div class="search-row">';
        if ((d.page || 0) > 0) {
          html += '<button class="btn btn-grey" id="pg-prev">⬅️ Prev</button>';
        }
        if ((d.page || 0) < (d.total_pages - 1)) {
          html += '<button class="btn btn-grey" id="pg-next">Next ➡️</button>';
        }
        html += "</div>";
      }
      showResults("📱 " + rangeName, html);
      resultsBody.querySelectorAll("[data-copy]").forEach(function (b) {
        b.addEventListener("click", function () { copyText(b.getAttribute("data-copy")); });
      });
      var prev = document.getElementById("pg-prev");
      var next = document.getElementById("pg-next");
      if (prev) prev.addEventListener("click", function () { doRange(rangeName, (d.page || 0) - 1); });
      if (next) next.addEventListener("click", function () { doRange(rangeName, (d.page || 0) + 1); });
    }).catch(function () { showError("📱 " + rangeName, friendlyError("server_error")); });
  }

  function doLive() {
    showLoading("⚡ 2FA ONLINE — latest SMS");
    api("live").then(function (r) {
      if (!r.ok) return showError("⚡ 2FA ONLINE", friendlyError(r.error));
      var msgs = (r.data && r.data.messages) || [];
      if (!msgs.length) {
        return showResults("⚡ 2FA ONLINE",
          '<p class="muted">No SMS yet today. New SMS will appear here.</p>');
      }
      showResults("⚡ 2FA ONLINE — latest SMS", msgs.map(messageHtml).join(""));
    }).catch(function () { showError("⚡ 2FA ONLINE", friendlyError("server_error")); });
  }

  function doSearch(q) {
    showLoading("🔍 Search results");
    api("search", { q: q }).then(function (r) {
      if (!r.ok) return showError("🔍 Search results", friendlyError(r.error));
      var rows = (r.data && r.data.results) || [];
      if (!rows.length) {
        return showResults("🔍 Search results",
          '<p class="muted">No saved SMS found for “' + esc(q) + "” yet.</p>');
      }
      showResults("🔍 Results for “" + q + "”", rows.map(messageHtml).join(""));
    }).catch(function () { showError("🔍 Search results", friendlyError("server_error")); });
  }

  function doStats() {
    showLoading("📊 TRAFFIC — stats");
    api("stats").then(function (r) {
      if (!r.ok) return showError("📊 TRAFFIC", friendlyError(r.error));
      showResults("📊 TRAFFIC — last 7 days", statsHtml((r.data && r.data.stats) || {}, "Stats"));
    }).catch(function () { showError("📊 TRAFFIC", friendlyError("server_error")); });
  }

  function doBalance() {
    showLoading("💰 Balance");
    api("balance").then(function (r) {
      if (!r.ok) return showError("💰 Balance", friendlyError(r.error));
      showResults("💰 Balance — last 30 days",
        statsHtml((r.data && r.data.stats) || {}, "Earnings") +
        '<p class="muted small">Note: the iVAS API has no live wallet-balance field. ' +
        "The exact balance is in the iVAS portal dashboard.</p>");
    }).catch(function () { showError("💰 Balance", friendlyError("server_error")); });
  }

  function doAccount() {
    showLoading("👤 My iVAS Account");
    api("account").then(function (r) {
      if (!r.ok) return showError("👤 My iVAS Account", friendlyError(r.error));
      var account = (r.data && r.data.account) || {};
      if (!Object.keys(account).length) {
        return showResults("👤 My iVAS Account",
          '<p class="muted">iVAS returned no account info for this key.</p>');
      }
      showResults("👤 My iVAS Account", statsHtml(account, "Account"));
    }).catch(function () { showError("👤 My iVAS Account", friendlyError("server_error")); });
  }

  function doWebhook() {
    showLoading("⚡ Your fast-OTP webhook");
    api("webhook").then(function (r) {
      if (!r.ok) return showError("⚡ Webhook", friendlyError(r.error));
      var url = (r.data && r.data.url) || "";
      showResults("⚡ Your personal fast-OTP webhook",
        '<p>Set this URL once in <b>your own</b> iVAS portal (Developer → Webhooks), ' +
        "tick <b>message.received</b>, <b>number.assigned</b>, <b>number.removed</b>, and Save. " +
        "OTPs then arrive in about 5–20 seconds.</p>" +
        "<p><code>" + esc(url) + '</code></p>' +
        '<button class="btn btn-blue" id="copy-webhook">📋 Copy webhook URL</button>');
      var b = document.getElementById("copy-webhook");
      if (b) b.addEventListener("click", function () { copyText(url); });
    }).catch(function () { showError("⚡ Webhook", friendlyError("server_error")); });
  }

  /* ---- Support: opens help with a direct link to the admin ---- */

  function doSupport() {
    showResults("👥 SUPPORT",
      '<div class="notice blue"><b>Need help?</b><br>' +
      "Send /help in the bot chat for the command list, or message the admin directly: " +
      '<a href="https://t.me/Dark_Error_69" target="_blank" rel="noopener">@Dark_Error_69</a> ' +
      "(Telegram ID 7052377724). " +
      "If the app shows an error, close it and open it again from the bot.</div>" +
      '<p><a href="' + BOT_URL + '" target="_blank" rel="noopener">Open @fastforward69_Bot →</a></p>');
  }

  /* ---- Helpers ---- */

  function copyText(text) {
    function done() {
      try { if (tg) tg.showAlert("Copied: " + text); } catch (e) { /* no alert */ }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
    } else {
      fallbackCopy(text);
      done();
    }
  }

  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (e) { /* ignore */ }
    document.body.removeChild(ta);
  }

  /* ---- Wiring ---- */

  var actions = {
    numbers: doNumbers,
    search: function () {
      searchPanel.classList.remove("hidden");
      resultsPanel.classList.add("hidden");
      searchInput.focus();
      searchPanel.scrollIntoView({ behavior: "smooth", block: "start" });
    },
    stats: doStats,
    live: doLive,
    balance: doBalance,
    account: doAccount,
    support: doSupport,
    webhook: doWebhook,
  };

  document.querySelectorAll("#menu [data-action]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      haptic();
      var fn = actions[btn.getAttribute("data-action")];
      if (fn) fn();
    });
  });

  document.getElementById("search-go").addEventListener("click", function () {
    var q = searchInput.value.trim();
    if (!q) return showError("🔍 Search results", friendlyError("empty_query"));
    doSearch(q);
  });
  searchInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter") {
      var q = searchInput.value.trim();
      if (q) doSearch(q);
    }
  });
  document.getElementById("results-close").addEventListener("click", function () {
    resultsPanel.classList.add("hidden");
  });

  /* ---- Boot ---- */

  if (tg) {
    try {
      tg.ready();
      tg.expand();
      tg.setHeaderColor("#0e1621");
      tg.setBackgroundColor("#0e1621");
    } catch (e) { /* theme calls are optional */ }
  }

  if (tgUser) {
    var name = tgUser.first_name || tgUser.username || ("User " + tgUser.id);
    userChip.textContent = "👤 " + name + (tgUser.username ? " (@" + tgUser.username + ")" : "");
  } else if (!initData) {
    userChip.textContent = "👤 Open this app from Telegram (@fastforward69_Bot → Open App)";
    showResults("🔒 Open from Telegram",
      '<div class="notice">This app only works inside Telegram. ' +
      "Open @fastforward69_Bot and tap <b>Open App</b>.</div>");
  }

  // Pre-check: who is this user, approved? (silent — only used to
  // show a pending notice early; buttons still work and report errors.)
  if (initData) {
    api("me").then(function (r) {
      if (r.ok && r.data && r.data.status && r.data.status !== "approved") {
        userChip.textContent += " • ⏳ waiting for admin approval";
      }
      if (r.ok && r.data && !r.data.has_key) {
        userChip.textContent += " • 🔑 no iVAS key saved yet";
      }
    }).catch(function () { /* buttons will report the error */ });
  }
})();
