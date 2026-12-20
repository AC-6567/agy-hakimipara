export function applyAffectionMood(companion, result, friendly) {
  const delta = Number(result?.appliedDelta);
  if (!Number.isFinite(delta) || !delta || result?.ok === false || (delta < 0 && friendly)) return;
  try {
    companion?.nudgeMood?.({
      dValence: delta > 0 ? Math.min(10, delta * 2) : Math.max(-14, delta * 2.5),
      dArousal: delta > 0 ? 3 : 4,
      reason: (result.nickname || '群友') + (delta > 0 ? '聊得开心' : '惹猫猫不爽'),
      source: 'qq',
    });
  } catch { /* A mood update must not invalidate an already committed score. */ }
}
