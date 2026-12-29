// 远程桌面的画面：IronRDP 说 RDP、画到画布上，这里管证书核对、登录、键盘鼠标、大小、剪贴板、声音、断开重连。
import { audioPlayback, Backend, credentialsCallback, desktopScaleFactor, displayControl, displayUpdates, init } from "./iron/iron-remote-desktop-rdp.js";
import { CODES } from "./keys.js";

const WORDS = {
  "zh-CN": {
    connecting: "正在连接 {name}…",
    signIn: "登录 {name}",
    user: "用户名",
    password: "密码",
    connect: "连接",
    wrong: "用户名或密码不正确",
    denied: "此账号无权使用远程桌面",
    verify: "首次连接 {name}",
    verifyText: "请核对服务器证书的指纹：\n{key}",
    changed: "服务器证书已更改",
    changedText: "Windows 会定期更换远程桌面证书。如非此原因，可能有人在冒充此服务器。\n新的指纹：{key}",
    trust: "信任并连接",
    lost: "连接已断开",
    over: "远程桌面已结束",
    failed: "无法连接 {name}",
    soon: "{n} 秒后重新连接",
    retry: "重新连接",
    win: "Windows 键",
    keys: "键盘",
    clipboard: "剪贴板",
    clipboardHint: "远程桌面的剪贴板",
    send: "发送到远程桌面",
    scale: "缩放至窗口大小",
    actual: "原始大小",
    tools: "工具栏",
  },
  en: {
    connecting: "Connecting to {name}…",
    signIn: "Sign in to {name}",
    user: "Username",
    password: "Password",
    connect: "Connect",
    wrong: "Incorrect username or password",
    denied: "This account is not allowed to use Remote Desktop",
    verify: "First connection to {name}",
    verifyText: "Check the fingerprint of the server certificate:\n{key}",
    changed: "The server certificate has changed",
    changedText: "Windows replaces its Remote Desktop certificate periodically. Otherwise, someone may be impersonating this server.\nNew fingerprint: {key}",
    trust: "Trust and Connect",
    lost: "Disconnected",
    over: "The remote session has ended",
    failed: "Could not connect to {name}",
    soon: "Reconnecting in {n} s",
    retry: "Reconnect",
    win: "Windows Key",
    keys: "Keyboard",
    clipboard: "Clipboard",
    clipboardHint: "Clipboard of the remote desktop",
    send: "Send to Remote Desktop",
    scale: "Scale to Fit",
    actual: "Actual Size",
    tools: "Toolbar",
  },
};
/** 断了以后各等几秒再连，后面的都照最后一个 */
const WAITS = [1, 2, 5, 10];
/** 固定大小时的画面 */
const FIXED = [1920, 1080];
/** 出错的种类（iron-remote-desktop 的 IronErrorKind） */
const KINDS = { wrong: 1, logon: 2, denied: 3, proxy: 5 };
/** 这个插件自己的错误码：证书还没信任过 */
const UNTRUSTED = 16385;
/** 远程那边结束的原因：IronRDP 说的话里有这几个字的，换成自己的说法 */
const ENDS = [
  [/another user connected/i, "已在别处登录", "Signed in from another location"],
  [/logging off|forced logoff/i, "已注销", "Signed out"],
  [/administrative tool|disconnecting his or her session/i, "已在远程主机上断开", "Disconnected on the remote host"],
  [/idle session limit/i, "闲置时间过长", "Idle for too long"],
  [/active session limit/i, "已达到使用时长上限", "The session time limit was reached"],
  [/shutting down/i, "远程主机正在关机", "The remote host is shutting down"],
  [/rebooting/i, "远程主机正在重新启动", "The remote host is restarting"],
];
const LOCKS = ["ScrollLock", "NumLock", "CapsLock", "KanaMode"];
const { ClipboardData, DesktopSize, DeviceEvent, InputTransaction, SessionBuilder } = Backend;

