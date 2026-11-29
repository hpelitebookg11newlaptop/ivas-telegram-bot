/* Fast Forward Mini App — front end.
 *
 * No secret lives in this file: no bot token, no iVAS key, no
 * Supabase key. The page only sends Telegram's `initData` to the
 * webapp-api Edge Function, which validates it server-side (HMAC
 * with the bot token) and returns ONLY that user's own data.
 *
 * API: POST https://iypahipohifnfikdvojf.supabase.co/functions/v1/webapp-api
 *   body: { initData, action, params }
 *   actions: me, numbers, list_ranges, range, live, search,
 *            add_range, remove_range
 *
 * Final menu (7): My Number (numbers), Live SMS (live),
 *   Search Number (search, last 24 hours only), Add Range
 *   (add_range), Remove Range (remove_range), Support (support),
 *   Join Channel (plain link to https://t.me/Dark_Error_Channel).
 * Chat bot commands (/numbers, /live, /search, /stats, /help,
 * /account, /balance, /webhook) are unchanged — only this menu
 * changed.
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
      return "ℹ️ iVAS has no /account endpoint in the current API docs (it was in an older version). Your numbers are under My Number.";
    }
    if (code === "empty_query") {
      return "Type something to search for first.";
    }
    if (code === "empty_range") {
      return "Type a range name first (for example: ALGERIA 7778).";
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

  /* ---- Actions ---- */

  function doNumbers() {
    showLoading("📱 My Number");
    api("numbers").then(function (r) {
      if (!r.ok) return showError("📱 My Number", friendlyError(r.error));
      var d = r.data || {};
      if (!(d.ranges || []).length) {
        return showResults("📱 My Number",
          '<p class="muted">You have no ranges in your panel yet. ' +
          "Ranges iVAS allocates appear here automatically — or tap " +
          "<b>Add Range</b> to add a range name yourself.</p>");
      }
      var html = "<p>You have <b>" + esc(d.total) + "</b> numbers in <b>" +
        esc((d.ranges || []).length) + "</b> ranges. Tap a range to see its numbers:</p>";
      (d.ranges || []).forEach(function (rg) {
        html += '<button class="btn btn-blue range-btn" data-range="' + esc(rg.name) + '">' +
          esc(rg.name) + " (" + esc(rg.count) + ")" +
          (rg.custom ? " • custom" : "") + "</button>";
      });
      showResults("📱 My Number", html);
      bindRangeButtons();
    }).catch(function () { showError("📱 My Number", friendlyError("server_error")); });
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
    showLoading("⚡ Live SMS — latest SMS");
    api("live").then(function (r) {
      if (!r.ok) return showError("⚡ Live SMS", friendlyError(r.error));
      var msgs = (r.data && r.data.messages) || [];
      if (!msgs.length) {
        return showResults("⚡ Live SMS",
          '<p class="muted">No SMS yet today. New SMS will appear here.</p>');
      }
      showResults("⚡ Live SMS — latest SMS", msgs.map(messageHtml).join(""));
    }).catch(function () { showError("⚡ Live SMS", friendlyError("server_error")); });
  }

  function doSearch(q) {
    showLoading("🔍 Search results");
    api("search", { q: q }).then(function (r) {
      if (!r.ok) return showError("🔍 Search results", friendlyError(r.error));
      var rows = (r.data && r.data.results) || [];
      if (!rows.length) {
        return showResults("🔍 Search results",
          '<p class="muted">No SMS in the last 24 hours for ' + esc(q) +
          ' yet. iVAS keeps about 1 day of history, so older SMS cannot be searched.</p>');
      }
      showResults("🔍 Results for " + q + " (last 24 hours)", rows.map(messageHtml).join(""));
    }).catch(function () { showError("🔍 Search results", friendlyError("server_error")); });
  }

  /* ---- Add Range: type a range name, add it to your own panel.
     The name is stored per user; My Number shows the LIVE iVAS
     count for it (0 if iVAS has no numbers under that name).
     Adding a name you hid before un-hides it. The bot cannot
     allocate a range — iVAS does that, and new iVAS ranges appear
     in My Number automatically. ---- */

  function doAddRange() {
    showResults("➕ Add Range",
      '<p>Type a range name to add it to your panel (for example: ' +
      "<b>ALGERIA 7778</b>).</p>" +
      '<div class="search-row">' +
      '<input id="addrange-input" type="text" placeholder="Range name…" autocomplete="off">' +
      '<button class="btn btn-green btn-small" id="addrange-go">➕ Add</button>' +
      "</div>" +
      '<p class="muted small">The panel will show how many numbers iVAS ' +
      "currently has for that name (0 if none). iVAS allocates ranges — " +
      "the bot cannot create one; new iVAS ranges appear in My Number on their own.</p>");
    var input = document.getElementById("addrange-input");
    input.focus();
    document.getElementById("addrange-go").addEventListener("click", function () {
      var name = input.value.trim();
      if (!name) return showError("➕ Add Range", friendlyError("empty_range"));
      showLoading("➕ Add Range");
      api("add_range", { range: name }).then(function (r) {
        if (!r.ok) return showError("➕ Add Range", friendlyError(r.error));
        showResults("➕ Add Range",
          '<div class="notice green"><b>' + esc(name) + "</b> added to your panel.</div>" +
          '<p><a href="#" id="addrange-goto">Open My Number →</a></p>');
        document.getElementById("addrange-goto").addEventListener("click", function (e) {
          e.preventDefault();
          doNumbers();
        });
      }).catch(function () { showError("➕ Add Range", friendlyError("server_error")); });
    });
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter") document.getElementById("addrange-go").click();
    });
  }

  /* ---- Remove Range: list every range in the panel with an X.
     X on a live iVAS range only HIDES it from the panel — the
     numbers stay in the iVAS account. X on a custom range deletes
     that custom range. Add Range can bring a hidden range back. ---- */

  function doRemoveRange() {
    showLoading("✕ Remove Range");
    api("list_ranges").then(function (r) {
      if (!r.ok) return showError("✕ Remove Range", friendlyError(r.error));
      var ranges = (r.data && r.data.ranges) || [];
      if (!ranges.length) {
        return showResults("✕ Remove Range",
          '<p class="muted">No ranges in your panel to remove.</p>');
      }
      var html = "<p>Tap ✕ beside a range to remove it from your panel:</p>";
      ranges.forEach(function (rg) {
        html += '<div class="row"><span class="num">' + esc(rg.name) + " (" + esc(rg.count) + ")" +
          (rg.custom ? " • custom" : "") + '</span> ' +
          '<button class="btn btn-grey btn-small" data-remove-range="' + esc(rg.name) +
          '">✕ Remove</button></div>';
      });
      html += '<p class="muted small">Removing only hides the range from this ' +
        "panel — the numbers stay in your iVAS account. Add Range can bring a hidden range back.</p>";
      showResults("✕ Remove Range", html);
      resultsBody.querySelectorAll("[data-remove-range]").forEach(function (b) {
        b.addEventListener("click", function () {
          var name = b.getAttribute("data-remove-range");
          api("remove_range", { range: name }).then(function (r2) {
            if (!r2.ok) return showError("✕ Remove Range", friendlyError(r2.error));
            doRemoveRange();
          }).catch(function () { showError("✕ Remove Range", friendlyError("server_error")); });
        });
      });
    }).catch(function () { showError("✕ Remove Range", friendlyError("server_error")); });
  }

  /* ---- Support: opens help with a direct link to the admin.
     Tapping the admin's name opens the admin's inbox. ---- */

  function doSupport() {
    showResults("👥 Support",
      '<div class="notice blue"><b>Need help?</b><br>' +
      "Send /help in the bot chat for the command list, or message the admin directly: " +
      '<a href="https://t.me/Dark_Error_69" target="_blank" rel="noopener"><b>@Dark_Error_69</b></a><br>' +
      "Telegram ID: <b>7052377724</b>. " +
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
    live: doLive,
    addrange: doAddRange,
    removerange: doRemoveRange,
    support: doSupport,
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
