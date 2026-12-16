export const Embed = {
  patterns: []
};

const NOEMBED = "https://noembed.com";

// An opened embed, as an iframe of noembed's /frame page: the embed's html
// and scripts run there, on noembed's origin, with no access to this page,
// its cookies or its storage, and each in a page of its own. The page
// reports its height (see the message listener below). style is the
// computed style of what it replaces: its color is the text color for
// plain html, and its color-scheme the page's, since a frame with a
// different scheme from ours gets an opaque backdrop.
Embed.frame = function(embed, style) {
  const params = new URLSearchParams({
    url: embed.url,
    maxwidth: 450,
    color: style.color,
    scheme: style.colorScheme,
  });
  const frame = document.createElement('IFRAME');
  frame.className = 'embed-frame';
  frame.src = `${NOEMBED}/frame?${params}`;
  // no top-level navigation; links open in new tabs
  frame.setAttribute('sandbox',
    'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-presentation');
  frame.setAttribute('allow', 'fullscreen; autoplay; encrypted-media; picture-in-picture');
  frame.setAttribute('allowfullscreen', '');
  return frame;
};

window.addEventListener('message', (e) => {
  if (e.origin !== NOEMBED || !Number.isFinite(e.data?.noembed_frame_height))
    return;
  for (const frame of document.querySelectorAll('iframe.embed-frame')) {
    if (frame.contentWindow === e.source) {
      frame.style.height = `${e.data.noembed_frame_height}px`;
      return;
    }
  }
});

let embed_id = 0;

Embed.embed_all = function(els, panel) {
  els.forEach((el) => {
    const links = el.querySelectorAll('.message-text a[href]:not(.processed)');
    links.forEach((link) => {
      Embed.embed(link, panel);
    });
  });
};

Embed.embed = async function(a, panel) {
  const href = a.href;
  const id = embed_id++;

  for (let i=0; i < Embed.patterns.length; i++) {
    if (Embed.patterns[i].test(href)) {
      const url = `//noembed.com/embed?url=${encodeURIComponent(href)}&maxwidth=450`;

      a.classList.add("processed");

      const response = await fetch(url);
      if (!response.ok)
        throw Error(response.statusText);
      const res = await response.json();

      if (! res.error) {
        panel.scroll(() => {
          const toggle = document.createElement('SPAN');
          res['id'] = `embed-${String(id)}`;
          toggle.setAttribute('data-embed', JSON.stringify(res));
          toggle.setAttribute('data-embed-id', res['id']);
          toggle.setAttribute("class", "embed-toggle");
          toggle.setAttribute("aria-hidden", "true");
          a.parentNode.insertBefore(toggle, a.nextSibling);
          panel.embed(a, res);
        });
      }

      return;
    }
  }
};

Embed.load = async function() {
  const response = await fetch("//noembed.com/providers");
  if (! response.ok)
    throw Error(response.statusText);
  const res = await response.json();

  for (const provider in res) {
    const p = res[provider].patterns;
    for (let i=0; i < p.length; i++) {
      Embed.patterns.push(new RegExp(p[i]));
    }
  }
};

Embed.load();
