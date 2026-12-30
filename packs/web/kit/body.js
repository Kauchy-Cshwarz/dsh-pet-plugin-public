/**
 * The pet kit: a body that stands on the floor of the stage (or anywhere on it, `ground: 'free'`), walks, runs, jumps, sits, sleeps,
 * is picked up and thrown, makes faces and short gestures, with particles (hearts, tears, z's,
 * dust, notes) and a shadow. A figure pack builds its body on it (`createBody`) and only draws:
 * Coo (web/coo/figure.js) and the whale (web/whale/figure.js) both do. A pack may also ignore the
 * kit and answer the body contract (web/figure-frame.js) on its own.
 *
 * Coordinates: the figure is drawn in logo units, facing right, ground at y=256, inside a 256 square.
 * The stage places it with translate(AX AY) rotate(rot) scale(kx ky) translate(-ax -ay); `toStage`
 * maps a logo point back to stage pixels for hit tests, particles and the bubble's spot.
 *
 * Nothing here plays sound or talks to the World: sounds are asked for through `opts.sfx` and what
 * happens to the body is told through `opts.onEvent`; the page around the frame does the rest.
 */
export { createRig } from './rig.js';
// 自选行动（decide）的抽签与坐/睡转移拆在 idle.js 里：纯函数，Node 里能直接测（scripts/smoke.mjs §15）。
import {
  tableFor, faceDistFor, pickIdle, drawIdleFace, sitPick, sitChoices, idleSleepDur, sitEnd, sleepEnd,
} from './idle.js';

export const f = n => Math.round(n * 10) / 10;
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, k) => a + (b - a) * k;
const rnd = (a, b) => a + Math.random() * (b - a);
const ease = (rate, dt) => 1 - Math.exp(-rate * dt);
const smooth = k => k * k * (3 - 2 * k);
/** 0 → 1 over [0, a] of k, holds, then back to 0 over [b, 1]: the shape of a gesture held for a moment. */
export const envelope = (k, a, b) => smooth(clamp(k / a, 0, 1)) * (1 - smooth(clamp((k - b) / (1 - b), 0, 1)));

/* ---------- legs and particles ---------- */
export const HIPS = [[104, 212], [150, 212]];
export const LEG_W = 30;
// a foot's round cap touches the ground
const FOOT_Y = 256 - LEG_W / 2;
export const STAND = HIPS.map(h => [h[0], h[1], h[0], FOOT_Y]);
export const DROP = 'M0 -9C4 -3 6 0 6 3.5A6 6 0 0 1 -6 3.5C-6 0 -4 -3 0 -9Z';
export function heartD(cx, cy, s) {
  const p = (x, y) => `${f(cx + x * s)} ${f(cy + y * s)}`;
  return `M${p(0, 14)}C${p(-7, 8)} ${p(-19, 1)} ${p(-19, -6)}C${p(-19, -15)} ${p(-8, -18)} ${p(0, -9)}C${p(8, -18)} ${p(19, -15)} ${p(19, -6)}C${p(19, 1)} ${p(7, 8)} ${p(0, 14)}Z`;
}

/* ---------- faces ----------
   What a face asks of the body and the figure: eye shapes and sizes, mouth gap, blush, marks over
   the head, particles. Coo draws these as they are; a figure with its own art reads what it can. */
const ring = o => ({ shape: 'ring', rx: 16, ry: 16, ...o });
const yawn = t => { const p = (t % 4.2) / 1.6; return p < 1 ? Math.sin(Math.PI * p) ** 2 : 0; };
/** 晕乎 / 螺旋眼共用：螺旋眼 + 头顶绕圈。 */
const dizzyEyes = t => ({ gap: [54 + 5 * Math.sin(t * 5), 48], eyes: [{ shape: 'spiral', rot: t * 7 }, { shape: 'spiral', rot: t * 7 + 1.4 }], orbit: true });

export const FACES = {
  neutral:   { label: '平静', kao: '(0 0',  f: () => ({ gap: [50, 50], eyes: [ring(), ring()] }) },
  happy:     { label: '开心', kao: '(^ ^',  f: () => ({ gap: [58, 58], eyes: [{ shape: 'up' }, { shape: 'up' }], blush: .45 }) },
  wink:      { label: '眨眼', kao: '(0 ^',  f: () => ({ gap: [56, 52], eyes: [ring(), { shape: 'up' }] }) },
  love:      { label: '喜欢', kao: '(♡ ♡',  f: t => { const s = .8 + .08 * Math.sin(t * 9); return { gap: [56, 56], eyes: [{ shape: 'heart', s, sw: 8 }, { shape: 'heart', s, sw: 8 }], blush: .7, emit: 'heart' }; } },
  shy:       { label: '害羞', kao: '(o o *', f: () => ({ gap: [40, 40], eyes: [ring({ rx: 13, ry: 12, dx: -3, dy: 5 }), ring({ rx: 13, ry: 12, dx: -3, dy: 5 })], blush: 1, lookLock: true }) },
  surprised: { label: '惊讶', kao: '(O O',  f: () => ({ gap: [62, 62], eyes: [ring({ rx: 20, ry: 21 }), ring({ rx: 20, ry: 21 })], bang: true }) },
  angry:     { label: '生气', kao: '(ò ó',  f: () => ({ gap: [36, 36], eyes: [ring({ ry: 11, dy: 4 }), ring({ ry: 11, dy: 4 })], brows: 'angry', anger: true, shake: true }) },
  sad:       { label: '难过', kao: '(ó ò',  f: () => ({ gap: [34, 40], eyes: [ring({ ry: 14, dy: 4 }), ring({ ry: 14, dy: 4 })], brows: 'sad', emit: 'tear' }) },
  // 大哭：难过那张脸 + 双眼持续流泪（streaming），嘴沿用惊讶的 O 型嘴
  cry:       { label: '大哭', kao: '(T T',  f: () => ({ gap: [40, 40], eyes: [ring({ ry: 14, dy: 4 }), ring({ ry: 14, dy: 4 })], brows: 'sad', streams: true }) },
  // a yawn narrows the eyes without squeezing them to a slit
  sleepy:    { label: '犯困', kao: '(- -',  f: t => { const y = yawn(t); return { gap: [50 + 14 * y, 50 + 14 * y], eyes: [{ shape: 'lid', ry: 10 - 5 * y }, { shape: 'lid', ry: 10 - 5 * y }] }; } },
  sleep:     { label: '睡着', kao: '(u u',  f: t => { const b = 40 + 6 * Math.sin(t * 1.7); return { gap: [b, b], eyes: [{ shape: 'down' }, { shape: 'down' }], emit: 'z' }; } },
  dizzy:     { label: '晕乎', kao: '(@ @',  f: dizzyEyes },
  // 晕乎那张脸单独拿出来当表情：只有螺旋眼和绕圈，不会真的晕倒
  spiral:    { label: '螺旋眼', kao: '(@ @', f: dizzyEyes },
  dragged:   { label: '被拎起', kao: '(> <', f: t => { const g = 55 + 3 * Math.sin(t * 22); return { gap: [g, g], eyes: [{ shape: 'gt' }, { shape: 'lt' }], sweat: true }; } },
  // seated eyes rest open; once drowse passes .7 they are the closed sleep sprite (the shape swap hides under a blink)
  content:   { label: '惬意', f: (t, p) => { const d = p ? p.drowse : 0; const e = d > .7 ? { shape: 'down' } : { shape: 'lid', ry: 13.5 - 10 * d }; return { gap: [46, 46], eyes: [e, { ...e }] }; } },
  waking:    { label: '醒来', f: (t, p) => {
    const mt = p ? p.modeT : 1;
    const k = clamp(mt / .5, 0, 1), y = mt > .5 ? Math.sin(clamp((mt - .5) / .9, 0, 1) * Math.PI) : 0;
    const r = Math.max(0, 10 * k * (1 - .7 * y));
    return { gap: [50 + 12 * y, 50 + 12 * y], eyes: [{ shape: 'lid', ry: r }, { shape: 'lid', ry: r }] };
  } },
  squeeze:   { label: '回神', f: () => ({ gap: [44, 44], eyes: [{ shape: 'lid', ry: 0 }, { shape: 'lid', ry: 0 }] }) },
  listening: { label: '倾听', f: () => ({ gap: [44, 44], eyes: [ring({ rx: 17, ry: 18, dy: -1 }), ring({ rx: 17, ry: 18, dy: -1 })], listen: true }) },
  thinking:  { label: '思考', f: t => ({ gap: [46, 46], eyes: [ring({ rx: 14, ry: 15, dx: 3, dy: -4 }), ring({ rx: 14, ry: 15, dx: 3, dy: -4 })], think: true }) },
  // 原来跑步时专用的「冲刺」脸，现在做成可调用的表情（跑动默认继承当前表情）
  sprint:    { label: '冲刺', kao: '(> <', f: t => {
    const g = 55 + 4 * Math.sin(t * 16), k = .5 + .5 * Math.sin(t * 18);
    return { gap: [g, g], eyes: [ring({ rx: 12, ry: 8 + 4 * k, dx: 2 }), ring({ rx: 12, ry: 8 + 4 * k, dx: 2 })], brows: 'angry', sweat: true };
  } },
  smug:      { label: '得意', kao: '(¬ ¬', f: () => ({ gap: [52, 46], eyes: [{ shape: 'lid', ry: 8, dx: 4 }, { shape: 'lid', ry: 8, dx: 4 }], blush: .25 }) },
  // `lookAt` holds the gaze (and with it a figure's head) on a point, here away from whoever is there
  // 生气嘟嘴：嘟嘴的脸（原 pout，已并入这里）+ 生气符号 + 开场 0.55 秒的轻微抖动
  sulk:      { label: '生气嘟嘴', kao: '(o o 3', f: () => ({ gap: [28, 28], eyes: [ring({ rx: 14, ry: 13 }), ring({ rx: 14, ry: 13 })], blush: .6, lookAt: [-5, -1], brows: 'angry', anger: true, shakeBurst: true }) },
  worried:   { label: '担心', kao: '(ó ò ;', f: () => ({ gap: [40, 44], eyes: [ring({ ry: 17, dy: 2 }), ring({ ry: 17, dy: 2 })], brows: 'sad', sweat: true }) },
  determined: { label: '认真', kao: '(ò ó', f: () => ({ gap: [42, 42], eyes: [ring({ ry: 13, dy: 1 }), ring({ ry: 13, dy: 1 })], brows: 'angry' }) },
  flustered: { label: '慌张', kao: '(> <;', f: t => ({ gap: [50 + 3 * Math.sin(t * 22), 48], eyes: [{ shape: 'gt' }, { shape: 'lt' }], blush: 1, sweat: true }) },
  // `wide`: eyes wider than open (a figure with drawn eyes may use its surprised ones)
  scared:    { label: '害怕', kao: '(O O;', f: () => ({ gap: [38, 38], eyes: [ring({ rx: 18, ry: 19 }), ring({ rx: 18, ry: 19 })], brows: 'sad', wide: true, shake: true, sweat: true }) },
  excited:   { label: '期待', kao: '(☆ ☆', f: () => ({ gap: [60, 60], eyes: [ring({ rx: 18, ry: 19, dy: -1 }), ring({ rx: 18, ry: 19, dy: -1 })], sparkle: true, blush: .4 }) },
  confused:  { label: '疑惑', kao: '(0 o ?', f: () => ({ gap: [44, 40], eyes: [ring(), ring({ rx: 14, ry: 11 })], question: true }) },
};

/** The faces a word can ask for, and the motions the kit does by name. */
export const KIT_EXPRESSIONS = ['neutral', 'happy', 'wink', 'love', 'shy', 'surprised', 'angry', 'sad', 'sleepy', 'thinking',
  'smug', 'worried', 'determined', 'flustered', 'scared', 'excited', 'cry', 'confused', 'sprint', 'spiral', 'sulk'];
export const KIT_MOTIONS = ['stand', 'jump', 'hop', 'look', 'turn', 'nod', 'shake', 'spin', 'sit', 'sleep', 'dizzy', 'walk', 'run',
  'wave', 'bow', 'shiver', 'flap', 'dance', 'alarm',
  // 2026-12-13 用户：自闭/发呆/随便活动是身体自己的状态开关（`act()` 里有 case），
  // 不列在这里 `doWord` 就当不认识、静默丢掉。它们不是动作，不进姿态/手势元素表。
  'shut', 'calm', 'free'];
