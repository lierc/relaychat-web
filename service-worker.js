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

self.addEventListener('push', function(event) {
  var data = event.data.json();
  var messages = data.data;
  // the notifier may send fewer messages than it has, to fit the push size
  // limit; count is how many there were
  var count = data.count || messages.length;

  var icon = '/favicon.png';
  var title, body, url;

  if (messages.length == 0) {
    return;
  }

  var first = messages[0];
  url = "/app/#/"
        + first.ConnectionId + "/"
        + encodeURIComponent(target(first));

  if (count == 1) {
    title = target(first);
    body = "< " + first.Message.Prefix.Name + "> " + first.Message.Params[1];
  }
  else {
    var seen = {};
    var targets = [];
    messages.forEach(function(m) {
      var t = target(m);
      if (!seen[t]) {
        seen[t] = true;
        targets.push(t);
      }
    });

    title = count + " missed messages";
    body = "in " + targets.join(", ");
  }

  event.waitUntil(Promise.all([
    self.registration.showNotification(title, {
      body: body,
      icon: icon,
      data: url
    }),
    addToBadge(count)
  ]));
});

self.addEventListener('notificationclick', function(event) {
  event.notification.close();
  event.waitUntil(clients.matchAll({
    type: "window"
  }).then(function(clientList) {
    for (var i=0; i < clientList.length; i++) {
      var client = clientList[i];
      if ("focus" in client) {
        return client.focus();
      }
    }
    if (clients.openWindow) {
      var url = event.notification.data;
      return clients.openWindow(url);
    }
  }));
});