const $ = (id) => document.getElementById(id);
const setup = JSON.parse($("setup").textContent);
const words = WORDS[setup.lang] ?? WORDS.en;
const say = (key, fill = {}) => words[key].replace(/\{(\w+)\}/g, (_, name) => fill[name] ?? "");
const { name } = setup;
const canvas = $("canvas");

/** 连着的那条 */
let session = null;
/** 第几次连：旧的一次说什么都不听 */
let round = 0;
let login = setup.login;
let { size } = setup;
/** 连上过：断了自己重连。没连上过的等用户点 */
let been = false;
let tries = 0;
let timer = 0;

for (const one of document.querySelectorAll("[data-text]")) one.textContent = say(one.dataset.text);
$("handle").title = say("tools");
document.title = name;

/** 中间那块：标题、说明、要用户做什么。什么都不给是收起来。 */
function card({ title, text = "", busy = false, form, act } = {}) {
  $("card").hidden = !title;
  $("card").classList.toggle("busy", busy);
  $("title").textContent = title ?? "";
  $("text").textContent = text;
  $("text").hidden = !text;
  $("login").hidden = !form;
  $("acts").hidden = !act;
  if (act) {
    $("act").textContent = act.text;
    $("act").onclick = act.run;
    $("act").focus();
  }
}

/** 问远程要多大的画面：跟随窗口的按屏幕的真像素要，字的大小由远程照比例放。 */
function wanted() {
  if (setup.size !== "resize") return { width: FIXED[0], height: FIXED[1], percent: 100 };
  const fit = (px) => Math.min(8192, Math.max(200, Math.round(px * devicePixelRatio)));
  return { width: fit(innerWidth) & ~1, height: fit(innerHeight), percent: Math.min(500, Math.max(100, Math.round(devicePixelRatio * 100))) };
}

async function connect() {
  clearTimeout(timer);
  const mine = ++round;
  drop();
  if (!login.user || !login.password) return ask();
  card({ title: say("connecting", { name }), busy: true });
  const { width, height, percent } = wanted();
  const [, domain = "", username] = /^(?:([^\\]+)\\)?(.*)$/s.exec(login.user);
  try {
    await ready;
    const now = await new SessionBuilder()
      .proxyAddress(new URL("ws", location.href.replace(/^http/, "ws")).href)
      .destination(setup.server)
      .authToken("-")
      .username("")
      .password("")
      .serverDomain("")
      .desktopSize(new DesktopSize(width, height))
      .renderCanvas(canvas)
      .setCursorStyleCallbackContext(null)
      .setCursorStyleCallback(cursor)
      .remoteClipboardChangedCallback((data) => copied(data))
      .forceClipboardUpdateCallback(() => void offer(sent))
      .extension(credentialsCallback(() => ({ username, password: login.password, domain })))
      .extension(displayControl(true))
      .extension(audioPlayback(sound))
      .extension(desktopScaleFactor(percent))
      .connect();
    if (mine !== round) return now.shutdown();
    session = now;
    const { width: w, height: h } = now.desktopSize();
    [canvas.width, canvas.height] = [w, h];
    [been, tries] = [true, 0];
    void fetch("up", { method: "POST" });
    card();
    canvas.hidden = $("bar").hidden = false;
    sized();
    fresh();
    canvas.focus();
    const end = await now.run();
    if (mine === round) over(end.reason());
  } catch (err) {
    if (mine === round) failed(err);
  }
}

function drop() {
  const old = session;
  session = null;
  canvas.hidden = $("bar").hidden = $("board").hidden = true;
  hush();
  try {
    old?.shutdown();
  } catch {}
}

/** 好好地结束了：注销、被别处的登录顶掉、管理员断开。不自己连回去，免得和别处来回抢。 */
function over(reason) {
  const known = ENDS.find(([said]) => said.test(reason));
  // 不认识的原样写，去掉前面 `[…]` 的分类
  const text = known ? known[setup.lang === "zh-CN" ? 1 : 2] : reason.replace(/^\[[^\]]*\]:?\s*/, "");
  drop();
  void fetch("over", { method: "POST" });
  card({ title: say("over"), text, act: { text: say("retry"), run: connect } });
}