/** The tone each face plays as it comes on (the host's synthesized sounds, web/sound.js), filed as a face sound. */
const FACE_TONES = {
  happy: 'happy', wink: 'wink', love: 'love', surprised: 'surprised', angry: 'angry', sad: 'sad', shy: 'shy', sleepy: 'yawn',
  smug: 'wink', worried: 'hmm', determined: 'pop', flustered: 'shy', scared: 'surprised', excited: 'sparkle', cry: 'sad', confused: 'hmm',
  // 螺旋眼：照抄"晕"那个动作的音效（chirps，三声小鸟叫）
  spiral: 'chirps',
  // 生气嘟嘴：借用害羞的两声短高音，当作轻哼
  sulk: 'shy',
};
/** Body modes in which the figure travels across the stage or squashes fast (dancing steps and sways on the spot). */
const MOVING_MODES = new Set(['drag', 'air', 'crouch', 'land', 'walk', 'run', 'dance']);
/** Points on the body in logo units, for a figure that names none: where the eyes look from, where a tear starts,
 *  where z's and hearts start ([x from, x to, y]), the bubble's spot. `tears` (one start under each eye) has no default. */
const ANCHORS = { gaze: [140, 117], tear: [166, 136], z: [196, 40], hearts: [90, 175, 34], bubble: [128, 0] };
/** The body's box in logo units, for a figure that names none (`figure.extent`), and its hit circles (`figure.hits`). */
const EXTENT = [20, 12, 236, 256];
const HITS = [[128, 128, 108]];

/* ---------- the live pet: simulation, rendering, pointer ---------- */
/**
 * `els`: { petG, shadowEl, fxG }, SVG elements the body draws into (the shadow is an ellipse).
 * `opts.bounds()` returns { W, H, floorY, S } in stage pixels.
 * `opts.onEvent(kind, detail)` reports what happened to the body: arrived, interrupted, touch, mode, done.
 * `opts.sfx.play(name, kind, ...args)` asks for a sound (web/sound.js names them); an `sfx` without `play`
 * is called by name instead (`sfx.jump()`), for pages that record the calls.
 * `opts.enter: 'drop'` starts the pet above the top edge, falling to the floor.
 * `opts.ground: 'free'` lets the body stand anywhere on the stage above the floor, as seen from above: it walks
 * to any point (`walkTo` with a y), is set down where it is let go of, a throw tosses it across the stage, and
 * free roaming wanders both ways. Its own ground line (where its feet are) then starts at `opts.startY`, else the floor.
 * `opts.words` are the pack's own words, beyond the kit's (KIT_EXPRESSIONS, KIT_MOTIONS):
 *   `{ id: { expression: { like, seconds?, sound? } } }` holds a face that takes its eyes and marks from the kit's
 *   face `like` (the figure gets the word as `frame.face` and may draw it its own way);
 *   `{ id: { motion: { seconds, face?, sound? } } }` is a gesture the figure draws from `frame.gesture`.
 * `opts.figure` draws the body: `figure.draw(petG, face, frame)` keeps its own elements inside `petG` (logo space,
 * feet at y=256). Its frame adds the face's name, the mode, how long the mode has run, the talk level,
 * drowsiness, how far the body sits, and `status`: the kind of work the page's status bubble shows (src/status.ts), or null.
 * `figure.groupTilt(mode, tilt, lean)`, if present, returns the rotation (degrees) the whole group gets
 * instead of tilt + lean; the frame carries tilt, lean and that rotation (groupRot) so the figure can bend the rest.
 * `figure.colors.z`, if present, colours the sleep z's (otherwise they take the `eye` class).
 * `figure.gestures`, if present, names the short gestures (nod, shake) the figure draws itself: the body then
 * leaves them out, and the frame's `gesture` ({ kind, k: 0..1 }, or null) says which one is playing and how far.
 * `figure.anchors`, `figure.extent` ([x0, y0, x1, y1]) and `figure.hits` ([[x, y, r]]) are in logo units; each
 * is read every frame, so a getter may follow the skin. `figure.setSkin(skin)` hears each skin change.
 */
