import { API } from "./api.js";
import { hour12, rewrite_time, set_hour12 } from "./time-format.js";
import { is_auth_failure } from "./auth.js";
import { Commands } from "./commands.js";
import { Connection } from "./connection.js";
import { prefill, summary } from "./reply.js";
import { Emoji } from "./emoji.js";
import { Favicon, favicon_state } from "./favicon.js";
import { AppBadge } from "./badge.js";
import { NETWORKS, network_for } from "./networks.js";
import { account_mark, nick_card_vars, whox_query } from "./nick-card.js";
import { share_url } from "./join-link.js";
import { Notifier } from "./notifier.js";
import { Panel } from "./panel.js";
import { open_popover, close_popover, open_modal, close_modal, modal_open } from "./popover.js";
import { away_lines, bind_profile, is_away, profile_vars } from "./profile.js";
import { nav_suffix } from "./nav.js";
import { privmsg_lines } from "./split.js";
import { Template } from "./template.js";
import { Render } from "./render.js";
import { apply_theme, themes } from "./theme.js";
import { TEXT_SCALES, apply_text_scale, saved_text_scale } from "./text-size.js";
import { UIEvents } from "./uievents.js";
import { UpdateCheck } from "./update.js";
import { load_drafts, save_drafts } from "./drafts.js";
import { upload_image } from "./upload.js";
import { active_text, describe_agent, signed_in_text } from "./logins.js";

// How often the app checks its session with GET /auth.
const PING_INTERVAL = 90 * 1000;
// a status window's channel name: what the API stores its messages and seen
// marker under, and the name in its panel id. No nick or channel can be
// "*", so a private chat with someone named status is a panel of its own.
const STATUS = "*";
// how long the required-update popover counts down before reloading
const REQUIRED_UPDATE_MS = 2 * 60 * 1000;

// this tab's sessionStorage, or null where reading it throws
function session_storage() {
  try {
    return window.sessionStorage;
  }
  catch (e) {
    return null;
  }
}

function onlyUnique(value, index, self) {
  return self.indexOf(value) === index;
}



// The connection form's password to send: what's typed; in Edit, null if
// Remove was pressed and nothing typed since, and otherwise nothing
// (undefined, left out of the JSON), which keeps the saved one.
function pass_value(form) {
  const input = form.querySelector('input[name="Pass"]');
  if (input.value != "" || form.getAttribute('method') != "PUT")
    return input.value;
  return input.dataset.remove ? null : undefined;
}

