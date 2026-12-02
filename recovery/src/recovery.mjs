
// 异常恢复：幂等重放、检查点、回滚到一致状态
export function createJournal() {
  const entries = [];
  const applied = new Set();
  return {
    record(op) {
      if (op.id != null && applied.has(op.id)) return { dup: true };
      if (op.id != null) applied.add(op.id);
      entries.push({ ...op, at: entries.length });
      return { dup: false, size: entries.length };
    },
    checkpoint() { return entries.length; },
    rollbackTo(cp) {
      if (cp < 0 || cp > entries.length) throw new RangeError('cp');
      const undone = entries.splice(cp);
      for (const e of undone) if (e.id != null) applied.delete(e.id);
      return undone.length;
    },
    replayFrom(cp) { return entries.slice(cp); },
    size() { return entries.length; },
  };
}

// 恢复策略：先拉服务端状态，再重放未确认的
export async function recover({ journal, checkpoint, fetchRemote, apply }) {
  const steps = [];
  const remote = await fetchRemote();
  steps.push({ step: 'fetch_remote', ok: true });
  const pending = journal.replayFrom(checkpoint);
  for (const op of pending) {
    try { await apply(op); steps.push({ step: 'replay', id: op.id, ok: true }); }
    catch (err) { steps.push({ step: 'replay', id: op.id, ok: false, err: err.message }); }
  }
  return { remote, steps, replayed: pending.length };
}
