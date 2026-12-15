import { avatar_initial, avatar_src } from "./avatar.js";
import { fold_appended, fold_span, foldable, remove_run } from "./collapse.js";
import { Editor } from "./editor.js";
import { Embed } from "./embed.js";
import { Emoji } from "./emoji.js";
import { Format } from "./format.js";
import { IMAGE_PROXY, load_image } from "./image-proxy.js";
import { color_seed, string_to_color } from "./nick-color.js";
import { referenced_msgid, summary } from "./reply.js";
import { fill_original } from "./render.js";
import { safe, Template } from "./template.js";

const months = [ "Jan", "Feb", "Mar", "Apr", "May", "June", "July", "Aug", "Sept", "Oct", "Nov", "Dec" ];
const days   = [ "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" ];

// owner, admin, op, halfop, voice; nicks with none sort last
const NICK_RANKS = "~&@%+";

const nick_rank = (sigils) => {
  const i = sigils ? NICK_RANKS.indexOf(sigils[0]) : -1;
  return i == -1 ? NICK_RANKS.length : i;
};

// a sidebar row's icon class, by panel type (lierc.css draws it)
const NAV_ICONS = { channel: "channel", private: "private", status: "status", search: "highlights" };

export class Panel {
  constructor(opts) {
    this.name = opts.name;
    // the name the API knows it by: name, or "*" for a status window
    // (whose name becomes the network's)
    this.channel = opts.name;
    this.id = opts.id;
    this.type = opts.type;
    this.connection = opts.connection;
    this.editable = opts.editable;
    this.log_url = opts.log_url;
    this.backlog_url = opts.backlog_url;
    this.path = opts.path;
    this.connected = opts.connected;
    this.network = opts.network;
    // "@network" after a private chat's name in the sidebar, or ""
    this.nav_suffix = opts.nav_suffix ?? "";
    this.get_nick = opts.get_nick || (() => null);
    // called whenever the nav's state (unread, highlighted) may change
    this.on_change = opts.on_change || (() => {});
    this.mobile = opts.mobile;

    this.unread = false;
    this.missed = false;
    this.highlighted = false;
    // unseen highlights and private messages from others, for the favicon
    this.highlights = 0;
    this.focused = false;
    // counts focuses, so a backlog fill can tell if it outlived its focus
    this.focus_count = 0;
    this.backlog_empty = false;
    this.reactions = [];
    // replies whose original isn't loaded or found yet, checked again as
    // backlog loads (reply_backlog_check)
    this.pending_replies = [];
    // (conn_id, msgid) => Promise of the original's IRC message, or null
    this.lookup_original = opts.lookup_original || null;
    this.monospace_nicks = [];
    this.ignore_nicks = [];
    this.ignore_events = false;
    this.collapse_events = true;
    this.send_typing = true;
    this.collapse_embeds = false;
    this.pause_gifs = false;
    this.show_nicklist = false;
    this.first_focus = true;
    this.last_seen = -1;
    this.oldest_message = null;
    this.oldest_message_id = null;
    this.mode = "";
    this.debounce_typing = false;

    this.scroll_jump = 0;
    this.scrolling = false;

    this.elem = {
      input: document.createElement('DIV'),
      list: document.createElement('OL'),
      nicks: document.createElement('UL'),
      topic: document.createElement('P'),
      filler: document.createElement('DIV'),
      nav: this.build_nav(),
      body: document.body
    };

    this.elem.input.setAttribute('contenteditable', 'true');
    this.elem.input.setAttribute('data-panel-id', this.id);
    this.elem.input.classList.add('input');
    this.elem.input.setAttribute('autocapitalize', 'none');
    // the placeholder (lierc.css) shows while the box is empty: no text but
    // the editor's zero-width spaces, however it got that way (typing,
    // sending, a draft put back)
    const check_empty = () => this.elem.input.classList.toggle('empty',
      !this.elem.input.textContent.replace(/\u200b/g, ""));
    new MutationObserver(check_empty).observe(this.elem.input,
      { childList: true, characterData: true, subtree: true });
    check_empty();
    this.update_placeholder();
    this.elem.filler.classList.add('filler');

    // an avatar that won't load shows the nick's letter instead (error
    // events don't bubble, so this listens in the capture phase)
    this.elem.nicks.addEventListener('error', (e) => {
      const img = e.target;
      if (img.tagName != 'IMG')
        return;
      const circle = img.closest('.nick-avatar');
      if (circle)
        circle.textContent = circle.getAttribute('data-initial');
    }, true);

    switch (this.type) {
    case "channel":
      this.elem.topic.textContent = 'No topic set';
      break;
    case "private":
      this.elem.topic.textContent = '';
      break;
    case "status":
      this.elem.topic.textContent = this.elem.name;
      break;
    }

    this.scroller = document.getElementById('panel-scroll');
    this.inner = document.getElementById('panel-inner-scroll');

    this.editor = new Editor(this.elem.input);
    setInterval(() => this.prune(), 1000 * 60);
    this.watch_editor();

    this.img_re = /^http[^\s]*(?:\.|format=)(?:jpe?g|gif|png|bmp|svg|webp|heic)[^\/]*$/i;

    this.vid_re = /^http[^\s]*\.(?:gifv|mp4|m4v|mov|webm)[^\/]*$/i;

    this.aud_re = /^http[^\s]*\.(?:mp3|wav|aac|m4a|flac)[^\/]*$/i;
  }

  change_name(name) {
    this.name = name;
    this.update_nav();
    this.update_placeholder();
  }

  // "Message #channel" or "Message nick" in the empty input; none in a
  // status panel
  update_placeholder() {
    if (this.type == "channel" || this.type == "private")
      this.elem.input.dataset.placeholder = `Message ${this.name}`;
    else
      delete this.elem.input.dataset.placeholder;
  }

  update_mode(mode) {
    this.mode = mode;
    this.update_nav();
  }

