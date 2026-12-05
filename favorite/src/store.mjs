// 收藏写入路径。三个决定：
// 1. 约束的位置 —— 唯一键 userId:itemId 放在存储层。写入有多个入口
//    （连点重试、多端同时写），应用层「先查后写」和写入不原子，中间有窗口，
//    两道请求都判「还没有」就会各写一条；只有存储层约束能彻底挡住。
// 2. 接口语义拆分 —— 「设置」setFavorite 幂等：重复调用结果相同、不报错；
//    「切换」toggleFavorite 按 requestId 去重，同一请求的重复提交只执行一次。
// 3. 冲突反馈 —— 撞唯一键时显式返回 conflict 和当前状态，前端据此刷新，
//    不静默失败（静默会让用户以为没生效，再点一次变成删除，状态就乱了）。

const keyOf = (userId, itemId) => `${userId}${itemId}`;

export class FavoriteStore {
  #rows = new Map(); // key -> { userId, itemId, at }
  #seen = new Map(); // requestId -> 首次执行的结果

  // 唯一约束：插入原子完成，已存在即冲突，并带上当前状态供前端纠正
  addFavorite(userId, itemId, { at = 0 } = {}) {
    const key = keyOf(userId, itemId);
    if (this.#rows.has(key)) return { ok: false, reason: 'conflict', state: true };
    this.#rows.set(key, { userId, itemId, at });
    return { ok: true, state: true, changed: true };
  }

  removeFavorite(userId, itemId) {
    const key = keyOf(userId, itemId);
    if (!this.#rows.has(key)) return { ok: false, reason: 'conflict', state: false };
    this.#rows.delete(key);
    return { ok: true, state: false, changed: true };
  }

  // 设置：幂等。想要的状态已是现状时直接返回，changed 标示是否真改了
  setFavorite(userId, itemId, want, { at = 0 } = {}) {
    if (want === this.has(userId, itemId)) return { ok: true, state: want, changed: false };
    if (want) this.#rows.set(keyOf(userId, itemId), { userId, itemId, at });
    else this.#rows.delete(keyOf(userId, itemId));
    return { ok: true, state: want, changed: true };
  }

  // 切换：翻转当前状态。同一 requestId 只执行一次，重复提交返回首次结果
  toggleFavorite(userId, itemId, { requestId, at = 0 } = {}) {
    if (requestId != null && this.#seen.has(requestId)) {
      return { ...this.#seen.get(requestId), deduped: true };
    }
    const r = this.setFavorite(userId, itemId, !this.has(userId, itemId), { at });
    if (requestId != null) this.#seen.set(requestId, r);
    return r;
  }

  has(userId, itemId) {
    return this.#rows.has(keyOf(userId, itemId));
  }

  list(userId) {
    return [...this.#rows.values()].filter((x) => x.userId === userId);
  }

  count(userId) {
    return this.list(userId).length;
  }
}

// 重复率 = 重复条数 / 总收藏数。重复条数 = 总数 - 去重后的键数
export function duplicateRate(rows) {
  const keys = rows.map((x) => keyOf(x.userId, x.itemId));
  if (keys.length === 0) return 0;
  return (keys.length - new Set(keys).size) / keys.length;
}