export function createPet(els, opts) {
  const { petG, shadowEl, fxG } = els;
  let custom = opts.figure;
  const sfx = opts.sfx;
  const play = (name, kind, ...args) => (sfx.play ? sfx.play(name, kind, ...args) : sfx[name]?.(...args));
  const onEvent = opts.onEvent || (() => {});
  /** 一戳的档位由宿主定（好感低就一点就炸）；没给就用老阶梯。见 pokeReact。 */
  const onPoke = typeof opts.onPoke === 'function' ? opts.onPoke : null;
  const words = opts.words || {};
  let W = 0, H = 0, floorY = 0, S = .42, T = 0;
  let roam = opts.roam ?? 'free';
  /**
   * 心情给的自选行动方案（`runtime/mood-idle.js` 的 `planFor`），由页面壳通过 `set({ idlePlan })` 送进来。
   * 没有它 = 退回下面那一套硬编码权重（2026-11-18 之前的行为），这就是 A/B 开关。
   */
  let idlePlan = null;
// 2026-11-27 已定 10：低心情自选抖。不占手势槽、不进队列，只是渲染时叠一个横向抖。
let trembleAt = 0, trembleDur = 0, trembleNext = 0;
  let skin = opts.skin || null;
  let hold = 0; // until T: an order from outside is in progress, free roaming waits
  const freeGround = opts.ground === 'free';
  const pet = {
    x: 260, fy: 0, gy: 0, gvy: 0, targetY: 0, vx: 0, vy: 0, facing: 1, faceVis: 1, mode: 'idle', modeT: 0, dur: 0, target: 0,
    speed: 0, stride: 0, lift: 0, bob: 0, phase: 0, lastHalf: 0, lean: 0, tilt: 0, tiltV: 0,
    sq: 0, sqv: 0, sitK: 0, stretch: 0, low: 0, gap: [50, 50], look: [0, 0], drowse: 0,
    feet: STAND.map(l => [l[2], l[3]]), blinkT: 1.5, blinkAge: 9, expr: null, exprUntil: 0,
    // 自闭状态先在 localStorage 留个底，宿主启动时会再用 `/pets/config` 的 state 覆盖一次（宿主是真相）
    shut: (() => { try { return localStorage.getItem('pet.shut') === '1' } catch { return false } })(),
    nextAt: 1.2, emitAt: 0, airKind: 'jump', turned: false, startle: false, lastAct: '',
    turnAcc: 0, dx: 0, dy: 0, jumpV: 700, jumpVx: 0, xf: null, blushK: 0,
    eyeSig: '', eyeCur: null, eyePrev: null, eyeDims: [[16, 16, 0, 0], [16, 16, 0, 0]], swapAge: 9,
    glance: [0, 0], glanceAt: 0, swing: 0, swingV: 0, prevA: null, velX: 0, talkK: 0, sfxAt: 0, skid: false, cue: 0,
    pulse: null, walkId: 0, walkWord: null, listening: false, thinking: false, thoughtShown: false, placed: false, noteAt: 0, tearN: 0,
    alarm: 0, alarmNext: 0,
    cursor: '', status: null,
  };
  const pointer = { x: -1e4, y: -1e4, inside: false, vx: 0, samples: [] };
  let press = null, strokeAcc = 0, petCool = 0;
  // 2026-11-27 用户：甩出去的高度要等飞到最高点才知道，所以先押着、到顶再报。
  // 报成哪一档由页面 pet-core 按 `runtime/pet-gates.js` 的 `throwKind` / `throwBand` 判（2026-12-28 起甩三档模糊区间）。
  let throwFromY = 0, throwRise = 0, throwPending = false;
  // 2026-12-21 用户：松手时只有往上够快才算抛；没抛的等落地那一刻再判——冲击够大是摔晕，不够大才是放下来。
  const THROW_UP_SPEED = 700;
  let dropPending = false;
  /** Whether the last frame found the horizontal speed not finite: a run of such frames is logged once. */
  let velXBad = false;
  const P = [];
  const anchors = () => ({ ...ANCHORS, ...custom?.anchors });
  let A = anchors();
  const minX = () => 104 * S + 8, maxX = () => W - 104 * S - 8;
  /** The highest ground line a free body stands on: its head stays on the stage. */
  const minY = () => Math.min(floorY, 250 * S + 8);
  /** Where the feet rest: the floor, or a free body's own ground line. */
  const groundY = () => (freeGround ? pet.gy : floorY);
  /** Detail for a walk's events: a free body says how far down it stands. */
  const at = () => ({ x: Math.round(pet.x), ...(freeGround ? { y: Math.round(pet.gy) } : {}) });
  const faceDef = n => FACES[n] ?? FACES[words[n]?.expression?.like] ?? FACES.neutral;

  function resize() {
    const b = opts.bounds();
    W = b.W; H = b.H; floorY = b.floorY; S = b.S;
    if (!pet.placed && W > 0) {
      pet.x = opts.startX != null ? opts.startX : W * .7; pet.placed = true;
      pet.gy = freeGround && opts.startY != null ? opts.startY : floorY;
      if (opts.enter === 'drop') { pet.fy = -8; pet.vy = 0; pet.vx = 0; pet.airKind = 'drop'; setMode('air'); }
    }
    pet.x = clamp(pet.x, minX(), maxX());
    pet.target = clamp(pet.target, minX(), maxX());
    pet.gy = freeGround ? clamp(pet.gy, minY(), floorY) : floorY;
    pet.targetY = freeGround ? clamp(pet.targetY, minY(), floorY) : floorY;
    if (pet.mode !== 'air' && pet.mode !== 'drag') pet.fy = pet.gy;
  }

  function toStage(lx, ly) {
    const c = pet.xf;
    if (!c) return { x: pet.x, y: groundY() };
    const x = (lx - c.ax) * c.kx, y = (ly - c.ay) * c.ky, r = c.rot * Math.PI / 180;
    return { x: c.AX + x * Math.cos(r) - y * Math.sin(r), y: c.AY + x * Math.sin(r) + y * Math.cos(r) };
  }
  /** The hit circles in stage pixels. */
  function hits() {
    return (custom?.hits ?? HITS).map(([x, y, r]) => ({ ...toStage(x, y), r: r * S }));
  }
  function hitPet(p) {
    return hits().some((c) => Math.hypot(p.x - c.x, p.y - c.y) < c.r);
  }

  function setMode(m, o = {}) {
    const prev = pet.mode;
    // an arrival clears walkId before going idle, so anything else that ends a walk (a turn, a bow, listening) cuts it short
    if ((prev === 'walk' || prev === 'run') && pet.walkId) {
      onEvent('interrupted', { walkId: pet.walkId, ...at(), by: m });
      pet.walkId = 0;
    }
    // a walk or run asked for as a word is done once the body stops going, whatever stopped it
    if ((prev === 'walk' || prev === 'run') && pet.walkWord && m !== prev) { onEvent('done', { word: pet.walkWord }); pet.walkWord = null; }
    pet.mode = m; pet.modeT = 0; pet.turned = false; pet.startle = false; pet.skid = false; pet.cue = 0;
    Object.assign(pet, o);
    if (prev !== m) onEvent('mode', { mode: m });
  }
  const busy = () => pet.mode === 'drag' || pet.mode === 'air' || pet.mode === 'crouch';
  function pickTarget(minDist) {
    for (let i = 0; i < 12; i++) {
      const x = rnd(minX(), maxX());
      if (Math.abs(x - pet.x) > minDist) return x;
    }
    return pet.x - minX() > maxX() - pet.x ? minX() : maxX();
  }
  /** A ground line to walk to: anywhere for a free body, else where it stands. */
  const pickY = () => (freeGround ? rnd(minY(), floorY) : pet.gy);

  /** 自闭状态的 localStorage 备份（宿主是真相；启动时 `/pets/config` 会再对一次）。 */
  function rememberShut(on) {
    try { if (on) localStorage.setItem('pet.shut', '1'); else localStorage.removeItem('pet.shut') } catch {}
  }
  /** Runs a motion. Returns false when the body cannot take it now (in the air, being dragged). */
  function act(a) {
    if (busy()) return false;
    // 2026-10-28：原来一进动作就把表情清掉，连着调「开心 + 跑」时表情撑不过一秒。
    // 表情还没到期就留着，让它跟着动作走完。
    if (!(pet.expr && T < pet.exprUntil)) pet.expr = null;
    /**
     * 2026-11-18：同一条指令里**显式给过表情**（`【angry,wave】`、工具的 `face` 参数）时，
     * 动作不再用自己的默认脸盖掉它；没给才用动作自带的脸。
     * 判据是"这个表情刚被设置"（face 小纸条和动作小纸条同一拍到达），不是"有表情就行"——
     * 否则自动小动作留下的旧表情也会被当成用户指定。
     */
    const explicitFace = () => !!(pet.expr && T < pet.exprUntil && T - pet.exprAt < 0.3);
    pet.lastAct = a;
    const seated = pet.mode === 'sleep' || pet.mode === 'sit';
    switch (a) {
      case 'stand': setMode(seated ? 'wake' : 'idle', seated ? { startle: false } : {}); pet.nextAt = T + 3; break;
      case 'walk': setMode('walk', { target: pickTarget(160), targetY: pickY() }); break;
      case 'run': setMode('run', { target: pet.x < W / 2 ? maxX() - rnd(0, 30) : minX() + rnd(0, 30), targetY: pickY() }); break;
      case 'jump': setMode('crouch', { jumpV: 720, jumpVx: pet.facing * 40 }); break;
      case 'hop': setMode('crouch', { jumpV: 480, jumpVx: 0 }); break;
      case 'look': setMode('look'); break;
      case 'turn': if (!seated) setMode('idle'); pet.facing *= -1; play('tick', 'move'); break;
      case 'nod': pulse('nod', .7); play('nod', 'move'); break;
      case 'shake': pulse('shake', .7); play('shake', 'move'); break;
      case 'spin': if (!seated) setMode('idle'); pulse('spin', .6); play('spin', 'move'); break;
      // 已定 4：命令式坐下 = 1 小时（自选坐还是 6–9 秒，见 sitChoices）
      case 'sit': setMode('sit', { dur: 3600, willSleep: false }); break;
      // 已定 4：命令式睡觉 = 8 小时
      case 'sleep': setMode('sleep', { dur: 28800 }); break;
      case 'dizzy': setMode('dizzy'); break;
      case 'wave': pulse('wave', 1.6); if (!explicitFace()) holdFace('happy', 1.8); break;
      // 鞠躬：没指定表情时用「慌张」认错脸；指定了就跟着指定的表情走。
      // 表情的结束时间跟着鞠躬走（一起收），否则脸会留在身上好几秒。
      case 'bow': {
        if (!seated) setMode('idle');
        const bowFor = 1.6;
        pulse('bow', bowFor);
        if (pet.expr && T < pet.exprUntil) pet.exprUntil = T + bowFor;
        else holdFace('flustered', bowFor);
        play('tick', 'move');
        break;
      }
      case 'shiver': pulse('shiver', 1.8); play('shiver', 'move'); break;
      // 2026-12-12 用户：坐着/睡着时扑腾不再把她弹起来。这一支以前是唯一没判 `seated` 的
      // （转身/转圈/鞠躬/其它手势都有），所以【坐下,扑腾】等于绕过姿态侧的禁令从坐姿起跳；
      // 现在坐着只抖、不换 mode。闹钟那条路（`tickAlarm` 自己 `setMode('crouch')`）不受这里影响。
      case 'flap': if (!seated) setMode('crouch', { jumpV: 540, jumpVx: 0 }); pulse('flap', 1.4); if (!explicitFace()) holdFace('happy', 1.6); play('chirps', 'move'); break;
      // 状态词（2026-12-13 用户）：自闭/发呆(calm)/随便活动(free) 三选一，写哪个切哪个。
      // 发呆和随便活动都会**解除自闭**；随便活动还要把坐着/睡着的她叫起来（别让「站着不起来」）。
      // 不配专属脸：自闭留原来的平静脸，两个新词只切漫步档。
      case 'shut':
      case 'calm':
      case 'free': {
        if (a === 'shut') {
          pet.shut = true; pet.attnUntil = -9; holdFace('neutral', 1.6); rememberShut(true);
        } else {
          pet.shut = false; roam = a; pet.nextAt = T + 1; rememberShut(false);
          if (a === 'free' && seated) setMode('wake');
        }
        break;
      }
      case 'alarm': startAlarm(); break;
      case 'dance': setMode('dance', { dur: 3.2 }); if (!explicitFace()) holdFace('happy', 3.4); play('dance', 'move'); break;
      default: {
        // a gesture of the pack's own, drawn by its figure from frame.gesture
        const m = words[a]?.motion;
        if (!m) return false;
        if (!seated) setMode('idle');
        pulse(a, m.seconds);
        if (m.face) holdFace(m.face, m.seconds);
        if (m.sound) play(m.sound, 'move');
      }
    }
    return true;
  }
  function pulse(kind, dur) { pet.pulse = { kind, t0: T, dur }; }
  /** 一轮闹钟扑腾几下、隔多久一下。10 下 × 1 秒 ≈ 10 秒，先这样，声音和节奏都还能调。 */
  const ALARM_FLAPS = 10, ALARM_GAP = 1;
  /**
   * 2026-11-21 闹钟（用户定的效果）：不停地扑腾 10 下，每下带一声小跳 + 一串加响的鸟叫（`chirps-alarm`）。
   * 不连发 10 个 flap —— 动作队列会把重复动作吃掉，所以由身体自己数拍子（`step` 里 `tickAlarm`）。
   * 戳、摸、拎起来都立刻停（`pointerDown` 里清 0）。
   */
  function startAlarm() {
    if (pet.mode === 'sleep' || pet.mode === 'sit') setMode('wake', { startle: true });
    pet.alarm = ALARM_FLAPS; pet.alarmNext = T; pet.alarmBeats = 0;
  }
  function tickAlarm() {
    if (!(pet.alarm > 0) || T < pet.alarmNext) return;
    if (busy()) { pet.alarmNext = T + .12; return; }
    // 保险：一直没人碰就 15 分钟后自己停（试音时不会整夜扑腾，真正的闹钟早该被人碰过了）
    pet.alarmBeats = (pet.alarmBeats || 0) + 1;
    if (pet.alarmBeats > 900) { pet.alarm = 0; return; }
    setMode('crouch', { jumpV: 540, jumpVx: 0 });
    pulse('flap', 1.4);
    holdFace('flustered', 1.6);
    /**
     * 用**戳她时那一声**：`poke` 的低音一下 + `surprised` 的上滑。
     * 用户 2026-11-21 02:5x 定的："你做的全都不行，但戳她导致惊讶时那个音效不错"。
     * 小跳自己的 `jump` 声在这时关掉（`noJump`），不然又会混进那记"鼓"。
     */
    pet.noJump = true;
    play('poke-alarm', 'move');
    play('surprised-alarm', 'move');
    play('chirps-alarm', 'move'); // 用户 2026-11-21：三样一起（戳的两声 + 原来那串加响的鸟叫），把 jump 换掉
    if (--pet.alarm === 0) pet.alarm = ALARM_FLAPS; // 一轮十下，到头再来一轮，直到被戳停
    pet.alarmNext = T + ALARM_GAP;
    pet.nextAt = Math.max(pet.nextAt, T + ALARM_GAP + .6); // 两拍之间别自己溜达，免得打断
  }
  /** A motion's own face, without the expression's sound and bounce (act() has just cleared any held face). */
  // 空档：表情到期后留 1 秒底脸，再让下一拍接上。
  // 2026-12-01 用户：原来是 0.6 秒；他去掉了试过一阵觉得"一个动作都不做了"（其实是坐着时只会换脸），
  // 又让加回来，值改成 1 秒。这句也管动作自带的脸（招手后的开心等）。
  function holdFace(n, seconds) { pet.expr = n; pet.exprAt = T; pet.exprUntil = T + seconds; pet.nextAt = Math.max(pet.nextAt, pet.exprUntil + 1); }

  function setExpr(n, seconds, silent = false) {
    if (n === 'sleep') { act('sleep'); return; }
    if (busy()) return;
    if (n === 'dragged') {
      pet.expr = null;
      pet.vy = -1150; pet.vx = rnd(-120, 120); pet.airKind = 'throw'; pet.sqv -= 3;
      play('whoosh', 'move'); play('jump', 'move');
      setMode('air'); return;
    }
    if (n === 'dizzy') { pet.expr = null; setMode('dizzy'); return; }
    if (pet.mode === 'look' || pet.mode === 'land') setMode('idle');
    const own = words[n]?.expression;
    pet.expr = n; pet.exprAt = T; pet.exprUntil = T + (seconds ?? own?.seconds ?? (n === 'sleepy' ? 4.4 : 3.2));
    pet.nextAt = Math.max(pet.nextAt, pet.exprUntil + 1);
    pet.sqv += n === 'surprised' ? -2.2 : .8;
    const tone = own?.sound ?? FACE_TONES[n];
    // silent：动作执行前"重按一遍"表情时用——脸要生效，音效别放第二遍
    if (!silent && tone) play(tone, 'face');
    if (n === 'love') for (let i = 0; i < 4; i++) emitHeart();
  }

  /**
   * Does a word of the body's vocabulary: one of the kit's faces or motions, or one of the pack's own
   * (`opts.words`). A walk or run goes to the other side of the stage and reports `done` once it stops.
   * Returns false for a word it does not know or cannot take now.
   */
  function doWord(w) {
    if (w === 'neutral') { setExpr('neutral', .1); return true; }
    if (w === 'walk' || w === 'run') {
      const x = pet.x < W / 2 ? W * (.55 + Math.random() * .35) : W * (.1 + Math.random() * .35);
      if (!walkTo(x, w === 'run', 0, pickY())) return false;
      if (pet.mode === w) pet.walkWord = w;
      else onEvent('done', { word: w });
      return true;
    }
    // 2026-12-07 用户：跳舞前先走到舞台正中间（编排的第一拍固定是「走到中间」+「鞠躬」）
    if (w === 'walk-center') {
      if (!walkTo(W / 2, false, 0, pickY())) return false;
      if (pet.mode === 'walk') pet.walkWord = w;
      else onEvent('done', { word: w });
      return true;
    }
    if (KIT_MOTIONS.includes(w) || words[w]?.motion) return act(w);
    if (KIT_EXPRESSIONS.includes(w) || words[w]?.expression) {
      if (busy()) return false;
      setExpr(w);
      return true;
    }
    return false;
  }

  /**
   * Walks (or runs) to stage x, and for a free body to ground line y (where it stands now when left out).
   * Resolves the walk through onEvent('arrived' | 'interrupted').
   */
  function walkTo(x, run, walkId, y) {
    if (busy()) return false;
    if (pet.mode === 'sleep' || pet.mode === 'sit') setMode('wake', { startle: true });
    const target = clamp(x, minX(), maxX());
    const targetY = freeGround && typeof y === 'number' && Number.isFinite(y) ? clamp(y, minY(), floorY) : pet.gy;
    // 起步不再清表情：跑/走现在继承当前表情（表情有自己的 3.2 秒时限，不需要在这里清）
    if (Math.hypot(target - pet.x, targetY - pet.gy) < 2) { onEvent('arrived', { walkId, ...at() }); return true; }
    setMode(run ? 'run' : 'walk', { target, targetY, walkId });
    return true;
  }

  /** Stops the walk `walkId` where the pet stands; it reports the walk 'interrupted'. A finished walk is left alone. */
  function stopWalk(walkId) {
    if ((pet.mode === 'walk' || pet.mode === 'run') && pet.walkId === walkId) setMode('idle');
  }

  function faceName() {
    const m = pet.mode;
    if (m === 'drag') return 'dragged';
    if (m === 'air' && pet.airKind === 'throw') return pet.vy < 0 ? 'dragged' : 'surprised';
    if (m === 'air' && pet.airKind === 'drop') return 'surprised';
    if (m === 'dizzy') return pet.modeT < 2.4 ? 'dizzy' : 'squeeze';
    if (m === 'wake') return pet.startle ? 'surprised' : 'waking';
    if (pet.listening && m !== 'sleep') return 'listening';
    if (m === 'sleep') return 'sleep';
    if (pet.expr && T < pet.exprUntil) return pet.expr;
    // 「想事情」不再抢脸（用户 2026-11-17：思考要和表情兼容，气泡照冒、脸不变）——
    // 头顶那串小气泡由 render() 按 pet.thinking 另画，见下面的 `fc.think`。
    // 2026-12-01 用户：坐着的底脸原来用 `content`（惬意，眯眼），和站着的 `neutral` 不是同一套眼睛，
    // 看着像「坐着就郁闷」。改成和站着一样，坐姿不再换底脸。
    // 跑不再强制换成「冲刺」脸：跑动继承当前表情（没有表情就是 neutral），
    // 这样 happy 跑、担心跑都看得出情绪，而不是一律皱眉。
    return 'neutral';
  }

  /** 心情太低时她"站不起来"：坐下不自己起身、睡着不自己醒（见 sit / sleep 的收尾）。 */
  const canStand = () => (idlePlan && typeof idlePlan.canStand === 'boolean' ? idlePlan.canStand : true);

  /** 一次自选：抽签、抽脸、坐/睡的收尾都在 idle.js 里（纯函数），这里只负责执行。 */
  function decide() {
    const pick = pickIdle(tableFor(idlePlan, roam), pet.lastAct);
    if (!pick) { onEvent('pick', { from: 'idle', what: 'none' }); return }
    let what = pick, word = pick
    if (pick === 'look') { setMode('look'); pet.lastAct = 'look'; }
    else if (pick === 'expr') {
      if (T > (pet.attnUntil ?? -9)) { word = drawIdleFace(faceDistFor(idlePlan, roam)); setExpr(word); pet.lastAct = 'expr'; what = 'face'; }
      else { what = 'face-blocked'; word = ''; pet.lastAct = 'expr'; }
    }
    // a sit she chose decides up front whether it ends in sleep, so she only gets drowsy when she will fall asleep
    else if (pick === 'sit') { const c = sitChoices(Math.random, idlePlan?.mood ?? 100); setMode('sit', { dur: c.dur, willSleep: c.willSleep }); pet.lastAct = 'sit'; }
    // 自己睡：给个有限的时长，到点按 canStand 醒来或接着坐（act('sleep') 是"一直睡"，那是命令用的）
    else if (pick === 'sleep') { setMode('sleep', { dur: idleSleepDur() }); pet.lastAct = 'sleep'; }
    else if (pick !== 'wait') act(pick);
    // 排障（2026-12-01）：自选到底抽到了什么——`/pets/diag` 的 `core-pick` / `core-alive.at.picks` 看得到
    onEvent('pick', { from: 'idle', what, word });
    if (pet.mode === 'idle' && T >= pet.nextAt) pet.nextAt = T + rnd(2, 4);
  }

  /**
   * 坐着时的一拍：**表情和"不改姿态的手势"都能抽**（名单在 idle.js 的 `SIT_ACTS`），
   * 但**只抽一次**——抽到走/跑/跳/站起/睡就发呆，留出空挡（2026-12-01 用户：回滚的是重抽，不是手势）。
   */
  function decideSit() {
    const p = sitPick(idlePlan, roam);
    if (!p) { onEvent('pick', { from: 'sit', what: 'none' }); pet.nextAt = T + rnd(2, 4); return }
    if (T < (pet.attnUntil ?? -9)) { onEvent('pick', { from: 'sit', what: 'blocked', word: p.word }); pet.nextAt = T + rnd(2, 4); return }
    if (p.kind === 'expr') { setExpr(p.word); pet.lastAct = 'expr'; onEvent('pick', { from: 'sit', what: 'face', word: p.word }); return }
    act(p.word);
    pet.lastAct = p.word;
    onEvent('pick', { from: 'sit', what: 'act', word: p.word, pulse: pet.pulse?.kind ?? null });
    pet.nextAt = T + rnd(2, 4);
  }

  /* particles */
  function emit(type, p, o = {}) { P.push({ type, x: p.x, y: p.y, vx: 0, vy: 0, age: 0, life: 1, ...o }); }
  function emitHeart() {
    emit('heart', toStage(rnd(A.hearts[0], A.hearts[1]), A.hearts[2] + pet.low), { vx: rnd(-20, 20), vy: rnd(-70, -45), life: 1.6 });
  }
  function dustAt(lx, n, spread) {
    for (let i = 0; i < n; i++) {
      emit('dust', toStage(lx, 250), { vx: rnd(-spread, spread) - pet.facing * rnd(10, 40), vy: rnd(-30, -8), life: rnd(.4, .65) });
    }
  }

  function step(dt) {
    // a frame that took no time has nothing to advance, and the horizontal speed below divides by its length
    if (!(dt > 0 && dt < Infinity)) return;
    T += dt; pet.modeT += dt;
    tickAlarm();
    A = anchors();
    const m = pet.mode, mt = pet.modeT;
    let sqT = 0, strideT = 0, liftT = 0, leanT = 0, sitT = 0, bobT = 0, rate = 0, lookT = [0, 0], tiltT = 0;
    let tk = 160, tc = 12, drowseT = 0;
    const free = roam !== 'off' && T > hold && !opts.dialogOpen?.();

    pet.blinkT -= dt; pet.blinkAge += dt;
    if (pet.blinkT <= 0) { pet.blinkAge = 0; pet.blinkT = Math.random() < .2 ? .28 : rnd(2.2, 5.2); }

    const head = toStage(A.gaze[0], A.gaze[1]);
    const pdx = pointer.x - head.x, pdy = pointer.y - head.y, pm = Math.hypot(pdx, pdy) || 1;
    const track = () => {
      if (!pointer.inside) {
        if (T > pet.glanceAt) { pet.glance = Math.random() < .45 ? [0, 0] : [rnd(-3, 5), rnd(-3, 3)]; pet.glanceAt = T + rnd(1.2, 3); }
        return pet.glance;
      }
      const k = Math.min(1, pm / 120);
      return [pdx * pet.facing / pm * 5 * k, pdy / pm * 4 * k];
    };

    switch (m) {
      case 'idle': {
        lookT = track();
        if (pointer.inside && !press && pdx * pet.facing < -50 && pm < 600) {
          pet.turnAcc += dt;
          if (pet.turnAcc > .9) { pet.facing *= -1; pet.turnAcc = 0; }
        } else pet.turnAcc = 0;
        if (pet.listening) { lookT = [3, -4]; tiltT = -7; leanT = -2; }
        // 自动小动作的闸门：模型/外部刚下过指令时 autoHold 在未来，先在原地待命，
        // 让表演不被打断；安静超过设定时长后才恢复自己走来走去。
        if (free && !pet.listening && T > pet.nextAt && T > (pet.autoHold ?? 0) && !(pet.expr && T < pet.exprUntil)) decide();
        break;
      }
      case 'walk': case 'run': {
        const run = m === 'run', d = pet.target - pet.x, dy = pet.targetY - pet.gy, dist = Math.hypot(d, dy), dir = Math.sign(d) || pet.facing;
        // a free body walking up or down the stage keeps the way it faces
        if (!freeGround || Math.abs(d) > 2) pet.facing = dir;
        const vMax = run ? 250 : 78;
        const vT = Math.min(vMax, run ? dist * 4 + 20 : dist * 3 + 14);
        strideT = run ? 17 : 10; liftT = run ? 15 : 8; bobT = run ? 7 : 3; rate = run ? 4.4 : 2.1;
        leanT = run ? (dist < 50 && pet.speed > 120 ? -6 : 11) : 4;
        if (leanT < 0 && !pet.skid) { pet.skid = true; play('skid', 'move'); }
        const ramp = Math.min(1, mt / (run ? .35 : .25));
        pet.speed = lerp(pet.speed, vT * smooth(ramp), ease(run ? 6 : 9, dt));
        const go = Math.min(dist, pet.speed * dt);
        if (dist > 0) { pet.x += d / dist * go; pet.gy += dy / dist * go; pet.fy = pet.gy; }
        const k = clamp(pet.speed / vMax, 0, 1);
        strideT *= .4 + .6 * k; liftT *= .4 + .6 * k;
        pet.phase += Math.PI * 2 * rate * dt * Math.max(.35, k);
        lookT = [run ? 4 : 3, run ? 1 : 0];
        const half = Math.floor(pet.phase / Math.PI);
        if (half !== pet.lastHalf) {
          play('step', 'move', run, half & 1);
          if (run && pet.speed > 120) dustAt(128, dist < 50 ? 3 : 1, 20);
        }
        pet.lastHalf = half;
        if (dist < 1.5) {
          pet.speed = 0;
          const id = pet.walkId; pet.walkId = 0;
          setMode('idle'); pet.nextAt = T + rnd(1.2, 3.2);
          if (id) onEvent('arrived', { walkId: id, ...at() });
        }
        break;
      }
      case 'look': {
        if (!pet.cue) { pet.cue = 1; play('look', 'move'); }
        if (mt < .9) lookT = [4, -4];
        else if (mt < 1.8) { if (!pet.turned) { pet.turned = true; pet.facing *= -1; } lookT = [5, 0]; }
        else if (mt < 2.6) lookT = [1, 4];
        else { setMode('idle'); pet.nextAt = T + rnd(1, 2.5); }
        break;
      }
      case 'sit': {
        sitT = 1;
        lookT = track().map(v => v * (1 - pet.drowse));
        if (pet.listening) { lookT = [3, -4]; tiltT = -7; }
        // 2026-11-18：坐着也能换脸（只抽 expr，不起身）。
        // 不然低心情时她基本一直在坐，"表情占 40%"那一份就永远抽不到，只会露出惬意的脸。
        // 低心情自己抖一下（已定 10）：不占队列，坐着/睡着都抖；mood≥60 不抖
    if (idlePlan && Number(idlePlan.mood) < 60 && !trembleDur && T > trembleNext) {
      trembleAt = T; trembleDur = 1.2; trembleNext = T + 8 + Math.random() * 7;
    }
    if (idlePlan && free && !pet.listening && T > pet.nextAt && T > (pet.autoHold ?? 0) && !(pet.expr && T < pet.exprUntil)) decideSit();
        // awake while sitting; a sit that ends in sleep closes over its last ~1.6s; a held sit (the word) never dozes off
        drowseT = pet.willSleep && free ? clamp((mt - (pet.dur - 1.6)) / 1.2, 0, 1) : .15;
        if (pet.drowse > .5) leanT = 7 * pet.drowse * Math.pow(Math.max(0, Math.sin(T * 1.3)), 6);
        if (free && mt > pet.dur) {
          const end = sitEnd({ willSleep: pet.willSleep, canStand: canStand() });
          if (end.to === 'sleep') setMode('sleep', { dur: end.dur });
          // 心情太低（stand 权重归零）：坐够了也不起身，把终点往后推，等心情缓过来
          else if (end.to === 'stay') pet.dur = mt + end.dur;
          else { setMode('idle'); pet.sqv -= 1.2; pet.nextAt = T + rnd(1.5, 3); }
        }
        break;
      }
      case 'sleep': {
        sitT = 1; drowseT = 1; leanT = 5;
        // 心情太低：醒来也站不起来，改成坐回去接着犯困（"郁郁鱼"）；不然就一直睡
        if (free && mt > pet.dur) {
          const end = sleepEnd({ canStand: canStand() });
          if (end.to === 'wake') setMode('wake');
          else setMode('sit', { dur: end.dur, willSleep: end.willSleep });
        }
        break;
      }
      case 'wake': {
        if (pet.startle) {
          sitT = 0; lookT = [3, -2];
          if (mt > .9) { setMode('idle'); pet.nextAt = T + rnd(1.5, 3); }
        } else {
          sitT = mt < 1.1 ? 1 : 0;
          if (mt > .5 && !pet.cue) { pet.cue = 1; play('yawn', 'face'); }
          sqT = mt > .5 && mt < 1.3 ? -.1 : 0;
          leanT = mt < .5 ? 5 : mt < 1.2 ? -5 : 0;
          lookT = mt > 1.2 ? track() : [0, 0];
          if (mt > 1.8) { setMode('idle'); pet.nextAt = T + rnd(1, 2); }
        }
        break;
      }
      case 'crouch': {
        sqT = .24; sitT = .3;
        if (mt > .16) {
          pet.vy = -pet.jumpV; pet.vx = pet.jumpVx; pet.airKind = 'jump'; pet.sqv -= 2.6;
          if (!pet.noJump) play('jump', 'move');
          pet.noJump = false;
          setMode('air');
        }
        break;
      }
      case 'air': {
        pet.vy += 2300 * dt;
        pet.vx *= Math.exp(-dt * .4);
        pet.x += pet.vx * dt; pet.fy += pet.vy * dt;
        // a free body tossed across the stage: its ground line slides with the throw and slows
        if (freeGround && pet.gvy) {
          pet.gvy *= Math.exp(-dt * 1.2);
          pet.gy += pet.gvy * dt; pet.fy += pet.gvy * dt;
          if (pet.gy < minY()) { pet.fy += minY() - pet.gy; pet.gy = minY(); pet.gvy = Math.abs(pet.gvy) * .55; pet.sqv += .6; }
          if (pet.gy > floorY) { pet.fy -= pet.gy - floorY; pet.gy = floorY; pet.gvy = -Math.abs(pet.gvy) * .55; pet.sqv += .6; }
        }
        if (pet.x < minX()) { pet.x = minX(); pet.vx = Math.abs(pet.vx) * .55; pet.sqv += .6; }
        if (pet.x > maxX()) { pet.x = maxX(); pet.vx = -Math.abs(pet.vx) * .55; pet.sqv += .6; }
        if (pet.fy - 250 * S < 0 && pet.vy < 0) { pet.fy = 250 * S; pet.vy = Math.abs(pet.vy) * .3; }
        // 甩出去的这一抛：从松手点往上算，记到最高点（`vy` 由负转正那一刻），再把高度一起报上去。
        // 报成什么由页面 pet-core 按 `runtime/pet-gates.js` 的 `throwKind` / `throwBand` 判
        // （2026-12-28 起：不到 1/3 舞台高降成 toss，够高按 1/3、1/2、2/3 分三档模糊区间，不报数字）。
        if (throwPending) {
          throwRise = Math.max(throwRise, throwFromY - pet.fy);
          if (pet.vy >= 0) {
            throwPending = false;
            onEvent('touch', { kind: 'throw', x: Math.round(pet.x), rise: Math.round(throwRise) });
          }
        }
        sqT = -Math.min(.12, Math.abs(pet.vy) / 6000);
        tiltT = clamp(pet.vx * .025, -30, 30);
        tk = 70; tc = 8;
        if (pet.fy >= pet.gy && pet.vy > 0) land();
        break;
      }
      case 'land': {
        sitT = .35 * (1 - smooth(clamp(mt / .35, 0, 1)));
        lookT = [2, 2];
        if (mt > .4) setMode('idle');
        break;
      }
      case 'dizzy': {
        sitT = mt < 2.6 ? 1 : 0;
        if (mt < 2.4 && T > pet.sfxAt) { play('chirps', 'move'); pet.sfxAt = T + .9; }
        if (mt >= 2.4 && !pet.cue) { pet.cue = 1; play('shake', 'move'); }
        if (mt < 2.4) tiltT = 8 * Math.sin(T * 4.5) * Math.min(1, mt * 2);
        else if (mt < 3) { const k = (mt - 2.4) / .6; tiltT = 12 * Math.sin(mt * 34) * (1 - k); }
        else { setMode('idle'); pet.sqv -= 1; pet.nextAt = T + rnd(1.5, 3); }
        break;
      }
      case 'dance': {
        // a little two-step on the spot: the feet take turns, the body sways with them, notes float up
        strideT = 5; liftT = 10; bobT = 3;
        pet.phase += Math.PI * 2 * 1.1 * dt;
        tiltT = 7 * Math.sin(pet.phase);
        lookT = [3, -2];
        const half = Math.floor(pet.phase / Math.PI);
        if (half !== pet.lastHalf) play('step', 'move', false, half & 1);
        pet.lastHalf = half;
        if (T > pet.noteAt) { emit('note', toStage(A.z[0], A.z[1] + pet.low), { vx: pet.facing * rnd(10, 30), vy: -34, life: 1.8 }); pet.noteAt = T + .6; }
        if (mt > pet.dur) { setMode('idle'); pet.nextAt = T + rnd(1.5, 3); }
        break;
      }
      case 'drag': {
        pet.dx = lerp(pet.dx, pointer.x, ease(28, dt));
        pet.dy = lerp(pet.dy, Math.min(pointer.y, floorY - 245 * S), ease(28, dt));
        tiltT = clamp(pointer.vx * .035, -40, 40); tk = 90; tc = 5;
        if (Math.abs(pointer.vx) > 500 && T > pet.sfxAt) { play('squeak', 'touch'); pet.sfxAt = T + rnd(.4, .7); }
        break;
      }
    }

    // short gestures layered over whatever the body is doing
    // (a figure that lists a gesture in `figure.gestures` draws it itself, from the frame's `gesture`)
    if (pet.pulse) {
      const k = (T - pet.pulse.t0) / pet.pulse.dur;
      if (k >= 1) pet.pulse = null;
      else if (custom?.gestures?.includes(pet.pulse.kind)) { /* the figure's own */ }
      else if (pet.pulse.kind === 'nod') leanT += 9 * Math.abs(Math.sin(k * Math.PI * 2));
      else if (pet.pulse.kind === 'shake') tiltT += 10 * Math.sin(k * Math.PI * 6) * (1 - k);
      else if (pet.pulse.kind === 'wave') tiltT += 6 * Math.sin(k * Math.PI * 6) * Math.sin(k * Math.PI);
      else if (pet.pulse.kind === 'bow') leanT += 16 * envelope(k, .25, .7);
      else if (pet.pulse.kind === 'flap') { tiltT += 7 * Math.sin(k * Math.PI * 8) * (1 - k); sqT -= .06 * Math.abs(Math.sin(k * Math.PI * 8)) * (1 - k); }
      else if (pet.pulse.kind === 'spin' && k > .5 && !pet.pulse.flipped) { pet.pulse.flipped = true; pet.facing *= -1; }
      else if (pet.pulse.kind === 'spin' && k < .5 && !pet.pulse.first) { pet.pulse.first = true; pet.facing *= -1; pet.sqv -= 1; }
    }

    const fname = faceName(), fc = faceDef(fname).f(T, pet);
    /* 「在想事情」只加头顶那串小气泡，**不改脸**：她生气的时候想事情，还是生气脸
       （用户 2026-11-17 要求思考与表情兼容）。
       页面自己把思维链显示成灰字气泡时（thoughtShown）就不重复画；
       被拎着/腾空/晕/刚醒/睡着这些状态里也不画，和以前一样。 */
    if (pet.thinking && !pet.thoughtShown && !['drag', 'air', 'dizzy', 'wake', 'sleep'].includes(pet.mode)) fc.think = true;
    if (fc.lookLock || pet.mode === 'sleep' || pet.mode === 'drag') lookT = [0, 0];
    else if (fc.lookAt) lookT = fc.lookAt;
    // 排障/预览：强制视线（见 setGaze），优先于鼠标追踪和表情自带 lookAt
    if (pet.gaze) lookT = pet.gaze;

    // eye shape changes hide under a quick blink; same-shape changes (ring size) ease
    const sig = fc.eyes.map(e => e.shape).join();
    if (sig !== pet.eyeSig) {
      if (pet.eyeCur) { pet.eyePrev = pet.eyeCur; pet.swapAge = 0; }
      pet.eyeSig = sig;
      fc.eyes.forEach((e, i) => { pet.eyeDims[i] = [e.rx ?? 16, e.ry ?? 16, e.dx || 0, e.dy || 0]; });
    }
    pet.swapAge += dt;
    pet.eyeCur = fc.eyes.map((e, i) => {
      if (e.shape !== 'ring' && e.shape !== 'lid') return e;
      const d = pet.eyeDims[i], tgt = [e.rx ?? 16, e.ry ?? 16, e.dx || 0, e.dy || 0];
      for (let j = 0; j < 4; j++) d[j] = lerp(d[j], tgt[j], ease(16, dt));
      return { ...e, rx: d[0], ry: d[1], dx: d[2], dy: d[3] };
    });
    pet.blushK = lerp(pet.blushK, fc.blush || 0, ease(6, dt));

    // springs & easing
    pet.sqv += ((sqT - pet.sq) * 280 - pet.sqv * 14) * dt;
    pet.sq = clamp(pet.sq + pet.sqv * dt, -.35, .45);
    pet.tiltV += ((tiltT - pet.tilt) * tk - pet.tiltV * tc) * dt;
    pet.tilt += pet.tiltV * dt;
    pet.lean = lerp(pet.lean, leanT, ease(7, dt));
    pet.sitK = lerp(pet.sitK, sitT, ease(m === 'land' ? 18 : 6, dt));
    pet.drowse = lerp(pet.drowse, drowseT, ease(m === 'sleep' ? 1.5 : m === 'sit' ? 4 : 6, dt));
    pet.stretch = lerp(pet.stretch, m === 'drag' ? 1 : 0, ease(8, dt));
    pet.stride = lerp(pet.stride, strideT, ease(10, dt));
    pet.lift = lerp(pet.lift, liftT, ease(10, dt));
    pet.bob = lerp(pet.bob, bobT, ease(10, dt));
    pet.look[0] = lerp(pet.look[0], lookT[0], ease(9, dt));
    pet.look[1] = lerp(pet.look[1], lookT[1], ease(9, dt));
    pet.gap[0] = lerp(pet.gap[0], fc.gap[0], ease(8, dt));
    pet.gap[1] = lerp(pet.gap[1], fc.gap[1], ease(8, dt));
    // turning reads as a quick card flip rather than a mirror snap
    pet.faceVis = lerp(pet.faceVis, pet.facing, ease(15, dt));
    if (m !== 'walk' && m !== 'run' && m !== 'dance') pet.phase = lerp(pet.phase, Math.round(pet.phase / Math.PI) * Math.PI, ease(6, dt));
    pointer.vx *= Math.exp(-dt * 6);

    // secondary motion for ears/antenna/scarf: lags behind horizontal movement
    const AX = pet.mode === 'drag' ? pet.dx : pet.x;
    if (pet.prevA != null) pet.velX = lerp(pet.velX, (AX - pet.prevA) / dt, .25);
    // lerp keeps a NaN or an infinity for good, and the swing with it: a figure's warps that read the swing then
    // draw nothing (the whale's hair, tail and skirt went missing, #87). Start the speed over and say what it came from.
    if (!Number.isFinite(pet.velX)) {
      if (!velXBad) console.warn(`[pet] 横向速度不是有限数,已归零:velX=${pet.velX} x=${AX} 上一帧x=${pet.prevA} dt=${dt} 模式=${m}`);
      velXBad = true;
      pet.velX = 0;
    } else velXBad = false;
    pet.prevA = AX;
    // dancing stays put but rocks: the rock swings what hangs off the body (ears, hair, skirt), as moving does
    const swingT = clamp(-(pet.velX * .06 + (m === 'dance' ? pet.tiltV * .22 : 0)) * Math.sign(pet.faceVis || 1), -28, 28);
    pet.swingV += ((swingT - pet.swing) * 110 - pet.swingV * 7) * dt;
    pet.swing = clamp(pet.swing + pet.swingV * dt, -40, 40);

    pet.low = pet.sitK * 29 + pet.bob * Math.abs(Math.sin(pet.phase));
    pet.feet.forEach((ft, i) => {
      const hx = HIPS[i][0], hy = HIPS[i][1] + pet.low;
      let tx, ty;
      if (m === 'drag') { tx = hx + 7 * Math.sin(T * 11 + i * 2.2); ty = hy + 36; }
      else if (m === 'air') { tx = hx + (i ? 9 : -9); ty = hy + 33; }
      else {
        const ph = pet.phase + i * Math.PI;
        const sx = hx + pet.stride * Math.sin(ph), sy = FOOT_Y - pet.lift * Math.max(0, Math.cos(ph));
        tx = lerp(sx, hx + 26, pet.sitK); ty = lerp(sy, FOOT_Y, pet.sitK);
      }
      const r = m === 'drag' || m === 'air' ? 14 : 40;
      ft[0] = lerp(ft[0], tx, ease(r, dt)); ft[1] = lerp(ft[1], ty, ease(r, dt));
    });

    if (fc.emit && T > pet.emitAt) {
      if (fc.emit === 'heart') { emitHeart(); pet.emitAt = T + .45; }
      if (fc.emit === 'z') {
        // 鼾声自己走一条线，不跟冒 z 绑在一起：一吸一呼各一声，参数 'in' / 'out'
        if (T > (pet.snoreAt ?? 0)) {
          pet.snoreIn = !pet.snoreIn;
          play('snore', 'snore', pet.snoreIn ? 'in' : 'out');
          pet.snoreAt = T + (pet.snoreIn ? 1.1 : 1.5);
        }
        emit('z', toStage(A.z[0], A.z[1] + pet.low), { vx: pet.facing * 16, vy: -26, life: 2.4 });
        pet.emitAt = T + 1.3;
      }
      if (fc.emit === 'tear') { emit('drop', toStage(A.tear[0] + pet.look[0], A.tear[1] + pet.low), { vx: pet.facing * rnd(10, 30), vy: -20, life: 3 }); pet.emitAt = T + .8; }
      if (fc.emit === 'tears') {
        // both eyes cry, taking turns; a figure that names only its one tear spot cries from there
        const eyes = A.tears ?? [A.tear], [ex, ey] = eyes[pet.tearN++ % eyes.length];
        emit('drop', toStage(ex + pet.look[0] + rnd(-6, 6), ey + pet.low), { vx: pet.facing * rnd(-20, 50), vy: rnd(-60, -20), life: 3 }); pet.emitAt = T + .22;
      }
    }
    strokeAcc *= Math.exp(-dt * 1.5);
    petCool -= dt;

    for (let i = P.length - 1; i >= 0; i--) {
      const p = P[i];
      p.age += dt; p.x += p.vx * dt; p.y += p.vy * dt;
      if (p.type === 'drop') { p.vy += 900 * dt; if (p.y > groundY()) p.age = p.life; }
      if (p.type === 'dust') p.vx *= Math.exp(-dt * 4);
      if (p.age >= p.life) P.splice(i, 1);
    }
    pet.talkK *= Math.exp(-dt * 12);
    pet._fc = fc; pet._fname = fname;
  }

  function land() {
    const impact = pet.vy, kind = pet.airKind;
    pet.fy = pet.gy; pet.vy = 0; pet.vx = 0; pet.gvy = 0;
    pet.sqv += clamp(impact * .0024, .8, 4.5);
    play('land', 'move', kind !== 'jump' && impact > 1000);
    dustAt(128, impact > 900 ? 7 : 3, 70);
    // 2026-12-21 用户：放下和摔晕在同一刻判——落地冲击够大就摔晕，不够大才是「放下来」。
    if ((kind === 'throw' || dropPending) && impact > 1000) { dropPending = false; setMode('dizzy'); onEvent('touch', { kind: 'crash' }); return; }
    setMode('land');
    if (kind === 'drop' && dropPending) { dropPending = false; onEvent('touch', { kind: 'drop', x: Math.round(pet.x) }); }
    const attnHold = T < (pet.attnUntil ?? -9); if (!attnHold && kind === 'throw') { pet.expr = 'surprised'; pet.exprUntil = T + .9; pet.nextAt = T + 2; }
    else if (!attnHold && kind === 'drop') { pet.expr = 'happy'; pet.exprUntil = T + 1.6; pet.nextAt = T + 2.6; }
    else pet.nextAt = T + rnd(.8, 2);
  }

  function render() {
    const fc = pet._fc || FACES.neutral.f(0), fname = pet._fname || 'neutral';
    const drag = pet.mode === 'drag';
    const br = Math.sin(T * (pet.mode === 'sleep' ? 1.7 : 2.4));
    const sx = (1 + pet.sq * .7) * (1 - .05 * pet.stretch) * (1 - .009 * br);
    const sy = (1 - pet.sq) * (1 + .09 * pet.stretch) * (1 + .016 * br);
    const ax = 128, ay = drag ? 36 : 256;
    let AX = drag ? pet.dx : pet.x, AY = drag ? pet.dy : pet.fy;
    if (fc.shake) AX += Math.sin(T * 60) * 1.4;
    else if (fc.shakeBurst) {
      // 开头 0.55 秒轻微抖动（生气嘟嘴用），之后停下
      const k = Math.max(0, 1 - (T - (pet.exprAt ?? -9)) / .55);
      if (k > 0) AX += Math.sin(T * 60) * 1.0 * k;
    }
    else if (pet.pulse?.kind === 'shiver') AX += Math.sin(T * 75) * 1.1 * envelope((T - pet.pulse.t0) / pet.pulse.dur, .08, .85);
    if (trembleDur > 0) {
      const kt = (T - trembleAt) / trembleDur;
      if (kt >= 1) trembleDur = 0;
      else AX += Math.sin(T * 62) * 1.0 * envelope(kt, .1, .8);
    }
    // a figure may keep tilt and lean off the whole group and bend its own parts instead
    const kx = S * pet.faceVis * sx, ky = S * sy, lean = pet.lean * pet.faceVis;
    const rot = custom?.groupTilt ? custom.groupTilt(pet.mode, pet.tilt, lean) : pet.tilt + lean;
    pet.xf = { AX, AY, ax, ay, kx, ky, rot };
    petG.setAttribute('transform', `translate(${f(AX)} ${f(AY)}) rotate(${f(rot)}) scale(${kx.toFixed(4)} ${ky.toFixed(4)}) translate(${-ax} ${-ay})`);

    const legs = pet.feet.map((ft, i) => [HIPS[i][0], HIPS[i][1] + pet.low, ft[0], ft[1]]);
    // drowsy blinks are slower
    const bd = .16 + .3 * pet.drowse, blink = pet.blinkAge < bd ? Math.sin(Math.PI * pet.blinkAge / bd) : 0;
    let eyes = pet.eyeCur || fc.eyes, eyeClose = 0;
    if (pet.swapAge < .07 && pet.eyePrev) { eyes = pet.eyePrev; eyeClose = pet.swapAge / .07; }
    else if (pet.swapAge < .16) eyeClose = 1 - (pet.swapAge - .07) / .09;
    const face = { ...fc, eyes, gap: pet.gap.map(g => Math.min(64, g + pet.talkK * 12)), blush: pet.blushK };
    const gesture = pet.pulse ? { kind: pet.pulse.kind, k: clamp((T - pet.pulse.t0) / pet.pulse.dur, 0, 1) } : null;
    custom.draw(petG, face, {
      look: pet.look, legs, low: pet.low, t: T, blink, eyeClose, acc: skin, swing: pet.swing,
      face: fname, mode: pet.mode, modeT: pet.modeT, talk: pet.talkK, status: pet.status, drowse: pet.drowse, sit: pet.sitK, facing: pet.faceVis, tilt: pet.tilt, lean, groupRot: rot, gesture,
    });

    const footY = drag ? pet.dy + 220 * S * 1.09 : pet.fy;
    // a free body held up casts its shadow just under it, there being no floor below it to fall to
    const shadowY = freeGround && drag ? footY + 40 * S : groundY();
    const k = clamp(1 - (shadowY - footY) / 420, .3, 1);
    shadowEl.setAttribute('cx', f(AX)); shadowEl.setAttribute('cy', f(shadowY - 2));
    shadowEl.setAttribute('rx', f(72 * S * k * (1 + pet.sq * .5))); shadowEl.setAttribute('ry', f(10 * S * k + 1));
    shadowEl.setAttribute('opacity', f(k));

    let s = '';
    const sc = S / .48;
    // sleep z's take the eye colour, or the figure's own colour for them
    const zPaint = custom?.colors?.z ? `stroke="${custom.colors.z}"` : 'class="eye"';
    for (const p of P) {
      const a = p.age / p.life;
      if (p.type === 'z') {
        const op = a < .15 ? a / .15 : 1 - (a - .15) / .85, z = (.7 + .9 * a) * sc;
        s += `<path ${zPaint} fill="none" stroke-width="${f(3 / z)}" stroke-linecap="round" stroke-linejoin="round" opacity="${f(op)}" transform="translate(${f(p.x + Math.sin(p.age * 2.5) * 6)} ${f(p.y)}) scale(${f(z)})" d="M-6 -7H6L-6 7H6"/>`;
      } else if (p.type === 'heart') {
        s += `<path class="p-heart" fill="none" stroke-width="5" stroke-linejoin="round" opacity="${f(1 - a * a)}" transform="translate(${f(p.x + Math.sin(p.age * 4) * 5)} ${f(p.y)}) scale(${f((.45 + .35 * a) * sc)})" d="${heartD(0, 0, 1)}"/>`;
      } else if (p.type === 'dust') {
        s += `<circle class="p-dust" fill="none" stroke-width="2" cx="${f(p.x)}" cy="${f(p.y)}" r="${f((3 + 8 * a) * sc)}" opacity="${f(.7 * (1 - a))}"/>`;
      } else if (p.type === 'note') {
        const op = a < .15 ? a / .15 : 1 - (a - .15) / .85, z = (.8 + .4 * a) * sc;
        s += `<g opacity="${f(op)}" transform="translate(${f(p.x + Math.sin(p.age * 3) * 8)} ${f(p.y)}) scale(${f(z)})"><path ${zPaint} fill="none" stroke-width="2.4" stroke-linecap="round" d="M3 4V-9L9 -6"/><circle ${zPaint} fill="none" stroke-width="3.6" cx="0" cy="4.5" r="1.8"/></g>`;
      } else if (p.type === 'drop') {
        s += `<path class="tearf" transform="translate(${f(p.x)} ${f(p.y)}) scale(${f(.9 * sc)})" d="${DROP}"/>`;
      }
    }
    fxG.innerHTML = s;
    return fname;
  }

  /* pointer: stage-pixel coordinates; `p.t` is when it happened (ms), else now */
  const now = (p) => p?.t ?? performance.now();
  function velocity() {
    const s = pointer.samples;
    if (s.length < 2) return { x: 0, y: 0 };
    const a = s[0], b = s[s.length - 1], dt = Math.max(.016, (b.t - a.t) / 1000);
    return { x: (b.x - a.x) / dt, y: (b.y - a.y) / dt };
  }
  /** Picks the body up by the scruff; it then follows the pointer until let go of. */
  function grab() {
    // 【自闭】期间：想拎起来 → 不配合，直接愤怒脸跑掉（2026-11-27 用户 定）
    if (pet.shut) { holdFace('angry', 2.6); flee(); play('angry', 'face'); return false }
    // 2026-11-27 用户：在空中（甩出去 / 跳起来）被拎住 = "在空中接住了你"，不是普通拎起来
    const caught = pet.mode === 'air';
    // 2026-12-10 用户：甩出去还没飞到最高点就被接住时，那一抛原来直接不报（`throwPending=false`），
    // 六次"抛起来"一次都没到她那。现在先按当前位置把这一抛报掉，再报"接住了"——两条都发，不合并。
    const wasThrown = caught && throwPending
    throwPending = false;   // 半路接住了：不再等最高点，按现在的高度报
    dropPending = false;    // 没抛、还没落地的，半空被接住：不算放下来，只算接住
    const midRise = Math.round(floorY - pet.fy)
    const mineExpr = pet.expr;
    const scruff = toStage(128, 36);
    pet.expr = null;
    if (T < (pet.attnUntil ?? -9)) pet.expr = mineExpr;
    setMode('drag', { dx: scruff.x, dy: scruff.y });
    play('grab', 'touch');
    pet.sqv -= 1.2; pet.tiltV = 0;
    if (wasThrown) onEvent('touch', { kind: 'throw', x: Math.round(pet.x), rise: midRise })
    onEvent('touch', { kind: caught ? 'catch' : 'grab' });
  }
  function pointerDown(p) {
    Object.assign(pointer, { x: p.x, y: p.y, inside: true });
    // 闹钟响着的时候，窗口里点哪儿都算"停"：她正上下扑腾，命中圆跟着飘，按身上反而点不准
    if (pet.alarm > 0) {
      pet.alarm = 0;
      // 2026-12-20 用户：一次点击只发一条戳（模型只需要知道被戳了）。按下这条已经发了，
      // pointerUp 不再补第二条；`poked` 只用于这次按下，不是发给模型的字段。
      press = { x: p.x, y: p.y, t: now(p), poked: true };
      pointer.samples = [{ t: now(p), x: p.x, y: p.y }];
      onEvent('touch', { kind: 'poke' });
      return true;
    }
    if (!hitPet(p)) return false;
    press = { x: p.x, y: p.y, t: now(p) };
    // 碰一下就停闹钟（戳、摸、拎都算）；闹钟期间那一按只当作"停"，不要顺手把她拎起来——
    // 她正在扑腾，多数时间在半空，原来的"空中被抓就 grab"会让她一戳就被拎走，像"戳不动"。
    const wasAlarm = pet.alarm > 0;
    pet.alarm = 0;
    pointer.samples = [{ t: now(p), x: p.x, y: p.y }];
    if (!wasAlarm && pet.mode === 'air' && floorY - pet.fy > 96 * S) grab();
    return true;
  }
  /** 一碰就把「注意力」续上 5 秒：这段时间里身体不做自己的小表情，免得把回应抢掉。 */
  function attention() {
    const fresh = T > (pet.attnUntil ?? -9);
    if (fresh) pet.attnUntil = T + 5;
    return fresh;
  }

  /** 停手多久算"新的一轮"（这一轮戳了几下从 0 数起）。 */
  const POKE_RESET_S = 3;
  const POKE_FACES = ['surprised', 'sulk', 'angry'];
  /** 还没被戳烦的时候那几张好脸色。 */
  const POKE_WARM = ['happy', 'wink', 'love', 'surprised'];
  /**
   * 一戳的反应。**档位由宿主给**（`opts.onPoke({ n, gap })` → `{ level }`）：
   * 好感低的时候一戳就炸，好感高的时候随便戳（表见 `runtime/pet-core.js` 的 `pokeLevelFor`，
   * 2026-11-17 用户定）。这里只负责把档位演出来；宿主没给（拿 kit 单独做页面）就退回老阶梯。
   */
  function pokeReact() {
    // 【自闭】期间：戳不触发第 1 档自动反应（不换脸、不晃、不出声）
    if (pet.shut) return
    const gap = T - (pet.lastPokeAt ?? -99);
    pet.lastPokeAt = T;
    if (gap > POKE_RESET_S) { pet.pokeN = 0; pet.pokeLv = 0; pet.fleeAt = -9; }   // 停手够久才算新的一轮
    pet.pokeN = (pet.pokeN || 0) + 1;
    const n = pet.pokeN;
    if (onPoke) {
      let plan = null;
      try { plan = onPoke({ n, gap }); } catch {}
      if (plan && typeof plan.level === 'string') { reactToPoke(plan.level, n); return; }
    }
    legacyPokeReact(n);
  }
  /**
   * 演出一个档位：
   *   none     完全不理（好感 0–20：不换脸、不晃、不出声，连注意力都不续）
   *   warm     随机一张好脸色
   *   mild     惊讶一下
   *   annoyed  撅嘴（sulk）
   *   angry    生气
   *   flee     生气 + 跑开（跑不掉就缩在角里发抖）
   *
   * 只压（`sqv`，上下），**不甩角速度**：原来这里有一句
   * `pet.tiltV += ±(40 + n*20)`，驱动的是个阻尼偏小的弹簧（tk=160, tc=12），
   * 一戳就左右摆 ±13°、2Hz 摆一秒——100 分档永远不生气，连戳就一直摇。
   * 用户 2026-11-17：不要摆动，这个角速度去掉。
   */
  function reactToPoke(level, n) {
    if (level === 'none') return;
    pet.attnUntil = T + 5;
    pet.sqv -= Math.min(.35 + n * .12, 1.6);
    play('poke', 'touch');
    if (level === 'warm') { holdFaceSound(POKE_WARM[Math.floor(Math.random() * POKE_WARM.length)], 1.6); hop(); return; }
    if (level === 'mild') { holdFaceSound('surprised', 1.4); hop(); return; }
    if (level === 'annoyed') { holdFaceSound('sulk', 2.4); return; }
    holdFaceSound('angry', level === 'flee' ? 2.6 : 3.2);   // angry / flee
    if (level === 'flee') flee();
  }
  /**
   * 换一张脸，**并且放这张脸自己的音效**。
   * 用户 2026-11-17 的规矩：触发表情就该有声音，戳的时候也不例外，什么感情色彩都一样。
   * （`holdFace` 原本故意静音，是给"动作自带的脸"用的——比如招手、鞠躬；戳出来的脸不属于那种，
   *  所以这里把 `FACE_TONES` 补上。生气/难过/嘟嘴也照放各自的音。）
   */
  function holdFaceSound(name, seconds) {
    holdFace(name, seconds);
    const tone = FACE_TONES[name];
    if (tone) play(tone, 'face');
  }
  /** 被戳得开心时轻轻蹦一下（生气、跑掉就不蹦）。 */
  function hop() {
    if (.5 > Math.random() && pet.mode === 'idle') setMode('crouch', { jumpV: 480, jumpVx: 0 });
  }
  /** 气得跑开：往反方向跑一段；躲到墙角没路就掉头绕到另一边，两边都堵就缩着发抖。 */
  function flee() {
    if (T - (pet.fleeAt ?? -9) <= .5 || busy()) return;
    let away = pointer.x >= pet.x ? -1 : 1;
    let tx = clamp(pet.x + away * 260, minX(), maxX());
    if (Math.abs(tx - pet.x) < 60) {          // 那一边就是墙角，掉头
      away = -away;
      tx = clamp(pet.x + away * 260, minX(), maxX());
    }
    if (Math.abs(tx - pet.x) >= 60) {
      if (walkTo(tx, true)) { pet.fleeAt = T; holdFace('angry', 2.6); }
    } else {                                   // 两边都没路，缩在角里发抖（只压，不摆）
      pet.fleeAt = T;
      holdFace('angry', 2.6);
      pet.sqv -= .5;
    }
  }
  /** 没有宿主给档位时的老阶梯（Coopanion 原样）：头一下随机给个脸，往后每三下升一级，生够气了就跑。 */
  function legacyPokeReact(n) {
    pet.attnUntil = T + 5;
    pet.sqv -= Math.min(.35 + n * .12, 1.6);
    play('poke', 'touch');
    if (n === 1) {
      holdFaceSound(['happy', 'wink', 'surprised', 'love', 'angry'][Math.floor(Math.random() * 5)], 1.6);
      return;
    }
    const lvl = Math.min(Math.floor(n / 3), POKE_FACES.length - 1);
    if (lvl > (pet.pokeLv || 0)) {
      pet.pokeLv = lvl;
      holdFaceSound(POKE_FACES[lvl], 3.2);
    } else if (lvl === POKE_FACES.length - 1 && n % 6 === 0) {
      holdFaceSound('angry', 3.2);   // 气还没消就一直是生气，别一会儿冒汗一会儿发火
    }
    if (n >= 16) flee();
  }

  /** 按住搓也算摸：手在它身上蹭，不是拎。只有站着/坐着/睡着的时候会回应。 */
  function rub(d) {
    if (!['idle', 'look', 'sit', 'sleep'].includes(pet.mode)) return;
    // 【自闭】期间：摸不演出反应（不脸红、不出声、不冒心），但**照样告诉她**被摸了
    if (pet.shut) {
      strokeAcc += d
      if (strokeAcc > 320 && petCool <= 0) {
        strokeAcc = 0; petCool = 2.5
        onEvent('touch', { kind: 'pet', asleep: pet.mode === 'sleep', shut: true })
      }
      return
    }
    strokeAcc += d;
    if (strokeAcc > 320 && petCool <= 0) {
      strokeAcc = 0; petCool = 2.5;
      play('purr', 'touch');
      if (pet.mode === 'sleep') emitHeart();
      else if (attention()) setExpr(.5 > Math.random() ? 'love' : 'shy');
      onEvent('touch', { kind: 'pet', asleep: pet.mode === 'sleep' });
    }
  }

  /** Returns the cursor the stage should show. */
  function pointerMove(p) {
    const t = now(p);
    const ddx = p.x - pointer.x, ddy = p.y - pointer.y;
    Object.assign(pointer, { x: p.x, y: p.y, inside: true });
    pointer.samples.push({ t, x: p.x, y: p.y });
    while (pointer.samples.length > 2 && t - pointer.samples[0].t > 110) pointer.samples.shift();
    pointer.vx = lerp(pointer.vx, velocity().x, .35);

    // 拎起来看的是「一路往上」：往上攒，往回走就清零。搓是来回蹭，永远攒不起来；往上捞一下就成
    if (press && pet.mode !== 'drag') {
      const [ex0, ey0, ex1] = custom?.extent ?? EXTENT;
      const need = (groundY() - Math.min(toStage(ex0, ey0).y, toStage(ex1, ey0).y)) * .3;
      press.up = ddy < 0 ? (press.up || 0) - ddy : 0;
      if (press.up > need) grab();
    }
    if (press) return (pet.cursor = 'grabbing');
    const over = hitPet(p);
    if (over) rub(Math.hypot(ddx, ddy));
    return (pet.cursor = over ? 'grab' : '');
  }
  function pointerUp(p) {
    pet.cursor = '';
    if (!press) return;
    if (pet.mode === 'drag') {
      // 【自闭】期间：摔这条兜底直接返回（正常情况下也拎不起来，见 grab）
      if (pet.shut) { press = null; return }
      // hand over from the scruff anchor to the feet anchor without a visual jump
      const foot = toStage(128, 256);
      const v = velocity();
      pet.x = clamp(foot.x, minX(), maxX());
      // 2026-12-21 用户：松手只有往上的分量够大才算抛（看 `-v.y`，不看总速度）；往上不够就不报抛，
      // 押到落地那一刻按冲击大小判摔晕 / 放下来（见 land）。12-10「离地高就算抛」和 12-20 的 96*S 门槛作废。
      const up = -v.y;
      const thrown = up > THROW_UP_SPEED;
      if (freeGround) {
        // set down where it was let go of; a throw tosses it on across the stage, higher the faster it went
        pet.gy = clamp(foot.y, minY(), floorY); pet.fy = Math.min(pet.gy, foot.y);
        pet.vx = clamp(v.x, -1800, 1800); pet.gvy = clamp(v.y, -1800, 1800) * .6; pet.vy = clamp(v.y * .6, -1400, 1400);
      } else {
        pet.fy = Math.min(floorY, foot.y);
        pet.vx = clamp(v.x, -1800, 1800); pet.vy = clamp(v.y, -1800, 1400);
      }
      pet.airKind = thrown ? 'throw' : 'drop';
      if (thrown) play('whoosh', 'move');
      setMode('air');
      // 甩出去：先记下松手的那一点，等飞到最高点再报（见 air 分支）。
      // 2026-12-10 用户：半空被接住也要先报这一抛，再报「接住了」（见 grab）。
      if (thrown) { throwFromY = pet.fy; throwRise = 0; throwPending = true; }
      else dropPending = true;
    } else if (!press.poked && now(p) - press.t < 400) {
      // 闹钟那一按在 pointerDown 已经发过戳（press.poked），同一下点击不补第二条。
      // 自闭：戳不演出反应，也不叫醒（已定 11）——所以要排在"睡着被戳醒"前面
      if (pet.shut) {
        onEvent('touch', { kind: 'poke', shut: true });
      } else if (pet.mode === 'sleep' || pet.mode === 'sit') {
        const wasAsleep = pet.mode === 'sleep';
        setMode('wake', { startle: true }); pet.sqv -= 2.2; pet.nextAt = T + 2.4;
        play('surprised', 'face');
        onEvent('touch', { kind: 'poke', woke: wasAsleep });
      } else if (pet.mode !== 'dizzy') {
        pokeReact();               // 声音、晃、跳、跑都按档位在 pokeReact 里做（none 就是什么都不做）
        onEvent('touch', { kind: 'poke' });
      }
    }
    press = null;
  }
  /**
   * Ends a drag with the body dropped from under stage point `p` with no throw: the pointer was let
   * go of on another display and the stage now covers that one. Call after `resize()` has taken the
   * new size.
   */
  function dropAt(p) {
    press = null;
    if (pet.mode !== 'drag') return;
    Object.assign(pointer, { x: p.x, y: p.y, vx: 0, samples: [] });
    pet.x = clamp(p.x, minX(), maxX());
    pet.fy = Math.min(floorY, p.y + 220 * S);
    if (freeGround) pet.gy = clamp(pet.fy, minY(), floorY);
    pet.vx = 0; pet.vy = 0; pet.gvy = 0;
    pet.airKind = 'drop';
    dropPending = true;
    setMode('air');
  }
  /**
   * Keeps a held body under the pointer when the stage moved to another display mid-drag: every
   * point on screen now sits (dx, dy) stage pixels from where it was.
   */
  function shiftDrag(dx, dy) {
    if (pet.mode !== 'drag') return;
    pet.dx += dx; pet.dy += dy; pet.x += dx;
    pointer.x += dx; pointer.y += dy;
    for (const s of pointer.samples) { s.x += dx; s.y += dy; }
    if (press) { press.x += dx; press.y += dy; }
  }
  function pointerLeave() { if (!press) pointer.inside = false; }

  /** Head top in stage pixels, for placing a speech bubble. */
  const anchor = () => toStage(A.bubble[0], A.bubble[1] + pet.low);

  /**
   * Where the body is and what it is doing, in stage pixels, for the page around it: its box and hit
   * circles, the bubble's spot, the point the hover buttons sit beside (`side`, with `reach` from it to
   * the body's edge), and the cursor to show.
   */
  function layout() {
    const [x0, y0, x1, y1] = custom?.extent ?? EXTENT;
    const corners = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => toStage(x, y));
    const xs = corners.map((p) => p.x), ys = corners.map((p) => p.y);
    const side = toStage(128, 128 + pet.low);
    return {
      x: pet.x, ...(freeGround ? { y: pet.gy } : {}), facing: pet.facing, mode: pet.mode, busy: busy(), pressing: !!press, cursor: pet.cursor,
      /** 当前漫步档（状态词【发呆】/【随便活动】切的就是它；排障/冒烟用）。 */
      roam,
      /** 正在做的手势（wave / bow / flap / nod …）。它不改 mode，但同样是"还没演完"，页面据此排动作。 */
      shut: !!pet.shut,
    alarm: pet.alarm > 0,
    pulse: pet.pulse?.kind ?? null,
      moving: !!press || MOVING_MODES.has(pet.mode) || !!pet.pulse || Math.abs(pet.faceVis - pet.facing) > .05,
      box: { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) },
      /** 当前用的表情（排障用：看看某个动作到底配了哪张脸）。 */
      face: pet._fname ?? null,
      /** 身体左右倾角（度；排障用：戳的反应不应该再让它来回摆）。 */
      tilt: Math.round(pet.tilt * 10) / 10,
      hit: hits(), bubble: anchor(), side: { x: side.x, y: side.y, reach: 104 * S },
    };
  }

  resize();
  custom?.setSkin?.(skin);
  return {
    pet, step, render, resize, act, setExpr, doWord, walkTo, stopWalk, toStage, hitPet, busy, layout,
    /** 2026-11-27：撤掉挂在动作上的脸（动作演完了，脸跟着收）。 */
    clearHeldFace() { pet.expr = null; pet.exprUntil = 0; pet.nextAt = T + .6 },
    pointerDown, pointerMove, pointerUp, pointerLeave, dropAt, shiftDrag,
    /** 强制视线（排障/预览用）：传 [x, y] 锁定方向，传 null 交还给鼠标追踪。 */
    setGaze(g) { pet.gaze = Array.isArray(g) && g.length === 2 ? [Number(g[0]) || 0, Number(g[1]) || 0] : null },
    /** 暂停自动小动作 seconds 秒（外部下过指令后，先别自己乱走）。 */
    holdAuto(seconds) { pet.autoHold = T + Math.max(0, Number(seconds) || 0) },
    get pressing() { return !!press; },
    /** Pressed, carried, airborne, walking, running, dancing, turning round, or in a short gesture (nod, wave, bow…): motion that frames far apart show as jumps. */
    get moving() {
      return !!press || MOVING_MODES.has(pet.mode) || !!pet.pulse || Math.abs(pet.faceVis - pet.facing) > .05;
    },
    get time() { return T; },
    get bounds() { return { W, H, floorY, S, minX: minX(), maxX: maxX(), minY: minY() }; },
    /** A free body stands anywhere on the stage (`opts.ground`). */
    freeGround,
    setSkin(s) { skin = s; custom?.setSkin?.(s); },
    /** Swaps the body's drawing (see `opts.figure`). */
    setFigure(fig) {
      if (fig === custom) return;
      // a swapped-out figure may hold a WebGL context; release it now instead of waiting for GC
      custom?.dispose?.();
      custom = fig;
      custom.setSkin?.(skin);
      A = anchors();
      petG.textContent = '';
      render();
    },
    get figure() { return custom; },
    get skin() { return skin; },
    setRoam(r) { roam = r; if (r !== 'off') pet.nextAt = T + 1; },
    get roam() { return roam; },
    /** 心情方案（排障用）：没有就是老权重。 */
    get idlePlan() { return idlePlan; },
    /** 换一张心情方案（没给 = 退回老权重）；由页面壳的 `set({ idlePlan })` 调用。 */
    setIdlePlan(p) { idlePlan = p || null; },
    /** Outside orders keep free roaming quiet for `seconds`. */
    holdRoam(seconds) { hold = Math.max(hold, T + seconds); },
    talk() { pet.talkK = 1; },
    setListening(on) { pet.listening = on; if (on && (pet.mode === 'walk' || pet.mode === 'run')) setMode('idle'); },
    setThinking(on) { pet.thinking = on; },
    /** What the bot is busy with as the page's status bubble names it (`kind`), or null; the figure reads it from `frame.status`. */
    setStatus(kind) { pet.status = typeof kind === 'string' ? kind : null; },
    /** The page shows the bot's thinking in a bubble of its own. */
    setThoughtShown(on) { pet.thoughtShown = on; },
    anchor,
    emitHeart,
  };
}

