export type ConstructorOf<T> = new (...args: any[]) => T;

type PromiseTry = <T, A extends unknown[]>(
  cb: (...args: A) => T | PromiseLike<T>,
  ...args: A
) => Promise<T>;

/**
 * Promise.tryのPonyfill
 */
const promiseTry: PromiseTry =
  'try' in Promise && typeof Promise.try === 'function'
    ? (Promise.try.bind(Promise) as PromiseTry)
    : (cb, ...args) => new Promise((resolve) => resolve(cb(...args)));

/**
 * AbortSignal.anyのPonyfill
 */
const abortSignalAny =
  'any' in AbortSignal && typeof AbortSignal.any === 'function'
    ? (AbortSignal.any.bind(AbortSignal) as (
        signals: Iterable<AbortSignal>,
      ) => AbortSignal)
    : (signals: Iterable<AbortSignal>): AbortSignal => {
        const controller = new AbortController();

        const signalList = Array.from(signals);

        const abortedSignal = signalList.find((signal) => signal.aborted);

        if (abortedSignal) {
          controller.abort(abortedSignal.reason);
          return controller.signal;
        }

        const cleanup = () => {
          for (const signal of signalList) {
            signal.removeEventListener('abort', onAbort);
          }
        };

        const onAbort = (event: Event) => {
          const signal = event.target as AbortSignal;

          cleanup();
          controller.abort(signal.reason);
        };

        for (const signal of signalList) {
          signal.addEventListener('abort', onAbort, { once: true });
        }

        return controller.signal;
      };

const idPrefix = Math.random().toString(36).slice(2, 10).padEnd(8, '0');
let idCounter = 0;

/**
 * 同一画面内でほぼ確実に重複しないDOM用のIDを生成する
 * 同一バンドル内ではカウンタにより重複しない。
 * 複数バンドルが同居する場合のみ、ランダムなプレフィックスにより衝突確率を下げている。
 * 用途: <label for="...">、aria-labelledby、aria-describedby などの紐付け
 */
const generateDOMId = () => `u-${idPrefix}-${idCounter++}`;

export interface IdBinding {
  index: number;
  id: string;
  referenced: boolean;
}
export interface AttrBinding {
  index: number;
  name: string;
  parts: string[];
}
export interface EventBinding {
  index: number;
  type: string;
  handler: string;
}

export interface ParsedTemplate {
  root: DocumentFragment;
  idBindings: IdBinding[];
  attrBindings: AttrBinding[];
  eventBindings: EventBinding[];
}

const ID_REF_ATTRIBUTES = new Set([
  'for',
  'aria-labelledby',
  'aria-describedby',
  'aria-controls',
  'aria-owns',
  'aria-activedescendant',
  'aria-details',
  'aria-errormessage',
  'aria-flowto',
  'list',
  'form',
  'headers',
  'popovertarget',
  'commandfor',
  'itemref',
]);

const templateCache = new WeakMap<typeof TComponent, ParsedTemplate>();

/**
 * テンプレートのキャッシュを生成・取得する
 */
function getTemplate(ComponentClass: typeof TComponent): ParsedTemplate {
  const cached = templateCache.get(ComponentClass);
  if (cached) {
    return cached;
  }

  const root = createAndValidateRoot(ComponentClass);
  const elements = root.querySelectorAll('*');

  const { idBindings, bindingById } = extractIdBindings(
    elements,
    ComponentClass.name,
  );
  const { attrBindings, eventBindings } = extractAttrAndEventBindings(
    elements,
    bindingById,
  );

  const parsedTemplate: ParsedTemplate = {
    root,
    idBindings,
    attrBindings,
    eventBindings,
  };

  templateCache.set(ComponentClass, parsedTemplate);
  return parsedTemplate;
}

/**
 * テンプレートを生成し、追加のルート要素にIDがあることを検証する
 */
