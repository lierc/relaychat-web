import { Emoji } from "./emoji.js";
import { Unformat } from "./format.js";
import { IMAGE_PROXY, load_image } from "./image-proxy.js";
import { privmsg_lines } from "./split.js";
import { reply_lines } from "./reply.js";
import { upload_image } from "./upload.js";
import { open_popover, popover_open } from "./popover.js";
import { paste_text } from "./paste.js";
import { LongPress } from "./long-press.js";

export const UIEvents = function(app) {
  const mac = /^Mac/.test(window.navigator.platform);
  const narrow = window.matchMedia('(max-width: 800px)'); // lierc.css's mobile layout

  function clickTouchEvent(el, f) {
    ['click', 'touch'].forEach((type) => {
      el.addEventListener(type, f);
    });
  }

  // Shows the image `step` places on (wrapping) in an image popup.
  const step_image_popup = (dialog, step) => {
    const n = dialog.images.length;
    dialog.image = (dialog.image + step + n) % n;
    show_image_popup(dialog);
  };

  // The popup's image: through the proxy as it is, else from its own URL
  // (load_image)
  const show_image_popup = (dialog) => {
    const href = dialog.images[dialog.image];
    const img = dialog.el.querySelector('img.image-popup');
    img.removeAttribute('referrerpolicy');
    load_image(img, `${IMAGE_PROXY}/${href}`, href);
  };

  document.addEventListener("keydown", (e) => {
    const mods = {
      meta: e.altKey,
      shift: e.shiftKey,
      ctrl: e.ctrlKey,
      cmd: e.metaKey
    };

    // Escape on a dialog is the dialog's own (popover.js open_modal)
    // the image popup: ←/→ step through the message's images
    if (app.overlayed() && (e.key == "ArrowLeft" || e.key == "ArrowRight")
             && !mods.meta && !mods.ctrl && !mods.cmd && !mods.shift
             && app.dialog.images?.length > 1) {
      e.preventDefault();
      step_image_popup(app.dialog, e.key == "ArrowRight" ? 1 : -1);
      return;
    }
    else if (app.overlayed()) {
      return;
    }
    else if (e.which == 27) {
      const open = document.querySelectorAll('.popup-toggle.open,.flex-wrap.open');
      open.forEach((el) => {
        el.classList.remove('open');
      });
      // Esc with nothing open to close cancels a reply: not when it closes
      // a popup, a popover (the nick card: the browser closes it), the
      // :emoji suggestions or the switcher (handled below)
      if (!open.length && !popover_open() && !app.focused?.editor.emoji.open
          && !app.elem.switcher.classList.contains('open'))
        app.cancel_reply();
    }

    /* the :name emoji list takes its keys first, before enter sends */
    if (app.focused?.editor.emoji.keydown(e))
      return;

    /* task switcher is open, special keys */
    if (app.elem.switcher.classList.contains('open')) {
      //escape
      if (e.which == 27) {
        app.hide_switcher();
        app.focus_input();
        return;
      }
      // down or tab
      else if (e.which == 40 || e.which == 9) {
        e.preventDefault();
        const items = app.elem.nav.querySelectorAll('li[data-name].candidate.match');

        for (let i=1; i < items.length; i++) {
          if (items[i - 1].classList.contains("selected")) {
            items[i - 1].classList.remove('selected');
            items[i].classList.add('selected');
            return;
          }
        }
      }
      // up
      else if (e.which == 38) {
        e.preventDefault();
        const items = app.elem.nav.querySelectorAll('li[data-name].candidate.match');

        for (let i=0; i < items.length - 1; i++) {
          if (items[i + 1].classList.contains("selected")) {
            items[i + 1].classList.remove('selected');
            items[i].classList.add('selected');
            return;
          }
        }
      }
      // enter
      else if (e.which == 13) {
        const selected = app.elem.nav.querySelector('li.selected');
        if (selected) {
          e.preventDefault();
          const id = selected.getAttribute('data-panel-id');
          app.focus_panel(id);
          app.hide_switcher();
          return;
        }
      }
    }

    /* enter, send input */
    if (e.which == 13 && !mods['shift']) {
      e.preventDefault();
      send_submit();
      return;
    }
    /* panel up */
    else if (e.which == 38 && mods['meta']) {
      e.preventDefault();
      mods['shift'] ? app.prev_unread_panel() : app.prev_panel();
      return;
    }
    /* panel down */
    else if (e.which == 40 && mods['meta']) {
      e.preventDefault();
      mods['shift'] ? app.next_unread_panel() : app.next_panel();
      return;
    }
    /* toggle task switcher */
    else if ((e.which == 75 || e.which == 84) && mods['meta']) {
      e.preventDefault();
      app.toggle_switcher();
      return;
    }
    /* toggle nick list */
    else if (!mac && e.which == 186 && mods['meta']) {
      document.querySelector('#toggle-nicks').click();
      return;
    }

    const c = String.fromCharCode(e.which);

    /* jump to panel by number */
    if (!mac && (mods['cmd'] || (!mods['ctrl'] && mods['meta'])) && c.match(/^[1-9]$/)) {
      const panels = app.elem.nav.querySelectorAll('#channels li,#privates li');
      if (panels[c - 1]) {
        app.focus_panel(panels[c - 1].getAttribute("data-panel-id"));
        return;
      }
    }

    if (!mac && (mods['cmd'] || (!mods['ctrl'] && mods['meta'])) && c == '0') {
      app.focus_panel('highlights');
    }

    if (app.focused) {
      /* send to editor (bold, italic, tab complete) */
      if (app.focused.editor.focused) {
        if (e.which == 33 || e.which == 34) {
          app.focused.scroller.focus();
          requestAnimationFrame(() => {
            app.focus_input();
          });
        }
        app.focused.editor.keydown(e, mods);

        if (!mods['meta'] && !mods['ctrl'] && !mods['cmd']) {
          app.maybe_send_typing(app.focused, c);
        }
      }
      /* focus input area on a-z 0-9 keys */
      else if (
        e.target.nodeName != "INPUT"
        && e.target.nodeName != "TEXTAREA"
        && ! mods['meta'] && ! mods['ctrl'] && ! mods['cmd']
        && ( c.match(/[a-zA-Z0-9\/]/) || e.which == 191 )
      ) {
        app.focus_input();
      }
    }
  });

  app.elem.switcher.addEventListener("input", (e) => {
    let val = app.elem.switcher.querySelector('input').value;
    const items = app.elem.nav.querySelectorAll('#meta-channels li[data-name], #channels li[data-name], #privates li[data-name]');

    val = val.toLowerCase();
    const matches = [];
    const misses  = [];
    if (val) {
      for (let i=0; i < items.length; i++) {
        const item = items[i];
        const text = item.getAttribute("data-name").toLowerCase()

        if (text.indexOf(val) != -1) {
          matches.push(item);
        }
        else {
          misses.push(item);
        }
      }
    }
    else {
      for (let i=0; i < items.length; i++) {
        const item = items[i];
        if (item.classList.contains("unread")) {
          matches.push(item);
        }
        else {
          misses.push(item);
        }
      }
    }

    for (let i=0; i < matches.length; i++) {
      matches[i].classList.add("match");
    }
    for (let i=0; i < misses.length; i++) {
      misses[i].classList.remove("match");
    }

    for (let i=0; i < items.length; i++) {
      if (items[i].classList.contains("selected")) {
        if (items[i].classList.contains("match"))
          return;
        for (let j=i; j < items.length; j++) {
          if (items[j].classList.contains("match")) {
            items[i].classList.remove("selected");
            items[j].classList.add("selected");
            return;
          }
        }
        for (let k=i; k >= 0; k--) {
          if (items[k].classList.contains("match")) {
            items[i].classList.remove("selected");
            items[k].classList.add("selected");
            return;
          }
        }
      }
    }
  });

  window.addEventListener("blur", (e) => {
    app.window_focused = false;

    if (app.focused) {
      app.save_seen(app.focused);
    }
  });

  window.addEventListener("focus", (e) => {
    app.window_focused = true;
    app.clear_background();
    app.focus_input();
    app.update_title();

    if (app.focused) {
      app.save_seen(app.focused);
    }
  });

  document.addEventListener('click', (e) => {
    // a nick (on a chat line, or anywhere in its nick list row) opens
    // its card beside it
    const row = e.target.closest?.('#nicks li');
    const nick_el = row?.querySelector('[data-nick]')
      ?? e.target.closest?.('[data-nick]');
    if (nick_el && !e.target.closest('.popover')) {
      e.preventDefault();
      const prefix = nick_el.closest('li.message')?.irc_message?.Prefix;
      app.open_nick_card(row ?? nick_el, nick_el.getAttribute('data-nick'), prefix);
    }
    document.querySelectorAll('.popup-toggle.open').forEach((el) => {
      if (!el.contains(e.target)) {
        el.classList.remove('open');
      }
    });
    // The header's menu closes the same way. On mobile the open menu is the
    // whole screen (the nav replaces the chat), so it stays open there.
    if (app.elem.flex_wrap.classList.contains('open')
        && !narrow.matches
        && !e.target.closest('.flex-wrap-left header, #global-controls')) {
      app.elem.flex_wrap.classList.remove('open');
    }
  });

  function join_click(e) {
    e.preventDefault();
    app.elem.flex_wrap.classList.remove('open');
    const dialog = app.new_dialog("join", {
      connections: Object.values(app.connections)
    });

    dialog.el.addEventListener('submit', async (e) => {
      e.preventDefault();
      const channel = dialog.el.querySelector('input[name=channel]').value;
      const select = dialog.el.querySelector('select');
      const conn = select.options[select.selectedIndex].value;
      try {
        await app.api.post(`/connection/${conn}`, {
          body: `JOIN ${channel}`,
          headers: {
            'content-type': "application/irc",
          }
        });
        app.close_dialog();
      }
      catch (e) {
        app.close_dialog();
        alert(`Error: ${e}`);
      }
    });
  }

  // opens (or focuses) a private panel with a nick; nothing is sent until
  // the first message, as with /query <nick>
  function new_private_click(e) {
    e.preventDefault();
    app.elem.flex_wrap.classList.remove('open');
    const dialog = app.new_dialog("new_private", {
      connections: Object.values(app.connections)
    });

    dialog.el.addEventListener('submit', (e) => {
      e.preventDefault();
      const nick = dialog.el.querySelector('input[name=nick]').value.trim();
      const select = dialog.el.querySelector('select');
      const conn = app.connections[select.options[select.selectedIndex]?.value];
      const error = dialog.el.querySelector('.new-private-error');
      const problem = !conn ? "Pick a network"
        : /[\s,]/.test(nick) || nick.startsWith(":") ? "A nick can't have spaces, commas or a leading colon"
        : conn.is_channel(nick) ? "That's a channel name: use Join channel"
        : "";
      if (problem) {
        error.textContent = problem;
        error.hidden = false;
        return;
      }
      app.close_dialog();
      app.add_panel(nick, conn.id, { focus: true });
    });
  }

  document.querySelectorAll('#global-controls li.link').forEach((el) => {
    el.addEventListener('click', (e) => {
      app.elem.flex_wrap.classList.remove('open');
    });
  });

  document.querySelectorAll('.join-channel').forEach((el) => {
    el.addEventListener('click', join_click);
  });

  document.querySelectorAll('.new-private').forEach((el) => {
    el.addEventListener('click', new_private_click);
  });

  document.querySelectorAll('.add-connection').forEach((el) => {
    el.addEventListener('click', (e) => app.config_modal(e));
  });

  // which sections are collapsed, per device: { <list id>: true|false };
  // a section not in it keeps index.html's default (Networks collapsed)
  const saved_collapsed = () => {
    try {
      const v = JSON.parse(localStorage.getItem('nav-collapsed'));
      return v && typeof v == 'object' ? v : {};
    } catch {
      return {};
    }
  };

  document.querySelectorAll('#nav .nav-title.expandable')
    .forEach((el) => {
      const list = el.nextElementSibling.id;
      const saved = saved_collapsed();
      if (typeof saved[list] == 'boolean')
        el.classList.toggle('collapsed', saved[list]);

      // anywhere on the heading but its + (join, message, add) toggles it
      el.addEventListener('click', (e) => {
        if (!e.target.closest('.join-channel, .new-private, .add-connection')) {
          e.preventDefault();
          const collapsed = el.classList.toggle('collapsed');
          try {
            localStorage.setItem('nav-collapsed', JSON.stringify({ ...saved_collapsed(), [list]: collapsed }));
          } catch {}
        }
      });
    });

  clickTouchEvent(document.querySelector('#view-log'), (e) => {
    e.preventDefault();
    app.open_log(app.focused);
  });

  clickTouchEvent(document.querySelector('#share-channel'), (e) => {
    e.preventDefault();
    if (app.focused?.type == "channel")
      app.share_channel(app.focused);
  });

  clickTouchEvent(document.querySelector('#part-channel'), (e) => {
    e.preventDefault();
    if (app.focused?.type == "channel")
      app.part_channel(app.focused.name, app.focused.connection);
  });

  clickTouchEvent(document.querySelector('#close-private'), (e) => {
    e.preventDefault();
    if (app.focused?.type == "private")
      app.close_panel(app.focused.id);
  });

  clickTouchEvent(document.querySelector('#toggle-hideevents a'), (e) => {
    e.preventDefault();
    app.focused.set_ignore_events(!app.focused.ignore_events);
    app.update_pref(`${app.focused.id}-ignore-events`, app.focused.ignore_events);
  });

  clickTouchEvent(document.querySelector('#toggle-collapseevents a'), (e) => {
    e.preventDefault();
    app.focused.set_collapse_events(!app.focused.collapse_events);
    app.update_pref(`${app.focused.id}-collapse-events`, app.focused.collapse_events);
  });

  clickTouchEvent(document.querySelector('#toggle-sendtyping a'), (e) => {
    e.preventDefault();
    app.focused.set_send_typing(!app.focused.send_typing);
    app.update_pref(`${app.focused.id}-send-typing`, app.focused.send_typing);
  });

  clickTouchEvent(document.querySelector('#toggle-hideembeds a'), (e) => {
    e.preventDefault();
    app.focused.set_collapse_embeds(!app.focused.collapse_embeds);
    app.update_pref(`${app.focused.id}-collapse-embeds`, app.focused.collapse_embeds);
  });

  clickTouchEvent(document.querySelector('#toggle-nicks'), (e) => {
    e.preventDefault();
    app.focused.set_show_nicklist(!app.focused.show_nicklist);
    app.update_pref(`${app.focused.id}-show-nicklist`, app.focused.show_nicklist);
  });

  app.elem.emoji.addEventListener('click', (e) => {
    e.preventDefault();

    if (e.target.matches('li[data-chars]')) {
      app.focus_input(true);
      document.execCommand("insertText", false, e.target.getAttribute('data-chars'));
      app.elem.emoji.classList.remove("open");
    }
    if (e.target.matches('#emoji')) {
      e.target.classList.toggle('open');
      if (e.target.classList.contains('open'))
        Emoji.open(app.elem.emoji, !app.mobile);
    }
  });

  function send_submit() {
    const input = app.elem.input.querySelector(".input");
    const panel = app.panels[input.getAttribute('data-panel-id')];

    const uploading = input.querySelector('.uploading');
    if (uploading) {
      alert("Please wait for upload to complete.");
      return;
    }

    let text = input.textContent.trim();
    if (text == "") return;

    panel.editor.history.record();
    app.clear_typing();

    let value = Unformat(input.innerHTML);
    input.innerHTML = "";
    panel.editor.save_selection();
    value = value.replace("\u200b", ""); // ew
    text = text.replace("\u200b", ""); // ew

    const connection = app.connections[panel.connection];
    const send = [];

    if (text.substring(0,1) == "/") {
      try {
        const val = app.commands.handle(panel, value.substring(1));
        if (val)
          send.push(val);
      }
      catch (e) {
        console.error(e);
        alert(e);
        return;
      }
    }
    else if (panel.type == "status") {
      throw "Can not message a status";
    }
    else {
      try {
        send.push(...privmsg_lines(panel.name, value, connection.nick));
      }
      catch (e) {
        alert(e.message);
        return;
      }
    }

    // a reply: +reply on the first message line, never on a command's
    if (app.replying?.panel_id == panel.id && text.substring(0,1) != "/") {
      send.splice(0, send.length, ...reply_lines(send, app.replying.msgid));
      app.cancel_reply();
    }

    // one at a time, in order, stopping at the first failure
    async function sendlines(lines) {
      for (const line of lines) {
        try {
          await app.api.post(`/connection/${panel.connection}`, {
            headers:{
              'content-type': 'application/irc',
            },
            body: line
          });
        }
        catch (e) {
          alert(`Error: ${e}`);
          return;
        }
      }
    }

    // a /who's replies show in the status panel (connection.js)
    if (send.some((line) => /^WHO\b/i.test(line)))
      connection.who_sent();
    sendlines(send);
    app.send_stop_typing(panel);
  }

  document.getElementById('image-upload-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submit = e.target.querySelector('input[name="upload"]');
    const image = e.target.querySelector('input[name="image"]');
    const files = image.files;

    if (files.length == 0 || !files[0].type.match(/^(?:image|video)/)) {
      alert("Must select an image or video file");
      return;
    }

    submit.setAttribute('disabled','disabled');

    let link;
    try {
      link = await upload_image(files[0]);
    }
    catch (error) {
      submit.removeAttribute('disabled');
      // a network failure says nothing, as before
      if (error.network)
        app.focus_input(true);
      else
        alert(error.message);
      return;
    }

    submit.removeAttribute('disabled');
    app.focus_input(true);
    document.execCommand("insertText", false, link);
    document.getElementById('upload').classList.remove('open');
    image.value = null;
  });

  clickTouchEvent(document.getElementById('upload'), (e) => {
    if (e.target.matches('#upload')) {
      e.preventDefault();
      e.target.classList.toggle("open");
    }
  });

  clickTouchEvent(document.getElementById("logins"), (e) => {
    e.preventDefault();
    app.show_logins();
  });

  clickTouchEvent(document.getElementById("help"), (e) => {
    e.preventDefault();
    app.new_dialog("help");
  });

  clickTouchEvent(document.getElementById('logout'), (e) => {
    e.preventDefault();

    if (!confirm("Are you sure you want to log out?"))
      return;

    app.api.logout();
  });

  window.addEventListener('resize', (e) => {
    if (app.focused) {
      app.focused.scroll_bottom(0);
      app.focused.resize_filler();
    }
  });

  document.addEventListener('copy', (e) => {
    if (app.overlayed() || app.mobile)
      return;

    e.preventDefault();

    const selected = window.getSelection().toString().split("\n");
    const lines = [];

    let nick;

    for (const i in selected) {
      const line = selected[i].trim();

      if (line.match(/^\d\d:\d\d$/))
        continue;

      if (! nick && line.match(/^< [^>]+>$/)) {
        nick = line;
        continue;
      }

      if (nick) {
        lines.push(`${nick} ${line}`);
        nick = null;
        continue;
      }

      if (line.match(/\S/))
        lines.push(line);
    }

    e.clipboardData.setData('Text', lines.join("\n"));
  });

  // A paste into the message box, or with nothing to type in focused, goes
  // in the message box: its text (paste.js), else an image, uploaded; one
  // into any other field (our card's, a card's message box, the switcher)
  // is the browser's.
  document.addEventListener('paste', async (e) => {
    if (app.overlayed())
      return;
    const field = e.target.closest?.('input, textarea, [contenteditable="true"]');
    if (field && !field.closest('#input'))
      return;

    const clipboard = (e.clipboardData || e.originalEvent.clipboardData);
    // text first: a link shared from iOS can come with a preview image,
    // which isn't what was meant to be pasted
    const text = paste_text(clipboard);
    if (text) {
      e.preventDefault();
      app.focus_input();
      document.execCommand("insertText", false, text);
      return;
    }

    const items = clipboard.items;
    for (const i in items) {
      if (items[i].type && items[i].type.match(/^image\//)) {
        e.preventDefault();
        const span = document.createElement('SPAN');
        span.classList.add('uploading');
        span.textContent = '[Uploading image...]';
        app.focus_input();
        app.focused.editor.append_elem(span);

        // clipboard items can't be read once the paste event is over
        const type = items[i].type;
        const blob = items[i].getAsFile();

        const response = await fetch("https://relaychat.party/img/", {
          method: "PUT",
          headers: { "content-type": type },
          body: blob
        });
        const res = await response.json();
        if (response.status != 200) {
          const err = res['data'] ? res['data']['error'] : res['error'];
          alert(err);
          span.parentNode.removeChild(span);
          return;
        }
        span.textContent = res.data.link;
        span.classList.remove('uploading');
        app.focused.editor.move_cursor_after(span);
        return;
      }
    }
    // nothing we handle: the browser's own paste
  });

  clickTouchEvent(document.querySelector('.flex-wrap-left header'), (e) => {
    e.preventDefault();
    app.elem.flex_wrap.classList.toggle('open');
  });

  clickTouchEvent(document.getElementById('settings'), (e) => {
    e.preventDefault();
    app.show_settings();
  });

  app.elem.panel.addEventListener('click', (e) => {
    if (!e.target.matches('.embed-toggle'))
      return;

    e.preventDefault();
    const toggle = e.target;
    const embed = JSON.parse(toggle.getAttribute('data-embed'));

    toggle.classList.toggle('hidden');
    if (toggle.classList.contains('hidden')) {
      const wrap = document.querySelector(`.embed-wrap[data-embed-id='${embed.id}']`);
      wrap.parentNode.parentNode.removeChild(wrap.parentNode);
    }
    else {
      app.focused.scroll(() => {
        const a = toggle.previousSibling;
        app.focused.embed(a, embed, true);
      });
    }
  });

  app.elem.panel.addEventListener('click', (e) => {
    if (!e.target.matches('.image-wrap img'))
      return;

    e.preventDefault();
    const img  = e.target;
    const link = e.target.parentNode;
    const href = link.href;

    // the message's images, in order, for ←/→ (step_image_popup)
    const message = img.closest('.message-text') || img.closest('li');
    const images = [...message.querySelectorAll('.image-wrap a > img')]
      .map((i) => i.parentNode.href);

    const dialog = app.new_dialog("image_popup", {
      href: href,
      many: images.length > 1,
    });
    dialog.images = images.length ? images : [href];
    dialog.image = Math.max(0, dialog.images.indexOf(href));
    show_image_popup(dialog);

    // the arrows step; a click anywhere else (the image too) closes it
    dialog.el.addEventListener('click', (e) => {
      const step = e.target.closest('.image-prev') ? -1
        : e.target.closest('.image-next') ? 1 : 0;
      e.preventDefault();
      if (step)
        step_image_popup(dialog, step);
      else
        dialog.close();
    });
  });

  app.elem.topic.addEventListener('click', function(e) {
    if (app.focused) {
      if (e.target.nodeName != 'A') {
        const elem = this;
        app.focused.scroll(() => {
          elem.classList.toggle('expanded');
        });
      }
    }
  });

  app.elem.panel.addEventListener('click', (e) => {
    if (!e.target.matches('li.message time'))
        return;

    const msg = e.target;
    let panel;

    let p = msg;
    while ( p && !p.matches('li.message')) {
      p = p.parentNode;
    }

    if (p.getAttribute('data-panel-id')) {
      const panel_id = p.getAttribute('data-panel-id');
      panel = app.panels[panel_id];
    }
    else {
      panel = app.focused;
    }

    const from = new Date(msg.getAttribute('data-time') * 1000);
    const to = new Date((msg.getAttribute('data-time') + (60 * 60 * 24)) * 1000);
    let href = `${panel.log_url}/date/`;

    const from_year = from.getYear() + 1900;
    let from_month = String(from.getMonth() + 1);
    if (from_month.length == 1) {
      from_month = `0${from_month}`;
    }

    const to_year = to.getYear() + 1900;
    let to_month = String(to.getMonth() + 1);
    if (to_month.length == 1) {
      to_month = `0${to_month}`;
    }

    let from_day = String(from.getDate());
    if (from_day.length == 1) {
      from_day = `0${from_day}`;
    }

    let to_day = String(to.getDate());
    if (to_day.length == 1) {
      to_day = `0${to_day}`;
    }

    href += `${from_year}-${from_month}-${from_day}/`;
    href += `${to_year}-${to_month}-${to_day}/`;

    href += `message/${p.getAttribute('data-message-id')}`;
    window.open(href);
  });

  app.elem.panel.addEventListener('click', (e) => {
    if (!e.target.matches(
      '.embed-wrap[data-embed-id]:not(.open),' +
      '.embed-wrap[data-embed-id]:not(.open) *'
    ))
      return;

    e.preventDefault();

    let p = e.target;
    while (p && !p.matches('.embed-wrap[data-embed-id]')) {
      p = p.parentNode;
    }
    const id = p.getAttribute('data-embed-id');
    const a = document.querySelector(`.embed-toggle[data-embed-id='${id}']`);
    const embed = JSON.parse(a.getAttribute('data-embed'));

    if (embed.type == "link") {
      window.open(embed.url);
      return;
    }

    app.focused.scroll(() => {
      p.classList.add('open');
      p.innerHTML = embed.html;

      const head = document.querySelector('head');
      p.querySelectorAll('script').forEach((el) => {
        const s = el.parentNode.removeChild(el);
        const script = document.createElement('SCRIPT');
        const attrs = s.attributes;
        for (let i=0; i < attrs.length; i ++) {
          script.setAttribute(attrs[i].name, attrs[i].value);
        }
        script.innerHTML = s.innerHTML;
        head.appendChild(script);
      });
    });

    let h = p.clientHeight;
    const panel = app.focused;

    const m = new MutationObserver((s) => {
      const u = p.clientHeight;
      if (!panel.is_scrolled())
        panel.scroller.scrollTop += u - h;
      h = u;
    });

    const c = {
      childList: true,
      attributes: true,
      subtree: true,
      attributeFilter: ['class','style']
    };
    m.observe(p, c);

    setTimeout(() =>{ m.disconnect(); }, 10000);
  });

  // the reply button in a message's hover box
  app.elem.panel.addEventListener('click', (e) => {
    const button = e.target.closest('.message-reply');
    if (!button)
      return;
    button.closest('.message-controls')?.classList.remove('open');
    app.start_reply(app.focused, button.closest('li.message'));
  });

  document.querySelector('#reply-bar .reply-cancel').addEventListener('click', () => {
    app.cancel_reply();
    app.focus_input();
  });

  // a reply's original line, its nick or text (not the empty rest of the
  // line): jump to the original, where it's loaded (not in Highlights,
  // whose rows come from many panels)
  app.elem.panel.addEventListener('click', (e) => {
    const line = e.target.closest('.reply-original-nick, .reply-original-text')
      ?.closest('.reply-original');
    if (!line || line.closest('li.search'))
      return;
    const li = line.closest('li[data-reply-to]');
    app.focused?.jump_to(li.getAttribute('data-reply-to'));
  });

  app.elem.panel.addEventListener('click', (e) => {
    if (!e.target.matches('.message-react, .message-react *'))
      return;

    const target = e.target;
    let react = target;
    let controls = target;

    while (react && !react.matches('.message-react')) {
      react = react.parentNode;
    }

    while (controls && !controls.matches('.message-controls')) {
      controls = controls.parentNode;
    }

    if (target.matches('.message-react')) {
      react.classList.toggle('open');
      if (react.classList.contains('open')) {
        Emoji.open(react, !app.mobile);
        controls.classList.add('open');
      }
      else {
        controls.classList.remove('open');
      }
    }
    if (target.matches('li[data-chars]')) {
      const emoji = target.getAttribute('data-chars');
      let message = react;
      while (message && !message.matches("li.message")) {
        message = message.parentNode;
      }
      const id = message.getAttribute('data-message-server-id');
      const panel = app.focused;

      react.classList.remove('open');
      controls.classList.remove('open');

      app.send_reaction(panel, id, emoji, false);
    }
  });

  // Touch has no tooltips: a long press on a reaction shows who reacted
  // (its title's sentence) in a popover, and its click doesn't react. The
  // reaction is marked held once the press counts; the popover opens when
  // the finger lifts (opened earlier, the lift outside it would close it).
  let pressed_reaction = null;
  let swallow_click = false;
  const reaction_press = new LongPress({
    on_fire: () => pressed_reaction?.classList.add('held'),
  });
  const show_reactors = (group) => {
    const nicks = (group.getAttribute('data-nicks') || "").split(",").filter((n) => n);
    const who = document.createElement('P');
    who.className = "reaction-who";
    who.textContent = Emoji.reaction_title(group.getAttribute('data-emoji'), nicks);
    open_popover(group, who, { class: "reaction-who-popover", side: "above" });
  };
  const end_press = () => {
    pressed_reaction?.classList.remove('held');
    pressed_reaction = null;
  };
  app.elem.panel.addEventListener('pointerdown', (e) => {
    // a long press isn't always followed by a click: only its own is
    // swallowed
    swallow_click = false;
    if (e.pointerType != "touch")
      return;
    const group = e.target.closest('.reactions .reaction');
    if (!group) {
      reaction_press.cancel();
      end_press();
      return;
    }
    end_press();
    pressed_reaction = group;
    reaction_press.down(e.pointerId, e.clientX, e.clientY);
  });
  app.elem.panel.addEventListener('pointermove', (e) => {
    if (e.pointerType == "touch")
      reaction_press.move(e.pointerId, e.clientX, e.clientY);
  });
  app.elem.panel.addEventListener('pointerup', (e) => {
    if (e.pointerType != "touch")
      return;
    const group = pressed_reaction;
    // swallowed even when the reaction went while held: the click would
    // land on whichever slid under the finger
    if (reaction_press.up(e.pointerId)) {
      swallow_click = true;
      if (group?.isConnected)
        show_reactors(group);
    }
    end_press();
  });
  // a scroll takes the touch over (pointercancel): no press
  app.elem.panel.addEventListener('pointercancel', () => {
    reaction_press.cancel();
    end_press();
  });
  // Android's long press menu, during a touch press only: a right-click
  // (or the menu key) on a reaction still gets the browser's menu
  app.elem.panel.addEventListener('contextmenu', (e) => {
    if (pressed_reaction && e.target.closest('.reactions .reaction'))
      e.preventDefault();
  });

  app.elem.panel.addEventListener('click', (e) => {
    if (!e.target.matches('.reactions .reaction, .reactions .reaction *'))
      return;

    e.preventDefault();
    if (swallow_click) {
      swallow_click = false;
      return;
    }

    let group = e.target;
    while (group && !group.matches('.reaction')) {
      group = group.parentNode;
    }

    let message = group;
    while (message && !message.matches('li.message')) {
      message = message.parentNode;
    }

    if (!message)
      return;

    const panel_id = message.getAttribute('data-panel-id');
    const panel = panel_id ? app.panels[panel_id] : app.focused;

    app.send_reaction(
      panel,
      message.getAttribute('data-message-server-id'),
      group.getAttribute('data-emoji'),
      group.classList.contains('self')
    );
  });

  window.addEventListener("beforeunload", () => {
    if (app.focused) {
      app.focused.update_seen();
      app.save_seen(app.focused, true);
    }
  });

  app.elem.panel.addEventListener('transitionend', (e) => {
    if (e.target.matches('li.chat'))
      e.target.classList.remove('loading', 'loaded');
  });

  document.onselectionchange = function(e) {
    if (app.focused?.editor.focused) {
      app.focused.editor.save_selection();
    }
  };
};