export class App {
  constructor(url, user) {
    this.user = user;
    this.api = new API(url);
    this.commands = new Commands(this);
    // replies' originals from the server (lookup_original)
    this.originals = new Map();
    this.lookups = 0;
    this.lookup_waiting = [];
    this.stream;
    this.connections = {};
    this.filling_backlog = false;
    this.dialog = null;
    this.sorting = [];
    this.last_seen = {};
    this.missed = {};
    this.panels = {};
    this.focused = null;
    this.last_panel_id = null;
    // the nick card last opened ({conn_id, nick, el, popover, panel_name,
    // own, width, whox}), for its WHOX reply and, our own,
    // redraws
    this.nick_card = null;
    // our card's away button: sending its lines (disabled meanwhile, through
    // redraws), and the first failure of its last click
    this.away_sending = false;
    this.away_error = "";
    // unsent input saved by a reload for a required update, given back to
    // each panel as it's built
    const storage = session_storage();
    this.drafts = storage ? load_drafts(storage) : new Map();
    // false for a page opened or reloaded in a background tab, until it's
    // first focused (uievents.js keeps it current from then on)
    this.window_focused = document.hasFocus();
    // what arrived in the focused panel while the window was in the
    // background, which doesn't mark that panel unread (see update_favicon)
    this.background = {unread: false, highlights: 0};
    this.favicon = new Favicon(document.querySelector('link[rel="icon"]'), "/favicon.png");
    // the installed app's icon shows the favicon's count too
    this.app_badge = new AppBadge();
    this.default_panel = null;
    this.default_focused = false;
    this.prefs = {};
    this.prefs_loaded = false;
    this.touchstart = "ontouchstart" in document.documentElement;
    this.mobile = App.detect_mobile();
    // lierc.css's narrow layout: by window width, not by device
    this.narrow = window.matchMedia('(max-width: 800px)');
    // the user bar's bottom padding follows the input box (align_user_bar)
    const foot = document.getElementById('foot');
    if (foot && globalThis.ResizeObserver)
      new ResizeObserver(() => this.align_user_bar()).observe(foot);
    window.addEventListener('resize', () => this.align_user_bar());
    this.sortable = !this.mobile && !this.touchstart;
    this.theme = 'default';
    this.typing = [];

    this.elem = {
      panel: document.getElementById('panel'),
      nav: document.getElementById('nav'),
      'status': document.getElementById('status'),
      privates: document.getElementById('privates'),
      channels: document.getElementById('channels'),
      input: document.getElementById('input'),
      topic: document.getElementById('topic'),
      filler: document.getElementById('filler'),
      scroll: document.getElementById('panel-scroll'),
      jump_bottom: document.getElementById('jump-bottom'),
      title: document.getElementsByTagName('title')[0],
      nicks: document.getElementById('nicks'),
      user_bar: document.getElementById('user-bar'),
      body: document.body,
      audio: Audio ? new Audio(new URL("../../ent_communicator1.mp3", import.meta.url)) : undefined,
      emoji: document.getElementById('emoji'),
      switcher: document.getElementById('switcher-wrap'),
      panel_name: document.getElementById('panel-name'),
      flex_wrap: document.querySelector('.flex-wrap'),
      reconnect: document.getElementById('reconnect-status'),
      meta: document.getElementById('meta-channels'),
      title_top: document.getElementById('title-top'),
      typing: document.getElementById('typing-indicator')
    };

    // setup

    if (this.sortable)
      this.make_sortable(this.elem.channels, () => this.save_channel_order());

    setInterval(() => {
      this.check_scroll();
      // the messages change size without scrolling (new ones, media)
      this.update_jump();
    }, 250);
    this.elem.scroll.addEventListener('scroll', () => this.update_jump(), { passive: true });
    this.elem.jump_bottom.addEventListener('click', () => this.jump_to_bottom());
    setInterval(() => this.ping_server(), PING_INTERVAL);
    setInterval(() => this.render_typing(), 500);

    // a newer UI release in static/version.json: a new minor swaps the
    // title's wave for a reload icon; a new major must reload
    new UpdateCheck({
      doc: document,
      fetch: (...args) => fetch(...args),
      now: () => Date.now(),
      setInterval: (f, ms) => setInterval(f, ms),
      clearInterval: (id) => clearInterval(id),
      onUpdate: (kind) => kind == "major" ? this.show_required_update() : this.show_update(),
    }).start();

    const wake_stream = () => this.stream?.wake();

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden)
        wake_stream();
    });
    window.addEventListener("pageshow", wake_stream);
    // after a sleep the stream waits for someone to use the page
    const active = () => this.stream?.active();
    for (const name of ["pointerdown", "pointermove", "keydown", "focus"])
      window.addEventListener(name, active, {passive: true});
    window.addEventListener("online", () => this.stream?.reconnect());
    window.addEventListener("offline", () => this.stream?.close());
    this.setup_highlights();

    this.#start();

    this.events = new UIEvents(this);
  }

  async #start() {
    try {
      this.prefs = await this.get_prefs();
      this.prefs_loaded = true;
    }
    catch (e) {
      alert(e);
      return;
    }

    this.sorting = this.prefs['sorting'] || [];
    delete this.prefs['sorting'];

    // always, so a theme cached from another account or device is replaced
    this.set_theme(this.prefs['theme'] || 'default', true);
    // before anything is rendered
    this.apply_time_format(this.prefs['time-format']);

    await this.load_seen();
    this.init();

    Emoji.recent = this.prefs['emoji-recent'] || [];
    Emoji.tone = this.prefs['emoji-tone'] || 0;
    Emoji.save = (name, value) => this.update_pref(name, value);
    Emoji.load().then(() => {
      for (const id in this.panels) {
        this.panels[id].refresh_reactions();
      }
    });
    this.notify = new Notifier(this);
    // a notification clicked: the service worker asks to open its
    // conversation
    navigator.serviceWorker?.addEventListener("message", (e) => {
      if (e.data?.type == "open")
        this.open_conversation(e.data.connection, e.data.name);
    });
  }

  set_connected(conn_id, status, message) {
    const connection = this.connections[conn_id];
    connection.connected = status;
    // the next server connection's CAP ACK and 005 refill them
    if (!status)
      connection.reset_server_state();
    // whichever network it is: the bar's dot and our card's away button
    // cover every connected network
    this.render_user_bar();
    if (this.nick_card?.own)
      this.redraw_own_card(this.nick_card.conn_id);

    for (const id in this.panels) {
      const panel = this.panels[id];
      if (panel.connection == conn_id) {
        panel.set_connected(status, message);
      }
    }
  }

  set_typing(nick, msg) {
    const tag = msg.Tags["+draft/typing"] || msg.Tags["+typing"];

    if (tag == "paused" || tag == "done") {
      this.stop_typing(nick);
      return;
    }

    // unknown typing state
    if (tag != "active") {
      return;
    }

    this.typing.push(nick);

    // remove nick from list after 4 seconds
    setTimeout(() => { this.stop_typing(nick); }, 6000);
  }

  stop_typing(nick) {
    for (let i=0; i < this.typing.length; i++) {
      if (this.typing[i] == nick) {
        this.typing.splice(i, 1);
        return;
      }
    }
  }

  render_typing() {
    const nicks = this.typing.filter(onlyUnique);
    const len = nicks.length;

    if ( len > 2) {
      this.elem.typing.innerText = `${len} people are typing…`;
    } else if ( len > 0 ) {
      this.elem.typing.innerText = "";
      const els = [];
      for (let i=0; i < len; i++) {
        const nick = document.createElement("STRONG")
        nick.innerText = nicks[i];
        els.push(nick);
        if (i + 1 < len) {
          els.push(document.createTextNode(" and "));
        }
      }
      const verb = len > 1 ? 'are' : 'is';
      els.push(document.createTextNode(` ${verb} typing…`));
      for (let i=0; i < els.length; i++) {
        this.elem.typing.appendChild(els[i]);
      }
    } else {
      this.elem.typing.innerText = "";
    }
  }

  clear_typing() {
    this.typing = [];
    this.elem.typing.innerText = "";
  }

  // Shows a connection's new network name on its status panel.
  // An edited connection: its name, and its server, which the edit may have
  // changed (Share link follows it).
  update_connection(id, host, server_host, server_port) {
    const connection = this.connections[id];
    if (!connection)
      return;
    this.rename_connection(id, host);
    if (server_host) {
      connection.server_host = server_host;
      connection.server_port = server_port;
    }
    if (this.focused?.connection == id)
      this.update_shareable(this.focused);
  }

  rename_connection(id, host) {
    const connection = this.connections[id];
    if (!connection)
      return;
    connection.host = host;
    for (const panel of Object.values(this.panels)) {
      if (panel.connection == id && panel.type == "status")
        panel.change_name(host);
    }
    this.update_nav_networks();
  }

  // Each private chat's "@network" in the sidebar (nav.js nav_suffix):
  // shown with two or more networks, after a network is added, removed or
  // renamed.
  update_nav_networks() {
    const count = Object.keys(this.connections).length;
    for (const panel of Object.values(this.panels)) {
      const conn = this.connections[panel.connection];
      if (panel.type == "private" && conn)
        panel.set_nav_suffix(nav_suffix(panel.type, conn.host, count));
    }
  }

  // A connection's state from liercd. It can arrive just before the
  // connection's connection:create (they take different paths), so for an
  // unknown connection it's kept for setup_connection.
  connection_state(id, connected) {
    if (this.connections[id]) {
      this.set_connected(id, connected);
      return;
    }
    if (!this.pending_connected)
      this.pending_connected = {};
    this.pending_connected[id] = connected;
  }

  // We joined channel. A live join (one with a message id, not from the
  // replay) focuses its panel only if the panel is new: a rejoin after a
  // reconnect leaves the focus where it is.
  channel_joined(conn, channel, message) {
    const is_new = !this.panels[App.panel_id(channel, conn)];
    this.add_panel(channel, conn, {focus: is_new && ("Id" in message)});
  }

  // Notes that a live connection event changed id since the stream
  // opened. The stream server builds its snapshot from liercd's statuses,
  // which can take seconds, while live events are sent at once, so the
  // snapshot can be older than them.
  touch_connection(id) {
    if (!this.touched_connections)
      this.touched_connections = new Set();
    this.touched_connections.add(id);
  }

  // Brings the connections in line with list, the snapshot a stream sends
  // when it opens: adds the missing ones, removes ones that are gone (a
  // delete missed while the stream was down), sets each one's state and
  // closes channels it has left.
  // Connections a live event has touched since the stream opened are left
  // as those events made them: they're newer than the snapshot.
  apply_connections(list) {
    const touched = this.touched_connections || new Set();
    const ids = new Set(list.map((c) => c.Id));
    for (const id of Object.keys(this.connections)) {
      if (!ids.has(id) && !touched.has(id))
        this.remove_connection(id);
    }
    for (const c of list) {
      if (touched.has(c.Id))
        continue;
      this.setup_connection(c.Id, c.Name, c.Nick, c.Host, c.Port);
      // the replay after the snapshot sends its caps and 005 again, so
      // ones the server dropped while the stream was down are forgotten
      this.connections[c.Id].reset_server_state();
      this.set_connected(c.Id, !!c.Connected);
      // a registered connection's channels (an older API, or one not
      // registered, sends none): ones not listed were left while away
      if (Array.isArray(c.Channels))
        this.connections[c.Id].keep_channels(c.Channels);
    }
  }

  // Shows or hides the react button in the connection's panels, as its
  // server's caps and ISUPPORT allow.
  update_can_react(conn_id) {
    const connection = this.connections[conn_id];
    if (!connection)
      return;
    const can = connection.can_react();
    const reply = connection.can_reply();
    for (const id in this.panels) {
      if (this.panels[id].connection == conn_id) {
        this.panels[id].set_can_react(can);
        this.panels[id].set_can_reply(reply);
      }
    }
  }

  // Removes a connection and every panel it has.
  remove_connection(conn_id) {
    for (const id in this.panels) {
      if (this.panels[id].connection == conn_id)
        this.remove_panel(id);
    }
    delete this.connections[conn_id];
    this.update_nav_networks();
  }

  // share_link is the panel's join link, or null if it can't have one: not
  // a channel, a network that isn't a preset, or one not known yet.
  share_link(panel) {
    const conn = this.connections[panel?.connection];
    if (panel?.type != "channel" || !conn?.server_host)
      return null;
    return share_url(location.origin, conn.server_host, conn.server_port, panel.name);
  }

  // Share link is only in the menu of a channel that can have a link.
  update_shareable(panel) {
    this.elem.body.toggleAttribute("data-shareable", !!this.share_link(panel));
  }

  setup_connection(id, host, nick, server_host, server_port) {
    if (this.connections[id])
      return;

    // no nick: it's set from the server's own messages (001, NICK), as before
    const connection = new Connection(id, host, undefined, server_host, server_port);
    this.connections[id] = connection;

    const panel = this.add_panel(STATUS, connection.id, {status: true});
    panel.change_name(host);
    this.update_nav_networks();
    panel.update_topic({value: "status."});
    // a state that arrived before the connection did
    if (this.pending_connected && id in this.pending_connected) {
      const connected = this.pending_connected[id];
      delete this.pending_connected[id];
      this.set_connected(id, connected);
    }

    // someone's away, bot or registered flag changed (a WHO reply, an
    // AWAY): the focused channel's nick list, once per frame (a channel's
    // WHO is a reply per member)
    connection.on("presence", (conn, nick) => {
      // ours: our open card's away button and the user bar's dot cover
      // every network
      if (nick == this.connections[conn].nick) {
        if (this.nick_card?.own)
          this.redraw_own_card(this.nick_card.conn_id);
        this.render_user_bar();
      }
      const panel = this.focused;
      if (panel?.type != "channel" || panel.connection != conn || this.presence_redraw)
        return;
      this.presence_redraw = requestAnimationFrame(() => {
        this.presence_redraw = null;
        const focused = this.focused;
        if (focused?.type != "channel")
          return;
        const c = this.connections[focused.connection];
        const channel = c?.channel(focused.name);
        if (channel)
          focused.update_nicks(c.nicks(channel), c);
      });
    });

    // our nick changed: the user bar, and our card if it's open
    connection.on("nick", (conn) => {
      if (this.focused?.connection == conn)
        this.render_user_bar();
      const card = this.nick_card;
      if (card?.own && card.conn_id == conn) {
        card.nick = this.connections[conn].nick;
        this.redraw_own_card(conn);
      }
    });

    connection.on("caps", (conn) => {
      this.update_can_react(conn);
      if (this.focused?.connection == conn)
        this.render_user_bar();
    });

    connection.on("channel:new", (conn, channel, message) => {
      this.channel_joined(conn, channel, message);
    });

    connection.on("private:msg", (conn, nick, message) => {
      const panel = this.add_panel(nick, conn, {focus: false});
      const connection = this.connections[conn];
      const from = message.Prefix.Name != connection.nick;

      panel.update_oldest_message_id(message.Id)

      if (this.is_ignore(panel, message))
        return;

      const el = Render(message);
      panel.append(el);
      panel.resolve_replies([el]);
      if (from)
        this.note_background(panel, true);

      const unfocused = !this.is_focused(panel);
      if (from && (unfocused || !panel.is_scrolled())) {
        this.play_alert()
      }
      if (message.Highlight && unfocused) {
        this.update_highlights(true);
      }
      else if (unfocused) {
        this.elem.title_top.classList.add('unread');
      }
    });

    connection.on("channel:error", (conn, channel, message) => {
      const panel = this.get_panel(channel, conn);
      const html = Render(message);
      panel.append(html);
    });

    connection.on("channel:msg", (conn, channel, message) => {
      const panel = this.get_panel(channel, conn);
      const html = Render(message);

      panel.update_oldest_message_id(message.Id)

      if (this.is_ignore(panel, message))
        return;

      if (html) {
        panel.append(html);
        panel.resolve_replies([html]);
        if (message.Prefix.Name != this.connections[conn].nick)
          this.note_background(panel, message.Highlight);

        if (message.Highlight) {
          if (!this.is_focused(panel) || !panel.is_scrolled()) {
            this.play_alert();
          }
          if (this.focused && this.focused.id != panel.id) {
            this.update_highlights(true);
          }
        }
      }
    });

    connection.on("channel:react", (conn, channel, message) => {
      const panel = this.get_panel(channel, conn);
      panel.handle_reaction(message);
    });

    connection.on("channel:typing", (conn, channel, message) => {
      const panel = this.get_panel(channel, conn);
      if (this.is_focused(panel)) {
        this.set_typing(message.Prefix.Name, message);
      }
    });

    connection.on("private:react", (conn, nick, message) => {
      const panel = this.get_panel(nick, conn);
      panel.handle_reaction(message);
    });

    connection.on("privmsg:typing", (conn, nick, message) => {
      const panel = this.get_panel(nick, conn);
      if (this.is_focused(panel)) {
        this.set_typing(message.Prefix.Name, message);
      }
    });

    connection.on("channel:nicks", (conn, channel, nicks) => {
      const panel = this.get_panel(channel, conn);
      if (panel.focused)
        panel.update_nicks(nicks, this.connections[conn]);
    });

    // a WHOX reply: fills in the open nick card, if it's theirs
    connection.on("whox", (conn, info) => {
      this.fill_nick_card(conn, info);
    });

    // an avatar (or other metadata) changed: redraw the focused channel's
    // nick list if it's on this connection
    connection.on("metadata", (conn, target) => {
      // ours only: others' arrive in bursts (a JOIN's, a SYNC's)
      if (target == this.connections[conn].nick) {
        if (this.focused?.connection == conn)
          this.render_user_bar();
        this.redraw_own_card(conn);
      }
      const panel = this.focused;
      if (panel?.type == "channel" && panel.connection == conn) {
        const c = this.connections[conn];
        const channel = c.channel(panel.name);
        if (channel)
          panel.update_nicks(c.nicks(channel), c);
      }
    });

    connection.on("channel:mode", (conn, channel, mode) => {
      const panel = this.get_panel(channel, conn);
      panel.update_mode(mode);
    });

    connection.on("channel:close", (conn, channel) => {
      this.remove_panel(App.panel_id(channel, conn));
    });

    connection.on("status:raw", (conn, message) => {
      const panel = this.get_panel(STATUS, conn);
      panel.append(Render(message, {raw: true}));
    });

    connection.on("status", (conn, message) => {
      const panel = this.get_panel(STATUS, conn);
      panel.append(Render(message));
    });

    connection.on("connect", (conn, message) => {
      this.touch_connection(conn);
      this.set_connected(conn, true, message.Params[0]);
    });

    connection.on("disconnect", (conn, message) => {
      this.touch_connection(conn);
      this.set_connected(conn, false, message.Params[0]);
    });

    connection.on("channel:topic", (conn, channel, topic) => {
      const panel = this.get_panel(channel, conn);
      panel.update_topic(topic);
    });
  }

  is_focused(panel) {
    return this.window_focused && this.focused?.id == panel.id;
  }

  find_default_panel() {
    const parts = window.location.hash.split("/").slice(1);
    if (parts.length == 2) {
      return App.panel_id(decodeURIComponent(parts[1]), parts[0]);
    }
    else if (this.sorting.length) {
      return this.sorting[0];
    }
    return null;
  }

  async init() {
    this.default_panel = this.find_default_panel();
    const configs = await this.api.get('/connection');

    if (!configs.length)
      this.config_modal();

    configs.forEach((conn) => {
      const conn_id   = conn.Id;
      const host = conn.Config.Alias || conn.Config.Host;
      const nick = conn.Nick;
      this.setup_connection(conn_id, host, nick, conn.Config.Host, conn.Config.Port);
    });

    if (this.stream)
      this.stream.destroy();

    this.connect();
  }

  async add_recent_privates() {
    // rows come oldest first; keep the newest 5, plus any active in the last 3 days
    const privates = await this.api.get("/privates");
    const keep = 5;
    const cutoff = Date.now() - 3 * 24 * 60 * 60 * 1000;
    const recent = privates.filter((priv, i) => {
      if (i >= privates.length - keep)
        return true;
      // postgres timestamp, e.g. "2026-10-29 12:34:56.789"; treat an unparsable one as recent
      const time = Date.parse(String(priv.time).replace(" ", "T"));
      return isNaN(time) || time >= cutoff;
    });
    recent.forEach((priv) => {
      this.add_panel(priv.nick, priv.connection, {
        focus: false,
        dont_save: true
      });
    });
  }

  // Opens the private chats that had a draft before a required-update
  // reload and that the load didn't open by itself (add_recent_privates
  // keeps only recent ones); add_panel puts the draft back.
  restore_private_drafts() {
    for (const [id, draft] of this.drafts) {
      if (draft.type == "private" && draft.name && !this.panels[id]
          && this.connections[draft.connection])
        this.add_panel(draft.name, draft.connection, { focus: false, dont_save: true });
    }
  }

  async connect() {
    const stream = this.api.stream();

    stream.on('message', (e) => {
      const conn_id = e.ConnectionId;
      const message = e.Message;

      if (e.MessageId)
        message.Id =  e.MessageId;
      message.Highlight = e.Highlight;

      if (this.connections[conn_id]) {
        this.connections[conn_id].on_message(message);
      }
    });

    stream.on('create_connection', (e) => {
      const conn_id = e.ConnectionId;
      this.touch_connection(conn_id);
      const message = e.Message;
      const nick    = message.Params[0];
      const host    = message.Params[1];
      this.setup_connection(conn_id, host, nick);
    });

    stream.on('delete_connection', (e) => {
      this.touch_connection(e.ConnectionId);
      this.remove_connection(e.ConnectionId);
    });

    // connection events from the stream server (old servers send the
    // CREATE/DELETE/CONNECT/DISCONNECT above instead)
    stream.on('connections', (list) => this.apply_connections(list));
    stream.on('connection:create', (c) => {
      this.touch_connection(c.Id);
      this.setup_connection(c.Id, c.Name, c.Nick, c.Host, c.Port);
    });
    // an edit keeps the network's panels; only its name changes, and the
    // nick is left to the IRC NICK messages
    stream.on('connection:update', (c) => {
      this.touch_connection(c.Id);
      this.update_connection(c.Id, c.Name, c.Host, c.Port);
    });
    stream.on('connection:delete', (c) => {
      this.touch_connection(c.Id);
      this.remove_connection(c.Id);
    });
    stream.on('connection:connect', (c) => {
      this.touch_connection(c.Id);
      this.connection_state(c.Id, true);
    });
    stream.on('connection:disconnect', (c) => {
      this.touch_connection(c.Id);
      this.connection_state(c.Id, false);
    });

    stream.on('close', (e) => {
      for (const id in this.panels) {
        this.panels[id].set_disabled(true);
      }
      if (this.focused) {
        this.focused.scroll(() => {
          this.elem.body.classList.add('disconnected');
        });
      }
      else {
        this.elem.body.classList.add('disconnected');
      }
    });

    stream.on('reconnect-status', (text) => {
      if (this.focused) {
        this.focused.scroll(() => {
          this.elem.reconnect.textContent = text;
        });
      }
      else {
        this.elem.reconnect.textContent = text;
      }
    });

    // a ping says the server has messages we haven't seen
    stream.on('behind', (last_id) => this.fill_missed(stream, last_id));

    // the stream may have been refused because we're logged out, which
    // ping_server's /auth check finds out, going to the login page
    stream.on('connect-failed', () => this.ping_server());

    stream.on('open', (e) => {
      // a new stream's snapshot is compared with this stream's live events
      this.touched_connections = new Set();
      this.elem.body.classList.remove('disconnected');
      if (stream.last_id !== null) {
        this.fill_missed(stream, stream.last_id);
      }

      for (const id in this.panels) {
        this.panels[id].set_disabled(false);
        if (!this.focused || id != this.focused.id) {
          this.panels[id].clear_lists();
        }
      }
    });

    await this.sync_missed();
    await this.add_recent_privates();
    this.restore_private_drafts();
    this.stream = stream;
    // the channels come back as the stream replays; a draft whose panel
    // hasn't by then is dropped, so it can't turn up in a panel opened
    // later
    setTimeout(() => this.drafts.clear(), 20000);
  }

  get_panel(name, connection) {
    const id = App.panel_id(name, connection);
    return this.panels[id];
  }

  add_private(conn_id, name) {
    const path = `/connection/${conn_id}/nick/${encodeURIComponent(name)}`;
    this.api.post(path);
  }

  close_panel(id) {
    const panel = this.panels[id];
    if (panel.type == "private") {
      const path = `/connection/${panel.connection}/nick/${encodeURIComponent(panel.name)}`;
      this.api.delete(path);
    }
    this.remove_panel(id);
  }

  remove_panel(id) {
    if (!this.panels[id])
      return;

    const focused = id == this.focused.id;
    this.panels[id].remove_elems();
    delete this.panels[id];

    if (focused) {
      if (this.last_panel_id && this.panels[this.last_panel_id])
        this.focus_panel(this.last_panel_id);
      else if (Object.keys(this.panels).length)
        this.focus_panel(Object.keys(this.panels)[0]);
      else
        this.focused = null;
    }

    this.update_favicon();
  }

  // note_background records a message from someone else arriving in the
  // focused panel while the window is in the background; highlight is
  // whether it counts as one (a highlight, or any private message).
  note_background(panel, highlight) {
    if (this.window_focused || this.focused?.id != panel.id)
      return;
    this.background.unread = true;
    if (highlight)
      this.background.highlights++;
    this.update_favicon();
  }

  // the window has focus again: what arrived in the focused panel has been
  // seen
  clear_background() {
    this.background = {unread: false, highlights: 0};
    this.update_favicon();
  }

  update_favicon() {
    const {state, count} = favicon_state(Object.values(this.panels), this.background);
    this.favicon.show(state, count);
    this.app_badge.show(count);
  }

  add_panel(name, connection, opts) {
    if (!opts) opts = {};
    const id = App.panel_id(name, connection);

    if (this.panels[id]) {
      if (opts['focus'] === true)
        this.focus_panel(id);
      return this.panels[id];
    }

    if (!this.connections[connection]) {
      console.log("Connection does not exist", connection);
      throw "Connection does not exist";
    }

    const conn = this.connections[connection];
    const type = opts['status'] ? 'status'
      : conn.is_channel(name)
        ? 'channel' : 'private';

    const panel = new Panel({
      name: name,
      id: id,
      log_url: opts['status'] ? null : `/search/#!/connection/${encodeURIComponent(conn.id)}/channel/${encodeURIComponent(name)}`,
      backlog_url: `/connection/${conn.id}/channel/${encodeURIComponent(name)}/events`,
      path: `${window.location.pathname}#/${conn.id}/${encodeURIComponent(name)}`,
      editable: opts['status'] ? true : false,
      connection: conn.id,
      connected: conn.connected,
      mobile: this.mobile,
      lookup_original: (conn, msgid) => this.lookup_original(conn, msgid),
      type: type,
      network: conn.host,
      nav_suffix: nav_suffix(type, conn.host, Object.keys(this.connections).length),
      get_nick: () => conn.nick,
      on_change: () => this.update_favicon()
    });

    if (this.last_seen[panel.id])
      panel.last_seen = this.last_seen[panel.id];
    const draft = this.drafts.get(panel.id);
    if (draft) {
      panel.elem.input.innerHTML = draft.html;
      // shown when the panel is focused (focus_panel)
      panel.pending_reply = draft.reply || null;
      this.drafts.delete(panel.id);
    }
    panel.update_nav();
    panel.set_can_react(conn.can_react());
    panel.set_can_reply(conn.can_reply());

    if (panel.type == "channel") {
      const channel = conn.channel(panel.name);
      panel.editor.completion.nicks = channel.nicks;
      panel.update_topic({value: "No topic set"});
    }
    else {
      panel.update_topic({value: panel.name});
    }
    if (panel.type == "private" && !opts['dont_save']) {
      this.add_private(connection, panel.name);
    }
    panel.editor.completion.commands = this.commands.completions();

    this.panels[id] = panel;

    if (panel.type == "status")
      this.elem.status.appendChild(panel.elem.nav);
    else if (panel.type == "private")
      this.elem.privates.appendChild(panel.elem.nav);
    else
      this.insert_sorted_nav(panel);


    if (panel.type == "channel")
      this.ignore_events_pref(panel);

    this.collapse_embeds_pref(panel);
    this.collapse_events_pref(panel);
    this.monospace_nicks_pref(panel);
    this.ignore_nicks_pref(panel);
    this.send_typing_pref(panel);

    panel.elem.nav.addEventListener('click', async (e) => {
      e.preventDefault();

      this.elem.flex_wrap.classList.remove("open");

      const id = e.currentTarget.getAttribute('data-panel-id');
      const panel = this.panels[id];

      if (e.target.classList.contains('edit-panel')) {
        try {
          const res = await this.api.get(`/connection/${panel.connection}`);
          this.config_modal(null, res);
        }
        catch (e) {
          alert(e);
        }
      }
      else {
        this.focus_panel(id);
      }
    });

    // force focusing or no focused panel
    if (opts['focus'] === true || !this.focused) {
      this.focus_panel(id);
    }
    // this channel was in the URL on load
    else if (this.default_panel && id == this.default_panel) {
      this.default_panel = null;
      this.default_focused = true;
      this.focus_panel(id);
    }
    // focus the first channel added
    else if (!this.default_focused && panel.type == "channel" && this.channel_panels() == 1) {
      this.focus_panel(id);
    }

    if (!panel.focused && this.missed[panel.id])
      this.apply_missed(panel, this.missed[panel.id]);

    delete this.missed[panel.id];

    return this.panels[id];
  }

  update_highlights(bool) {
    this.highlights.unread = bool;
    this.highlights.update_nav();
    if (bool) {
      this.elem.title_top.classList.add('unread');
    }
    else {
      this.elem.title_top.classList.remove('unread');
    }
  }

  apply_missed(panel, missed) {
    if (this.focused?.id == panel.id) {
      return;
    }

    // the server's counts are of everything unseen, so they replace (not add
    // to) what's been counted here, unless more has been counted since
    const highlights = (panel.type == 'private' ? missed.messages : missed.highlights) || 0;
    panel.highlights = Math.max(panel.highlights, highlights);

    if (missed.messages) {
      panel.unread = true;
      panel.update_nav();
      if (panel.type == 'private') {
        this.elem.title_top.classList.add('unread');
      }
    }
    else if (missed.events) {
      panel.missed = true;
      panel.update_nav();
    }
    if (missed.highlights > 0) {
      panel.highlighted = true;
      this.update_highlights(true);
      panel.update_nav();
    }
    this.update_title();
  }

  // The page title: the focused panel's name. It doesn't change as messages
  // arrive (the favicon shows what's unread), so a pinned tab isn't marked.
  update_title() {
    if (!this.focused) return;
    this.elem.title.textContent = this.focused.name;
  }

  // Shares the channel panel's join link: the share sheet where there is
  // one (phones), otherwise copied, with "Link copied" in the menu for a
  // moment.
  async share_channel(panel) {
    // the item is only shown when there's a link
    const url = this.share_link(panel);
    if (!url)
      return;
    if (navigator.share && this.mobile) {
      try {
        await navigator.share({ title: `Join ${panel.name}`, url });
      }
      catch (e) {} // dismissed
      return;
    }
    const label = document.querySelector('#share-channel .label');
    try {
      await navigator.clipboard.writeText(url);
      label.textContent = "Link copied";
      clearTimeout(this.share_label_timer);
      this.share_label_timer = setTimeout(() => label.textContent = "Share link", 2000);
    }
    catch (e) {
      // no clipboard (plain http, or refused): show it to copy by hand
      prompt("Copy this link:", url);
    }
  }

  async part_channel(name, connection) {
    if (!confirm(`Are you sure you want to leave ${name}?`))
      return;

    const headers = new Headers();
    headers.append('content-type', 'application/irc');

    try {
      await this.api.post(`/connection/${connection}`, {
        body: `PART ${name}`,
        headers: headers
      });
      this.remove_panel(App.panel_id(name, connection));
    }
    catch (e) {
      alert(`Error: ${e}`);
    }
  }

  async delete_connection(connection) {
    if (!confirm("Are you sure you want to remove this connection?"))
      return;
    try {
      await this.api.delete(`/connection/${connection}`);
    }
    catch (e) {
      alert(e);
    }
  }

  channel_panels() {
    let panels = 0
    for (const id in this.panels) {
      if (this.panels[id].type == "channel")
        panels++;
    }
    return panels;
  }

  insert_sorted_nav(panel) {
    if (this.sortable)
      panel.elem.nav.draggable = true;

    const index = this.sorting.indexOf(panel.id);
    if (index == -1) {
      this.elem.channels.appendChild(panel.elem.nav);
      this.save_channel_order();
      return;
    }
    const items = this.elem.channels.childNodes;
    for (let i=0; i < items.length; i++) {
      const id = items[i].getAttribute('data-panel-id');
      if (index < this.sorting.indexOf(id)) {
        this.elem.channels.insertBefore(panel.elem.nav, items[i]);
        return;
      }
    }

    this.elem.channels.appendChild(panel.elem.nav);
  }

  // fetches stream's messages after start, one fill at a time; if the
  // server has moved on meanwhile, fills again
  async fill_missed(stream, start) {
    if (this.filling_missed)
      return;

    // everything up to here exists in /log, or never will (a deleted
    // connection's messages), so we're caught up to it after the fill
    const target = stream.latest_id;
    this.filling_missed = true;
    try {
      const events = await this.api.get(`/log/${start}`);
      for (const e of events) {
        if (!e.MessageId || stream.saw(e.MessageId))
          stream.fire('message', e);
      }
    }
    catch (e) {
      this.reset();
      return;
    }
    finally {
      this.filling_missed = false;
    }

    if (target > stream.last_id)
      stream.last_id = target;
    if (stream.latest_id > stream.last_id)
      this.fill_missed(stream, stream.last_id);
  }

  // only to a channel or a person: a status panel's name is the network's
  // (it would go to a nick of that name, and its 401 has no panel)
  async maybe_send_typing(panel, c) {
    const conn = this.connections[panel.connection];
    if (!conn.caps_enabled["message-tags"] || (panel.type != "channel" && panel.type != "private"))
      return;

    if (!panel.should_send_typing(c))
      return;

    const tag = "@+typing=active"

    try {
      await this.api.post(`/connection/${panel.connection}`, {
        body:  `${tag} TAGMSG ${panel.name}`,
        headers: {
          'content-type': "application/irc",
        }
      });
    }
    catch (e) {
      // typing notifications are sent as you type, so a failure (such
      // as the connection not being set up yet) isn't worth an alert
    }
  }

  async send_stop_typing(panel) {
    const conn = this.connections[panel.connection];
    if (!conn.caps_enabled["message-tags"] || (panel.type != "channel" && panel.type != "private"))
      return;

    const tag = "@+typing=done"

    try {
      await this.api.post(`/connection/${panel.connection}`, {
        body:  `${tag} TAGMSG ${panel.name}`,
        headers: {
          'content-type': "application/irc",
        }
      });
    }
    catch (e) {
      // as for maybe_send_typing: not worth an alert
    }
  }

  async fill_backlog(panel, msgid, focus) {
    if (panel.backlog_empty) return;

    if (panel.connection) {
      const connection = this.connections[panel.connection];
      if (!connection) return;
    }

    // set only once a request is made, and always cleared below,
    // so an early return can't leave check_scroll waiting forever
    this.filling_backlog = true;
    panel.set_loading(true);

    const highlight = panel.id == 'highlights';
    // hidden or collapsed events leave fewer lines to see per row fetched
    const limit = panel.ignore_events || panel.collapse_events ? 150 : 50;
    let url = panel.backlog_url;

    if (msgid)
      url += `/${msgid}`;

    const focus_count = panel.focus_count;

    try {
      const events = await this.api.get(url, { data: { limit: limit } });

      // the panel was switched away from while this was loading, which
      // reset its backlog; applying the response now would leave stale
      // state (backlog_empty, a detached list) for the next focus
      if (!panel.focused || panel.focus_count != focus_count) {
        panel.set_loading(false);
        return;
      }

      if (events.length < limit)
        panel.backlog_empty = true;

      const list = [];
      const reactions = [];
      const is_search = panel.type == "search";

      events.forEach( (e) => {
        const message = e.Message;
        message.Id = e.MessageId;
        message.Highlight = e.Highlight && panel.id != 'highlights';

        panel.update_oldest_message_id(message.Id);

        if (this.is_ignore(panel, message))
          return;

        if (this.is_reaction(message))
          reactions.push(message);
        else {
          const el = Render(message, {
            show_channel: is_search,
            controls: !is_search
          });
          if (el)
            list.push(el);
          if (highlight && el) {
            const panel_id = App.panel_id(message.Params[0], e.ConnectionId);
            el.setAttribute('data-panel-id', panel_id);
            // a reply's original is looked up on its own connection
            el.setAttribute('data-connection-id', e.ConnectionId);
          }
        }
      });

      panel.prepend(list);
      panel.resolve_replies(list);
      panel.reply_backlog_check();

      // with any still waiting from newer pages, oldest first
      panel.reactions.push(...reactions);
      panel.react_backlog_check();
      panel.set_loading(false);
      if (focus) {
        panel.update_seen();
        this.save_seen(panel);
      }
    }
    catch (e) {
      panel.set_loading(false);
      console.log(e);
    }
    finally {
      this.filling_backlog = false;
    }
  }

  is_reaction(message) {
    return message.Command == "TAGMSG"
      && (message.Tags?.["+draft/react"] || message.Tags?.["+draft/unreact"]);
  }

  async send_reaction(panel, id, emoji, remove) {
    if (!panel || !panel.connection || !id || !emoji)
      return;
    if (!this.connections[panel.connection]?.can_react())
      return;

    // +reply only: the reply spec's tag, which halloy and goguma read
    // first (+draft/reply is only read, from older clients)
    const tag = `@+reply=${id};${remove ? "+draft/unreact=" : "+draft/react="}${emoji}`;

    try {
      await this.api.post(`/connection/${panel.connection}`, {
        body:  `${tag} TAGMSG ${panel.name}`,
        headers: {
          'content-type': "application/irc",
        }
      });
    }
    catch (e) {
      alert(`Error: ${e}`);
    }
  }

  prev_panel() {
    const items = this.elem.nav.querySelectorAll("li");
    for (let i=items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item.classList.contains("active") && items[i - 1]) {
        const id = items[i - 1].getAttribute('data-panel-id');
        this.focus_panel(id);
        return;
      }
    }
  }

  prev_unread_panel() {
    const items = this.elem.nav.querySelectorAll("li");
    for (let i=items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item.classList.contains("active")) {
        for (let j=i; j > 0; j--) {
          const item = items[j - 1];
          if (item.classList.contains("unread")) {
            const id = item.getAttribute('data-panel-id');
            this.focus_panel(id);
            return;
          }
        }
        return;
      }
    }
  }

  next_panel() {
    const items = this.elem.nav.querySelectorAll("li");
    for (let i=0; i < items.length; i++) {
      const item = items[i];
      if (item.classList.contains("active") && items[i + 1]) {
        const id = items[i + 1].getAttribute('data-panel-id');
        this.focus_panel(id);
        return;
      }
    }
  }

  next_unread_panel() {
    const items = this.elem.nav.querySelectorAll("li");
    for (let i=0; i < items.length; i++) {
      const item = items[i];
      if (item.classList.contains("active")) {
        for (let j=i; j < items.length; j++) {
          const item = items[j + 1];
          if (item.classList.contains("unread")) {
            const id = item.getAttribute('data-panel-id');
            this.focus_panel(id);
            return;
          }
        }
        return;
      }
    }
  }

  // Opens connection conn_id's conversation name (a notification's): its
  // panel if there is one, else a new private chat. A channel we're not in,
  // or an unknown connection, is ignored.
  open_conversation(conn_id, name) {
    const conn = this.connections[conn_id];
    if (!conn || !name)
      return;
    const id = App.panel_id(name, conn_id);
    if (this.panels[id])
      this.focus_panel(id);
    else if (!conn.is_channel(name))
      this.add_panel(name, conn_id, { focus: true });
  }

  focus_panel(id) {
    close_popover();
    if (this.focused) {
      if (this.focused.id == id)
        return;
      this.last_panel_id = this.focused.id;
    }
    this.cancel_reply();

    if (this.elem.switcher.classList.contains('open')) {
      this.hide_switcher();
    }

    const panel = this.panels[id];

    if (! panel)
      return;

    this.clear_typing();
    this.elem.panel_name.textContent = panel.name;
    this.replace_child("panel", panel.elem.list);
    this.replace_child("input", panel.elem.input);
    this.replace_child("topic", panel.elem.topic);
    this.replace_child("filler", panel.elem.filler);

    this.elem.body.setAttribute("data-panel-type", panel.type);
    this.update_shareable(panel);
    this.replace_child("nicks", panel.elem.nicks);

    if (this.focused) {
      this.focused.unfocus();
      this.save_seen(this.focused);
    }

    //app.scroll_to_nav(panel.elem.nav);

    // The channel sidebar: in the narrow layout (any window under 800px,
    // phone or not) it replaces the messages, so a channel always opens on
    // its messages there and ⋮ still opens it; in a wider window, the
    // channel's saved setting. Applied on every focus, so a window that
    // changes width between switches gets the right one.
    if (panel.type == "channel") {
      if (this.narrow.matches)
        panel.show_nicklist = false;
      else
        this.show_nicklist_pref(panel);
    }

    panel.focus();
    this.focused = panel;
    this.render_user_bar();
    // a reply that was in progress before a required-update reload
    if (panel.pending_reply) {
      this.show_reply(panel, panel.pending_reply);
      panel.pending_reply = null;
    }
    window.history.replaceState({}, "", panel.path);
    this.check_scroll(true);
    this.update_title();

    if (panel.type == "channel") {
      const conn = this.connections[panel.connection];
      panel.update_nicks(
        conn.nicks(conn.channel(panel.name)), conn
      );
    }

    let highlight = false;
    for (id in this.panels) {
      if (this.panels[id].highlighted && id != 'highlights') {
        highlight = true;
        break;
      }
    }
    if (!highlight) {
      this.update_highlights(false);
    }
  }

  replace_child(p, c) {
    p = this.elem[p];
    while (p.firstChild) {
      p.removeChild(p.firstChild);
    }
    p.appendChild(c);
  }

  config_modal(e, connection) {
    if (e) e.preventDefault();

    const vars = {};

    if (connection) {
      const config = connection.Config;
      vars.Host = config.Host;
      vars.Port = config.Port;
      vars.Ssl = config.Ssl;
      vars.Nick = config.Nick;
      vars.User = config.User;
      // the API sends only whether there's a password (an older one sent
      // it); the field starts empty, and stays empty to keep it
      vars.HasPass = config.HasPass ?? !!config.Pass;
      vars.Alias = config.Alias;
      vars.SASL = config.SASL;
      vars.Highlight = config.Highlight.join(", ");

      vars.action = `/connection/${connection.Id}`;
      vars.method = "PUT";
      vars.edit = true;
      vars.subtitle = config.Alias || config.Host;
      // while it's connected the nick is changed with /nick; the field is
      // only for a closed connection, such as one whose nick the server
      // refused
      vars.connected = this.connections[connection.Id]?.connected;
    }
    else {
      vars.Nick = this.user.user;
      vars.User = this.user.user;
      vars.Highlight = this.user.user;

      // the first connection starts on Libera.Chat, in #lierc; after that
      // the form starts empty, on Other
      if (Object.keys(this.connections).length == 0) {
        Object.assign(vars, network_for("irc.libera.chat", 6697));
        vars.Channels = "#lierc";
      }
      vars.networks = NETWORKS;
      vars.network = network_for(vars.Host, vars.Port)?.name ?? "";

      vars.action = "/connection";
      vars.method = "POST";
      vars.edit = false;
    }

    this.elem.flex_wrap.classList.remove('open');

    const dialog = this.new_dialog("connection", vars);

    // Edit: Enter is the browser's, which presses the footer's first submit
    // button, Save, which doesn't reconnect

    // Remove forgets the saved password on the next save (Pass null); a
    // password typed in after it is saved instead
    const pass = dialog.el.querySelector('input[name="Pass"]');
    const pass_remove = dialog.el.querySelector('.pass-remove');
    pass_remove?.addEventListener('click', () => {
      pass.dataset.remove = "1";
      pass.placeholder = "";
      pass.value = "";
      pass_remove.hidden = true;
      pass.focus();
    });

    if (!connection)
      this.bind_network_presets(dialog.el);

    const del = dialog.el.querySelector('.delete-connection');
    if (del && connection) {
      del.addEventListener('click', (e) => {
        e.preventDefault();
        this.delete_connection(connection.Id);
        this.close_dialog();
      });
    }

    dialog.el.addEventListener("submit", async (e) => {
      e.preventDefault();
      const form = e.target;
      // Save saves every field without reconnecting: server changes are
      // used from the next reconnect. Save & Reconnect saves and reconnects.
      const save_only = connection && e.submitter?.name == "save";
      const method = form.getAttribute('method');
      const action = save_only
        ? `${form.getAttribute('action')}/config`
        : form.getAttribute('action');

      const data = {
        Host: form.querySelector('input[name="Host"]').value,
        Port: parseInt(form.querySelector('input[name="Port"]').value),
        Ssl:  form.querySelector('input[name="Ssl"]').checked,
        SASL:  form.querySelector('input[name="SASL"]').checked,
        // a new connection's form has Nick, and so does a closed one's,
        // where Save & Reconnect with a changed nick reconnects with it
        // (how a nick the server refuses gets fixed); otherwise the API
        // keeps the saved nick, which /nick changes
        Nick: form.querySelector('input[name="Nick"]')?.value,
        User: form.querySelector('input[name="User"]').value,
        Pass: pass_value(form),
        Alias: form.querySelector('input[name="Alias"]').value,
        // only a new connection's form has Channels: after that, joining
        // and leaving channels changes them
        Channels: form.querySelector('input[name="Channels"]')?.value.split(/\s*,\s*/) ?? [],
        Highlight: form.querySelector('input[name="Highlight"]').value.split(/\s*,\s*/),
      };

      try {
        await this.api.request(method, action, {
          body: JSON.stringify(data)
        });
        // without a reconnect (Save) no create_connection event renames the
        // status panel, so rename it here: to the host if the alias was
        // cleared
        if (connection)
          this.rename_connection(connection.Id, data.Alias.trim() || data.Host.trim());
        this.close_dialog();
      }
      catch (e) {
        // the API's message names the field to fix; the dialog stays open
        const prefix = "API Error: ";
        alert(typeof e == "string" && e.startsWith(prefix)
          ? e.slice(prefix.length)
          : "Couldn't save the connection");
      }
    });
  }

  // The time-format pref, "12h" or "24h" (anything else, and the default):
  // how times are written from now on, and every one already shown,
  // focused panel or not.
  apply_time_format(value) {
    set_hour12(value == "12h");
    // the time column's width (lierc.css --time-width) follows the format
    document.body.classList.toggle("time-12h", value == "12h");
    const lists = [document, ...Object.values(this.panels).map((p) => p.elem.list)];
    for (const list of lists)
      list.querySelectorAll('time[data-time]').forEach(rewrite_time);
  }

  // The Settings dialog: email and push notifications, theme, text size
  // and time format, each applied as soon as it's changed.
  show_settings() {
    // not before the account's prefs (and push) are known: it would show,
    // and could save, made-up values
    if (!this.prefs_loaded || !this.notify)
      return;
    const labels = {
      "default": "Default", "solarized": "Solarized", "solarized-dark": "Solarized Dark",
      "slack": "Slack", "slack-dark": "Slack Dark", "catppuccin-latte": "Catppuccin Latte",
      "catppuccin-frappe": "Catppuccin Frappé", "catppuccin-macchiato": "Catppuccin Macchiato",
      "catppuccin-mocha": "Catppuccin Mocha",
    };
    const dialog = this.new_dialog("settings", {
      email: this.prefs['email'] === true,
      themes: ["default", ...themes].map((t) => ({ value: t, label: labels[t] ?? t })),
      theme: this.theme || "default",
      scales: TEXT_SCALES.map((s) => ({ value: String(s), label: `${Math.round(s * 100)}%` })),
      scale: String(saved_text_scale()),
      time_format: hour12() ? "12h" : "24h",
      // minutes without a browser open before away (lierc-api); 5 unset
      away_options: [[0, "Off"], [5, "After 5 minutes"], [15, "After 15 minutes"],
        [30, "After 30 minutes"], [60, "After 1 hour"]].map(([value, label]) => ({ value, label })),
      auto_away: Number(this.prefs['auto-away'] ?? 5),
    });
    const el = dialog.el;
    const field = (name) => el.querySelector(`[name="${name}"]`);

    field("email").addEventListener('change', (e) => {
      this.update_pref("email", e.target.checked);
    });
    field("theme").addEventListener('change', (e) => this.set_theme(e.target.value));
    field("text-scale").addEventListener('change', (e) => apply_text_scale(Number(e.target.value)));
    field("auto-away").addEventListener('change', (e) => {
      this.update_pref("auto-away", Number(e.target.value));
    });
    field("time-format").addEventListener('change', (e) => {
      this.apply_time_format(e.target.value);
      this.update_pref("time-format", e.target.value);
    });

    // push follows the browser's state, live while the dialog is open
    const push = field("push");
    const reason = el.querySelector('.push-reason');
    const reasons = {
      checking: "Checking…",
      unsupported: "Not supported in this browser",
      blocked: "Blocked in this browser's settings",
    };
    const show_push = () => {
      const state = this.notify.state;
      push.checked = state == "on";
      push.disabled = state in reasons;
      reason.textContent = reasons[state] ?? "";
    };
    show_push();
    this.notify.addEventListener('change', show_push);
    dialog.on_close = () => this.notify.removeEventListener('change', show_push);
    push.addEventListener('change', () => {
      // shown as it was until the browser answers
      push.checked = !push.checked;
      push.disabled = true;
      if (this.notify.subscribed)
        this.notify.unsubscribe().finally(show_push);
      else
        this.notify.subscribe().finally(show_push);
    });
  }

  // Opens the card for nick (on the focused panel's connection) beside
  // anchor; prefix is the chat line's, for someone the connection no
  // longer knows. Its box sends them a private message.
  // opts.side is where it goes (popover.js place); opts.fill makes it as
  // wide as the anchor (the user bar's).
  open_nick_card(anchor, nick, prefix, opts = {}) {
    const panel = this.focused;
    const conn = panel && this.connections[panel.connection];
    if (!conn)
      return;
    // a new card starts without the last away click's error
    this.away_error = "";
    const card = this.build_nick_card(conn, panel.name, nick, prefix);
    // the popover's 1px border on each side, so the whole of it is the
    // anchor's width
    const width = opts.fill ? `${anchor.getBoundingClientRect().width - 2}px` : "";
    card.style.width = width;
    const popover = open_popover(anchor, card, { class: "nick-card-popover", side: opts.side });
    if (!popover)
      return;
    this.nick_card = {
      conn_id: conn.id, nick, el: card, popover, panel_name: panel.name,
      own: nick.toLowerCase() == conn.nick?.toLowerCase(),
      width,
    };
    // ask the server for their account and away; the reply
    // fills the card in (fill_nick_card). A failed send leaves it as is.
    if (conn.isupport.WHOX)
      this.api.send_line(conn.id, whox_query(nick)).catch(() => {});
    // not on touch, where the keyboard would cover the card
    const input = card.querySelector('.nick-card-send input');
    if (input && !this.touchstart)
      input.focus();
  }

  // A nick card element for nick on conn, seen from the panel named
  // panel_name, wired up: someone else's box sends them a private
  // message; our own (when the server takes metadata) edits our profile.
  build_nick_card(conn, panel_name, nick, prefix) {
    const vars = nick_card_vars(conn, panel_name, nick, prefix);
    vars.own = nick.toLowerCase() == conn.nick?.toLowerCase();
    if (vars.own) {
      const conns = Object.values(this.connections);
      vars.own_away = is_away(conns);
      vars.can_away = !this.away_sending && conns.some((c) => c.connected);
      vars.away_error = this.away_error;
      // the avatar's dot: away on any network, as the button has it
      vars.presence = !conn.connected ? "" : vars.own_away ? "away" : "active";
    }
    if (vars.own && conn.connected && conn.caps_enabled["draft/metadata-2"]) {
      const profile = profile_vars(conn);
      vars.edit = true;
      vars.fields = profile.fields;
      vars.has_avatar = profile.has_avatar;
      vars.color_value = profile.fields.find((f) => f.key == "color").value;
    }
    const wrap = document.createElement('DIV');
    wrap.innerHTML = Template("nick_card", vars);
    const card = wrap.firstElementChild;

    if (vars.own)
      this.bind_away_button(card, !vars.own_away);
    if (vars.edit) {
      bind_profile(card, {
        conn,
        send_line: (id, line) => this.api.send_line(id, line),
        upload: upload_image,
        render: (force) => this.redraw_own_card(conn.id, force),
        current: () => this.nick_card?.el,
      });
      return card;
    }
    const form = card.querySelector('.nick-card-send');
    if (!form)
      return card;
    const input = form.querySelector('input');
    const error = form.querySelector('.nick-card-error');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = input.value;
      if (!text.trim() || input.disabled)
        return;
      input.disabled = true;
      error.textContent = "";
      const failed = await this.send_from_card(conn.id, nick, text);
      if (failed) {
        input.disabled = false;
        error.textContent = failed;
        input.focus();
      }
    });
    // the box's keys are its own: the app's keydown handler would take
    // Enter for the main input (and other keys for shortcuts)
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      // Enter confirming an IME's composition isn't a send
      if (e.key == "Enter" && !e.isComposing) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
    return card;
  }

  // Draws the user bar at the bottom of the left panel for the focused
  // panel's connection (channel, private or status panel); empty for a
  // panel without one (Highlights). A click opens our own card.
  render_user_bar() {
    const el = this.elem.user_bar;
    const panel = this.focused;
    const conn = panel?.connection && this.connections[panel.connection];
    // no nick before the connection first registers
    if (!conn?.nick) {
      el.replaceChildren();
      return;
    }
    const v = profile_vars(conn);
    const status = v.fields.find((f) => f.key == "status").value;
    v.status_text = !v.connected ? "Not connected"
      : !v.supported ? ""
      : status || "Set a status";
    v.status_muted = !v.connected || !status;
    // the dot: away on any network, as our card's button has it
    v.presence = !v.connected ? "" : is_away(Object.values(this.connections)) ? "away" : "active";
    el.innerHTML = Template("user_bar", v);
    const bar = el.firstElementChild;
    // anchored to #user-bar, which stays: the bar inside it is redrawn
    // with every change, which would leave the card placed by nothing
    const open = () => this.open_nick_card(el, conn.nick, null, { side: "above", fill: true });
    bar.addEventListener("click", open);
    bar.addEventListener("keydown", (e) => {
      if (e.key == "Enter")
        open();
    });
    this.align_user_bar();
  }

  // Pads the user bar so its top edge is the input area's (#foot's) and its
  // avatar's vertical centre the input box's: their heights come from font
  // metrics, which differ by browser and text size. Measured only with the
  // input empty, so a message of several lines doesn't move it; not in the
  // narrow layout, where the left panel covers the input.
  align_user_bar() {
    const bar = this.elem.user_bar;
    const foot = document.getElementById('foot');
    const box = document.getElementById('input-box');
    const avatar = bar.querySelector('.user-bar-avatar');
    if (this.narrow.matches || !box?.offsetHeight || !avatar) {
      bar.style.removeProperty('--user-bar-pad-top');
      bar.style.removeProperty('--user-bar-pad-bottom');
      return;
    }
    if (this.focused?.elem.input?.textContent.trim())
      return;
    // the avatar is centred in its row, which the nick and status can make
    // taller than it
    const row = Math.max(avatar.offsetHeight, bar.querySelector('.user-bar-text').offsetHeight);
    const f = foot.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    const bottom = bar.getBoundingClientRect().bottom;
    const border = parseFloat(getComputedStyle(bar).borderTopWidth) || 0;
    const pad_bottom = Math.max(0, bottom - (b.top + b.height / 2) - row / 2);
    const pad_top = Math.max(0, bottom - f.top - border - row - pad_bottom);
    bar.style.setProperty('--user-bar-pad-top', `${pad_top}px`);
    bar.style.setProperty('--user-bar-pad-bottom', `${pad_bottom}px`);
  }

  // Redraws our own card, if it's open on connection conn_id (our metadata
  // changed), keeping its WHOX rows; not while a field is being edited,
  // unless force.
  redraw_own_card(conn_id, force = false) {
    const card = this.nick_card;
    if (!card?.own || card.conn_id != conn_id || !card.el.isConnected)
      return;
    if (!force && card.el.contains(document.activeElement) && document.activeElement.tagName == "INPUT")
      return;
    const conn = this.connections[conn_id];
    const el = this.build_nick_card(conn, card.panel_name, card.nick, null);
    el.style.width = card.width;
    card.el.replaceWith(el);
    card.el = el;
    // the reply from when it opened: its account and user@host
    if (card.whox)
      this.fill_nick_card(conn_id, card.whox);
    card.popover.position();
  }

  // Wires our own card's away button: away (true) sends AWAY on every
  // connected network where we're here, else a bare AWAY where we're away
  // (profile.js away_lines). Disabled while sending, through the redraws
  // the first confirmations cause (away_sending); one network's failure
  // doesn't stop the others, and the first shows under the button
  // (away_error), through redraws too. The button's label follows the
  // server: our card redraws on 305/306.
  bind_away_button(card, away) {
    const button = card.querySelector('.nick-card-away-button');
    if (!button)
      return;
    button.addEventListener('click', async () => {
      if (this.away_sending)
        return;
      this.away_sending = true;
      this.away_error = "";
      button.disabled = true;
      card.querySelector('.nick-card-away-error').textContent = "";
      let failed = "";
      for (const { id, line } of away_lines(Object.values(this.connections), away)) {
        let res;
        try {
          res = await this.api.send_line(id, line);
        }
        catch (e) {
          failed ||= "Couldn't reach the server";
          continue;
        }
        if (!res.ok)
          failed ||= res.status == 409
            ? "Not connected to the server"
            : res.error || `Couldn't set ${away ? "away" : "back"} (${res.status})`;
      }
      this.away_sending = false;
      this.away_error = failed;
      // the card on the page now (a confirmation may have redrawn it),
      // updated in place: a redraw would wait while a field is being edited
      const el = this.nick_card?.own && this.nick_card.el;
      const now = el?.querySelector('.nick-card-away-button');
      if (now) {
        now.disabled = !Object.values(this.connections).some((c) => c.connected);
        el.querySelector('.nick-card-away-error').textContent = failed;
      }
    });
  }

  // Fills in the open nick card from info, a WHOX reply (nick-card.js
  // parse_whox) on connection conn_id, when the card is still open and
  // is for that nick there.
  fill_nick_card(conn_id, info) {
    const card = this.nick_card;
    if (!card || card.conn_id != conn_id || !card.el.isConnected
        || card.nick.toLowerCase() != info.nick.toLowerCase())
      return;
    card.whox = info;
    // someone else's dot, now that we know (ours follows every network)
    if (!card.own) {
      card.el.querySelector('.nick-card-presence')?.remove();
      card.el.querySelector('.nick-card-avatar-wrap')
        .insertAdjacentHTML('beforeend', Template("nick_card_presence", { presence: info.away ? "away" : "active" }));
    }
    // user@host is the nick's tooltip
    card.el.querySelector('.nick-card-name > span').title = `${info.user}@${info.host}`;
    // logged in to an account: a verified icon after the nick when it's the
    // account (its name in the tooltip), else the account's name under it
    card.el.querySelectorAll('.nick-card-verified, .nick-card-account').forEach((e) => e.remove());
    const mark = account_mark(info.nick, info.account);
    const after = card.el.querySelector('.nick-card-name > span');
    if (mark.verified) {
      const icon = document.createElement('SPAN');
      icon.className = "nick-card-verified fa-solid fa-circle-check";
      icon.title = `Logged in as ${info.account}`;
      icon.setAttribute('role', 'img');
      icon.setAttribute('aria-label', icon.title);
      after.after(icon);
    }
    else if (mark.label) {
      const label = document.createElement('DIV');
      label.className = "nick-card-account";
      label.textContent = mark.label;
      card.el.querySelector('.nick-card-name').after(label);
    }
    card.popover.position();
  }

  // Sends text to nick on connection conn_id, from the nick card, then
  // switches to the private chat with them: "" when sent, else why not.
  async send_from_card(conn_id, nick, text) {
    const conn = this.connections[conn_id];
    let lines;
    try {
      lines = privmsg_lines(nick, text, conn.nick);
    }
    catch (e) {
      return e.message;
    }
    for (const line of lines) {
      let res;
      try {
        res = await this.api.send_line(conn_id, line);
      }
      catch (e) {
        return "Couldn't reach the server";
      }
      if (!res.ok)
        return res.status == 409
          ? "Not connected to the server"
          : res.error || `Couldn't send the message (${res.status})`;
    }
    this.add_panel(nick, conn_id, { focus: true });
    close_popover();
    return "";
  }

  // The Add a connection dialog's Network menu: picking a network fills in
  // its server, TLS and alias (and channels, for one that has a default,
  // unless some were typed); changing the server by hand moves the menu to
  // whichever network it now is, or Other.
  bind_network_presets(el) {
    const select = el.querySelector('select[name="network"]');
    if (!select)
      return;
    const field = (name) => el.querySelector(`input[name="${name}"]`);
    let filled_channels = field("Channels").value;

    select.addEventListener("change", () => {
      const network = NETWORKS.find((n) => n.name == select.value);
      if (!network) {
        field("Host").focus();
        return;
      }
      field("Host").value = network.Host;
      field("Port").value = network.Port;
      field("Ssl").checked = network.Ssl;
      field("Alias").value = network.Alias;
      // channels typed by hand are kept; ones a preset filled are replaced
      const channels = field("Channels");
      if (channels.value == filled_channels) {
        channels.value = network.Channels ?? "";
        filled_channels = channels.value;
      }
    });

    for (const name of ["Host", "Port"]) {
      field(name).addEventListener("input", () => {
        select.value = network_for(field("Host").value, field("Port").value)?.name ?? "";
      });
    }
  }

  // Shows "Jump to bottom" over the bottom of the messages while the
  // focused panel is scrolled up more than a screen, with how many new
  // messages arrived meanwhile (panel.new_below); at the bottom it's hidden
  // and the count starts again.
  update_jump() {
    const panel = this.focused;
    const button = this.elem.jump_bottom;
    const scroller = this.elem.scroll;
    if (!panel || !button)
      return;
    const below = panel.scroll_bottom();
    if (below < 5)
      panel.new_below = 0;
    const show = below > scroller.clientHeight && !this.overlayed();
    if (show) {
      const n = panel.new_below || 0;
      const text = n ? `${n} new message${n == 1 ? "" : "s"} ↓` : "Jump to bottom ↓";
      if (button.textContent != text)
        button.textContent = text;
    }
    if (button.hidden == show)
      button.hidden = !show;
  }

  jump_to_bottom() {
    const scroller = this.elem.scroll;
    if (this.focused)
      this.focused.new_below = 0;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
    this.focus_input();
  }

  check_scroll(focus) {
    if (this.filling_backlog
      || !this.focused
      || this.focused.backlog_empty
      || this.overlayed()
      || this.elem.flex_wrap.classList.contains('open')
      || getComputedStyle(this.elem.scroll).display == "none")
    {
      return;
    }

    if (this.elem.scroll.scrollTop <= 1) {
      this.fill_backlog(
        this.focused, this.focused.oldest_message_id, focus
      );
    }
  }

  // The Logins dialog: this account's logins, and a Log out for each one
  // but this browser's.
  async show_logins() {
    let logins = [], error = null;
    try {
      const now = new Date();
      logins = (await this.api.request("GET", "/logins")).map((l) => ({
        id: l.id,
        current: l.current,
        name: describe_agent(l.user_agent),
        meta: [l.ip, active_text(new Date(l.last_used), l.current, now, l.connected), "signed in " + signed_in_text(new Date(l.created), now)]
          .filter(Boolean).join(" · "),
      }));
      // this browser first: its last_used is only refreshed hourly, so the
      // API's most-recent-first order can put it anywhere
      logins.sort((a, b) => b.current - a.current);
    }
    catch (e) {
      error = "Couldn't load your logins — try again.";
    }
    const dialog = this.new_dialog("logins", { logins, error });
    const message = dialog.el.querySelector(".logins-error");
    dialog.el.addEventListener("click", async (e) => {
      const button = e.target.closest("button.end-login");
      if (!button)
        return;
      e.preventDefault();
      const row = button.closest("li.login");
      button.disabled = true;
      try {
        await this.api.request("DELETE", `/login/${encodeURIComponent(row.dataset.id)}`);
        row.remove();
        message.hidden = true;
      }
      catch (err) {
        // ended elsewhere since the dialog opened: there's nothing to retry
        if (String(err).includes("no such login")) {
          row.remove();
          message.textContent = "That login had already ended.";
        }
        else {
          message.textContent = "Couldn't log out that login — try again.";
          button.disabled = false;
        }
        message.hidden = false;
      }
    });
  }

  // A new major release: a popover that can't be dismissed counts down
  // from ms and then reloads, or reloads at once on Reload now. The
  // countdown is by the clock, so a hidden tab whose timers are slowed
  // still reloads once it's over, and it belongs to the app, not the
  // popover: a dialog opened over it doesn't stop the reload.
  show_required_update(ms = REQUIRED_UPDATE_MS) {
    if (this.required_update_timer)
      return;
    const ends = Date.now() + ms;
    const left = () => Math.max(0, ends - Date.now());
    const mmss = (t) => {
      const s = Math.ceil(t / 1000);
      return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    };
    const dialog = this.new_dialog("required_update", { time: mmss(left()) }, { dismissable: false });
    this.required_update_dialog = dialog;
    dialog.el.querySelector(".reload-now").addEventListener("click", () => this.reload_for_update());
    const time = dialog.el.querySelector(".required-update-time");
    this.required_update_timer = setInterval(() => {
      const t = left();
      time.textContent = mmss(t);
      if (t <= 0)
        this.reload_for_update();
    }, 1000);
  }

  // Reloads for a required update, once, keeping every panel's unsent
  // input for the next load (drafts.js).
  reload_for_update() {
    if (this.reloading_for_update)
      return;
    this.reloading_for_update = true;
    clearInterval(this.required_update_timer);
    const storage = session_storage();
    if (storage)
      save_drafts(storage, Object.values(this.panels), this.replying);
    window.location.reload();
  }

  // An update is ready: the title's wave becomes a green arrow (a sign
  // only), and the menu gains a first item that refreshes the page.
  show_update() {
    const wave = document.getElementById('title-wave');
    if (wave) {
      const icon = document.createElement('span');
      icon.id = 'update-available';
      icon.className = 'fa-solid fa-circle-arrow-down';
      icon.title = 'Update available';
      wave.replaceWith(icon);
    }
    const menu = document.getElementById('global-controls');
    if (menu && !document.getElementById('update-reload')) {
      const item = document.createElement('li');
      item.id = 'update-reload';
      const link = document.createElement('a');
      // an href, unlike the other items, so the keyboard reaches it as it
      // reached the old clickable icon
      link.href = '#';
      const arrow = document.createElement('span');
      arrow.className = 'fa-solid fa-circle-arrow-down';
      link.append(arrow, ' Update available — click to refresh');
      const refresh = (e) => {
        e.preventDefault();
        window.location.reload();
      };
      link.addEventListener('click', refresh);
      // the app's own key handling takes Enter before it becomes a click
      link.addEventListener('keydown', (e) => {
        if (e.key == 'Enter' || e.key == ' ')
          refresh(e);
      });
      item.append(link);
      menu.prepend(item);
    }
  }

  async ping_server() {
    const res = await this.api.auth();

    if (res.status == 200)
      return;

    // logged out (the session expired, or the user logged out elsewhere):
    // show the login page. Only the API's own 401 counts; anything else
    // (a 502 while it restarts, a proxy's error) may pass.
    if (await is_auth_failure(res)) {
      window.location = "/login/";
      return;
    }

    console.log(res.status);

    // ping failed, force a reconnect of stream...
    if (res.status == 0) {
      if (this.stream)
        this.stream.close();
      return;
    }

    // The API's error bodies are JSON; nginx's (a 502 while the API is
    // down or restarting) are HTML.
    const type = res.headers.get('Content-Type');
    if (!type?.match(/^application\/javascript/)) {
      console.log(await res.text());
      return;
    }

    const data = await res.json();
    if (data["error"]) {
      console.log(data["error"]);
    }
  }

  async get_prefs() {
    const data = await this.api.get("/preference");
    const prefs = {};
    for (let i=0; i < data.length; i++) {
      try {
        prefs[data[i].name] = JSON.parse(data[i].value);
      }
      catch(e) {
        console.log("Unable to parse JSON: ", data[i].value);
      }
    }
    return prefs;
  }

  get_pref(name) {
    return this.prefs[name];
  }

  show_nicklist_pref(panel) {
    const value = this.get_pref(`${panel.id}-show-nicklist`);
    if (value != undefined)
      panel.set_show_nicklist(value);
  }

  send_typing_pref(panel) {
    const value = this.get_pref(`${panel.id}-send-typing`);
    if (value !== undefined)
      panel.set_send_typing(value);
  }

  ignore_events_pref(panel) {
    const value = this.get_pref(`${panel.id}-ignore-events`);
    if (value !== undefined)
      panel.set_ignore_events(value);
  }

  // unset (or null) keeps the default: on
  collapse_events_pref(panel) {
    const value = this.get_pref(`${panel.id}-collapse-events`);
    if (value !== undefined && value !== null)
      panel.set_collapse_events(value);
  }

  collapse_embeds_pref(panel) {
    const value = this.get_pref(`${panel.id}-collapse-embeds`);
    if (value !== undefined)
      panel.set_collapse_embeds(value);
  }

  monospace_nicks_pref(panel) {
    const value = this.get_pref(`${panel.id}-monospace-nicks`);
    if (value !== undefined)
      panel.monospace_nicks = value;
  }

  add_monospace_nick(panel, nick) {
    panel.add_monospace_nick(nick);
    this.update_pref(`${panel.id}-monospace-nicks`, panel.monospace_nicks);
  }

  remove_monospace_nick(panel, nick) {
    panel.remove_monospace_nick(nick);
    this.update_pref(`${panel.id}-monospace-nicks`, panel.monospace_nicks);
  }

  ignore_nicks_pref(panel) {
    const value = this.get_pref(`${panel.id}-ignore-nicks`);
    if (value !== undefined)
      panel.ignore_nicks = value;
  }

  ignores(panel) {
    return panel.ignore_nicks;
  }

  is_ignore(panel, message) {
    if (message.Command != "PRIVMSG")
      return false;

    const nick = message.Prefix.Name;
    if (panel.ignore_nicks.indexOf(nick) != -1) {
      return true;
    }

    return false;
  }

  add_ignore(panel, nick) {
    panel.add_ignore(nick);
    this.update_pref(`${panel.id}-ignore-nicks`, panel.ignore_nicks);
  }

  remove_ignore(panel, nick) {
    panel.remove_ignore(nick);
    this.update_pref(`${panel.id}-ignore-nicks`, panel.ignore_nicks);
  }

  update_pref(name, value) {
    this.prefs[name] = value;
    this.api.post(`/preference/${encodeURIComponent(name)}`, {
      body: JSON.stringify(value),
    });
  }

  // never rejects: startup carries on without seen state if this fails
  async load_seen() {
    try {
      const res = await this.api.get("/seen");
      for (const i in res) {
        const id = App.panel_id(res[i]["channel"], res[i]["connection"]);
        this.last_seen[id] = res[i]["message_id"];
      }
    }
    catch (e) {
    }
  }

  save_seen(panel, force) {
    if (panel.type == "search")
      return;

    const diffs = 0;
    const id = panel.id;
    const last_seen = panel.last_seen;
    const send = last_seen && last_seen != this.last_seen[id];

    if (send || force) {
      const parts = [
        "connection", panel.connection,
        "channel", encodeURIComponent(panel.channel), "seen"
      ];

      this.api.post(`/${parts.join("/")}`, {
        body: `${last_seen}`
      });

      this.last_seen[id] = last_seen;
    }
  }

  async sync_missed() {
    if (this.focused) {
      this.focused.update_seen();
      if (this.focused.last_seen)
        this.last_seen[this.focused.id] = this.focused.last_seen;
    }

    const res = await this.api.get("/missed", { data: this.last_seen });
    this.missed = {};
    for (const connection in res) {
      for (const channel in res[connection]) {
        const id = App.panel_id(channel, connection);
        if (this.panels[id]) {
          this.apply_missed(this.panels[id], res[connection][channel]);
        }
        else {
          this.missed[id] = res[connection][channel];
        }
      }
    }
  }

  async search_panel(panel, text) {
    const parts = [ "connection", panel.connection
      , "channel", encodeURIComponent(panel.name), "last" ];

    const messages = await this.api.get(`/${parts.join("/")}`, {
      data: { query: text, limit: 10 }
    });

    if (messages.length > 0) {
      panel.scroll(() => {
        const line = document.createElement('DIV');
        line.classList.add('search-start');
        panel.elem.list.appendChild(line);
      });
    }

    for (let i=messages.length - 1; i >= 0; i--) {
      const msg = messages[i].Message;
      msg.Search = true;
      panel.append(Render(msg), {skip_date: true});
    }
  }

  focus_input(force) {
    if (force) {
      this.focused.elem.input.focus();
      return;
    }

    if (this.mobile)
      return;
    if (!this.focused)
      return;
    if (this.overlayed())
      return;
    this.focused.elem.input.focus();
  }

  hide_switcher() {
    this.elem.switcher.classList.remove('open');
    this.elem.nav.classList.remove('filtering');
    this.elem.nav.querySelectorAll('li').forEach((li) => {
      li.classList.remove('match', 'selected', 'candidate');
    });
  }

  toggle_switcher() {
    this.elem.switcher.querySelector('input').value = '';
    if (this.elem.switcher.classList.contains('open')) {
      this.hide_switcher();
    }
    else {
      this.elem.switcher.classList.add('open');
      this.elem.nav.classList.add('filtering');
      this.elem.nav.querySelectorAll('#meta-channels li[data-name], #channels li[data-name], #privates li[data-name]').forEach((li) => {
        li.classList.add('candidate');
        if (li.classList.contains("unread"))
          li.classList.add("match");
      });
      let matches = this.elem.nav.querySelectorAll('li[data-name].candidate.match');
      if (!matches.length)
        matches = this.elem.nav.querySelectorAll('li[data-name].candidate');
      if (matches.length) {
        matches[0].classList.add('selected');
      }
      this.elem.switcher.querySelector('input').focus();
    }
  }

  make_sortable(list, on_sort) {
    let dragging = null;
    let orig_next = null;

    list.addEventListener("dragstart", (e) => {
      const li = e.target.closest("li");
      if (!li || !li.draggable || li.parentNode != list)
        return;
      dragging = li;
      orig_next = li.nextSibling;
      e.dataTransfer.effectAllowed = "move";
      // firefox won't start a drag without data
      e.dataTransfer.setData("text/plain", li.getAttribute("data-panel-id"));
      li.classList.add("dragging");
    });

    list.addEventListener("dragover", (e) => {
      if (!dragging)
        return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";

      const over = e.target.closest("li");
      if (!over || over == dragging || over.parentNode != list)
        return;

      const rect = over.getBoundingClientRect();
      const after = e.clientY > rect.top + rect.height / 2;
      list.insertBefore(dragging, after ? over.nextSibling : over);
    });

    list.addEventListener("drop", (e) => {
      if (dragging)
        e.preventDefault();
    });

    list.addEventListener("dragend", (e) => {
      if (!dragging)
        return;
      const li = dragging;
      dragging = null;
      li.classList.remove("dragging");

      // drag was cancelled, put it back
      if (e.dataTransfer.dropEffect == "none") {
        list.insertBefore(li, orig_next);
        return;
      }

      if (li.nextSibling != orig_next)
        on_sort();
    });
  }

  save_channel_order() {
    const order = Array.from(
      this.elem.channels.querySelectorAll('li'),
      (li) => li.getAttribute('data-panel-id')
    );

    this.sorting = order;
    this.update_pref("sorting", order);
  }

  // whether a dialog (a modal) is open
  overlayed() {
    return modal_open();
  }

  // Closes the open dialog, but not the required-update popover: a save
  // or join that was in flight when it opened closes "its" dialog with
  // this when it finishes.
  close_dialog() {
    if (this.dialog && this.dialog == this.required_update_dialog)
      return;
    close_modal();
  }

  open_log(panel) {
    const url = `/search/#!/`
      + `/connection/${encodeURIComponent(panel.connection)}/channel/${encodeURIComponent(panel.channel)}`;
    window.open(url);
  }

  // Opens template name as a dialog (popover.js open_modal): {el (the
  // <dialog>), close()}, kept as this.dialog while it's open; closing it
  // runs its on_close, if a caller set one, and puts the focus back in
  // the chat input.
  // opts.dismissable false: Escape and the backdrop don't close it
  new_dialog(name, vars, opts = {}) {
    this.elem.flex_wrap.classList.remove('open');
    const wrap = document.createElement('DIV');
    wrap.innerHTML = Template(name, vars);
    const dialog = open_modal(wrap.firstElementChild, {
      class: `modal-${name.replace(/_/g, "-")}`,
      label: name == "image_popup" ? "Image" : undefined,
      dismissable: opts.dismissable,
      on_close: () => {
        dialog.on_close?.();
        if (this.dialog != dialog)
          return;
        this.dialog = null;
        this.focus_input();
      },
    });
    this.dialog = dialog;
    const input = dialog.el.querySelector('input[type=text]');
    if (!this.mobile && input) {
      input.focus();
      input.select();
    }
    return dialog;
  }

  setup_highlights() {
    if (this.panels['highlights']) {
      this.remove_panel('highlights');
    }

    this.highlights = new Panel({
      name: "Highlights",
      id: "highlights",
      editable: false,
      backlog_url: "/highlight",
      path: `${window.location.pathname}#/highlights`,
      mobile: this.mobile,
      lookup_original: (conn, msgid) => this.lookup_original(conn, msgid),
      connected: true,
      type: "search"
    });
    this.highlights.update_nav();
    this.highlights.elem.nav.addEventListener('click', () => {
      this.elem.flex_wrap.classList.remove("open");
      this.focus_panel('highlights');
    });
    this.elem.meta.appendChild(this.highlights.elem.nav);
    this.panels[this.highlights.id] = this.highlights;
  }

  async reset() {
    const path = this.focused?.path ?? "";

    for (const id in this.panels) {
      this.remove_panel(id);
    }

    window.history.replaceState({}, "", path);
    this.default_focused = false;
    this.connections = [];
    this.last_seen = {};
    this.missed = {};
    this.focused = null;
    this.setup_highlights();

    await this.load_seen();
    this.init();
  }

  set_theme(theme, skip_save) {
    apply_theme(theme);
    if (this.theme != theme) {
      this.theme = theme;
      if (!skip_save) {
        this.update_pref("theme", theme);
      }
    }
  }

  play_alert() {
    if (this.elem.audio) {
      this.elem.audio.play();
    }
  }

  static detect_mobile() {
    return (function(a){if(/(android|bb\d+|meego).+mobile|avantgo|bada\/|blackberry|blazer|compal|elaine|fennec|hiptop|iemobile|ip(hone|od)|iris|kindle|lge |maemo|midp|mmp|mobile.+firefox|netfront|opera m(ob|in)i|palm( os)?|phone|p(ixi|re)\/|plucker|pocket|psp|series(4|6)0|symbian|treo|up\.(browser|link)|vodafone|wap|windows ce|xda|xiino/i.test(a)||/1207|6310|6590|3gso|4thp|50[1-6]i|770s|802s|a wa|abac|ac(er|oo|s\-)|ai(ko|rn)|al(av|ca|co)|amoi|an(ex|ny|yw)|aptu|ar(ch|go)|as(te|us)|attw|au(di|\-m|r |s )|avan|be(ck|ll|nq)|bi(lb|rd)|bl(ac|az)|br(e|v)w|bumb|bw\-(n|u)|c55\/|capi|ccwa|cdm\-|cell|chtm|cldc|cmd\-|co(mp|nd)|craw|da(it|ll|ng)|dbte|dc\-s|devi|dica|dmob|do(c|p)o|ds(12|\-d)|el(49|ai)|em(l2|ul)|er(ic|k0)|esl8|ez([4-7]0|os|wa|ze)|fetc|fly(\-|_)|g1 u|g560|gene|gf\-5|g\-mo|go(\.w|od)|gr(ad|un)|haie|hcit|hd\-(m|p|t)|hei\-|hi(pt|ta)|hp( i|ip)|hs\-c|ht(c(\-| |_|a|g|p|s|t)|tp)|hu(aw|tc)|i\-(20|go|ma)|i230|iac( |\-|\/)|ibro|idea|ig01|ikom|im1k|inno|ipaq|iris|ja(t|v)a|jbro|jemu|jigs|kddi|keji|kgt( |\/)|klon|kpt |kwc\-|kyo(c|k)|le(no|xi)|lg( g|\/(k|l|u)|50|54|\-[a-w])|libw|lynx|m1\-w|m3ga|m50\/|ma(te|ui|xo)|mc(01|21|ca)|m\-cr|me(rc|ri)|mi(o8|oa|ts)|mmef|mo(01|02|bi|de|do|t(\-| |o|v)|zz)|mt(50|p1|v )|mwbp|mywa|n10[0-2]|n20[2-3]|n30(0|2)|n50(0|2|5)|n7(0(0|1)|10)|ne((c|m)\-|on|tf|wf|wg|wt)|nok(6|i)|nzph|o2im|op(ti|wv)|oran|owg1|p800|pan(a|d|t)|pdxg|pg(13|\-([1-8]|c))|phil|pire|pl(ay|uc)|pn\-2|po(ck|rt|se)|prox|psio|pt\-g|qa\-a|qc(07|12|21|32|60|\-[2-7]|i\-)|qtek|r380|r600|raks|rim9|ro(ve|zo)|s55\/|sa(ge|ma|mm|ms|ny|va)|sc(01|h\-|oo|p\-)|sdk\/|se(c(\-|0|1)|47|mc|nd|ri)|sgh\-|shar|sie(\-|m)|sk\-0|sl(45|id)|sm(al|ar|b3|it|t5)|so(ft|ny)|sp(01|h\-|v\-|v )|sy(01|mb)|t2(18|50)|t6(00|10|18)|ta(gt|lk)|tcl\-|tdg\-|tel(i|m)|tim\-|t\-mo|to(pl|sh)|ts(70|m\-|m3|m5)|tx\-9|up(\.b|g1|si)|utst|v400|v750|veri|vi(rg|te)|vk(40|5[0-3]|\-v)|vm40|voda|vulc|vx(52|53|60|61|70|80|81|83|85|98)|w3c(\-| )|webc|whit|wi(g |nc|nw)|wmlb|wonu|x700|yas\-|your|zeto|zte\-/i.test(a.substr(0,4))) return true; return false;})(navigator.userAgent||navigator.vendor||window.opera);
  }

  // Starts a reply to row li (a message in panel): the Replying to bar
  // above the input, the input indented under it, "nick: " pre-filled, and
  // the focus in the input. Another reply replaces it.
  start_reply(panel, li) {
    const message = li?.irc_message;
    const msgid = li?.getAttribute('data-message-server-id');
    if (!panel || !message || !msgid)
      return;
    const { nick, text } = summary(message);
    this.show_reply(panel, { msgid, nick, text });

    const input = panel.elem.input;
    const own = this.connections[panel.connection]?.nick;
    input.textContent = prefill(input.textContent, nick, own, panel.type);
    this.focus_input(true);
    const range = document.createRange();
    range.selectNodeContents(input);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  // Makes {msgid, nick, text} the reply in progress in panel, with the
  // Replying to bar showing it; the input is left as it is.
  show_reply(panel, { msgid, nick, text }) {
    this.replying = { panel_id: panel.id, msgid, nick, text };
    const bar = document.getElementById('reply-bar');
    bar.querySelector('.reply-original-nick').textContent = nick;
    bar.querySelector('.reply-original-text').textContent = text;
    bar.hidden = false;
    document.getElementById('foot').classList.add('replying');
  }

  cancel_reply() {
    if (!this.replying)
      return;
    this.replying = null;
    document.getElementById('reply-bar').hidden = true;
    document.getElementById('foot').classList.remove('replying');
  }

  // A reply's original, from the server: its IRC message, or null (none,
  // an error, or an older API). Cached per connection and msgid, the
  // answer included ("no such message", not a failure), and at most 4
  // asked at once.
  lookup_original(conn_id, msgid) {
    const key = `${conn_id} ${msgid}`;
    if (!this.originals.has(key)) {
      const path = `/connection/${encodeURIComponent(conn_id)}/message/${encodeURIComponent(msgid)}`;
      this.originals.set(key, this.limit_lookups(() => this.api.get(path))
        .then((e) => e?.Message ?? null, (error) => {
          // only the server's "no such message" is kept: a failure (the
          // network, an error, an API without the route) is asked again
          if (!String(error).includes("no such message"))
            this.originals.delete(key);
          return null;
        }));
    }
    return this.originals.get(key);
  }

  async limit_lookups(f) {
    while (this.lookups >= 4)
      await new Promise((resolve) => this.lookup_waiting.push(resolve));
    this.lookups++;
    try {
      return await f();
    }
    finally {
      this.lookups--;
      this.lookup_waiting.shift()?.();
    }
  }

  static panel_id(name, connection) {
    return [connection, name.toLowerCase()].join("-");
  }
}