  // nicks is {nick: sigils}, e.g. {alice: "@", bob: ""}
  // conn gives each nick's avatar (its metadata) and username (for its
  // colour, as in the chat)
  update_nicks(nicks, conn) {
    const sorted = Object.keys(nicks).map((nick) => {
      const url = conn?.meta(nick, "avatar");
      const f = conn?.flags_of(nick) ?? {};
      return {
        nick: nick,
        sigil: nicks[nick],
        away: !!f.away,
        bot: !!f.bot,
        // what the row shows: a change redraws its marks
        flags: `${f.away ? "G" : ""}${f.bot ? "B" : ""}`,
        key: `${nick_rank(nicks[nick])}${nick.toLowerCase()}`,
        avatar: url ? avatar_src(url) : "",
        color: string_to_color(color_seed({ Name: nick, User: conn?.user_of(nick) })),
        initial: avatar_initial(nick),
      };
    }).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

    const list = this.elem.nicks;
    const existing = new Map();
    for (let li = list.firstElementChild; li; li = li.nextElementSibling) {
      existing.set(li.querySelector('a').getAttribute('data-nick'), li);
    }

    // put each nick's <li> (reused, or new) right after the previous
    // one, so only nicks that are out of place get moved
    let next = list.firstElementChild;
    for (const row of sorted) {
      const { nick, sigil, key } = row;
      let li = existing.get(nick);
      existing.delete(nick);

      if (li) {
        // a new avatar or colour: swap the circle, keeping the row (the
        // loop below may be about to insert before it)
        if (li.getAttribute('data-avatar') != row.avatar || li.getAttribute('data-color') != row.color) {
          const tmp = document.createElement('template');
          tmp.innerHTML = Template('nick', { ...row, order: key });
          const fresh = tmp.content.firstElementChild;
          li.replaceChild(fresh.querySelector('.nick-avatar'), li.querySelector('.nick-avatar'));
          li.setAttribute('data-avatar', row.avatar);
          li.setAttribute('data-color', row.color);
        }
        // away or bot changed: the row's class, tooltip and marks
        if (li.getAttribute('data-flags') != row.flags) {
          const tmp = document.createElement('template');
          tmp.innerHTML = Template('nick', { ...row, order: key });
          const fresh = tmp.content.firstElementChild;
          li.replaceChild(fresh.querySelector('.nick-list-marks'), li.querySelector('.nick-list-marks'));
          li.classList.toggle('away', row.away);
          if (row.away)
            li.title = "Away";
          else
            li.removeAttribute('title');
          li.setAttribute('data-flags', row.flags);
        }
        const a = li.querySelector('a');
        if (a.getAttribute('data-nick-order') != key) {
          a.textContent = sigil + nick;
          a.setAttribute('data-nick-order', key);
        }
      }
      else {
        const tmp = document.createElement('template');
        tmp.innerHTML = Template('nick', { ...row, order: key });
        li = tmp.content.firstElementChild;
      }

      if (li == next)
        next = li.nextElementSibling;
      else
        list.insertBefore(li, next);
    }

    // whatever wasn't reused has left
    for (const li of existing.values()) {
      li.remove();
    }

    // shown under the list by CSS
    if (sorted.length)
      list.setAttribute('data-count', `${sorted.length} ${sorted.length == 1 ? "member" : "members"}`);
    else
      list.removeAttribute('data-count');
  }

  focus() {
    this.new_below = 0;
    if (this.ignore_events)
      this.elem.body.classList.add('hide-events');
    else
      this.elem.body.classList.remove('hide-events');

    this.elem.body.classList.toggle('collapse-events', this.collapse_events);

    if (this.collapse_embeds)
      this.elem.body.classList.add('hide-embeds');
    else
      this.elem.body.classList.remove('hide-embeds');

    if (this.show_nicklist)
      this.elem.body.classList.add('show-nicklist');
    else
      this.elem.body.classList.remove('show-nicklist');

    if (this.send_typing)
      this.elem.body.classList.add('send-typing');
    else
      this.elem.body.classList.remove('send-typing');

    this.first_focus = false;
    this.focused = true;
    this.focus_count++;
    this.resize_filler();
    if (! this.mobile)
      this.elem.input.focus();
    this.unread = false;
    this.missed = false;
    this.highlighted = false;
    this.highlights = 0;
    this.update_nav();
    this.scroll_bottom(0);
    setTimeout(() => { this.scroll_bottom(0) } , 10);
  }

