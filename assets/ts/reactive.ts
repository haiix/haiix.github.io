/**
 * リアクティブオブジェクト・変更監視ライブラリ
 *
 * - reactive()    : プレーンオブジェクト / 配列を Proxy 化する（深いリアクティブ化・Lazy Proxy）
 * - watchObject() : オブジェクトの指定プロパティを浅く監視する
 * - watchArray()  : 配列を浅く監視する
 *
 * 外部依存なし。ブラウザ / Node.js (queueMicrotask が使える環境) で動作する。
 */

/* ========================================================================
 * 公開型
 * ===================================================================== */

export type FlushMode = "microtask" | "animationFrame";

export type WatchOptions = {
  flush?: FlushMode;
};

/* ========================================================================
 * 内部型
 * ===================================================================== */

interface Subscriber {
  /** 購読登録順 (グローバル連番)。バッチ内の通知順序に使う */
  readonly seq: number;
  readonly kind: "object" | "array";
  readonly flush: FlushMode;
  /** watchObject の監視対象プロパティ。解除時に解放する */
  props: ReadonlySet<string> | null;
  /** 解除時に解放する */
  callback: (() => void) | null;
  active: boolean;
  /** 現在のバッチのキューに積まれているか */
  pending: boolean;
}

/**
 * rawオブジェクトごとのメタデータ。
 * ※ raw オブジェクトへの強参照は持たない（WeakMap のキー側でのみ対応付ける）。
 */
interface Metadata {
  readonly isArray: boolean;
  readonly subscribers: Set<Subscriber>;
}

/* ========================================================================
 * WeakMap (rawとProxyの対応を一元管理)
 * ===================================================================== */

const rawToProxy = new WeakMap<object, object>();
const proxyToRaw = new WeakMap<object, object>();
const rawToMeta = new WeakMap<object, Metadata>();

const hasOwn = (o: object, k: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(o, k);

/** Proxy なら raw を返す。それ以外はそのまま返す。 */
function toRaw<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    const raw = proxyToRaw.get(value as object);
    if (raw !== undefined) return raw as T;
  }
  return value;
}

/* ========================================================================
 * 対象判定
 * ===================================================================== */

/** プレーンオブジェクト(prototype が Object.prototype / null) または 配列 */
function isSupportedKind(value: object): boolean {
  if (value === Object.prototype || value === Array.prototype) return false;
  const proto = Object.getPrototypeOf(value);
  if (Array.isArray(value)) return proto === Array.prototype;
  return proto === Object.prototype || proto === null;
}

/** 配列インデックス(正規形の 0 .. 2^32-2)か */
function isArrayIndex(key: PropertyKey): key is string {
  if (typeof key !== "string") return false;
  if (!/^(?:0|[1-9]\d*)$/.test(key)) return false;
  return Number(key) < 4294967295;
}

/* ========================================================================
 * エラー報告
 * ===================================================================== */

let errorReporter: (error: unknown) => void = (error) => {
  const g = globalThis as { reportError?: (e: unknown) => void };
  if (typeof g.reportError === "function") {
    g.reportError(error);
  } else {
    setTimeout(() => {
      throw error;
    }, 0);
  }
};

/**
 * 2回目以降の callback で発生した例外の報告先を差し替える（テスト・ロギング用）。
 * 引数なしで呼ぶと既定の動作（reportError / 非同期 throw）に戻す。
 */
export function setErrorReporter(fn?: (error: unknown) => void): void {
  errorReporter =
    fn ??
    ((error) => {
      const g = globalThis as { reportError?: (e: unknown) => void };
      if (typeof g.reportError === "function") g.reportError(error);
      else
        setTimeout(() => {
          throw error;
        }, 0);
    });
}

/* ========================================================================
 * スケジューラ
 * ===================================================================== */

function getRaf(): ((cb: () => void) => unknown) | undefined {
  const g = globalThis as { requestAnimationFrame?: (cb: () => void) => unknown };
  return typeof g.requestAnimationFrame === "function"
    ? g.requestAnimationFrame.bind(globalThis)
    : undefined;
}

