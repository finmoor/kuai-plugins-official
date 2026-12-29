// 键盘上每个键的扫描码（第一套，扩展键前面带 E0）：远程按它认是哪个键，出什么字由远程的键盘布局定。
const row = (from, names) => names.split(" ").map((name, at) => [name, from + at]);
const letters = (from, all) => [...all].map((one, at) => [`Key${one}`, from + at]);

export const CODES = new Map([
  ...row(0x01, "Escape Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Minus Equal Backspace Tab"),
  ...letters(0x10, "QWERTYUIOP"),
  ...row(0x1a, "BracketLeft BracketRight Enter ControlLeft"),
  ...letters(0x1e, "ASDFGHJKL"),
  ...row(0x27, "Semicolon Quote Backquote ShiftLeft Backslash"),
  ...letters(0x2c, "ZXCVBNM"),
  ...row(0x33, "Comma Period Slash ShiftRight NumpadMultiply AltLeft Space CapsLock"),
  ...row(0x3b, "F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 NumLock ScrollLock"),
  ...row(0x47, "Numpad7 Numpad8 Numpad9 NumpadSubtract Numpad4 Numpad5 Numpad6 NumpadAdd Numpad1 Numpad2 Numpad3 Numpad0 NumpadDecimal"),
  ...row(0x56, "IntlBackslash F11 F12 NumpadEqual"),
  ...row(0x64, "F13 F14 F15 F16 F17 F18 F19 F20 F21 F22 F23"),
  ["F24", 0x76], ["KanaMode", 0x70], ["Lang2", 0x71], ["Lang1", 0x72], ["IntlRo", 0x73],
  ["Convert", 0x79], ["NonConvert", 0x7b], ["IntlYen", 0x7d], ["NumpadComma", 0x7e],
  ["MediaTrackPrevious", 0xe010], ["MediaTrackNext", 0xe019], ["NumpadEnter", 0xe01c], ["ControlRight", 0xe01d],
  ["AudioVolumeMute", 0xe020], ["LaunchApp2", 0xe021], ["MediaPlayPause", 0xe022], ["MediaStop", 0xe024],
  ["AudioVolumeDown", 0xe02e], ["AudioVolumeUp", 0xe030], ["BrowserHome", 0xe032], ["NumpadDivide", 0xe035],
  ["PrintScreen", 0xe037], ["AltRight", 0xe038], ["Pause", 0xe046], ["Home", 0xe047], ["ArrowUp", 0xe048],
  ["PageUp", 0xe049], ["ArrowLeft", 0xe04b], ["ArrowRight", 0xe04d], ["End", 0xe04f], ["ArrowDown", 0xe050],
  ["PageDown", 0xe051], ["Insert", 0xe052], ["Delete", 0xe053], ["MetaLeft", 0xe05b], ["MetaRight", 0xe05c],
  ["ContextMenu", 0xe05d], ["BrowserSearch", 0xe065], ["BrowserFavorites", 0xe066], ["BrowserRefresh", 0xe067],
  ["BrowserStop", 0xe068], ["BrowserForward", 0xe069], ["BrowserBack", 0xe06a], ["LaunchApp1", 0xe06b],
  ["LaunchMail", 0xe06c], ["MediaSelect", 0xe06d],
]);