function createAndValidateRoot(
  ComponentClass: typeof TComponent,
): DocumentFragment {
  const template = document.createElement('template');
  const root = template.content;
  const context = ComponentClass.templateContext;
  if (context === 'html') {
    template.innerHTML = ComponentClass.template;
  } else {
    const doc = root.ownerDocument;
    const wrapper =
      context === 'svg'
        ? doc.createElementNS('http://www.w3.org/2000/svg', 'svg')
        : doc.createElementNS('http://www.w3.org/1998/Math/MathML', 'math');
    wrapper.innerHTML = ComponentClass.template;
    while (wrapper.firstChild) root.appendChild(wrapper.firstChild);
  }

  if (!root.firstElementChild) {
    throw new Error(
      `${ComponentClass.name}: template must have at least one root element`,
    );
  }
  for (
    let element = root.firstElementChild.nextElementSibling;
    element;
    element = element.nextElementSibling
  ) {
    if (!element.getAttribute('id')?.trim()) {
      throw new Error(
        `${ComponentClass.name}: additional root elements must have an id`,
      );
    }
  }

  return root;
}

/**
 * IDバインディングを抽出し、重複チェックや要素からの属性削除を行う
 */
function extractIdBindings(
  elements: NodeListOf<Element>,
  componentName: string,
) {
  const bindingById = new Map<string, IdBinding>();

  for (const [index, element] of elements.entries()) {
    const id = element.getAttribute('id');
    if (!id) continue;

    if (bindingById.has(id)) {
      throw new Error(`${componentName}: duplicate id "${id}" in template`);
    }

    bindingById.set(id, { index, id, referenced: false });
    element.removeAttribute('id');
  }

  return { idBindings: [...bindingById.values()], bindingById };
}

/**
 * 属性参照およびイベントハンドラバインディングを抽出する
 */
function extractAttrAndEventBindings(
  elements: NodeListOf<Element>,
  bindingById: Map<string, IdBinding>,
) {
  const attrBindings: AttrBinding[] = [];
  const eventBindings: EventBinding[] = [];

  for (const [index, element] of elements.entries()) {
    for (const { name, value } of [...element.attributes]) {
      // ID参照の処理
      if (ID_REF_ATTRIBUTES.has(name)) {
        const parts = value.trim().split(/\s+/);

        let hasReferencedId = false;
        for (const part of parts) {
          const binding = bindingById.get(part);
          if (binding) {
            binding.referenced = true;
            hasReferencedId = true;
          }
        }

        if (hasReferencedId) {
          attrBindings.push({ index, name, parts });
          element.removeAttribute(name);
        }
      }

      // イベントバインディングの処理
      // on で始まる属性は、標準属性・カスタム属性を問わずすべてイベントハンドラとして扱う。
      // 現時点で除外すべき標準属性はないが、例外が出た場合は除外リストで対応する。
      if (name.startsWith('on')) {
        eventBindings.push({
          index,
          type: name.slice(2),
          handler: value.trim(),
        });
        element.removeAttribute(name);
      }
    }
  }

  return { attrBindings, eventBindings };
}

/**
 * コンポーネントインスタンスの初期化とDOMツリーの構築を行う
 */
function initializeComponentInstance(
  instance: TComponent,
  template: ParsedTemplate,
  componentName: string,
): DocumentFragment {
  const root = document.importNode(template.root, true);
  const elements = root.querySelectorAll('*');

  const uidById = applyIdBindings(
    template.idBindings,
    elements,
    instance,
    componentName,
  );
  applyAttrBindings(template.attrBindings, elements, uidById);
  applyEventBindings(template.eventBindings, elements, instance, componentName);

  return root;
}

/**
 * IDバインディングを適用する
 */
function applyIdBindings(
  idBindings: IdBinding[],
  elements: NodeListOf<Element>,
  instance: TComponent,
  componentName: string,
) {
  const uidById = new Map<string, string>();

  for (const { index, id, referenced } of idBindings) {
    if (id in instance) {
      throw new Error(
        `${componentName}: template id "${id}" conflicts with an instance property`,
      );
    }

    const element = elements[index]!;

    // declare忘れによる undefined での暗黙の上書きを、TypeError にして早期検出する
    Object.defineProperty(instance, id, {
      value: element,
      enumerable: true,
      writable: false,
      configurable: false,
    });

    if (referenced) {
      const uid = generateDOMId();
      element.setAttribute('id', uid);
      uidById.set(id, uid);
    }
  }

  return uidById;
}

/**
 * 属性バインディング（ID参照の書き換え）を適用する
 */
function applyAttrBindings(
  attrBindings: AttrBinding[],
  elements: NodeListOf<Element>,
  uidById: Map<string, string>,
) {
  for (const { index, name, parts } of attrBindings) {
    const element = elements[index]!;

    const newValue = parts.map((part) => uidById.get(part) ?? part).join(' ');

    element.setAttribute(name, newValue);
  }
}