class FlushQueue {
  private pending = new Set<Subscriber>();
  private scheduled = false;
  private readonly request: (run: () => void) => void;

  constructor(request: (run: () => void) => void) {
    this.request = request;
  }

  /** 購読者を通知待ちに積む。同一バッチ内で既に積まれていれば何もしない(1回にまとめる)。 */
  enqueue(sub: Subscriber): void {
    if (!sub.active || sub.pending) return;
    sub.pending = true;
    this.pending.add(sub);
    if (this.scheduled) return;
    this.scheduled = true;
    try {
      this.request(() => this.run());
    } catch (e) {
      // スケジュール自体に失敗した場合 (rAF が後から消えた等)。状態を巻き戻して報告する。
      this.scheduled = false;
      for (const s of this.pending) s.pending = false;
      this.pending.clear();
      errorReporter(e);
    }
  }

  /** 購読解除時に保留中の通知を無効化する */
  remove(sub: Subscriber): void {
    this.pending.delete(sub);
    sub.pending = false;
  }

  private run(): void {
    this.scheduled = false;

    // 現在のバッチをスナップショットし、キューを空にする。
    // 以降 callback 実行中に発生した変更は「次のバッチ」として新しく積まれる。
    const batch = [...this.pending].sort((a, b) => a.seq - b.seq);
    this.pending.clear();
    for (const sub of batch) sub.pending = false;

    const errors: unknown[] = [];
    for (const sub of batch) {
      if (!sub.active) continue; // 実行前に解除された購読者はスキップ
      const cb = sub.callback;
      if (cb === null) continue;
      try {
        cb();
      } catch (e) {
        errors.push(e); // 他の購読者の通知は継続する
      }
    }

    // 全購読者の処理完了後にエラーを報告
    for (const e of errors) errorReporter(e);
  }
}

const microtaskQueue = new FlushQueue((run) => {
  if (typeof queueMicrotask === "function") queueMicrotask(run);
  else Promise.resolve().then(run);
});

const animationFrameQueue = new FlushQueue((run) => {
  const raf = getRaf();
  if (!raf) throw new Error("requestAnimationFrame is not available");
  raf(() => run());
});

const queues: Record<FlushMode, FlushQueue> = {
  microtask: microtaskQueue,
  animationFrame: animationFrameQueue,
};

let subscriberSeq = 0;

/* ========================================================================
 * 変更通知 (trigger)
 * ===================================================================== */

function trigger(meta: Metadata, key: string): void {
  for (const sub of meta.subscribers) {
    if (sub.kind === "object") {
      if (sub.props !== null && sub.props.has(key)) queues[sub.flush].enqueue(sub);
    } else {
      // 配列: インデックスと length のみ(呼び出し側で絞り込み済み)
      queues[sub.flush].enqueue(sub);
    }
  }
}

/** その key が、この target の監視対象となり得るか */
function isTrackedKey(meta: Metadata, key: PropertyKey): key is string {
  if (typeof key !== "string") return false; // Symbol は対象外
  return meta.isArray ? key === "length" || isArrayIndex(key) : true;
}

/* ------------------------------------------------------------------------
 * プロパティ状態のスナップショット比較
 *   - 存在しない      : ABSENT
 *   - 存在(データ)    : 値そのもの   (undefined と ABSENT を区別する)
 *   - 存在(accessor)  : ACCESSOR     (setter 経由の更新は、setter 内部の
 *                                     set で個別に検知されるため比較対象外)
 * --------------------------------------------------------------------- */

const ABSENT = Symbol("absent");
const ACCESSOR = Symbol("accessor");
type PropState = unknown | typeof ABSENT | typeof ACCESSOR;

function snapshotProp(target: object, key: string): PropState {
  const desc = Object.getOwnPropertyDescriptor(target, key);
  if (desc === undefined) return ABSENT;
  if ("value" in desc) return desc.value;
  return ACCESSOR;
}

function stateChanged(before: PropState, after: PropState): boolean {
  if (before === ACCESSOR || after === ACCESSOR) return false;
  if (before === ABSENT || after === ABSENT) return before !== after;
  // Object.is: NaN 同士は同値、+0 と -0 は別値
  return !Object.is(before, after);
}

