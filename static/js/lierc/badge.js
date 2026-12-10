// The app icon's badge (an installed app's dock, taskbar or home screen
// icon): the unseen highlights and private messages, the favicon's count
// (favicon.js). The count is also stored where the service worker reads
// it: while no relaychat is open, each push adds to it (service-worker.js,
// which uses the same cache and key), and the app sets it again once it's
// open. Without the badge API (Firefox) only the count is stored.
export const BADGE_CACHE = "relaychat-badge";
export const BADGE_KEY = "/badge-count";

export class AppBadge {
  #nav;
  #caches;
  #shown = null;

  constructor(nav = globalThis.navigator, caches = globalThis.caches) {
    this.#nav = nav;
    this.#caches = caches;
  }

  // show sets the badge to count (none for 0); unchanged counts are left.
  async show(count) {
    if (count === this.#shown)
      return;
    this.#shown = count;
    try {
      if (count > 0)
        await this.#nav?.setAppBadge?.(count);
      else
        await this.#nav?.clearAppBadge?.();
    }
    catch (e) {
      // refused, as iOS does without notification permission
    }
    try {
      const cache = await this.#caches?.open(BADGE_CACHE);
      await cache?.put(BADGE_KEY, new Response(String(count)));
    }
    catch (e) {
      // no Cache Storage here (an insecure context)
    }
  }
}
