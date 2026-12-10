// Where a message belongs: the channel, or for a private message the
// sender (Params[0] is then our own nick).
function target(m) {
  return m.Message.Direct ? m.Message.Prefix.Name : m.Message.Params[0];
}

// The app icon's badge: the count the app stores (static/js/lierc/badge.js,
// same cache and key) plus each push's messages, while no relaychat is open
// to set it; the app sets it again once it's open.
var BADGE_CACHE = "relaychat-badge";
var BADGE_KEY = "/badge-count";

function addToBadge(n) {
  return caches.open(BADGE_CACHE).then(function(cache) {
    return cache.match(BADGE_KEY)
      .then(function(res) { return res ? res.text() : "0"; })
      .then(function(text) {
        var count = (parseInt(text, 10) || 0) + n;
        var shown = self.navigator.setAppBadge
          ? self.navigator.setAppBadge(count).catch(function() {})
          : Promise.resolve();
        return shown.then(function() {
          return cache.put(BADGE_KEY, new Response(String(count)));
        });
      });
  }).catch(function() {});
}

// One notification per conversation (tag: connection id and channel, or
// the sender for a private message). A push for a conversation with a
// notification showing merges into it, adding up its count; it alerts at
// most once per ALERT_EVERY and otherwise updates quietly. The time of each
// conversation's last alert is kept in NOTIFY_CACHE.
var NOTIFY_CACHE = "relaychat-notifications";
var ALERT_EVERY = 5 * 60 * 1000;

// A conversation's tag: the connection and the channel or private message
// sender, lower case, as the app's panel ids have them.
function tagOf(m) {
  return m.ConnectionId + "/" + target(m).toLowerCase();
}

// showConversation shows or updates g's notification. Every push must show
// one (browsers require it, and Safari drops subscriptions that don't), so
// if the merging fails it shows g's own messages instead.
function showConversation(g) {
  var key = "/alert/" + encodeURIComponent(g.tag);
  var line = "< " + g.last.Message.Prefix.Name + "> " + g.last.Message.Params[1];
  var url = "/app/#/" + g.connection + "/" + encodeURIComponent(g.name);
  var data = function(count) {
    return { url: url, count: count, connection: g.connection, name: g.name };
  };
  var cache = null;
  return Promise.all([
    self.registration.getNotifications({ tag: g.tag }).catch(function() { return []; }),
    caches.open(NOTIFY_CACHE).then(function(c) {
      cache = c;
      return c.match(key);
    }).then(function(res) { return res ? res.text() : "0"; }).catch(function() { return "0"; })
  ]).then(function(r) {
    var showing = r[0];
    var prev = showing.length ? (showing[0].data && showing[0].data.count) || 1 : 0;
    var total = prev + g.count;
    var now = Date.now();
    var alert = now - (parseInt(r[1], 10) || 0) >= ALERT_EVERY;
    var options = {
      body: total == 1 ? line : total + " new messages\n" + line,
      icon: '/favicon.png',
      tag: g.tag,
      data: data(total)
    };
    if (!alert)
      options.silent = true;
    else if (showing.length)
      options.renotify = true;
    return self.registration.showNotification(g.name, options).then(function() {
      if (alert && cache)
        return cache.put(key, new Response(String(now))).catch(function() {});
    });
  }).catch(function() {
    return self.registration.showNotification(g.name, {
      body: g.count == 1 ? line : g.count + " new messages\n" + line,
      icon: '/favicon.png',
      tag: g.tag,
      data: data(g.count)
    });
  });
}

// handlePush shows a push's notifications and adds to the badge. Pushes are
// handled one at a time (pushChain): two at once would both read the same
// count and alert time, losing messages and alerting twice.
function handlePush(data) {
  var messages = data.data || [];
  // the notifier may send fewer messages than it has, to fit the push size
  // limit; count is how many there were
  var count = data.count || messages.length;

  if (!Array.isArray(messages) || messages.length == 0)
    return generic();

  var groups = [], byTag = {};
  messages.forEach(function(m) {
    var tag = tagOf(m);
    var g = byTag[tag];
    if (!g) {
      g = byTag[tag] = { tag: tag, connection: m.ConnectionId, name: target(m), count: 0 };
      groups.push(g);
    }
    g.count++;
    g.last = m;
  });
  // the payload keeps the oldest messages, so which conversations the rest
  // were in isn't known: they count towards the first
  groups[0].count += count - messages.length;

  return Promise.all(groups.map(showConversation).concat([addToBadge(count)]));
}

var pushChain = Promise.resolve();

// how long a push may hold up the next one: a step that never settles
// (showNotification, Cache Storage) mustn't stop every later push showing
var PUSH_STEP_TIMEOUT = 10000;

function generic() {
  return self.registration.showNotification("Relaychat", {
    body: "New messages", icon: '/favicon.png', tag: "relaychat"
  });
}

self.addEventListener('push', function(event) {
  var data;
  try {
    data = event.data ? event.data.json() : {};
  }
  catch (e) {
    data = {};
  }
  if (!data || typeof data != "object")
    data = {};
  // a payload of an unexpected shape still shows something
  var work = pushChain.then(function() { return handlePush(data); }).catch(generic);
  pushChain = Promise.race([work, new Promise(function(resolve) {
    setTimeout(resolve, PUSH_STEP_TIMEOUT);
  })]).catch(function() {});
  event.waitUntil(work);
});

// A click focuses the app's window (one with /app/ in its address) and asks
// it to open the conversation (the app only reads its address when it
// starts); else takes another relaychat window there; else opens one.
self.addEventListener('notificationclick', function(event) {
  event.notification.close();
  var data = event.notification.data || {};
  var url = (typeof data == "string" ? data : data.url) || "/app/";
  event.waitUntil(clients.matchAll({
    type: "window",
    includeUncontrolled: true
  }).then(function(clientList) {
    var app = null, other = null;
    for (var i = 0; i < clientList.length; i++) {
      var c = clientList[i];
      if (!app && c.url && c.url.indexOf("/app/") != -1)
        app = c;
      else if (!other)
        other = c;
    }
    if (app) {
      return app.focus().then(function(focused) {
        if (data.connection)
          (focused || app).postMessage({ type: "open", connection: data.connection, name: data.name });
      });
    }
    // navigate() refuses a window this worker doesn't control (one opened
    // before it was installed): open one instead
    var open = function() { return clients.openWindow && clients.openWindow(url); };
    if (other && other.navigate) {
      return other.navigate(url).then(function(c) {
        return (c || other).focus && (c || other).focus();
      }).catch(open);
    }
    return open();
  }));
});