/* ========================================================================
 * Proxy ハンドラ
 * ===================================================================== */

/**
 * 配列の検索系メソッドの補正 (仕様外の安全策)。
 * 要素は取得時に Proxy 化されて返るため、raw オブジェクトを引数に
 * `arr.includes(raw)` / `arr.indexOf(raw)` すると見つからなくなる。
 * まず Proxy 上で検索し、見つからなければ raw 配列を raw 引数で検索し直す。
 */
const arrayInstrumentations: Record<string, (...args: unknown[]) => unknown> = {};
for (const name of ["includes", "indexOf", "lastIndexOf"] as const) {
  const original = Array.prototype[name] as (...args: unknown[]) => unknown;
  arrayInstrumentations[name] = function (this: unknown, ...args: unknown[]) {
    const result = original.apply(this, args);
    if (result === -1 || result === false) {
      return original.apply(toRaw(this), args.map(toRaw));
    }
    return result;
  };
}

const handler: ProxyHandler<object> = {
  get(target, key, receiver) {
    const meta = rawToMeta.get(target)!;
    if (meta.isArray && typeof key === "string" && hasOwn(arrayInstrumentations, key)) {
      return arrayInstrumentations[key];
    }

    const value = Reflect.get(target, key, receiver);
    if (typeof value !== "object" || value === null) return value;
    if (proxyToRaw.has(value)) return value; // 既に Proxy

    // 自身のプロパティのみ Lazy にリアクティブ化する
    // (Object.prototype 等の継承プロパティを Proxy 化しないため)
    const desc = Reflect.getOwnPropertyDescriptor(target, key);
    if (desc === undefined) return value;

    // 非対応オブジェクト(Date / Map / クラスインスタンス / frozen 等)はそのまま返す
    if (!isSupportedKind(value) || !Object.isExtensible(value)) return value;

    // Proxy の不変条件: 「非configurable かつ非writable のデータプロパティ」は
    // 実際の値と同一の値を返さなければならない → Proxy 化せず raw を返す
    if (desc.configurable === false && "value" in desc && desc.writable === false) {
      return value;
    }

    return createProxy(value);
  },

  set(target, key, value, receiver) {
    const rawValue = toRaw(value); // 代入時は Proxy を raw に戻して保持する

    // receiver がこの Proxy でない場合(プロトタイプチェーン経由など)は通知しない
    if (proxyToRaw.get(receiver as object) !== target) {
      return Reflect.set(target, key, rawValue, receiver);
    }

    const meta = rawToMeta.get(target)!;
    if (meta.subscribers.size === 0 || !isTrackedKey(meta, key)) {
      return Reflect.set(target, key, rawValue, receiver);
    }

    const before = snapshotProp(target, key);
    const ok = Reflect.set(target, key, rawValue, receiver);
    if (ok && stateChanged(before, snapshotProp(target, key))) {
      trigger(meta, key);
    }
    return ok;
  },

  deleteProperty(target, key) {
    const existed = hasOwn(target, key);
    const ok = Reflect.deleteProperty(target, key);
    if (ok && existed) {
      const meta = rawToMeta.get(target)!;
      if (isTrackedKey(meta, key)) trigger(meta, key);
    }
    return ok;
  },

  /**
   * Object.defineProperty() 由来の変更は監視対象外。
   * なお Reflect.set(target, key, v, receiver=proxy) は内部でこのトラップを呼ぶため、
   * ここでは「反映のみ」を行い通知しない。通知は set トラップに一元化して二重通知を防ぐ。
   */
  defineProperty(target, key, descriptor) {
    if ("value" in descriptor) {
      descriptor = { ...descriptor, value: toRaw(descriptor.value) };
    }
    return Reflect.defineProperty(target, key, descriptor);
  },
};

function createProxy<T extends object>(raw: T): T {
  const cached = rawToProxy.get(raw);
  if (cached !== undefined) return cached as T; // 循環参照も同一 Proxy で解決

  const meta: Metadata = {
    isArray: Array.isArray(raw),
    subscribers: new Set(),
  };
  const proxy = new Proxy(raw, handler) as T;
  rawToProxy.set(raw, proxy);
  proxyToRaw.set(proxy, raw);
  rawToMeta.set(raw, meta);
  return proxy;
}