/* ---------- the body a pack hands the figure frame ---------- */
/** Colours of what the kit draws itself (shadow, particles; z's take the `eye` class without a figure colour). */
const KIT_CSS = `
:root{--shadow:rgba(27,22,38,.12);--tear:#5AAEF0;--heart:#F0567A;--dust:#A39DB0;--skin-eye:#00A870}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--shadow:rgba(0,0,0,.32);--tear:#6BBDF7;--heart:#FF6F93;--dust:#5B6472;--skin-eye:#2FD59B}}
:root[data-theme="dark"]{--shadow:rgba(0,0,0,.32);--tear:#6BBDF7;--heart:#FF6F93;--dust:#5B6472;--skin-eye:#2FD59B}
.shadow{fill:var(--shadow)} .tearf{fill:var(--tear)} .p-heart{stroke:var(--heart)} .p-dust{stroke:var(--dust)} .eye{stroke:var(--skin-eye)}
svg.kit{position:absolute;inset:0;width:100%;height:100%;display:block;overflow:visible}
`;
const SVGNS = 'http://www.w3.org/2000/svg';

/**
 * The body contract (api 2, web/figure-frame.js) on top of `createPet`: what a pack's factory returns.
 * `host` is what the frame gives the factory: `root` (the element to draw in), `bounds()`, `emit(kind, detail)`
 * for what happens to the body, `sound(name, kind, ...args)` for what it wants heard, and `start` ({ x, y, facing,
 * enter, skin }: where it stands (`y`, its ground line, only for a free body that stood off the floor), or enter
 * 'drop' to fall in from above, and the skin to wear). `opts` are createPet's, with `figure` required; `opts.css` is
 * more style for the frame's document (a figure's own classes) and `opts.skinCss(skin)` the style that follows the skin.
 * `opts.moves` answers the pack's own targets (its manifest's `moves`): `{ id: (params, bounds) => ({ x, y? }) | null }`
 * gives the stage point to walk to for those params (bounds as `bounds()` gives them, with `minX` `maxX` `minY`);
 * null, or a target it does not name, answers the move `busy`.
 *
 * The body takes these calls from the page: step(dt), layout(), do(word), walk(x, run, id), stopWalk(id), pointer(type, p),
 * drop(p), shift(dx, dy), place(x, facing, y), move(args, id), set({ roam, hold, dialogOpen, listening, thinking, thoughtShown, status, skin, theme }),
 * cue(kind), talk(), setScheme(id, o), dispose(); `words` lists every word its do() knows.
 */