  // the name in the sidebar: a channel's without its first #, which its
  // icon shows (data-name keeps the full name, for the switcher)
  nav_name() {
    return this.type == "channel" ? this.name.replace(/^#/, "") : this.name;
  }

  // A private chat's "@network" after its name in the sidebar ("" for
  // none); the app sets it (nav.js nav_suffix) as networks come and go.
  set_nav_suffix(suffix) {
    if (suffix == this.nav_suffix)
      return;
    this.nav_suffix = suffix;
    this.update_nav();
  }

  build_nav() {
    const html = Template('nav_item', {
      name: this.nav_name(),
      suffix: this.nav_suffix,
      icon: NAV_ICONS[this.type] ?? "",
      editable: this.editable,
      id: this.id,
    });

    const el = document.createElement('DIV');
    el.innerHTML = html;
    return el.firstChild;
  }

  update_nav() {
    const name = this.elem.nav.querySelector('.panel-name');
    name.textContent = this.nav_name();
    if (this.nav_suffix) {
      const suffix = document.createElement('SPAN');
      suffix.className = "panel-network";
      suffix.textContent = this.nav_suffix;
      name.append(suffix);
    }
    this.elem.nav.classList.remove('unread', 'missed', 'highlighted', 'disconnected');

    if (this.focused) {
      this.elem.nav.classList.add('active');
      if (! this.connected)
        this.elem.nav.classList.add('disconnected');
    }
    else {
      this.elem.nav.classList.remove('active');
      if (this.unread)
        this.elem.nav.classList.add('unread');
      if (this.missed)
        this.elem.nav.classList.add('missed');
      if (this.highlighted)
        this.elem.nav.classList.add('highlighted');

      if (! this.connected)
        this.elem.nav.classList.add('disconnected');
    }

    // the pill: on a highlighted row, with the number of unseen highlights
    // (empty if there's no count, only the state); on a private chat with
    // unseen messages from them, with their number (none without one)
    const badge = this.elem.nav.querySelector('.nav-badge');
    if (badge) {
      const count = this.focused ? 0 : this.highlights;
      const shown = !this.focused
        && (this.highlighted || (this.type == "private" && this.unread && count > 0));
      this.elem.nav.classList.toggle('badged', shown);
      badge.textContent = !shown ? "" : count > 99 ? "99+" : count > 0 ? String(count) : "";
    }

    if (this.network) {
      let title = this.network;

      if (this.mode) {
        title += ` (+${this.mode})`;
      }

      this.elem.nav.setAttribute("title", title);
    }

    this.elem.nav.setAttribute("data-name", this.name);
    this.on_change();
  }

  update_seen() {
    const id = this.latest_message_id();
    if (id)
      this.last_seen = id;
  }

  update_oldest_message_id(id) {
    if (!this.focused)
      return

    if (id && (this.oldest_message_id === null || id < this.oldest_message_id))
      this.oldest_message_id = id;
  }

  unfocus() {
    this.update_seen();
    this.focused = false;
    this.elem.nav.classList.remove("active");
    this.clear_lists();
    this.pending_replies = [];
    this.backlog_empty = false;
    this.oldest_message = null;
    this.oldest_message_id = null;
  }

  remove_elems() {
    ['nav','filler','topic','nicks','input','list']
      .forEach((el) => {
        if (this.elem[el].parentNode)
          this.elem[el].parentNode.removeChild(
            this.elem[el]
          );
      });
  }

  clear_lists() {
    const list = this.elem.list;
    while (list.firstChild) {
      list.removeChild(list.firstChild);
    }
    const nicks = this.elem.nicks;
    while (nicks.firstChild) {
      nicks.removeChild(nicks.firstChild);
    }
    nicks.removeAttribute('data-count');
  }

  prepend(els) {
    const list = this.elem.list;

    let prev_time, prev_nick, prev_mono;
    const length = els.length;

    for (let i=length - 1; i >= 0; i--) {
      const el = els[i];
      el.classList.add('loading');

      if (!el.matches('li.chat'))
        continue;

      const id = el.getAttribute('data-message-id');
      if (id && this.elem.list.querySelectorAll(`li[data-message-id="${id}"]`).length)
        continue;

      const time = el.querySelector('time');
      if (time) {
        if (time.innerHTML == prev_time)
          time.className = "hidden";
        prev_time = time.innerHTML;
      }

      if (el.classList.contains('message')) {
        const nick = el.querySelector('.message-nick').getAttribute('data-nick');
        if (this.monospace_nicks.indexOf(nick) != -1) {
          el.classList.add("monospace");
          if (!prev_mono) {
            el.classList.add("monospace-start");
          }
          prev_mono = true;
        }
        else {
          if (prev_mono && els[i + 1]) {
            els[i + 1].classList.add("monospace-end");
          }
          prev_mono = false;
        }
        if (nick == prev_nick) {
          el.classList.add("consecutive");
        }
        prev_nick = nick;
      }
      else {
        if (prev_mono && els[i + 1])
          els[i + 1].classList.add("monospace-end");
        prev_nick = null;
        prev_mono = null;
      }
    }

    this.scroll(() => {
      for (let i=0; i < els.length; i++) {
        if (list.childNodes.length) {
          list.insertBefore(els[i], list.childNodes[0]);
        }
        else {
          list.appendChild(els[i]);
        }
      }
      this.fold_backlog(els);
      this.check_dates(els, true);
    });

    requestAnimationFrame(() => {
      for(let i=0; i < els.length; i++) {
        els[i].classList.add('loaded');
      }
    });


    for (let i=0; i < els.length; i++) {
      this.vidify(els[i])
      this.imagify(els[i])
      this.audify(els[i])
      this.emojify(els[i])
    }

    Embed.embed_all(els, this);
    this.last_seen_separator();
  }

  // groups the runs in rows just prepended (newest first), joining the
  // newest of them to a run already at the top of the list
  fold_backlog(els) {
    if (!els.length)
      return;
    const oldest = els[els.length - 1];
    let end = els[0];
    const next = end.nextElementSibling;
    if (next?.classList.contains("event-summary")) {
      end = next.rows[next.rows.length - 1];
      remove_run(next);
    }
    else if (foldable(next, this.get_nick())) {
      end = next;
    }
    fold_span(oldest, end, this.get_nick());
  }

  check_dates(els, prepend) {
    const len = els.length;
    let prev_ts, prev_date;

    if (prepend && this.oldest_message) {
      prev_date = this.oldest_message;
      prev_ts = [prev_date.getYear(), prev_date.getMonth(), prev_date.getDate()].join(":");
    }

    for (let i=0; i < len; i++) {
      // a run's summary goes by its rows (always one day); a folded row
      // counts even while hidden (the separator goes after the older row,
      // which is then its run's last: runs don't cross a day)
      if (els[i].classList.contains('event-summary'))
        continue;
      const folded = els[i].classList.contains('folded');
      if (!folded && getComputedStyle(els[i]).display == "none")
        continue;

      const time = els[i].getAttribute('data-time');
      if (time) {
        const date = new Date(time * 1000);
        const ts = [date.getYear(), date.getMonth(), date.getDate()].join(":");

        if (prev_ts && prev_ts != ts) {
          this.insert_date_separator_before(els[i], prev_date);
        }

        prev_ts = ts;
        prev_date = date;
      }
    }

    if (prepend)
      this.oldest_message = prev_date;
  }

  insert_date_separator_before(el, date) {
    if (!this.focused)
      return;

      const sep = Template('date_separator', {
        day: days[ date.getDay() ],
        month: months[ date.getMonth() ],
        date: date.getDate(),
        year: (date.getYear() + 1900)
      });
      el.insertAdjacentHTML('afterend', sep);
  }

  emojify(el) {
    const message = el.querySelector(".message-text");
    if (!message)
      return;
    const emojis = message.querySelectorAll("span.emoji");
    if (emojis.length != 1)
      return;
    const e = emojis[0];
    if (e.innerText.trim() != message.innerText.trim())
      return;
    this.scroll(() => {
      const wrap = document.createElement('DIV');
      wrap.className = "emoji-wrap";
      e.parentNode.removeChild(e);
      e.className = "emoji-large";
      wrap.appendChild(e);
      message.innerHTML = '';
      message.appendChild(wrap);
    });
  }

  index_links(message) {
    if (message.hasAttribute('data-links-indexed'))
      return;

    message.setAttribute('data-links-indexed', 'true');
    const links = message.querySelectorAll('a[href]');
    for (let i=0; i < links.length; i++) {
      links[i].setAttribute('data-link-order', i);
    }
  }

  message_text(el) {
    while (el && !el.classList?.contains('message-text')) {
      el = el.parentNode;
    }
    return el;
  }

  media_order(link) {
    const message = this.message_text(link);
    if (!message)
      return Number.MAX_SAFE_INTEGER;

    this.index_links(message);

    const order = parseInt(link.getAttribute('data-link-order'), 10);
    return isNaN(order) ? Number.MAX_SAFE_INTEGER : order;
  }

  insert_media(message, node, order) {
    node.setAttribute('data-media-order', order);

    const children = message.children;
    for (let i=0; i < children.length; i++) {
      const child = children[i];
      const child_order = parseInt(child.getAttribute('data-media-order'), 10);

      if (!isNaN(child_order) && child_order > order) {
        message.insertBefore(node, child);
        return;
      }

      // reactions always stay at the bottom of the message
      if (child.classList.contains('reactions')) {
        message.insertBefore(node, child);
        return;
      }
    }

    message.appendChild(node);
  }

  embed(a, embed, manual) {
    if (!manual && this.collapse_embeds) {
      let toggle = a.nextSibling;
      while (toggle && !toggle.classList.contains("embed-toggle")) {
        toggle = toggle.nextSibling;
      }
      if (toggle?.classList.contains("embed-toggle")) {
        toggle.classList.add("hidden");
      }
      return;
    }

    let li = a.parentNode;
    while (li.nodeName != 'LI') {
      li = li.parentNode;
    }

    let use_html = false;

    if (embed.provider_name == "Twitter") {
      use_html = true;
      embed.html = safe(
        embed.html
          .replace(/<script[^>]+>.*<\/script>/, "")
          .replace(/twitter-tweet/, "")
        );
    }
    else if (embed.provider_name == "Facebook") {
      use_html = true;
      embed.html = safe(
        embed.html
          .replace(/<script[^>]+>.*<\/script>/, "")
        );
    }

    const html = Template('embed', {
      provider_name_lc: embed.provider_name.toLowerCase(),
      provider_name: embed.provider_name,
      id: embed.id,
      is_video: embed.type == "video",
      image: embed.image,
      thumbnail_url: embed.thumbnail_url,
      title: embed.title,
      description: embed.description,
      html: embed.html,
      use_html: use_html
    });

    const order = this.media_order(a);

    this.scroll(() => {
      const message = li.querySelector('.message-text');
      const wrap = document.createElement('DIV');
      wrap.innerHTML = html;

      const node = wrap.firstElementChild;
      if (!node)
        return;

      this.insert_media(message, node, order);
    });
  }

  is_scrolled() {
    return this.scroll_bottom() <  10;
  }

  append(el, opts) {
    if (el === undefined)
      return;

    if (!opts)
      opts = {};

    if (this.focused) {
      const id = el.getAttribute('data-message-id');
      if (id && this.elem.list.querySelectorAll(`li[data-message-id="${id}"]`).length)
        return;

      const append = () => {
        this.elem.list.appendChild(el);
        fold_appended(el, this.get_nick());

        if (el.classList.contains("chat")) {
          const nick_el = el.querySelector('span[data-nick]');
          const nick = nick_el ? nick_el.getAttribute('data-nick') : "";
          const prev = el.previousSibling;

          if (el.classList.contains("message") && prev?.classList.contains("message")) {
            const prev_nick_el = prev.querySelector('span[data-nick]');
            const prev_nick = prev_nick_el ? prev_nick_el.getAttribute('data-nick') : "";

            if (nick == prev_nick)
              el.classList.add('consecutive');
          }

          if (prev?.classList.contains("chat") && !opts['skip_date']) {
            const time = el.querySelector("time");
            const prev_time = prev.querySelector("time");
            if (time && prev_time && time.textContent == prev_time.textContent)
              time.classList.add("hidden");
          }

          if (el.classList.contains("message") && this.monospace_nicks.indexOf(nick) != -1) {
            el.classList.add("monospace");
            if (prev && !prev.classList.contains("monospace")) {
              el.classList.add("monospace-start");
            }
          }
          else {
            if (prev?.classList.contains("monospace"))
              prev.classList.add("monospace-end");
          }

          if (el.classList.contains('message')) {
            this.vidify(el)
            this.imagify(el)
            this.audify(el)
            this.emojify(el)
            Embed.embed_all([el], this);
          }
        }

        if (!opts['skip_date'] && el.previousSibling) {
          this.check_dates([el, el.previousSibling]);
        }
      };

      if (this.is_scrolled()) {
        this.scroll(append);
      }
      else {
        append();
        // arrived below while scrolled up: "Jump to bottom" counts them
        if (el.classList.contains("message") && !el.classList.contains("self"))
          this.new_below = (this.new_below || 0) + 1;
      }
    }
    else {
      el.innerHTML = '';

      if (el.classList.contains("message")) {
        this.unread = true;
        if (el.classList.contains("highlight"))
          this.highlighted = true;
        if (!el.classList.contains("self") && (el.classList.contains("highlight") || this.type == "private"))
          this.highlights++;
        this.update_nav();
      }
      else if (el.classList.contains("event") && ! this.ignore_events) {
        this.missed = true;
        this.update_nav();
      }
    }
  }

  info(text) {
    const li = document.createElement('LI');
    li.classList.add('message', 'info', 'monospace');
    li.textContent = text;

    this.scroll(() => {
      this.elem.list.appendChild(li)
    });
  }

  resize_filler() {
    if (!this.focused) return;

    const scroll = this.scroller.clientHeight;
    const chat   = this.elem.list.clientHeight;

    this.elem.filler.style.height = `${Math.max(0, scroll - chat)}px`;
  }

  // Runs cb, which changes the list (rows added, media loaded), keeping the
  // view where it was: at the bottom if it was there (within 5px), else with
  // the first row in view where it was. Keeping the distance from the
  // bottom instead would move what's being read whenever something below
  // it grows: an image or embed loading after the reader scrolled up.
  scroll(cb) {
    const nested = this.scrolling;
    if (! nested) {
      this.scroll_jump = this.scroll_bottom();
      this.scroll_anchor = this.focused && this.scroll_jump > 5 ? this.view_anchor() : null;
      this.scrolling = true;
    }

    if (cb) cb();
    if (!nested) {
      if (this.focused) {
        this.resize_filler();
        const a = this.scroll_anchor;
        if (a && a.el.isConnected)
          this.set_scroll_top(this.scroller.scrollTop + (this.row_top(a.el) - a.top));
        else
          this.scroll_bottom(this.scroll_jump);
      }
      this.scroll_anchor = null;
      this.scrolling = false;
    }
  }

  // The first row in view and its top, relative to the scroller's, or
  // null when there's none.
  view_anchor() {
    const top = this.scroller.getBoundingClientRect().top;
    for (const el of this.elem.list.children) {
      const r = el.getBoundingClientRect();
      if (r.height && r.bottom > top)
        return { el, top: r.top - top };
    }
    return null;
  }

  row_top(el) {
    return el.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top;
  }

  set_disabled(bool) {
    if (bool) {
      this.elem.input.setAttribute('contenteditable', 'false');
      this.elem.input.classList.add('disabled');
    }
    else {
      this.elem.input.setAttribute('contenteditable', 'true');
      this.elem.input.classList.remove('disabled');
    }
  }

  latest_message_id() {
    const els = this.elem.list.querySelectorAll('li[data-message-id]');
    if (els.length) {
      return parseInt(els[ els.length - 1 ].getAttribute('data-message-id'));
    }
    return null;
  }

  update_topic(topic) {
    while (this.elem.topic.firstChild) {
      this.elem.topic.removeChild(this.elem.topic.firstChild);
    }
    Format(topic.value).forEach((el) => {
      this.elem.topic.appendChild(el);
    });

    if (topic.user && topic.time) {
      const date = (new Date(topic.time * 1000));
      this.elem.topic.setAttribute("title", `set by ${topic.user} on ${date}`);
    }
  }

  prune() {
    if (this.focused && !this.is_scrolled())
      return;

    // a run counts as one row (its summary) whether or not Collapse
    // events shows it, and goes whole: its summary with its rows
    const hiding = this.elem.body.classList.contains('hide-events');
    const els = [...this.elem.list.querySelectorAll('li.chat, li.event-summary')].filter((el) => {
      if (el.classList.contains('folded'))
        return false;
      if (el.classList.contains('event-summary'))
        return !hiding;
      return getComputedStyle(el).display != "none";
    });

    const l = els.length;
    if (l > 300) {
      els.slice(0, l - 300).forEach((el) => {
        if (el.classList.contains('event-summary'))
          remove_run(el, true);
        else
          el.remove();
      });
    }
  }

  watch_editor() {
    const elem = this.elem.input;
    let prev = elem.clientHeight;
    const resize = () => {
      if (this.focused) {
        const now = elem.clientHeight;
        const diff = now - prev;
        if ( diff < 0 ) {
          this.scroller.scrollTop -= diff;
        }
        else {
          this.scroller.scrollTop += diff;
        }
        this.resize_filler();
        prev = now;
      }
    };
    new ResizeObserver(resize).observe(elem);
  }

  imagify(elem) {
    const links = elem.querySelectorAll("a[href]:not(.processed)");
    const message = elem.querySelector('.message-text');
    if (!message) return;

    for (let i=links.length - 1; i >= 0; i--) {
      const link = links[i];
      if (link.href.match(this.img_re)) {
        link.classList.add("processed");
        if (link.href.match(/\.gifv/)) continue;
        if (link.href.match(/#(nsfw|hide)/)) continue;
        const image = new Image();
        image.setAttribute("title", link.href);
        image.onload = ((image, link, order) => {
            return (e) => {
              image.onload = null;
              const s = this.scroller;
              const wrap = document.createElement('DIV');
              const a = link.cloneNode(false);
              const toggle = document.createElement('SPAN');
              a.appendChild(image);

              this.scroll(() => {
                if (this.collapse_embeds) {
                  toggle.setAttribute("class", "image-toggle hidden");
                  wrap.setAttribute("class", "image-wrap hidden");
                }
                else {
                  toggle.setAttribute("class", "image-toggle");
                  wrap.setAttribute("class", "image-wrap");
                }
                toggle.setAttribute("aria-hidden", "true");
                link.parentNode.insertBefore(toggle, link.nextSibling);
                wrap.appendChild(a);
                this.insert_media(message, wrap, order);
              });

              toggle.addEventListener("click", (e) => {
                e.preventDefault();
                const hidden = wrap.classList.contains("hidden");
                if (hidden) {
                  this.scroll(() => {
                    wrap.classList.remove("hidden");
                    toggle.classList.remove("hidden");
                  });
                }
                else {
                  wrap.classList.add("hidden");
                  toggle.classList.add("hidden");
                }
              });
            };
        })(image, link, this.media_order(link));
        if (link.href.match("i.imgur.com")) {
          image.src = link.href;
        }
        else if (this.pause_gifs) {
          load_image(image, `${IMAGE_PROXY}/still/0/600/${link.href}`, link.href, { still: true });
        }
        else {
          load_image(image, `${IMAGE_PROXY}/0/600/${link.href}`, link.href);
        }
      }
    }
  }

  vidify(elem) {
    const links = elem.querySelectorAll("a[href]:not(.processed)");
    const message = elem.querySelector('.message-text');
    if (!message) return;

    for (let i=links.length - 1; i >= 0; i--) {
      const link = links[i];
      if (link.href.match(this.vid_re)) {
        link.classList.add("processed");
        if (link.href.match(/#(nsfw|hide)/)) continue;
        if (link.href.match(/(i\.)?imgur\.com\/[^\/\.]+\.gifv/))
          link.href = link.href.replace('.gifv', '.mp4');
        if (link.href.match(/http:\/\/(i\.)?imgur\.com/))
          link.href = link.href.replace(/^http/, 'https');

        const video = document.createElement('VIDEO');
        video.controls = "controls";
        video.preload = "metadata";

        video.addEventListener('loadeddata', ((video, link, order) => {
          return (e) => {
            const wrap = document.createElement('DIV');
            const toggle = document.createElement('SPAN');

            this.scroll(() => {
              if (this.collapse_embeds) {
                toggle.setAttribute("class", "image-toggle hidden");
                wrap.setAttribute("class", "image-wrap hidden");
              }
              else {
                toggle.setAttribute("class", "image-toggle");
                wrap.setAttribute("class", "image-wrap");
              }
              toggle.setAttribute("aria-hidden", "true");
              link.parentNode.insertBefore(toggle, link.nextSibling);
              wrap.appendChild(video);
              this.insert_media(message, wrap, order);
            });

            toggle.addEventListener("click", (e) => {
              e.preventDefault();
              const hidden = wrap.classList.contains("hidden");
              if (hidden) {
                this.scroll(() => {
                  wrap.classList.remove("hidden");
                  toggle.classList.remove("hidden");
                });
              }
              else {
                wrap.classList.add("hidden");
                toggle.classList.add("hidden");
              }
            });
          };
        })(video, link, this.media_order(link)), false);

        video.src = link.href;
        video.load();
      }
    }
  }

  audify(elem) {
    const links = elem.querySelectorAll("a[href]:not(.processed)");
    const message = elem.querySelector('.message-text');
    if (!message) return;

    for (let i=links.length - 1; i >= 0; i--) {
      const link = links[i];
      if (link.href.match(this.aud_re)) {
        link.classList.add("processed");
        if (link.href.match(/#(nsfw|hide)/)) continue;
        const audio = document.createElement('AUDIO');
        audio.controls = "controls";
        audio.preload = "metadata";

        audio.addEventListener('loadeddata', ((audio, link, order) => {
          return (e) => {
            const wrap = document.createElement('DIV');
            const toggle = document.createElement('SPAN');

            this.scroll(() => {
              if (this.collapse_embeds) {
                toggle.setAttribute("class", "image-toggle hidden");
                wrap.setAttribute("class", "image-wrap hidden");
              }
              else {
                toggle.setAttribute("class", "image-toggle");
                wrap.setAttribute("class", "image-wrap");
              }
              toggle.setAttribute("aria-hidden", "true");
              link.parentNode.insertBefore(toggle, link.nextSibling);
              wrap.appendChild(audio);
              this.insert_media(message, wrap, order);
            });
            toggle.addEventListener("click", (e) => {
              e.preventDefault();
              const hidden = wrap.classList.contains("hidden");
              if (hidden) {
                this.scroll(() => {
                  wrap.classList.remove("hidden");
                  toggle.classList.remove("hidden");
                });
              }
              else {
                wrap.classList.add("hidden");
                toggle.classList.add("hidden");
              }
            });
          };
        })(audio, link, this.media_order(link)), false);

        audio.src = link.href;
        audio.load();
      }
    }
  }

  // Finds the originals of the replies among els (just added to the list):
  // in the list, else from the server, else left pending until backlog
  // with the original loads. Fills inside scroll(), so the view holds.
  resolve_replies(els) {
    // an unfocused panel drops what's appended (append), and its backlog
    // is loaded, and its replies resolved, when it's focused
    if (!this.focused)
      return;
    for (const li of els) {
      if (!li?.matches?.('li[data-reply-to]'))
        continue;
      if (!this.fill_from_list(li))
        this.look_up(li);
    }
  }

  // The original from the list, if it's loaded.
  fill_from_list(li) {
    const original = this.original_row(li.getAttribute('data-reply-to'));
    if (!original?.irc_message || original === li)
      return false;
    const div = li.querySelector(':scope > .reply-original');
    this.scroll(() => fill_original(div, summary(original.irc_message)));
    return true;
  }

  original_row(msgid) {
    return this.elem.list.querySelector(`li[data-message-server-id="${CSS.escape(msgid)}"]`);
  }

  // The original from the server: the line keeps its place meanwhile. A
  // reply whose panel was unfocused (its list cleared) or whose row is
  // gone by the answer is left alone; one with no original on the server
  // waits for backlog.
  look_up(li) {
    const conn = li.getAttribute('data-connection-id') || this.connection;
    if (!this.lookup_original || !conn) {
      this.pending_replies.push(li);
      return;
    }
    const div = li.querySelector(':scope > .reply-original');
    div.hidden = false;
    div.classList.add('pending');
    const count = this.focus_count;
    this.lookup_original(conn, li.getAttribute('data-reply-to')).then((message) => {
      if (this.focus_count != count || !this.elem.list.contains(li))
        return;
      if (message) {
        this.scroll(() => fill_original(div, summary(message)));
        return;
      }
      div.classList.remove('pending');
      div.hidden = true;
      this.pending_replies.push(li);
    });
  }

  // Pending replies again, against the list only, after backlog loads.
  reply_backlog_check() {
    const pending = this.pending_replies;
    this.pending_replies = [];
    for (const li of pending) {
      if (this.elem.list.contains(li) && !this.fill_from_list(li))
        this.pending_replies.push(li);
    }
  }

  // Scrolls to the original of a reply and flashes it; false if it isn't
  // loaded.
  jump_to(msgid) {
    const original = this.original_row(msgid);
    if (!original)
      return false;
    original.scrollIntoView({ block: "center" });
    original.classList.remove('flash');
    void original.offsetWidth; // restart the animation
    original.classList.add('flash');
    setTimeout(() => original.classList.remove('flash'), 1500);
    return true;
  }

  // Applies the waiting reactions oldest first, by message id, so a
  // react and its unreact land in the order they were sent: history comes
  // newest first, page by page. One without an id (none should lack it)
  // counts as newest; the sort is stable, so those keep their order.
  react_backlog_check() {
    const id = (message) => message.Id ?? Infinity;
    const pending = this.reactions.sort((a, b) => id(a) - id(b));
    this.reactions = [];
    pending.forEach((message) => {
      this.handle_reaction(message);
    });
  }

  parse_reaction(message) {
    if (!message.Tags)
      return null;

    const id = referenced_msgid(message.Tags);
    const react = message.Tags["+draft/react"];
    const unreact = message.Tags["+draft/unreact"];
    const emoji = unreact || react;

    if (!id || !emoji)
      return null;

    return {
      id: id,
      nick: message.Prefix.Name,
      emoji: emoji,
      remove: !!unreact
    };
  }

  handle_reaction(message) {
    const reaction = this.parse_reaction(message);

    if (!reaction) {
      console.log("ignoring malformed reaction", message);
      return;
    }

    const texts = this.elem.list.querySelectorAll(
      `li[data-message-server-id="${reaction.id}"] .message-text`
    );

    if (!texts.length) {
      this.reactions.push(message);
      return;
    }

    this.scroll(() => {
      texts.forEach((text) => {
        this.apply_reaction(text, reaction);
      });
    });
  }

  reaction_group(reactions, emoji) {
    for (const group of reactions.querySelectorAll('.reaction')) {
      if (group.getAttribute('data-emoji') === emoji)
        return group;
    }
    return null;
  }

  reaction_nicks(group) {
    const nicks = group.getAttribute('data-nicks');
    if (!nicks)
      return [];
    return nicks.split(",").filter((nick) => nick.length);
  }

  build_reaction(emoji) {
    const group = document.createElement('BUTTON');
    group.setAttribute('type', 'button');
    group.setAttribute('data-emoji', emoji);
    group.classList.add('reaction');

    const chars = document.createElement('SPAN');
    chars.classList.add('reaction-emoji');
    chars.textContent = emoji;

    const count = document.createElement('SPAN');
    count.classList.add('reaction-count');

    group.appendChild(chars);
    group.appendChild(count);

    return group;
  }

  update_reaction(group, nicks) {
    const nick = this.get_nick();

    group.setAttribute('data-nicks', nicks.join(","));
    group.setAttribute('title', Emoji.reaction_title(group.getAttribute('data-emoji'), nicks));
    group.querySelector('.reaction-count').textContent = nicks.length;

    if (nick && nicks.indexOf(nick) != -1)
      group.classList.add('self');
    else
      group.classList.remove('self');
  }

  // redo the tooltips once the emoji names have loaded
  refresh_reactions() {
    for (const group of this.elem.list.querySelectorAll('.reactions .reaction')) {
      this.update_reaction(group, this.reaction_nicks(group));
    }
  }

  apply_reaction(text, reaction) {
    let reactions = text.querySelector('.reactions');

    if (!reactions) {
      if (reaction.remove)
        return;
      reactions = document.createElement('DIV');
      reactions.classList.add('reactions');
      text.appendChild(reactions);
    }

    let group = this.reaction_group(reactions, reaction.emoji);
    const nicks = group ? this.reaction_nicks(group) : [];
    const pos = nicks.indexOf(reaction.nick);

    if (reaction.remove) {
      if (pos == -1)
        return;
      nicks.splice(pos, 1);
    }
    else {
      if (pos != -1)
        return;
      nicks.push(reaction.nick);
    }

    if (!nicks.length) {
      if (group)
        reactions.removeChild(group);
      if (!reactions.querySelector('.reaction'))
        reactions.parentNode.removeChild(reactions);
      return;
    }

    if (!group) {
      group = this.build_reaction(reaction.emoji);
      reactions.appendChild(group);
    }

    this.update_reaction(group, nicks);
  }

  set_loading(on) {
    if (on) {
      this.elem.list.classList.add("loading");
    }
    else {
      this.elem.list.classList.remove("loading");
    }
  }

  set_pause_gifs(bool) {
    const els = this.elem.list.querySelectorAll(".image-wrap");
    els.forEach((wrap) => {
      const a = wrap.querySelector("a");
      if (!a) return;

      const img = a.querySelector("img");

      if (bool) {
        load_image(img, `${IMAGE_PROXY}/still/0/600/${a.href}`, a.href, { still: true });
      }
      else {
        load_image(img, `${IMAGE_PROXY}/0/600/${a.href}`, a.href);
      }
    });
  }

  set_collapse_embeds(bool) {
    this.scroll(() => {
      if (this.focused) {
        if (bool) {
          this.elem.body.classList.add('hide-embeds');
          this.elem.list.querySelectorAll(".embed-toggle:not(.hidden)").forEach((el) => {
            el.click();
          });
          this.elem.list.querySelectorAll(".image-toggle:not(.hidden)").forEach((el) => {
            el.click();
          });
        }
        else {
          this.elem.body.classList.remove('hide-embeds');
          this.elem.list.querySelectorAll(".embed-toggle.hidden").forEach((el) => {
            el.click();
          });
          this.elem.list.querySelectorAll(".image-toggle.hidden").forEach((el) => {
            el.click();
          });
        }
      }

      this.collapse_embeds = bool;
    });
  }

  set_send_typing(bool) {
    this.scroll(() => {
      if (this.focused) {
        if (bool)
          this.elem.body.classList.add('send-typing');
        else
          this.elem.body.classList.remove('send-typing');
      }

      this.send_typing = bool;
    });
  }

  should_send_typing(c) {
    if (!this.send_typing)
      return false;

    // must contain non-space character
    if (!c.match(/\w/))
      return false;

    return this.send_typing_debounced();
  }

  send_typing_debounced() {
    if (this.debounce_typing)
      return false;

    setTimeout(() => { this.debounce_typing = false; }, 3000);
    this.debounce_typing = true;

    return true;
  }

  set_ignore_events(bool) {
    this.scroll(() => {
      if (this.focused) {
        if (bool)
          this.elem.body.classList.add('hide-events');
        else
          this.elem.body.classList.remove('hide-events');
      }

      this.ignore_events = bool;
    });
  }

  // runs stay folded either way; this only shows summaries or rows
  set_collapse_events(bool) {
    this.scroll(() => {
      if (this.focused)
        this.elem.body.classList.toggle('collapse-events', bool);
      this.collapse_events = bool;
    });
  }

  set_connected(bool, message) {
    this.connected = bool;
    this.update_nav();
  }

  // Whether the server takes reactions; without them the list's react
  // buttons are hidden (lierc.css), and existing reactions can't be
  // toggled.
  // Whether the server takes replies (+reply); without them the list's
  // reply buttons are hidden (lierc.css).
  set_can_reply(bool) {
    this.elem.list.classList.toggle('no-reply', !bool);
  }

  set_can_react(bool) {
    this.elem.list.classList.toggle('no-react', !bool);
  }

  set_show_nicklist(bool) {
    this.scroll(() => {
      if (bool)
        this.elem.body.classList.add('show-nicklist');
      else
        this.elem.body.classList.remove('show-nicklist');

      this.show_nicklist = bool;
    });
  }

  add_ignore(nick) {
    if (this.ignore_nicks.indexOf(nick) == -1) {
      this.ignore_nicks.push(nick);
    }
  }

  remove_ignore(nick) {
    const i = this.ignore_nicks.indexOf(nick);
    if (i != -1) {
      this.ignore_nicks.splice(i, 1);
    }
  }

  add_monospace_nick(nick) {
    if (this.monospace_nicks.indexOf(nick) == -1) {
      this.monospace_nicks.push(nick);
    }
    this.scroll(() => {
      this.elem.list.querySelectorAll(`li.message .message-nick[data-nick="${nick}"]`)
        .forEach((line) => {
          line.parentNode.parentNode.classList.add('monospace');
        });
    });
  }

  remove_monospace_nick(nick) {
    const i = this.monospace_nicks.indexOf(nick);
    if (i != -1) {
      this.monospace_nicks.splice(i, 1);
    }
    this.scroll(() => {
      this.elem.list.querySelectorAll(`li.message .message-nick[data-nick="${nick}"]`)
        .forEach((line) => {
            line.parentNode.parentNode.classList
              .remove('monospace', 'monospace-start', 'monospace-end');
         });
    });
  }

  last_seen_separator() {
    if (this.last_seen) {
      let msg = this.elem.list.querySelector(`li[data-message-id="${this.last_seen}"]`);
      if (!msg) return;

      // never between a run's rows: above its summary when the run went
      // on after the last-read row, after the run when it ended there
      if (msg.summary && msg != msg.summary.rows[msg.summary.rows.length - 1]) {
        const summary = msg.summary;
        this.scroll(() => {
          this.elem.list.querySelector('.last-read')?.remove();
          const sep = document.createElement('DIV');
          sep.classList.add('last-read');
          summary.before(sep);
        });
        return;
      }

      // the next shown row: skipping hidden ones (events) and anything that
      // isn't an element, like the whitespace a date separator's template
      // leaves around it, which getComputedStyle throws on
      let next_visible;
      for (let n = msg.nextSibling; n; n = n.nextSibling) {
        if (n.nodeType != 1)
          continue;
        if (getComputedStyle(n).display != "none") {
          next_visible = n;
          break;
        }
        msg = n;
      }

      if (next_visible) {
        this.scroll(() => {
          let sep = this.elem.list.querySelector('.last-read');
          if (sep) {
            sep.parentNode.removeChild(sep);
          }

          sep = document.createElement('DIV');
          sep.classList.add('last-read');

          msg.parentNode.insertBefore(sep, msg.nextSibling);

          if (msg.classList.contains('monospace')) {
            msg.classList.add('monospace-end');
          }
        });
      }
    }
  }

  scroll_bottom(set) {
    const s = this.scroller.scrollHeight;

    if (set !== undefined) {
      if (set <= 5) {
        this.scroller.scrollTop = s;
        return set;
      }
      const h = this.scroller.clientHeight;
      this.set_scroll_top((s - h) - set);
      return set;
    }

    const h = this.scroller.clientHeight;
    const t = this.scroller.scrollTop;
    const b = s - (t + h);
    return b;
  }

  // Sets the scroll position; on iOS it stops momentum scrolling first,
  // which would otherwise carry on from the old position.
  set_scroll_top(t) {
    this.scroller.scrollTop = t;
    if (window.navigator.userAgent.match(/iP(hone|ad)/i)) {
      this.scroller.style.overflowY = 'hidden';
      requestAnimationFrame(() => {
        this.scroller.style.overflowY = 'visible';
      });
    }
  }
}
