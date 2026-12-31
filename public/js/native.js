/* Bridge to a native shell (the Android app today, an iOS app later).
 *
 * The shell wraps this same web client in a WebView and adds what a browser cannot do:
 * talking with the screen locked, lock-screen and steering-wheel buttons, Android Auto.
 *
 *   native -> page   window.__earshotNative.cmd(name, arg)
 *                    mediaKey | mute | unmute | leave | sayAgain | whoAround | sos
 *                    join  { mode: 'everyone' | 'channel' | 'convoy', channel?, code? }
 *   page -> native   EarshotNative.hello()        once, when the page can take commands
 *                    EarshotNative.state(json)    on every change, and every 5 s while in a room
 *
 * The page works the same with no shell around it: the commands are still there (the
 * browser test uses them) and the state simply has nowhere to go.
 */
export function installNative(api) {
  const host = window.EarshotNative || null; // put there by the shell before the page loads
  let last = '';
  let lastAt = 0;
  const push = (force) => {
    if (!host || typeof host.state !== 'function') return;
    let json;
    try {
      json = JSON.stringify(api.state());
    } catch {
      return;
    }
    const now = Date.now();
    if (!force && json === last && now - lastAt < 5000) return;
    last = json;
    lastAt = now;
    try {
      host.state(json);
    } catch {
      /* the shell went away; nothing to tell */
    }
  };
  window.__earshotNative = {
    host: Boolean(host),
    log: [],
    state: () => api.state(),
    cmd(name, arg) {
      let a = arg;
      if (typeof a === 'string' && a) {
        try {
          a = JSON.parse(a);
        } catch {
          a = {};
        }
      }
      this.log.push(String(name));
      if (this.log.length > 50) this.log.shift();
      try {
        const done = api.cmd(String(name), a || {});
        if (done && done.then) done.then(() => push(true), () => push(true));
      } catch (err) {
        console.warn('native command failed', name, err);
      }
      push(true);
    },
  };
  setInterval(push, 400);
  if (host && typeof host.hello === 'function') {
    try {
      host.hello();
    } catch {
      /* ignore */
    }
  }
  push(true);
  return push;
}
