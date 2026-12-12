// The text a paste into the message box inserts: its plain text, else its
// URLs (iOS's Share → Copy puts a link on the clipboard only as a URL list,
// text/uri-list, with no plain text), else its HTML's text; each line
// trimmed, blank ones dropped. "" when there's nothing to insert.
export function paste_text(clipboard) {
  const get = (type) => clipboard.getData(type) || "";
  let text = get("text/plain");
  if (!text.trim()) {
    // one URL per line; lines starting with # are comments
    text = get("text/uri-list").split(/\r?\n/).filter((l) => !l.startsWith("#")).join("\n");
  }
  if (!text.trim())
    text = html_text(get("text/html"));
  return text.split(/[\r\n]/)
    .map((line) => line.trim())
    .filter((line) => /\S/.test(line))
    .join("\n");
}

// html_text is the text of an HTML fragment.
function html_text(html) {
  if (!html)
    return "";
  if (globalThis.DOMParser)
    return new DOMParser().parseFromString(html, "text/html").body.textContent || "";
  return html.replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}