export function createBody(host, opts) {
  const doc = host.root.ownerDocument;
  const style = doc.createElement('style');
  style.textContent = KIT_CSS + (opts.css ?? '');
  doc.head.appendChild(style);
  const svg = doc.createElementNS(SVGNS, 'svg');
  svg.setAttribute('class', 'kit');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = '<ellipse class="shadow" cx="0" cy="0" rx="0" ry="0"/><g></g><g></g>';
  host.root.appendChild(svg);
  const [shadowEl, petG, fxG] = svg.children;
  const skinStyle = doc.createElement('style');
  doc.head.appendChild(skinStyle);
  const start = host.start ?? {};
  if (opts.skinCss && start.skin) skinStyle.textContent = opts.skinCss(start.skin);
  let dialogOpen = false;
  const ctl = createPet({ petG, shadowEl, fxG }, {
    ...opts,
    skin: start.skin ?? null, startX: start.x, startY: start.y, enter: start.enter,
    bounds: host.bounds,
    onEvent: host.emit,
    // 一戳的档位（好感 → 反应）由壳定：宿主有 poke 就交出去，没有就还用 kit 自己的阶梯
    onPoke: host.poke ?? opts.onPoke,
    sfx: { play: host.sound },
    dialogOpen: () => dialogOpen,
  });
  if (start.facing === 1 || start.facing === -1) ctl.pet.facing = ctl.pet.faceVis = start.facing;
  return {
    step(dt) { ctl.step(dt); ctl.render(); },
    layout: ctl.layout,
    resize: ctl.resize,
    do: ctl.doWord,
    /** 切到某个表情并保持 seconds 秒（不给就用表情自己的时限）。 */
    face: (name, seconds) => { ctl.setExpr(name, seconds); },
    /** 同上，但不出音效：动作执行前"重按一遍"显式表情时用。 */
    faceSilent: (name, seconds) => { ctl.setExpr(name, seconds, true); },
    /**
     * 撤掉当前这张"挂在动作上"的脸，回到按姿态算的常驻脸。
     * 2026-11-27：动作演完了，它带着的脸跟着收（脸是动作的属性）。
     */
    clearFace: () => { ctl.clearHeldFace(); },
    /** 暂停自动小动作 seconds 秒。 */
    holdAuto: (seconds) => { ctl.holdAuto(seconds); },
    words: [...KIT_EXPRESSIONS, ...KIT_MOTIONS, ...Object.keys(opts.words ?? {}).filter((w) => opts.words[w]?.expression || opts.words[w]?.motion)],
    walk: (x, run, id) => ctl.walkTo(x, run, id),
    stopWalk: (id) => ctl.stopWalk(id),
    move(args, id) {
      const to = opts.moves?.[args?.to];
      const p = typeof to === 'function' ? to(args.params ?? {}, { ...host.bounds(), ...ctl.bounds }) : null;
      return !!p && ctl.walkTo(p.x, !!args.run, id, p.y);
    },
    pointer(type, p) {
      if (type === 'down') ctl.pointerDown(p);
      else if (type === 'move') ctl.pointerMove(p);
      else if (type === 'up' || type === 'cancel') ctl.pointerUp(p);
      else if (type === 'leave') ctl.pointerLeave();
    },
    drop: ctl.dropAt,
    shift: ctl.shiftDrag,
    /** Puts a body that is standing at stage x, turned to `facing` (1 right, -1 left); a free body also on ground line `y`. */
    place(x, facing, y) {
      if (ctl.pet.mode === 'drag' || ctl.pet.mode === 'air') return;
      const { minX, maxX, minY, floorY } = ctl.bounds;
      ctl.pet.x = ctl.pet.target = clamp(x, minX, maxX);
      if (ctl.freeGround && typeof y === 'number' && Number.isFinite(y)) ctl.pet.gy = ctl.pet.targetY = ctl.pet.fy = clamp(y, minY, floorY);
      if (facing === 1 || facing === -1) ctl.pet.facing = ctl.pet.faceVis = facing;
    },
    set(s) {
      if ('idlePlan' in s) ctl.setIdlePlan(s.idlePlan);
      // 自闭状态也可以从外面直接设（宿主启动时用它恢复；不走 act()，因为那一帧身体多半还在 air）
      if ('shut' in s) {
        ctl.pet.shut = !!s.shut
        try { if (s.shut) localStorage.setItem('pet.shut', '1'); else localStorage.removeItem('pet.shut') } catch {}
      }
      if (s.roam) ctl.setRoam(s.roam);
      if (typeof s.autoHold === 'number') ctl.holdAuto(s.autoHold);
      if (typeof s.hold === 'number') ctl.holdRoam(s.hold);
      if (typeof s.dialogOpen === 'boolean') dialogOpen = s.dialogOpen;
      if (typeof s.listening === 'boolean') ctl.setListening(s.listening);
      if (typeof s.thinking === 'boolean') ctl.setThinking(s.thinking);
      if (typeof s.thoughtShown === 'boolean') ctl.setThoughtShown(s.thoughtShown);
      if ('status' in s) ctl.setStatus(s.status);
      if (s.skin) { ctl.setSkin(s.skin); if (opts.skinCss) skinStyle.textContent = opts.skinCss(s.skin); }
      if (s.theme) doc.documentElement.dataset.theme = s.theme;
      if (s.gaze !== undefined) ctl.setGaze(s.gaze);
    },
    /** The page's own moments: a talk key tapped (`perk`), speech heard (`heard`), an answer sent (`cheer`), a dress pick (`bounce`). */
    cue(kind) {
      if (kind === 'perk') { ctl.pet.sqv += .6; ctl.setExpr('surprised', .5); }
      else if (kind === 'heard') ctl.pet.sqv += .9;
      else if (kind === 'cheer') ctl.setExpr('happy');
      else if (kind === 'bounce') ctl.pet.sqv += 1.2;
    },
    talk: ctl.talk,
    setScheme: (id, o) => opts.figure.setScheme?.(id, o),
    get z() { return opts.figure.colors?.z ?? null; },
    dispose() { opts.figure.dispose?.(); svg.remove(); style.remove(); skinStyle.remove(); },
  };
}