function failed(err) {
  drop();
  const kind = typeof err?.kind === "function" ? err.kind() : 0;
  if (kind === KINDS.wrong || kind === KINDS.logon) return ask(say("wrong"));
  if (kind === KINDS.denied) return ask(say("denied"));
  if (typeof err?.rdcleanpathDetails === "function" && err.rdcleanpathDetails()?.errorCode === UNTRUSTED) return void verify();
  const said = typeof err?.backtrace === "function" ? err.backtrace() : String(err);
  console.error(said);
  // 连不上的是主机上的插件：IronRDP 写的是一串本机网址，没有用
  void lost(kind === KINDS.proxy ? "" : said.split("\n", 1)[0]);
}

/** 断了、没连上；`said` 是 IronRDP 说的，主机那边没有更清楚的原因才用。 */
async function lost(said = "") {
  const mine = round;
  const reason = (await fetch("reason").then((got) => got.text(), () => "")) || said;
  if (mine !== round) return;
  const title = say(been ? "lost" : "failed", { name });
  const act = { text: say("retry"), run: connect };
  if (!been) return card({ title, text: reason, act });
  let left = WAITS[Math.min(tries, WAITS.length - 1)];
  tries += 1;
  const tick = () => {
    if (left === 0) return connect();
    card({ title, text: [reason, say("soon", { n: left })].filter(Boolean).join("\n"), act });
    left -= 1;
    timer = setTimeout(tick, 1000);
  };
  tick();
}

function ask(wrong) {
  card({ title: say("signIn", { name }), form: true });
  $("user").value = login.user ?? "";
  $("password").value = "";
  $("wrong").hidden = !wrong;
  $("wrong").textContent = wrong ?? "";
  $(login.user ? "password" : "user").focus();
}
$("login").addEventListener("submit", (event) => {
  event.preventDefault();
  login = { user: $("user").value.trim(), password: $("password").value };
  void connect();
});

/** 没信任过、和上次不一样的证书：让用户核对，点了才往下走。密码这时还没有给出去。 */
async function verify() {
  const mine = round;
  const got = await fetch("cert").then((got) => got.json(), () => null);
  if (mine !== round) return;
  if (!got) return void lost();
  const run = async () => {
    await fetch(`trust?is=${encodeURIComponent(got.fingerprint)}`, { method: "POST" });
    if (mine === round) void connect();
  };
  card({
    title: say(got.changed ? "changed" : "verify", { name }),
    text: say(got.changed ? "changedText" : "verifyText", { key: got.fingerprint }),
    act: { text: say("trust"), run },
  });
}

// ---------- 大小 ----------

function sized() {
  const fit = Math.min(innerWidth / canvas.width, innerHeight / canvas.height);
  let ratio = size === "actual" ? 1 : fit;
  // 远程照窗口给的：一个像素对一个像素，不因为凑整差的那一点变糊
  if (setup.size === "resize" && Math.abs(fit * devicePixelRatio - 1) < 0.01) ratio = 1 / devicePixelRatio;
  canvas.style.width = `${canvas.width * ratio}px`;
  canvas.style.height = `${canvas.height * ratio}px`;
  $("size").textContent = say(size === "actual" ? "scale" : "actual");
}
// 远程的画面变了大小：IronRDP 只改画布，不说一声
new MutationObserver(sized).observe(canvas, { attributeFilter: ["width", "height"] });
/** 窗口变了：等停下来再让远程跟着变。 */
let settling = 0;
function fresh() {
  if (!session || setup.size !== "resize") return;
  const { width, height, percent } = wanted();
  if (width !== canvas.width || height !== canvas.height) session.resize(width, height, percent);
}
addEventListener("resize", () => {
  sized();
  clearTimeout(settling);
  settling = setTimeout(fresh, 300);
});
$("size").hidden = setup.size === "resize";
$("size").addEventListener("click", () => {
  size = size === "actual" ? "scale" : "actual";
  sized();
  canvas.focus();
});
// 久看不见时不用发画面。Windows 把这当成窗口最小化了，会让远程正用着的窗口失去焦点、菜单收起：只切走一会儿的不停
let paused = null;
let away = 0;
document.addEventListener("visibilitychange", () => {
  clearTimeout(away);
  if (document.visibilityState === "hidden") {
    session?.releaseAllInputs();
    away = setTimeout(() => (paused = session)?.invokeExtension(displayUpdates(false)), 30_000);
  } else if (paused) {
    if (paused === session) session.invokeExtension(displayUpdates(true));
    paused = null;
  }
});