/**
 * イベントバインディングを適用する
 */
function applyEventBindings(
  eventBindings: EventBinding[],
  elements: NodeListOf<Element>,
  instance: TComponent,
  componentName: string,
) {
  for (const { index, type, handler } of eventBindings) {
    const element = elements[index]!;

    // 要素と同じ寿命でGCされるため、signal での解除は行わない（不必要な signal 生成をしない）
    element.addEventListener(type, (event) => {
      if (instance.destroyed) return;

      promiseTry(() => {
        const fn = (instance as any)[handler];
        if (typeof fn !== 'function') {
          throw new Error(
            `${componentName}: handler "${handler}" is not a function`,
          );
        }
        return fn.call(instance, event);
      }).catch((error) => {
        instance.onerror(error);
      });
    });
  }
}

const componentMap = new WeakMap<Element, TComponent>();

export type ConstructorArgs<Parent> = null extends Parent
  ? [params?: { parent?: Parent }]
  : [params: { parent: Parent }];

/**
 * 使い方の注意:
 * - テンプレートの id に対応するプロパティは、サブクラスで必ず `declare` を付けて宣言すること。
 *   `declare` なしのフィールド宣言（`private foo!: HTMLElement;` など）は、
 *   useDefineForClassFields が有効な場合、基底クラスのコンストラクタで代入した要素を
 *   undefined で上書きしてしまう。
 * - イベントハンドラは、プロトタイプ上のメソッドとして定義すること。
 */
export class TComponent<
  Parent extends TComponent | null = TComponent<any, any> | null,
  RootElement extends Element = HTMLElement,
> {
  static template = '<div></div>';
  static templateContext: 'html' | 'svg' | 'mathml' = 'html';

  static from<T extends TComponent<any, any>>(
    this: ConstructorOf<T>,
    target?: EventTarget | null,
  ): T | null {
    let element: Element | null =
      target instanceof Element
        ? target
        : target instanceof Node
          ? target.parentElement
          : null;
    for (; element; element = element.parentElement) {
      const component = componentMap.get(element);
      if (component instanceof this) {
        // 破棄済み（親の破棄による場合を含む）なら、外側の同種コンポーネントへ
        // 探索を続けず null を返す。DOMに残った要素のイベントが、
        // 別のインスタンスに誤って対応づけられるのを防ぐ。
        return component.destroyed ? null : component;
      }
    }
    return null;
  }

  readonly parent: Parent;
  readonly element: RootElement;

  #controller?: AbortController;
  #signal?: AbortSignal;
  #destroyed = false;

  constructor(...args: ConstructorArgs<Parent>) {
    const ComponentClass = this.constructor as typeof TComponent;
    const params = args[0] as { parent?: Parent } | undefined;

    this.parent = (params?.parent ?? null) as Parent;
    const instance = this as unknown as TComponent;
    const root = initializeComponentInstance(
      instance,
      getTemplate(ComponentClass),
      ComponentClass.name,
    );
    this.element = root.firstElementChild as RootElement;
    for (const element of root.children) componentMap.set(element, instance);
    // 各ルートを親のない状態で利用者に渡す。
    root.replaceChildren();
  }

  get signal(): AbortSignal {
    if (!this.#signal) {
      this.#controller = new AbortController();
      const parentSignal = this.parent?.signal;
      this.#signal = parentSignal
        ? abortSignalAny([this.#controller.signal, parentSignal])
        : this.#controller.signal;
      if (this.#destroyed) this.#controller.abort();
    }
    return this.#signal;
  }

  /**
   * 自身、または祖先のいずれかが破棄されていれば true。
   * signal.aborted と整合する。
   */
  get destroyed(): boolean {
    return this.#destroyed || (this.parent?.destroyed ?? false);
  }

  /**
   * コンポーネントを破棄します。
   *
   * 内部のsignalをabortし、elementのみを直接DOMから取り除きます。
   * 外部に配置した追加ルートは利用者が削除してください。
   * 破棄済みの場合は何もしません。
   *
   * このメソッドはオーバーライドしないでください。
   * クリーンアップ処理を登録するときは、signalにリスナーを追加してください。
   */
  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#controller?.abort();
    this.element.remove();
  }

  onerror(error: unknown): void {
    if (this.parent) {
      this.parent.onerror(error);
    } else {
      reportError(error);
    }
  }
}