/* ========================================================================
 * reactive()
 * ===================================================================== */

export function reactive<T extends object>(target: T): T {
  if (typeof target !== "object" || target === null) {
    throw new TypeError("reactive(): target must be a plain object or an array");
  }

  // 既に Proxy ならそのまま返す
  if (proxyToRaw.has(target)) return target;

  if (!isSupportedKind(target)) {
    throw new TypeError(
      "reactive(): only plain objects and arrays are supported " +
        "(Date, Map, Set, RegExp, WeakMap, WeakSet, TypedArray, class instances, etc. are not allowed)"
    );
  }
  if (!Object.isExtensible(target)) {
    throw new TypeError(
      "reactive(): non-extensible objects (frozen / sealed / preventExtensions) are not supported"
    );
  }

  return createProxy(target);
}

/* ========================================================================
 * 購読 (共通処理)
 * ===================================================================== */

function subscribe(
  meta: Metadata,
  kind: "object" | "array",
  props: ReadonlySet<string> | null,
  callback: () => void,
  options: WatchOptions | undefined
): () => void {
  if (typeof callback !== "function") {
    throw new TypeError("watch: callback must be a function");
  }

  const flush: FlushMode = options?.flush ?? "microtask";
  if (flush !== "microtask" && flush !== "animationFrame") {
    throw new TypeError(`watch: invalid flush option: ${String(flush)}`);
  }
  if (flush === "animationFrame" && getRaf() === undefined) {
    // microtask への暗黙フォールバックは行わない
    throw new Error("watch: requestAnimationFrame is not available in this environment");
  }

  const sub: Subscriber = {
    seq: ++subscriberSeq,
    kind,
    flush,
    props,
    callback,
    active: true,
    pending: false,
  };
  meta.subscribers.add(sub);

  const stop = (): void => {
    if (!sub.active) return; // 二重解除は何もしない
    sub.active = false;
    meta.subscribers.delete(sub);
    queues[sub.flush].remove(sub); // 保留中の通知を無効化
    sub.callback = null; // callback への参照を解放
    sub.props = null;
  };

  // 初回通知は flush に関係なく同期実行。
  // 例外時は購読解除してから再 throw する。
  try {
    callback();
  } catch (e) {
    stop();
    throw e;
  }

  return stop;
}

/* ========================================================================
 * watchObject()
 * ===================================================================== */

export function watchObject(
  target: object,
  properties: string | string[],
  callback: () => void,
  options?: WatchOptions
): () => void {
  const raw =
    typeof target === "object" && target !== null ? proxyToRaw.get(target) : undefined;
  if (raw === undefined) {
    throw new TypeError(
      "watchObject(): target must be a Proxy created by reactive() (raw objects are not allowed)"
    );
  }
  const meta = rawToMeta.get(raw)!;
  if (meta.isArray) {
    throw new TypeError("watchObject(): array proxies are not allowed; use watchArray()");
  }

  const list = Array.isArray(properties) ? properties : [properties];
  if (list.length === 0) {
    throw new TypeError("watchObject(): properties must not be empty");
  }
  for (const p of list) {
    if (typeof p !== "string") {
      throw new TypeError("watchObject(): properties must be strings (symbols are not supported)");
    }
  }
  const props = new Set(list); // 重複除去

  return subscribe(meta, "object", props, callback, options);
}

/* ========================================================================
 * watchArray()
 * ===================================================================== */

export function watchArray<T>(
  target: T[],
  callback: () => void,
  options?: WatchOptions
): () => void {
  const raw =
    typeof target === "object" && target !== null ? proxyToRaw.get(target) : undefined;
  if (raw === undefined) {
    throw new TypeError(
      "watchArray(): target must be a Proxy created by reactive() (raw arrays are not allowed)"
    );
  }
  const meta = rawToMeta.get(raw)!;
  if (!meta.isArray) {
    throw new TypeError("watchArray(): target must be an array proxy; use watchObject()");
  }

  return subscribe(meta, "array", null, callback, options);
}