/** 远程的鼠标样子。 */
function cursor(style, url, x, y) {
  canvas.style.cursor = style === "url" ? `url(${url}) ${Math.round(x)} ${Math.round(y)}, default` : style === "hidden" ? "none" : "default";
}

// ---------- 键盘 ----------

function act(...events) {
  if (!session) return;
  const all = new InputTransaction();
  for (const one of events) all.addEvent(one);
  session.applyInputs(all);
}
/** 一起按下，再松开。 */
const tap = (...codes) => act(...codes.map((code) => DeviceEvent.keyPressed(code)), ...codes.reverse().map((code) => DeviceEvent.keyReleased(code)));
/** Caps Lock 这些灯和本机对上。 */
const locks = (event) => session?.synchronizeLockKeys(...LOCKS.map((one) => event.getModifierState(one)));

function key(event) {
  const code = CODES.get(event.code);
  if (!session || code === undefined) return;
  event.preventDefault();
  const down = event.type === "keydown";
  if (down && LOCKS.includes(event.code)) locks(event);
  // 按住不放的 Ctrl、Shift 不用一直说
  if (event.repeat && /^(Control|Shift|Alt|Meta)|Lock$/.test(event.code)) return;
  act(down ? DeviceEvent.keyPressed(code) : DeviceEvent.keyReleased(code));
}
canvas.addEventListener("keydown", key);
canvas.addEventListener("keyup", key);
canvas.addEventListener("focus", () => addEventListener("pointermove", locks, { once: true }));
canvas.addEventListener("blur", () => session?.releaseAllInputs());
addEventListener("blur", () => session?.releaseAllInputs());

// 触屏上的键盘：字从一个看不见的输入框里来
const typing = $("typing");
typing.addEventListener("input", (event) => {
  if (event.isComposing) return;
  for (const one of typing.value) {
    if (one === "\n") tap(0x1c);
    else act(DeviceEvent.unicodePressed(one), DeviceEvent.unicodeReleased(one));
  }
  typing.value = "";
});
typing.addEventListener("compositionend", () => queueMicrotask(() => typing.dispatchEvent(new InputEvent("input"))));
typing.addEventListener("keydown", (event) => {
  if (event.key !== "Backspace" && event.key !== "Tab" && !event.key.startsWith("Arrow")) return;
  event.preventDefault();
  tap(CODES.get(event.key));
});
$("keys").hidden = !matchMedia("(pointer: coarse)").matches;
$("keys").addEventListener("click", () => typing.focus());

// ---------- 鼠标、触屏 ----------

