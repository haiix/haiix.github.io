const syncState = new WeakMap<Node, Map<unknown, ChildNode>>();

/**
 * {@link syncList} に渡すパラメータ。
 *
 * @typeParam T - リストの要素の型
 * @typeParam K - キーの型
 */
export interface SyncListParams<T, K = T> {
  /** 子ノードを同期する対象の親ノード。 */
  parent: Node;

  /** 同期したい最新のデータ配列。この並び順が DOM の並び順になる。 */
  list: readonly T[];

  /**
   * 要素を一意に識別するキー。
   * - 省略時：要素自体をキーにする（参照比較）
   * - プロパティ名：`item[key]` をキーにする
   * - 関数：`key(item)` の戻り値をキーにする
   *
   * 同一リスト内でキーが重複すると例外を投げる。
   */
  key?: keyof T | ((item: T) => K);

  /** 新しいキーに対応するノードを生成する。生成後に `update` は呼ばれない。 */
  create: (item: T) => ChildNode;

  /** 既存のキーに対応するノードを最新の要素で更新する。 */
  update?: (node: ChildNode, item: T) => void;

  /** ノードが DOM から削除される直前に呼ばれる（リスナー解除などの後始末用）。 */
  destroy?: (node: ChildNode) => void;
}

/**
 * 配列データと DOM の子ノードをキーで対応付けて同期する（キー付きリスト reconciliation）。
 *
 * 呼び出しごとに以下を順に行い、`parent` の子ノードを `list` と一致させる。
 *
 * 1. **検証**：`list` 内のキーの重複を検出する（重複時は DOM を変更せず例外）
 * 2. **作成・更新**：新しいキーは `create` で生成し、既存のキーは `update` で更新する
 * 3. **削除**：`list` に存在しなくなったキーのノードを `destroy` 後に DOM から取り除く
 * 4. **並べ替え**：`list` の順序に合わせて、位置がずれているノードだけを移動する
 *
 * 既存のノードは再利用されるため、フォーカスや入力状態などが保持される。
 *
 * @remarks
 * 前提条件：
 * - `parent` の子ノードはこの関数が完全に管理する。管理外のノードが
 *   あった場合、リストのノードより後ろに押し出される。
 * - 1 つの `parent` につき 1 つのリストのみ同期できる。同じ `parent` に
 *   別のリストで呼ぶと、互いのノードを削除し合う。
 * - `key` を省略して要素がオブジェクトの場合、参照比較になる。呼び出しの
 *   たびに新しいオブジェクトを生成するデータでは、全ノードが再作成される。
 * - `destroy` が例外を投げても、内部状態の削除と DOM からの除去は完了する。
 *   ただし `create` / `update` が例外を投げた場合は、処理が途中で中断する。
 *
 * @example
 * ```ts
 * syncList({
 *   parent: document.querySelector('ul')!,
 *   list: users,
 *   key: 'id',
 *   create: (user) => {
 *     const li = document.createElement('li');
 *     li.textContent = user.name;
 *     return li;
 *   },
 *   update: (node, user) => {
 *     node.textContent = user.name;
 *   },
 * });
 * ```
 *
 * @throws リスト内に重複したキーがある場合
 */
// key 省略時：要素 T 自体をキーにする
export function syncList<T>(
  params: Omit<SyncListParams<T, T>, 'key'> & { key?: undefined }
): void;

// key プロパティ名指定時
export function syncList<T, P extends keyof T>(
  params: Omit<SyncListParams<T, T[P]>, 'key'> & { key: P }
): void;

// key セレクタ関数指定時
export function syncList<T, K>(
  params: Omit<SyncListParams<T, K>, 'key'> & { key: (item: T) => K }
): void;

// 実装
export function syncList<T, K = T>({
  parent,
  list,
  key,
  create,
  update,
  destroy,
}: SyncListParams<T, K>): void {
  let nodes = syncState.get(parent) as Map<unknown, ChildNode> | undefined;

  if (!nodes) {
    nodes = new Map();
    syncState.set(parent, nodes);
  }

  const getKey =
    typeof key === 'function'
      ? (key as (item: T) => unknown)
      : key !== undefined
        ? (item: T) => item[key]
        : (item: T) => item;

  // キーの抽出と重複チェック
  const keys: unknown[] = new Array(list.length);
  const nextKeys = new Set<unknown>();

  for (let i = 0; i < list.length; i++) {
    const k = getKey(list[i]!);
    if (nextKeys.has(k)) {
      throw new Error(`syncList: duplicate key "${String(k)}"`);
    }
    keys[i] = k;
    nextKeys.add(k);
  }

  // 作成・更新
  for (let i = 0; i < list.length; i++) {
    const item = list[i]!;
    const k = keys[i];
    const existingNode = nodes.get(k);

    if (existingNode) {
      update?.(existingNode, item);
    } else {
      nodes.set(k, create(item));
    }
  }

  // 削除
  for (const [k, node] of nodes) {
    if (!nextKeys.has(k)) {
      nodes.delete(k);
      try {
        destroy?.(node);
      } finally {
        node.remove();
      }
    }
  }

  // 並べ替え
  let previous: Node | null = null;

  for (let i = 0; i < list.length; i++) {
    const node = nodes.get(keys[i])!;

    if (!previous) {
      if (parent.firstChild !== node) {
        parent.insertBefore(node, parent.firstChild);
      }
    } else if (previous.nextSibling !== node) {
      parent.insertBefore(node, previous.nextSibling);
    }

    previous = node;
  }
}