const move = ({ clientX, clientY }) => {
  const box = canvas.getBoundingClientRect();
  const at = (value, from, long, all) => Math.min(all - 1, Math.max(0, Math.round(((value - from) * all) / long)));
  return DeviceEvent.mouseMove(at(clientX, box.left, box.width, canvas.width), at(clientY, box.top, box.height, canvas.height));
};
canvas.addEventListener("contextmenu", (event) => event.preventDefault());
canvas.addEventListener("pointerdown", (event) => {
  event.preventDefault();
  bar(false);
  if (event.pointerType === "touch") return void touch.down(event);
  canvas.focus();
  canvas.setPointerCapture(event.pointerId);
  act(move(event), DeviceEvent.mouseButtonPressed(event.button));
});
canvas.addEventListener("pointermove", (event) => {
  if (event.pointerType === "touch") return void touch.move(event);
  // 第二个键按下、松开，浏览器报成移动
  if (event.button >= 0) {
    const down = event.buttons & [1, 4, 2, 8, 16][event.button];
    act(move(event), down ? DeviceEvent.mouseButtonPressed(event.button) : DeviceEvent.mouseButtonReleased(event.button));
  } else act(move(event));
});
for (const what of ["pointerup", "pointercancel"]) {
  canvas.addEventListener(what, (event) => {
    if (event.pointerType === "touch") return void touch.up(event);
    act(move(event), DeviceEvent.mouseButtonReleased(Math.max(0, event.button)));
  });
}
canvas.addEventListener("wheel", (event) => {
  event.preventDefault();
  if (event.ctrlKey) locks(event);
  const upright = event.deltaY !== 0;
  act(DeviceEvent.wheelRotations(upright, -(upright ? event.deltaY : event.deltaX), event.deltaMode));
}, { passive: false });

/** 触屏：点是左键，按住不动是右键，拖是按着左键拖，两指上下是滚轮。 */
const touch = {
  on: new Map(),
  held: false,
  late: 0,
  down(event) {
    this.on.set(event.pointerId, event);
    clearTimeout(this.late);
    if (this.on.size > 1) return;
    this.held = false;
    this.late = setTimeout(() => {
      this.on.clear();
      act(move(event), DeviceEvent.mouseButtonPressed(2), DeviceEvent.mouseButtonReleased(2));
    }, 550);
  },
  move(event) {
    const was = this.on.get(event.pointerId);
    if (!was) return;
    if (this.on.size === 2) {
      this.on.set(event.pointerId, event);
      return act(DeviceEvent.wheelRotations(true, event.clientY - was.clientY, 0));
    }
    if (!this.held) {
      if (Math.hypot(event.clientX - was.clientX, event.clientY - was.clientY) < 8) return;
      clearTimeout(this.late);
      this.held = true;
      act(move(was), DeviceEvent.mouseButtonPressed(0));
    }
    act(move(event));
  },
  up(event) {
    clearTimeout(this.late);
    const one = this.on.size === 1 && this.on.has(event.pointerId);
    this.on.delete(event.pointerId);
    if (this.held) act(move(event), DeviceEvent.mouseButtonReleased(0));
    else if (one && event.type === "pointerup") act(move(event), DeviceEvent.mouseButtonPressed(0), DeviceEvent.mouseButtonReleased(0));
    // 两指里先抬起来的那只不算点
    if (!this.held && !one) this.on.clear();
    this.held = false;
  },
};

// ---------- 剪贴板 ----------

/** 远程剪贴板里现在的字，换行写成 `\n`；给远程时换成 Windows 的写法 */
let sent = "";
const plain = (text) => text.replace(/\r\n?/g, "\n");
async function offer(text) {
  const data = new ClipboardData();
  if (text) data.addText("text/plain", plain(text).replaceAll("\n", "\r\n"));
  sent = plain(text);
  await session?.onClipboardPaste(data);
}

/** 远程复制了：能直接放进本机剪贴板就放，不让的留在剪贴板那块里，按钮上点一个点。 */
async function copied(data) {
  const got = data.items().find((one) => one.mimeType() === "text/plain")?.value();
  if (!got) return;
  const text = plain(got);
  sent = text;
  $("copied").value = text;
  const done = navigator.clipboard?.writeText(text).then(() => true, () => false);
  $("clip").classList.toggle("fresh", !(await done) && $("board").hidden);
}

// 粘贴：不拦下这个键，浏览器才会给剪贴板里的字；先把字送过去，再按键
let pasting = null;
canvas.addEventListener("keydown", (event) => {
  const paste =
    !event.altKey && !event.metaKey && !event.repeat &&
    (event.ctrlKey ? event.code === "KeyV" : event.shiftKey && event.code === "Insert");
  if (!paste || !session) return;
  event.stopImmediatePropagation();
  clearTimeout(pasting?.late);
  // 剪贴板里不是字、浏览器不给：只按键
  pasting = { code: CODES.get(event.code), late: setTimeout(() => settle(""), 80) };
}, true);
addEventListener("paste", (event) => {
  if (!pasting) return;
  event.preventDefault();
  void settle(event.clipboardData.getData("text/plain"));
});
async function settle(text) {
  const { code, late } = pasting;
  clearTimeout(late);
  pasting = null;
  if (text && plain(text) !== sent) {
    await offer(text);
    // 远程的剪贴板服务换上新的要一会儿，按早了贴出来的是旧的
    await new Promise((done) => setTimeout(done, 120));
  }
  act(DeviceEvent.keyPressed(code), DeviceEvent.keyReleased(code));
}

function board(open) {
  $("board").hidden = !open;
  $("clip").setAttribute("aria-pressed", open);
  if (open) {
    $("clip").classList.remove("fresh");
    $("copied").focus();
    $("copied").select();
  } else if (session) canvas.focus();
}
$("clip").addEventListener("click", () => board($("board").hidden));
$("send").addEventListener("click", () => {
  void offer($("copied").value);
  board(false);
});

// ---------- 声音 ----------

/** 在放的：`next` 是下一段接在什么时候 */
let player = null;
let loud = 1;
function hush() {
  void player?.context.close();
  player = null;
}

/** 远程的声音，一段一段的 16 位 PCM，一段接一段放。 */
function sound(message) {
  if (message.type === "close") return hush();
  if (message.type === "volume") {
    // 给的是对数的刻度，不是放大倍数
    loud = Math.max(message.left, message.right) ** 2;
    if (player) player.gain.gain.value = loud;
    return;
  }
  const { sampleRate, channels, data } = message;
  if (!player) {
    const context = new AudioContext();
    const gain = new GainNode(context, { gain: loud });
    gain.connect(context.destination);
    player = { context, gain, next: 0 };
  }
  const { context, gain } = player;
  // 用户还没在这一页上点过、按过，浏览器不让出声：这一段不要了，不攒着
  if (context.state !== "running") return void context.resume();
  const length = Math.floor(data.length / 2 / channels);
  // 攒得太多说明放慢了：跳过，不然声音越来越落后于画面
  if (!length || player.next > context.currentTime + 0.6) return;
  const buffer = new AudioBuffer({ length, numberOfChannels: channels, sampleRate });
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  for (let channel = 0; channel < channels; channel += 1) {
    const to = buffer.getChannelData(channel);
    for (let i = 0; i < length; i += 1) to[i] = view.getInt16((i * channels + channel) * 2, true) / 32768;
  }
  // 断过一截的，留一点余量再接着放
  const at = player.next > context.currentTime ? player.next : context.currentTime + 0.06;
  const source = new AudioBufferSourceNode(context, { buffer });
  source.connect(gain);
  source.start(at);
  player.next = at + buffer.duration;
}

// ---------- 工具栏 ----------

function bar(open) {
  if ($("bar").classList.contains("open") === open) return;
  $("bar").classList.toggle("open", open);
  $("handle").setAttribute("aria-expanded", open);
  if (!open) board(false);
}
$("handle").addEventListener("click", () => bar(!$("bar").classList.contains("open")));
const press = (id, ...codes) => $(id).addEventListener("click", () => (tap(...codes), canvas.focus()));
press("cad", 0x1d, 0x38, 0xe053);
press("win", 0xe05b);

const ready = init("ERROR");
void connect();
